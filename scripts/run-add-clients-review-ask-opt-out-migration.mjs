// Usage:
//   node --env-file=.env.local scripts/run-add-clients-review-ask-opt-out-migration.mjs
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from '@vercel/postgres';

const file = join(
  dirname(fileURLToPath(import.meta.url)),
  'add_clients_review_ask_opt_out.sql'
);
const statements = readFileSync(file, 'utf8')
  .split(';')
  .map((part) => part.replace(/--[^\n]*/g, '').trim())
  .filter(Boolean);

for (const statement of statements) {
  await sql.query(statement);
}

console.log('✓ clients review_ask_opted_out migration applied.');
