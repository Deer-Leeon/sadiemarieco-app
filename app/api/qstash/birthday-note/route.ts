/**
 * POST /api/qstash/birthday-note
 *
 * One-night notes for McKenna. QStash calls this at five Denver instants.
 * The body is only a slot id. The sentences live here. A webhook claim
 * stops a retry from sending the same note twice. Outside the 10 minutes
 * after a slot, this answers 200 and does nothing.
 */

import { Receiver } from '@upstash/qstash';
import { sql } from '@vercel/postgres';
import { NextRequest, NextResponse } from 'next/server';

import { sendBirthdayNote } from '@/lib/admin-booking-push';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const revalidate = 0;

const EARLY_GRACE_MS = 15 * 1000;
const LATE_WINDOW_MS = 10 * 60 * 1000;
const WAY_EARLY_MS = 2 * 60 * 1000;

const SLOTS = {
  '2357': {
    message: 'Waaaaiiittt',
    atMs: Date.parse('2026-12-13T06:57:00.000Z'),
  },
  '2358': {
    message: 'Waaaaiiittt for iitttt',
    atMs: Date.parse('2026-12-13T06:58:00.000Z'),
  },
  '2359': {
    message: 'AAhhhhh only one more minute!!!',
    atMs: Date.parse('2026-12-13T06:59:00.000Z'),
  },
  '0000': {
    message: 'HAPPY BIRTHDAY MCKENNAAAA!!!\n🥳🥳🎉🎊',
    atMs: Date.parse('2026-12-13T07:00:00.000Z'),
  },
  '0003': {
    message: 'open me',
    atMs: Date.parse('2026-12-13T07:03:00.000Z'),
  },
} as const;

type SlotId = keyof typeof SLOTS;

function isSlotId(value: string): value is SlotId {
  return Object.prototype.hasOwnProperty.call(SLOTS, value);
}

async function claim(key: string): Promise<boolean> {
  const { rows } = await sql`
    INSERT INTO webhook_events (booking_uid)
    VALUES (${key})
    ON CONFLICT (booking_uid) DO NOTHING
    RETURNING booking_uid
  `;
  return rows.length > 0;
}

async function release(key: string): Promise<void> {
  await sql`DELETE FROM webhook_events WHERE booking_uid = ${key}`;
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const rawBody = await req.text();

  const currentSigningKey = process.env.QSTASH_CURRENT_SIGNING_KEY?.trim();
  const nextSigningKey = process.env.QSTASH_NEXT_SIGNING_KEY?.trim();
  if (!currentSigningKey) {
    console.error(
      '[api/qstash/birthday-note] QSTASH_CURRENT_SIGNING_KEY missing — refusing'
    );
    return NextResponse.json(
      { error: 'signing_key_not_configured' },
      { status: 500 }
    );
  }

  const signature = req.headers.get('upstash-signature');
  if (!signature) {
    return NextResponse.json({ error: 'missing_signature' }, { status: 401 });
  }

  const receiver = new Receiver({
    currentSigningKey,
    nextSigningKey: nextSigningKey || currentSigningKey,
  });
  const valid = await receiver.verify({
    signature,
    body: rawBody,
  });
  if (!valid) {
    return NextResponse.json({ error: 'invalid_signature' }, { status: 401 });
  }

  let body: { slot?: string } = {};
  try {
    body = rawBody ? (JSON.parse(rawBody) as { slot?: string }) : {};
  } catch {
    return NextResponse.json({ ok: true, skipped: 'bad_json' }, { status: 200 });
  }

  const slotId = String(body.slot || '').trim();
  if (!isSlotId(slotId)) {
    return NextResponse.json(
      { ok: true, skipped: 'unknown_slot' },
      { status: 200 }
    );
  }

  const slot = SLOTS[slotId];
  const now = Date.now();
  if (now < slot.atMs - WAY_EARLY_MS) {
    return NextResponse.json({ ok: true, skipped: 'too_early' }, { status: 200 });
  }
  if (now < slot.atMs - EARLY_GRACE_MS) {
    return NextResponse.json({ ok: false, retry: 'early' }, { status: 503 });
  }
  if (now > slot.atMs + LATE_WINDOW_MS) {
    return NextResponse.json({ ok: true, skipped: 'late' }, { status: 200 });
  }

  const claimKey = `birthday:2026-12-13:${slotId}`;
  const claimed = await claim(claimKey);
  if (!claimed) {
    return NextResponse.json(
      { ok: true, skipped: 'already_sent' },
      { status: 200 }
    );
  }

  const requestHost =
    req.headers.get('x-forwarded-host') || req.headers.get('host');
  const result = await sendBirthdayNote({
    message: slot.message,
    threadId: `birthday-2026-${slotId}`,
    requestHost,
  });

  if (result.sent > 0) {
    return NextResponse.json(
      { ok: true, sent: result.sent, slot: slotId },
      { status: 200 }
    );
  }

  if (result.retry || result.skipped === 'non_production') {
    await release(claimKey);
  }
  if (result.retry) {
    return NextResponse.json(
      { ok: false, retry: result.skipped || 'retry' },
      { status: 503 }
    );
  }
  return NextResponse.json(
    { ok: true, skipped: result.skipped || 'not_sent', slot: slotId },
    { status: 200 }
  );
}
