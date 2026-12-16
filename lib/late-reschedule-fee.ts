/**
 * Read-only late-reschedule quote, and the charge that follows a
 * successful admin move. Same window as a client reschedule:
 * 50% from 2–24 hours, 100% under 2 hours, free pass once, no card
 * means no charge.
 */

import { sql } from '@vercel/postgres';
import { createRequire } from 'node:module';

import {
  classifyClientCancelPenalty,
  LATE_CANCEL_FRACTION,
  NO_SHOW_CANCEL_FRACTION,
  penaltyAmountCents,
} from '@/lib/late-cancel-charge.js';
import { isPrepaidPayNowAppointment } from '@/lib/prepaid-booking-refund.js';
import { resolveClientId } from '@/lib/client-change-counters.js';

const require = createRequire(import.meta.url);
const { applyClientChangePenaltyFee } = require('./legacy-handlers/webhook.js') as {
  applyClientChangePenaltyFee: (args: {
    existing: Record<string, unknown>;
    dedupeKey: string;
    action: 'reschedule';
    logPrefix: string;
  }) => Promise<unknown>;
};

export type LateFeeOutcome = 'none' | 'charge' | 'free_pass' | 'no_card';

export type LateRescheduleQuote = {
  applies: boolean;
  penaltyKind: 'none' | 'late_half' | 'no_show_full';
  fraction: number;
  amountCents: number;
  outcome: LateFeeOutcome;
  message: string;
  switchLabel: string | null;
};

type FeeRow = {
  id: string;
  booking_time: Date | string | null;
  quoted_cents: number | null;
  stripe_customer_id: string | null;
  payment_timing: string | null;
  stripe_payment_intent_id: string | null;
  client_id: string | null;
  client_phone: string | null;
  sms_opt_in: boolean | null;
  service_name: string | null;
  status: string | null;
  cal_event_id: string | null;
};

function isoOf(value: Date | string | null): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

function money(cents: number): string {
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`;
}

function percent(fraction: number): string {
  return `${Math.round(fraction * 100)}%`;
}

export async function loadLateFeeRows(ids: string[]): Promise<FeeRow[]> {
  if (!ids.length) return [];
  const { rows } = await sql.query<FeeRow>(
    `SELECT
       a.id::text AS id,
       a.booking_time,
       COALESCE(
         a.quoted_service_price_cents,
         CASE
           WHEN s.price IS NULL THEN NULL
           ELSE ROUND(s.price * 100)::int
         END
       ) AS quoted_cents,
       a.stripe_customer_id,
       a.payment_timing,
       a.stripe_payment_intent_id,
       a.client_id::text AS client_id,
       a.client_phone,
       a.sms_opt_in,
       a.service_name,
       a.status,
       NULLIF(TRIM(a.cal_event_id), '') AS cal_event_id
     FROM appointments a
     LEFT JOIN LATERAL (
       SELECT price
       FROM site_services s
       WHERE s.is_active = TRUE
         AND s.is_group = FALSE
         AND a.cal_event_type_id IS NOT NULL
         AND s.cal_event_id = a.cal_event_type_id
       ORDER BY s.updated_at DESC NULLS LAST, s.id DESC
       LIMIT 1
     ) s ON TRUE
     WHERE a.id::text = ANY($1::text[])`,
    [ids]
  );
  return rows;
}

async function waiveStillAvailable(
  kind: 'late_change' | 'no_show',
  clientId: string | null,
  clientPhone: string | null
): Promise<boolean> {
  const resolved = await resolveClientId(clientId, clientPhone);
  if (!resolved) return false;
  const column =
    kind === 'late_change' ? 'late_change_waive_next' : 'no_show_waive_next';
  const { rows } = await sql.query<{ waive_on: boolean }>(
    `SELECT ${column} AS waive_on FROM clients WHERE id = $1::uuid LIMIT 1`,
    [resolved]
  );
  return Boolean(rows[0]?.waive_on);
}

export async function quoteLateReschedule(
  rows: FeeRow[]
): Promise<LateRescheduleQuote> {
  const empty: LateRescheduleQuote = {
    applies: false,
    penaltyKind: 'none',
    fraction: 0,
    amountCents: 0,
    outcome: 'none',
    message: '',
    switchLabel: null,
  };
  if (!rows.length) return empty;

  const earliest = rows.reduce((best, row) => {
    const bestMs = Date.parse(isoOf(best.booking_time) || '') || Infinity;
    const rowMs = Date.parse(isoOf(row.booking_time) || '') || Infinity;
    return rowMs < bestMs ? row : best;
  });
  const penaltyKind = classifyClientCancelPenalty(earliest.booking_time);
  if (penaltyKind === 'none') return empty;

  const fraction =
    penaltyKind === 'no_show_full'
      ? NO_SHOW_CANCEL_FRACTION
      : LATE_CANCEL_FRACTION;
  const dollars = rows.reduce(
    (sum, row) => sum + Math.max(0, Number(row.quoted_cents) || 0),
    0
  ) / 100;
  const amountCents = penaltyAmountCents(dollars, fraction);
  const prepaidRows = rows.filter((row) => isPrepaidPayNowAppointment(row));
  const hasCard = rows.some(
    (row) =>
      typeof row.stripe_customer_id === 'string' &&
      row.stripe_customer_id.startsWith('cus_')
  );
  const canCollect = hasCard || prepaidRows.length > 0;

  if (!canCollect) {
    return {
      applies: true,
      penaltyKind,
      fraction,
      amountCents,
      outcome: 'no_card',
      message: 'No card on file, so this move will not charge a fee.',
      switchLabel: null,
    };
  }

  const waiveKind = penaltyKind === 'no_show_full' ? 'no_show' : 'late_change';
  const waived = await waiveStillAvailable(
    waiveKind,
    earliest.client_id,
    earliest.client_phone
  );
  if (waived) {
    return {
      applies: true,
      penaltyKind,
      fraction,
      amountCents,
      outcome: 'free_pass',
      message:
        penaltyKind === 'no_show_full'
          ? 'This uses their free no-show pass. No charge.'
          : 'This uses their free late-change pass. No charge.',
      switchLabel: 'Use the free pass',
    };
  }

  return {
    applies: true,
    penaltyKind,
    fraction,
    amountCents,
    outcome: 'charge',
    message: `Late fee ${money(amountCents)} (${percent(fraction)}). Charged when you move this.`,
    switchLabel: 'Charge late fee',
  };
}

function feeExisting(rows: FeeRow[], servicePriceDollars: number) {
  const earliest = rows.reduce((best, row) => {
    const bestMs = Date.parse(isoOf(best.booking_time) || '') || Infinity;
    const rowMs = Date.parse(isoOf(row.booking_time) || '') || Infinity;
    return rowMs < bestMs ? row : best;
  });
  const prepaid = rows.filter((row) => isPrepaidPayNowAppointment(row));
  const singlePrepaid = prepaid.length === 1 ? prepaid[0] : null;
  const customer =
    rows.find(
      (row) =>
        typeof row.stripe_customer_id === 'string' &&
        row.stripe_customer_id.startsWith('cus_')
    )?.stripe_customer_id ?? null;
  return {
    id: earliest.id,
    cal_event_id: earliest.cal_event_id,
    status: earliest.status || 'confirmed',
    stripe_customer_id: customer,
    stripe_payment_intent_id: singlePrepaid?.stripe_payment_intent_id ?? null,
    payment_timing: singlePrepaid ? 'pay_now' : null,
    booking_time: earliest.booking_time,
    service_name: rows.length > 1 ? 'visit' : earliest.service_name,
    client_phone: earliest.client_phone,
    sms_opt_in: earliest.sms_opt_in,
    client_id: earliest.client_id,
    service_price: servicePriceDollars,
  };
}

/** Charge only when the confirm switch was on. Does not throw. */
export async function chargeAdminLateReschedule(ids: string[]): Promise<unknown> {
  const rows = await loadLateFeeRows(ids);
  const quote = await quoteLateReschedule(rows);
  if (quote.outcome !== 'charge' && quote.outcome !== 'free_pass') {
    return { skipped: quote.outcome };
  }
  const earliest = rows.reduce((best, row) => {
    const bestMs = Date.parse(isoOf(best.booking_time) || '') || Infinity;
    const rowMs = Date.parse(isoOf(row.booking_time) || '') || Infinity;
    return rowMs < bestMs ? row : best;
  });
  const start = isoOf(earliest.booking_time) || 'unknown';
  const dollars = rows.reduce(
    (sum, row) => sum + Math.max(0, Number(row.quoted_cents) || 0),
    0
  ) / 100;
  return applyClientChangePenaltyFee({
    existing: feeExisting(rows, dollars),
    dedupeKey: `${earliest.id}:admin_reschedule_fee:${start}`,
    action: 'reschedule',
    logPrefix: '[admin-reschedule] late fee',
  });
}

export function parseChargeLateFee(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const rec = body as Record<string, unknown>;
  const raw = 'charge_late_fee' in rec ? rec.charge_late_fee : rec.chargeLateFee;
  return raw === true || raw === 'true' || raw === 1 || raw === '1';
}
