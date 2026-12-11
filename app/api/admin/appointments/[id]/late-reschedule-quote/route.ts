/**
 * GET /api/admin/appointments/[id]/late-reschedule-quote
 *
 * Read-only. Optional `ids` lists every service in a same-day move;
 * the fee is one amount on their combined price.
 */
import { NextRequest, NextResponse } from 'next/server';

import { requireAdminUser } from '@/app/admin/auth';
import {
  loadLateFeeRows,
  quoteLateReschedule,
} from '@/lib/late-reschedule-fee';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const runtime = 'nodejs';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const access = await requireAdminUser();
  if (!access.ok) {
    return NextResponse.json(
      { error: access.reason },
      { status: access.reason === 'unauthenticated' ? 401 : 403 }
    );
  }

  const { id } = await params;
  const extra = req.nextUrl.searchParams.get('ids') || '';
  const ids = [
    ...new Set(
      [id, ...extra.split(',')]
        .map((part) => part.trim())
        .filter((part) => UUID_RE.test(part))
    ),
  ];
  if (!ids.length) {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }

  const rows = await loadLateFeeRows(ids);
  if (!rows.length) {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }
  const quote = await quoteLateReschedule(rows);
  return NextResponse.json(quote);
}
