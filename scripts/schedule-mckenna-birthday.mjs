/**
 * Queue the birthday notes on production QStash.
 * Run only after POST /api/qstash/birthday-note is live on www.
 *
 *   node --env-file=.env.local scripts/schedule-mckenna-birthday.mjs
 *
 * Does not send a banner. A second run is ignored for 90 days
 * (QStash deduplication id per slot).
 */
import { Client } from '@upstash/qstash';

const URL = 'https://www.sadiemarie.co/api/qstash/birthday-note';
const QSTASH_URL = (
  process.env.QSTASH_URL?.trim() || 'https://qstash-us-east-1.upstash.io'
).replace(/\/$/, '');
const QSTASH_TOKEN = process.env.QSTASH_TOKEN?.trim();

const NOTES = [
  { slot: '2357', at: '2026-12-13T06:57:00.000Z', label: '11:57pm Dec 12 Denver' },
  { slot: '2358', at: '2026-12-13T06:58:00.000Z', label: '11:58pm Dec 12 Denver' },
  { slot: '2359', at: '2026-12-13T06:59:00.000Z', label: '11:59pm Dec 12 Denver' },
  { slot: '0000', at: '2026-12-13T07:00:00.000Z', label: '12:00am Dec 13 Denver' },
  { slot: '0003', at: '2026-12-13T07:03:00.000Z', label: '12:03am Dec 13 Denver' },
];

if (!QSTASH_TOKEN) {
  console.error('QSTASH_TOKEN is required (use --env-file=.env.local)');
  process.exit(1);
}

const probe = await fetch(URL, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: '{}',
});
console.log(`probe ${URL} → ${probe.status}`);
if (probe.status === 404) {
  console.error('The birthday route is not live yet. Deploy it, then run this again.');
  process.exit(1);
}
if (probe.status !== 401) {
  console.error(`Expected 401 from an unsigned call, got ${probe.status}. Not scheduling.`);
  process.exit(1);
}

const client = new Client({ token: QSTASH_TOKEN, baseUrl: QSTASH_URL });
const nowSec = Math.floor(Date.now() / 1000);

for (const note of NOTES) {
  const notBefore = Math.floor(Date.parse(note.at) / 1000);
  if (!Number.isFinite(notBefore) || notBefore <= nowSec) {
    console.error(`Refusing ${note.slot}: ${note.label} is not in the future.`);
    process.exit(1);
  }
  const res = await client.publishJSON({
    url: URL,
    body: { slot: note.slot },
    notBefore,
    deduplicationId: `birthday-mckenna-2026-${note.slot}`,
    retries: 4,
    retryDelay: '20000 + retried * 20000',
  });
  const messageId = res && typeof res.messageId === 'string' ? res.messageId : 'queued';
  console.log(`${note.slot} ${note.label} notBefore=${notBefore} messageId=${messageId}`);
}
