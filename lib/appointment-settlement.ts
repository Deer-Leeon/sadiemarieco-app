import 'server-only';

import { sql } from '@vercel/postgres';

import {
  isAppointmentPaymentKind,
  type AppointmentPaymentKind,
  type TerminalPaymentStatus,
  type TerminalPaymentSummary,
} from '@/app/admin/types';

import { recordShowUpForAppointment } from '@/lib/client-no-show';

export interface AppointmentPaymentRow {
  id: string;
  appointment_id: string;
  cal_booking_uid: string | null;
  payment_kind: AppointmentPaymentKind;
  stripe_payment_intent_id: string | null;
  stripe_reader_id: string | null;
  status: TerminalPaymentStatus;
  currency: string;
  base_amount_cents: number;
  tip_amount_cents: number;
  total_amount_cents: number;
  failure_code: string | null;
  failure_message: string | null;
  note: string | null;
  settled_by_email: string | null;
  paid_at: Date | string | null;
}

function serializeDate(value: Date | string | null): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function paymentRowToSummary(
  row: AppointmentPaymentRow
): TerminalPaymentSummary {
  return {
    id: row.id,
    appointment_id: row.appointment_id,
    payment_kind: row.payment_kind,
    payment_intent_id: row.stripe_payment_intent_id,
    reader_id: row.stripe_reader_id,
    status: row.status,
    currency: row.currency,
    base_amount_cents: Number(row.base_amount_cents),
    tip_amount_cents: Number(row.tip_amount_cents),
    total_amount_cents: Number(row.total_amount_cents),
    failure_code: row.failure_code,
    failure_message: row.failure_message,
    note: row.note,
    settled_by_email: row.settled_by_email,
    paid_at: serializeDate(row.paid_at),
  };
}

export function isManualSettlementKind(
  kind: AppointmentPaymentKind
): kind is 'cash' | 'complimentary' {
  return kind === 'cash' || kind === 'complimentary';
}

const PAYMENT_SELECT = `
  id,
  appointment_id,
  cal_booking_uid,
  payment_kind,
  stripe_payment_intent_id,
  stripe_reader_id,
  status,
  currency,
  base_amount_cents,
  tip_amount_cents,
  total_amount_cents,
  failure_code,
  failure_message,
  note,
  settled_by_email,
  paid_at
`;

export async function getLatestAppointmentPayment(
  appointmentId: string
): Promise<TerminalPaymentSummary | null> {
  const { rows } = await sql.query(
    `SELECT ${PAYMENT_SELECT}
     FROM appointment_payments
     WHERE appointment_id = $1
     ORDER BY
       CASE WHEN status = 'succeeded' THEN 0 ELSE 1 END,
       created_at DESC
     LIMIT 1`,
    [appointmentId]
  );
  const row = rows[0] as AppointmentPaymentRow | undefined;
  return row && isAppointmentPaymentKind(row.payment_kind)
    ? paymentRowToSummary(row)
    : null;
}

export async function getSucceededAppointmentPayment(
  appointmentId: string
): Promise<TerminalPaymentSummary | null> {
  const { rows } = await sql.query(
    `SELECT ${PAYMENT_SELECT}
     FROM appointment_payments
     WHERE appointment_id = $1
       AND status = 'succeeded'
     LIMIT 1`,
    [appointmentId]
  );
  const row = rows[0] as AppointmentPaymentRow | undefined;
  return row && isAppointmentPaymentKind(row.payment_kind)
    ? paymentRowToSummary(row)
    : null;
}

export function isSettlementUniqueConflict(err: unknown): boolean {
  const value = err as {
    code?: unknown;
    constraint?: unknown;
    message?: unknown;
    cause?: {
      code?: unknown;
      constraint?: unknown;
      message?: unknown;
    };
  };
  const code = value.code ?? value.cause?.code;
  const constraint = value.constraint ?? value.cause?.constraint;
  const message =
    typeof value.message === 'string'
      ? value.message
      : typeof value.cause?.message === 'string'
        ? value.cause.message
        : '';
  return (
    code === '23505' &&
    (constraint === 'appointment_payments_one_succeeded_idx' ||
      message.includes('appointment_payments_one_succeeded_idx'))
  );
}

/** Online prepaid (Apple Pay / card at /book pay-now). No Terminal reader. */
export async function insertOnlinePrepaidSettlement(args: {
  appointmentId: string;
  calBookingUid: string | null;
  stripePaymentIntentId: string;
  baseAmountCents: number;
  tipAmountCents?: number;
}): Promise<TerminalPaymentSummary> {
  const tipAmountCents = Math.max(0, args.tipAmountCents ?? 0);
  const totalAmountCents = args.baseAmountCents + tipAmountCents;
  const { rows } = await sql.query(
    `INSERT INTO appointment_payments (
       appointment_id,
       cal_booking_uid,
       payment_kind,
       stripe_payment_intent_id,
       currency,
       base_amount_cents,
       tip_amount_cents,
       total_amount_cents,
       status,
       note,
       paid_at
     )
     VALUES (
       $1, $2, 'service_payment', $3, 'usd', $4, $5, $6, 'succeeded',
       'Paid online at booking', NOW()
     )
     RETURNING ${PAYMENT_SELECT}`,
    [
      args.appointmentId,
      args.calBookingUid,
      args.stripePaymentIntentId,
      args.baseAmountCents,
      tipAmountCents,
      totalAmountCents,
    ]
  );
  return paymentRowToSummary(rows[0] as AppointmentPaymentRow);
}

export function isOnlinePrepaidSettlement(
  payment: TerminalPaymentSummary | null | undefined
): boolean {
  return Boolean(
    payment &&
      payment.status === 'succeeded' &&
      payment.payment_kind === 'service_payment' &&
      !payment.reader_id &&
      payment.payment_intent_id
  );
}

export async function insertManualSettlement(args: {
  appointmentId: string;
  calBookingUid: string | null;
  kind: 'cash' | 'complimentary';
  baseAmountCents: number;
  note: string | null;
  settledByEmail: string;
  paymentGroupId?: string | null;
  tipAmountCents?: number;
}): Promise<{
  payment: TerminalPaymentSummary;
  clientNoShowFlag: boolean | null;
}> {
  const tipAmountCents =
    args.kind === 'cash' ? Math.max(0, args.tipAmountCents ?? 0) : 0;
  const totalAmountCents = args.baseAmountCents + tipAmountCents;
  const { rows } = await sql.query(
    `INSERT INTO appointment_payments (
       appointment_id,
       cal_booking_uid,
       payment_kind,
       currency,
       base_amount_cents,
       tip_amount_cents,
       total_amount_cents,
       status,
       note,
       settled_by_email,
       paid_at,
       payment_group_id
     )
     VALUES (
       $1, $2, $3, 'usd', $4, $5, $6, 'succeeded', $7, $8, NOW(), $9
     )
     RETURNING ${PAYMENT_SELECT}`,
    [
      args.appointmentId,
      args.calBookingUid,
      args.kind,
      args.baseAmountCents,
      tipAmountCents,
      totalAmountCents,
      args.note,
      args.settledByEmail,
      args.paymentGroupId ?? null,
    ]
  );
  const summary = paymentRowToSummary(rows[0] as AppointmentPaymentRow);
  if (args.kind !== 'cash') {
    return { payment: summary, clientNoShowFlag: null };
  }
  const showUp = await recordShowUpForAppointment(args.appointmentId).catch(
    (err) => {
      console.warn('[settlement] show-up credit failed', err);
      return null;
    }
  );
  return {
    payment: summary,
    clientNoShowFlag: showUp?.clientNoShowFlag ?? null,
  };
}

export async function insertManualSettlements(args: {
  kind: 'cash' | 'complimentary';
  note: string | null;
  settledByEmail: string;
  paymentGroupId: string | null;
  /** Applied once, on this appointment's cash row. */
  tipAmountCents?: number;
  tipAppointmentId?: string | null;
  items: {
    appointmentId: string;
    calBookingUid: string | null;
    baseAmountCents: number;
  }[];
}): Promise<{
  payments: TerminalPaymentSummary[];
  clientNoShowFlag: boolean | null;
}> {
  if (args.items.length === 0) {
    return { payments: [], clientNoShowFlag: null };
  }
  const ids = args.items.map((item) => item.appointmentId);
  const uids = args.items.map((item) => item.calBookingUid ?? '');
  const bases = args.items.map((item) => item.baseAmountCents);
  const tipAmountCents =
    args.kind === 'cash' ? Math.max(0, args.tipAmountCents ?? 0) : 0;
  const tipAppointmentId = args.tipAppointmentId ?? '';
  const { rows } = await sql.query(
    `INSERT INTO appointment_payments (
       appointment_id,
       cal_booking_uid,
       payment_kind,
       currency,
       base_amount_cents,
       tip_amount_cents,
       total_amount_cents,
       status,
       note,
       settled_by_email,
       paid_at,
       payment_group_id
     )
     SELECT
       x.appointment_id,
       NULLIF(x.cal_booking_uid, ''),
       $1,
       'usd',
       x.base_amount_cents,
       CASE WHEN x.appointment_id = $8 THEN $9 ELSE 0 END,
       x.base_amount_cents + CASE WHEN x.appointment_id = $8 THEN $9 ELSE 0 END,
       'succeeded',
       $2,
       $3,
       NOW(),
       $4::uuid
     FROM unnest($5::text[], $6::text[], $7::integer[]) AS x(
       appointment_id,
       cal_booking_uid,
       base_amount_cents
     )
     RETURNING ${PAYMENT_SELECT}`,
    [
      args.kind,
      args.note,
      args.settledByEmail,
      args.paymentGroupId,
      ids,
      uids,
      bases,
      tipAppointmentId,
      tipAmountCents,
    ]
  );
  const summaries = (rows as AppointmentPaymentRow[]).map(paymentRowToSummary);
  if (args.kind !== 'cash') {
    return { payments: summaries, clientNoShowFlag: null };
  }
  let clientNoShowFlag: boolean | null = null;
  const seen = new Set<string>();
  for (const item of args.items) {
    if (seen.has(item.appointmentId)) continue;
    seen.add(item.appointmentId);
    const showUp = await recordShowUpForAppointment(item.appointmentId).catch(
      (err) => {
        console.warn('[settlement] show-up credit failed', err);
        return null;
      }
    );
    const flag = showUp?.clientNoShowFlag;
    if (flag === false) clientNoShowFlag = false;
    else if (clientNoShowFlag == null && flag != null) clientNoShowFlag = flag;
  }
  return { payments: summaries, clientNoShowFlag };
}

const CASH_TIP_MAX_CENTS = 1_000_000;

export function parseCashTipCents(
  value: unknown
): { ok: true; cents: number } | { ok: false; message: string } {
  if (value == null || value === '') return { ok: true, cents: 0 };
  const cents = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > CASH_TIP_MAX_CENTS) {
    return {
      ok: false,
      message: 'Enter a tip between $0 and $10,000.',
    };
  }
  return { ok: true, cents };
}

/** Change the tip on an existing cash payment. Service amount stays put. */
export async function updateCashTip(
  appointmentId: string,
  tipAmountCents: number
): Promise<TerminalPaymentSummary | null> {
  const { rows } = await sql.query(
    `UPDATE appointment_payments
     SET
       tip_amount_cents = $2,
       total_amount_cents = base_amount_cents + $2,
       updated_at = NOW()
     WHERE appointment_id = $1
       AND status = 'succeeded'
       AND payment_kind = 'cash'
     RETURNING ${PAYMENT_SELECT}`,
    [appointmentId, tipAmountCents]
  );
  const row = rows[0] as AppointmentPaymentRow | undefined;
  return row ? paymentRowToSummary(row) : null;
}

const CASH_TIP_MAX_CENTS = 1_000_000;

export function parseCashTipCents(
  value: unknown
): { ok: true; cents: number } | { ok: false; message: string } {
  if (value == null || value === '') return { ok: true, cents: 0 };
  const cents = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > CASH_TIP_MAX_CENTS) {
    return {
      ok: false,
      message: 'Enter a tip between $0 and $10,000.',
    };
  }
  return { ok: true, cents };
}

/** Change the tip on an existing cash payment. Service amount stays put. */
export async function updateCashTip(
  appointmentId: string,
  tipAmountCents: number
): Promise<TerminalPaymentSummary | null> {
  const { rows } = await sql.query(
    `UPDATE appointment_payments
     SET
       tip_amount_cents = $2,
       total_amount_cents = base_amount_cents + $2,
       updated_at = NOW()
     WHERE appointment_id = $1
       AND status = 'succeeded'
       AND payment_kind = 'cash'
     RETURNING ${PAYMENT_SELECT}`,
    [appointmentId, tipAmountCents]
  );
  const row = rows[0] as AppointmentPaymentRow | undefined;
  return row ? paymentRowToSummary(row) : null;
}

export async function undoManualSettlement(
  appointmentId: string
): Promise<TerminalPaymentSummary | null> {
  const { rows } = await sql.query(
    `UPDATE appointment_payments
     SET
       status = 'canceled',
       updated_at = NOW()
     WHERE appointment_id = $1
       AND status = 'succeeded'
       AND payment_kind IN ('cash', 'complimentary')
     RETURNING ${PAYMENT_SELECT}`,
    [appointmentId]
  );
  const row = rows[0] as AppointmentPaymentRow | undefined;
  return row ? paymentRowToSummary(row) : null;
}
