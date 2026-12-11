import 'server-only';

import { sql } from '@vercel/postgres';

import { ensureAppointmentAttachedSchema } from '@/lib/appointment-attached';
import type { BookableService } from '@/lib/book-public';
import { endIsoFromDuration } from '@/lib/chair-duration';
import { ensureChairDurationSchema } from '@/lib/visit-duration';

/**
 * After the primary Cal hold exists: one chair block for every selected service.
 * The parent keeps only its own price. Each extra keeps its own price.
 * Online checkout charges the sum of those rows.
 */
export async function applyPublicBookingExtras(args: {
  calUid: string;
  durationMins: number;
  priceCents: number;
  extras: BookableService[];
}): Promise<void> {
  if (args.extras.length === 0) return;
  await ensureChairDurationSchema();
  await ensureAppointmentAttachedSchema();

  const { rows } = await sql<{
    id: string;
    booking_time: Date | string | null;
    client_id: string | null;
    client_first_name: string | null;
    client_last_name: string | null;
    client_email: string | null;
    client_phone: string | null;
    sms_opt_in: boolean | null;
    stripe_customer_id: string | null;
  }>`
    SELECT
      id::text AS id,
      booking_time,
      client_id::text AS client_id,
      client_first_name,
      client_last_name,
      client_email,
      client_phone,
      sms_opt_in,
      stripe_customer_id
    FROM appointments
    WHERE cal_event_id = ${args.calUid}
      AND attached_to_appointment_id IS NULL
    LIMIT 1
  `;
  const parent = rows[0];
  if (!parent?.booking_time) {
    throw new Error('primary visit was not saved');
  }
  const startIso =
    parent.booking_time instanceof Date
      ? parent.booking_time.toISOString()
      : new Date(parent.booking_time).toISOString();
  const endIso = endIsoFromDuration(startIso, args.durationMins);
  if (!endIso) throw new Error('could not compute the combined end time');

  const extrasCents = args.extras.reduce(
    (sum, extra) => sum + (Number.isFinite(extra.priceCents) ? extra.priceCents : 0),
    0
  );
  const parentOwnCents = Math.max(0, args.priceCents - extrasCents);

  await sql`
    UPDATE appointments
    SET chair_duration_mins = ${args.durationMins},
        end_time = ${endIso},
        quoted_service_price_cents = ${parentOwnCents}
    WHERE id::text = ${parent.id}
  `;

  for (const extra of args.extras) {
    await sql`
      INSERT INTO appointments (
        client_id,
        service_name,
        booking_time,
        end_time,
        cal_event_id,
        cal_event_type_id,
        quoted_service_price_cents,
        client_first_name,
        client_last_name,
        client_email,
        client_phone,
        status,
        sms_opt_in,
        stripe_customer_id,
        attached_to_appointment_id
      )
      VALUES (
        ${parent.client_id}::uuid,
        ${extra.title},
        ${startIso},
        ${endIso},
        NULL,
        ${extra.calEventId},
        ${extra.priceCents},
        ${parent.client_first_name},
        ${parent.client_last_name},
        ${parent.client_email},
        ${parent.client_phone},
        'pending',
        ${parent.sms_opt_in},
        ${parent.stripe_customer_id},
        ${parent.id}::uuid
      )
    `;
  }
}

export async function visitQuotedCentsByCalUid(
  calUid: string
): Promise<number | null> {
  const uid = calUid.trim();
  if (!uid) return null;
  const { rows } = await sql<{ cents: number | string | null }>`
    SELECT COALESCE(SUM(child.quoted_service_price_cents), 0) AS cents
    FROM appointments parent
    JOIN appointments child
      ON child.id = parent.id
      OR child.attached_to_appointment_id = parent.id
    WHERE parent.cal_event_id = ${uid}
      AND parent.attached_to_appointment_id IS NULL
    GROUP BY parent.id
  `;
  if (rows.length === 0) return null;
  const cents = Number(rows[0]?.cents);
  return Number.isFinite(cents) ? Math.round(cents) : null;
}

/**
 * A paid or confirmed parent keeps its add-ons. They are not their own
 * Cal hold, so leaving them pending lets the abandoned-hold sweep cancel them.
 */
export async function confirmAttachedExtras(parentId: string): Promise<void> {
  const id = parentId.trim();
  if (!id) return;
  await ensureAppointmentAttachedSchema();
  await sql`
    UPDATE appointments
    SET status = 'confirmed'
    WHERE attached_to_appointment_id::text = ${id}
      AND LOWER(COALESCE(status, '')) = 'pending'
  `;
}
