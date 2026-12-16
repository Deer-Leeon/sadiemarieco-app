/**
 * POST /api/admin/appointments/[id]/settlement/tip
 *
 * Change the tip on a cash payment that is already saved.
 */

import { NextResponse } from 'next/server';

import { requireAdminUser } from '@/app/admin/auth';
import {
  parseCashTipCents,
  updateCashTip,
} from '@/lib/appointment-settlement';
import { isValidAppointmentId } from '@/lib/stripe-terminal';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const revalidate = 0;

interface Context {
  params: Promise<{ id: string }>;
}

export async function POST(
  req: Request,
  { params }: Context
): Promise<NextResponse> {
  const access = await requireAdminUser();
  if (!access.ok) {
    return NextResponse.json(
      { error: access.reason },
      { status: access.reason === 'unauthenticated' ? 401 : 403 }
    );
  }

  const { id } = await params;
  if (!isValidAppointmentId(id)) {
    return NextResponse.json({ error: 'invalid_id' }, { status: 400 });
  }

  let body: { tip_amount_cents?: unknown } = {};
  try {
    body = (await req.json()) as { tip_amount_cents?: unknown };
  } catch {
    body = {};
  }

  const parsed = parseCashTipCents(body.tip_amount_cents);
  if (!parsed.ok) {
    return NextResponse.json(
      { error: 'invalid_tip', message: parsed.message },
      { status: 400 }
    );
  }

  const payment = await updateCashTip(id, parsed.cents);
  if (!payment) {
    return NextResponse.json(
      {
        error: 'not_cash',
        message: 'Only a saved cash payment can have its tip changed.',
      },
      { status: 409 }
    );
  }

  return NextResponse.json({ payment });
}
