/**
 * POST /api/twilio/inbound
 *
 * Twilio "A message comes in" webhook. The only reply that changes
 * anything is REVIEWED, which stops future Google review asks.
 */

import { NextRequest, NextResponse } from 'next/server';
import { sql } from '@vercel/postgres';
import twilio from 'twilio';

import { sqlPhoneVariants } from '@/lib/client-identity';
import { isReviewedReply } from '@/lib/review-reply.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const revalidate = 0;

const REVIEWED_REPLY = 'Thanks — I won’t ask for a Google review again.';

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function twiml(message?: string): NextResponse {
  const inner = message ? `<Message>${xmlEscape(message)}</Message>` : '';
  return new NextResponse(
    `<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`,
    {
      status: 200,
      headers: { 'Content-Type': 'text/xml; charset=utf-8' },
    }
  );
}

function signedUrl(req: NextRequest): string {
  const url = new URL(req.url);
  const proto = req.headers.get('x-forwarded-proto') ?? url.protocol.replace(':', '');
  const host =
    req.headers.get('x-forwarded-host') ?? req.headers.get('host') ?? url.host;
  return `${proto}://${host}${url.pathname}${url.search}`;
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const authToken = process.env.TWILIO_AUTH_TOKEN?.trim();
  if (!authToken) {
    console.error('[twilio/inbound] TWILIO_AUTH_TOKEN missing');
    return new NextResponse('Twilio is not configured', { status: 500 });
  }

  const form = await req.formData();
  const params: Record<string, string> = {};
  for (const [key, value] of form.entries()) {
    if (typeof value === 'string') params[key] = value;
  }

  const signature = req.headers.get('x-twilio-signature') ?? '';
  const valid = twilio.validateRequest(authToken, signature, signedUrl(req), params);
  if (!valid) {
    return new NextResponse('Invalid signature', { status: 403 });
  }

  if (!isReviewedReply(params.Body)) {
    return twiml();
  }

  const from = params.From || '';
  const [primary, secondary] = sqlPhoneVariants(from);
  if (!primary) {
    return twiml();
  }

  try {
    const { rows } = await sql`
      UPDATE clients
      SET
        review_ask_opted_out = TRUE,
        review_ask_opted_out_at = COALESCE(review_ask_opted_out_at, NOW()),
        review_request_pending = FALSE
      WHERE phone = ${primary} OR phone = ${secondary}
      RETURNING id
    `;
    if (!rows.length) {
      console.log('[twilio/inbound] REVIEWED from an unmatched number');
      return twiml();
    }
    console.log('[twilio/inbound] review asks stopped', { clients: rows.length });
    return twiml(REVIEWED_REPLY);
  } catch (err) {
    console.error('[twilio/inbound] opt-out update failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return new NextResponse('Could not save the reply', { status: 500 });
  }
}
