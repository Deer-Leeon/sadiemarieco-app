// Usage:
//   node --env-file=.env.local scripts/run-add-clients-no-show-showup-streak-migration.mjs
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from '@vercel/postgres';

const file = join(
  dirname(fileURLToPath(import.meta.url)),
  'add_clients_no_show_showup_streak.sql'
);
const statements = readFileSync(file, 'utf8')
  .split(';')
  .map((part) => part.replace(/--[^\n]*/g, '').trim())
  .filter(Boolean);

for (const statement of statements) {
  await sql.query(statement);
}

console.log('✓ clients no-show show-up streak migration applied.');
