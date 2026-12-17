/**
 * CRM aggregate stats for a client — single source of truth shared by
 * the directory (`app/admin/clients/page.tsx`) and the profile modal
 * (`/api/admin/clients/[id]/appointments`).
 *
 * Mirrors the LEFT JOIN LATERAL logic on `appointments` + `site_services`.
 * Lifetime no-show count + attention flag live on `clients` (never
 * derived solely from appointment rows, so dismissing the flag / changing
 * status later cannot erase history).
 */
import { sql } from '@vercel/postgres';

import { sqlPhoneVariants } from '@/lib/client-identity';

import type { ClientCrmStats } from '@/app/admin/types';
import { EMPTY_CLIENT_CRM_STATS } from '@/app/admin/types';

/** Statuses excluded from total_bookings (matches directory SQL). */
export const CRM_NON_BOOKING_STATUSES = new Set([
  'pending',
  'canceled_by_admin',
  'canceled_by_client',
  'canceled_by_client_late',
  'canceled_by_system',
  'cancelled',
]);

export function normalizeAppointmentStatus(status: string | null): string {
  return (status || '').toLowerCase().trim();
}

export function countsAsBooking(status: string | null): boolean {
  return !CRM_NON_BOOKING_STATUSES.has(normalizeAppointmentStatus(status));
}

export function countsForLifetimeValue(
  status: string | null,
  bookingTime: string | null,
  nowMs: number = Date.now()
): boolean {
  const s = normalizeAppointmentStatus(status);
  if (s !== 'confirmed' && s !== 'no-show') return false;
  if (!bookingTime) return false;
  const startMs = Date.parse(bookingTime);
  return Number.isFinite(startMs) && startMs < nowMs;
}

export function hasVaultedStripeCustomer(stripeCustomerId: string | null): boolean {
  return (
    typeof stripeCustomerId === 'string' && stripeCustomerId.trim().length > 0
  );
}

/**
 * Card is "on file" only after /checkout succeeded (SetupIntent + confirm).
 * `stripe_customer_id` is written at confirm; pending rows may still carry a
 * legacy id from an older create-setup-intent flow — exclude those statuses.
 */
export function appointmentHasVaultedCard(
  status: string | null,
  stripeCustomerId: string | null
): boolean {
  if (!hasVaultedStripeCustomer(stripeCustomerId)) return false;
  const s = normalizeAppointmentStatus(status);
  return s !== 'pending' && s !== 'canceled_by_system';
}

export function countsForRisk(status: string | null): boolean {
  const s = normalizeAppointmentStatus(status);
  return s === 'no-show' || s === 'canceled_by_client_late';
}

/** Client-side fallback when SQL stats are unavailable. */
export function computeCrmStatsFromAppointments(
  appointments: Array<{
    status: string | null;
    booking_time: string | null;
    service_price: number | null;
    tip_amount_cents?: number | null;
    stripe_customer_id: string | null;
    created_at?: string | null;
  }>,
  opts?: {
    no_show_count?: number;
    no_show_flag?: boolean;
    no_show_admin_count?: number;
    no_show_auto_cancel_count?: number;
    no_show_auto_reschedule_count?: number;
    late_change_count?: number;
    late_change_cancel_count?: number;
    late_change_reschedule_count?: number;
    no_show_waive_next?: boolean;
    late_change_waive_next?: boolean;
  }
): ClientCrmStats {
  const now = Date.now();
  let total_bookings = 0;
  let lifetime_value = 0;
  let has_vaulted_card = false;
  let risk_flag = false;
  let derivedNoShows = 0;
  let lastBookedMs = Number.NEGATIVE_INFINITY;

  for (const a of appointments) {
    if (a.created_at) {
      const ms = Date.parse(a.created_at);
      if (Number.isFinite(ms) && ms > lastBookedMs) lastBookedMs = ms;
    }

    if (normalizeAppointmentStatus(a.status) === 'no-show') {
      derivedNoShows += 1;
    }

    if (countsForRisk(a.status)) {
      risk_flag = true;
    }

    if (appointmentHasVaultedCard(a.status, a.stripe_customer_id)) {
      has_vaulted_card = true;
    }

    if (!countsAsBooking(a.status)) {
      continue;
    }

    total_bookings += 1;

    if (countsForLifetimeValue(a.status, a.booking_time, now)) {
      if (a.service_price != null && Number.isFinite(a.service_price)) {
        lifetime_value += a.service_price;
      }
      const tipCents = Number(a.tip_amount_cents);
      if (Number.isFinite(tipCents) && tipCents > 0) {
        lifetime_value += tipCents / 100;
      }
    }
  }

  return {
    total_bookings,
    lifetime_value,
    has_vaulted_card,
    risk_flag,
    no_show_count:
      opts?.no_show_count != null ? opts.no_show_count : derivedNoShows,
    no_show_admin_count: opts?.no_show_admin_count ?? 0,
    no_show_auto_cancel_count: opts?.no_show_auto_cancel_count ?? 0,
    no_show_auto_reschedule_count: opts?.no_show_auto_reschedule_count ?? 0,
    late_change_count: opts?.late_change_count ?? 0,
    late_change_cancel_count: opts?.late_change_cancel_count ?? 0,
    late_change_reschedule_count: opts?.late_change_reschedule_count ?? 0,
    no_show_flag: Boolean(opts?.no_show_flag),
    no_show_waive_next: opts?.no_show_waive_next ?? true,
    late_change_waive_next: opts?.late_change_waive_next ?? true,
    last_booked_at:
      Number.isFinite(lastBookedMs) && lastBookedMs > Number.NEGATIVE_INFINITY
        ? new Date(lastBookedMs).toISOString()
        : null,
  };
}

interface CrmStatsRow {
  total_bookings: number | string | null;
  lifetime_value: number | string | null;
  has_vaulted_card: boolean | null;
  risk_flag: boolean | null;
  last_booked_at: Date | string | null;
}

interface ClientNoShowRow {
  no_show_count: number | string | null;
  no_show_flag: boolean | null;
  no_show_admin_count: number | string | null;
  no_show_auto_cancel_count: number | string | null;
  no_show_auto_reschedule_count: number | string | null;
  late_change_count: number | string | null;
  late_change_cancel_count: number | string | null;
  late_change_reschedule_count: number | string | null;
  no_show_waive_next: boolean | null;
  late_change_waive_next: boolean | null;
}

function changeCountersFromRow(
  flagRow: ClientNoShowRow | undefined
): Pick<
  ClientCrmStats,
  | 'no_show_count'
  | 'no_show_flag'
  | 'no_show_admin_count'
  | 'no_show_auto_cancel_count'
  | 'no_show_auto_reschedule_count'
  | 'late_change_count'
  | 'late_change_cancel_count'
  | 'late_change_reschedule_count'
  | 'no_show_waive_next'
  | 'late_change_waive_next'
> {
  return {
    no_show_count: toNumber(flagRow?.no_show_count ?? null),
    no_show_flag: Boolean(flagRow?.no_show_flag),
    no_show_admin_count: toNumber(flagRow?.no_show_admin_count ?? null),
    no_show_auto_cancel_count: toNumber(
      flagRow?.no_show_auto_cancel_count ?? null
    ),
    no_show_auto_reschedule_count: toNumber(
      flagRow?.no_show_auto_reschedule_count ?? null
    ),
    late_change_count: toNumber(flagRow?.late_change_count ?? null),
    late_change_cancel_count: toNumber(
      flagRow?.late_change_cancel_count ?? null
    ),
    late_change_reschedule_count: toNumber(
      flagRow?.late_change_reschedule_count ?? null
    ),
    // Default TRUE when column missing (matches DB default / new clients).
    no_show_waive_next:
      flagRow?.no_show_waive_next === null ||
      flagRow?.no_show_waive_next === undefined
        ? true
        : Boolean(flagRow.no_show_waive_next),
    late_change_waive_next:
      flagRow?.late_change_waive_next === null ||
      flagRow?.late_change_waive_next === undefined
        ? true
        : Boolean(flagRow.late_change_waive_next),
  };
}

function toNumber(value: number | string | null): number {
  if (value === null) return 0;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Aggregate CRM stats for one client (same SQL as the directory page).
 */
export async function fetchClientCrmStats(
  clientId: string,
  client: { email: string | null; phone: string | null }
): Promise<ClientCrmStats> {
  const [phoneV0, phoneV1] = client.phone
    ? sqlPhoneVariants(client.phone)
    : ['', ''];

  const [{ rows }, { rows: flagRows }] = await Promise.all([
    sql<CrmStatsRow>`
      SELECT
        MAX(a.created_at) AS last_booked_at,
        COUNT(*) FILTER (
          WHERE COALESCE(LOWER(TRIM(a.status)), '') NOT IN (
            'pending',
            'canceled_by_admin',
            'canceled_by_client',
            'canceled_by_client_late',
            'canceled_by_system'
          )
        )::int AS total_bookings,
        COALESCE(
          SUM(
            CASE
              WHEN a.booking_time IS NOT NULL
                AND a.booking_time < NOW()
                AND COALESCE(LOWER(TRIM(a.status)), '') IN (
                  'confirmed',
                  'no-show'
                )
              THEN COALESCE(s.price::numeric, 0) + COALESCE(pay_tip.tip_dollars, 0)
              ELSE 0
            END
          ),
          0
        )::float AS lifetime_value,
        BOOL_OR(
          a.stripe_customer_id IS NOT NULL
          AND TRIM(a.stripe_customer_id) <> ''
          AND COALESCE(LOWER(TRIM(a.status)), '') NOT IN (
            'pending',
            'canceled_by_system'
          )
        ) AS has_vaulted_card,
        BOOL_OR(
          COALESCE(LOWER(TRIM(a.status)), '') IN (
            'no-show',
            'canceled_by_client_late'
          )
        ) AS risk_flag
      FROM appointments a
      LEFT JOIN LATERAL (
        SELECT s.price
        FROM site_services s
        WHERE s.is_active = TRUE
          AND (
            (
              a.cal_event_type_id IS NOT NULL
              AND s.cal_event_id = a.cal_event_type_id
            )
            OR (
              a.cal_event_type_id IS NULL
              AND s.title = split_part(a.service_name, ' between ', 1)
              AND (
                lower(trim(split_part(a.service_name, ' between ', 1))) NOT IN (
                  'classic', 'hybrid', 'volume'
                )
                OR (
                  a.booking_time IS NOT NULL
                  AND a.end_time IS NOT NULL
                  AND s.duration_mins IS NOT NULL
                  AND s.duration_mins = GREATEST(
                    1,
                    ROUND(
                      EXTRACT(EPOCH FROM (a.end_time - a.booking_time)) / 60.0
                    )
                  )::integer
                )
              )
            )
          )
        ORDER BY s.updated_at DESC NULLS LAST, s.id DESC
        LIMIT 1
      ) s ON TRUE
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(p.tip_amount_cents), 0)::numeric / 100.0 AS tip_dollars
        FROM appointment_payments p
        WHERE p.appointment_id = a.id::text
          AND p.status = 'succeeded'
      ) pay_tip ON TRUE
      WHERE
        a.client_id = ${clientId}::uuid
        OR (
          ${client.email}::text IS NOT NULL
          AND a.client_email IS NOT NULL
          AND LOWER(TRIM(a.client_email)) = LOWER(TRIM(${client.email}))
        )
        OR (
          ${client.phone}::text IS NOT NULL
          AND a.client_phone IS NOT NULL
          AND (
            regexp_replace(a.client_phone, '\D', '', 'g') = ${phoneV0}
            OR regexp_replace(a.client_phone, '\D', '', 'g') = ${phoneV1}
          )
        )
    `,
    sql<ClientNoShowRow>`
      SELECT
        no_show_count,
        no_show_flag,
        no_show_admin_count,
        no_show_auto_cancel_count,
        no_show_auto_reschedule_count,
        late_change_count,
        late_change_cancel_count,
        late_change_reschedule_count,
        no_show_waive_next,
        late_change_waive_next
      FROM clients
      WHERE id = ${clientId}::uuid
      LIMIT 1
    `,
  ]);

  const row = rows[0];
  const flagRow = flagRows[0];
  const counters = changeCountersFromRow(flagRow);
  if (!row) {
    return {
      ...EMPTY_CLIENT_CRM_STATS,
      ...counters,
    };
  }

  const lastBookedAt = row.last_booked_at;
  let last_booked_at: string | null = null;
  if (lastBookedAt) {
    const d =
      lastBookedAt instanceof Date ? lastBookedAt : new Date(lastBookedAt);
    if (!Number.isNaN(d.getTime())) last_booked_at = d.toISOString();
  }

  return {
    total_bookings: toNumber(row.total_bookings),
    lifetime_value: toNumber(row.lifetime_value),
    has_vaulted_card: Boolean(row.has_vaulted_card),
    risk_flag: Boolean(row.risk_flag),
    ...counters,
    last_booked_at,
  };
}
