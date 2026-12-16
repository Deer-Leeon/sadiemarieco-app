/**
 * POST /api/qstash/show-up-credit
 *
 * Counts an online-paid visit toward lifting a no-show flag once the visit
 * end time has passed and the appointment is still confirmed.
 *
 * Always 200 on logical skips so QStash does not retry.
 */

import { Receiver } from '@upstash/qstash';
import { NextRequest, NextResponse } from 'next/server';

import { creditOnlineShowUpIfVisitFinished } from '@/lib/client-no-show';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function POST(req: NextRequest): Promise<NextResponse> {
  const rawBody = await req.text();

  const currentSigningKey = process.env.QSTASH_CURRENT_SIGNING_KEY?.trim();
  const nextSigningKey = process.env.QSTASH_NEXT_SIGNING_KEY?.trim();
  if (!currentSigningKey) {
    console.error(
      '[api/qstash/show-up-credit] QSTASH_CURRENT_SIGNING_KEY missing — refusing'
    );
    return NextResponse.json(
      { error: 'signing_key_not_configured' },
      { status: 500 }
    );
  }

  const signature = req.headers.get('upstash-signature');
  if (!signature) {
    console.warn('[api/qstash/show-up-credit] missing upstash-signature header');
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

  let body: { bookingUid?: string; expectedBookingTime?: string | null } = {};
  try {
    body = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return NextResponse.json({ ok: true, skipped: 'bad_json' }, { status: 200 });
  }

  const bookingUid = String(body.bookingUid || '').trim();
  if (!bookingUid) {
    return NextResponse.json(
      { ok: true, skipped: 'missing_booking_uid' },
      { status: 200 }
    );
  }

  const result = await creditOnlineShowUpIfVisitFinished(
    bookingUid,
    body.expectedBookingTime
  );
  return NextResponse.json(result, { status: 200 });
}
