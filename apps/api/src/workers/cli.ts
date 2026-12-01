/* eslint-disable no-console -- command-line tool */
import { parseArgs } from 'node:util';
import { getDb } from '../db/client.js';
import { createPairingCode } from './pairing.js';

/**
 * Worker administration without a browser (the XLChess admin has no screen for this yet).
 *   npm run workers:pairing-code [-- --label "Manager PC"] [--by <name>]   prints a one-time code, valid 10 minutes
 *   npm run workers:list                                                   paired PCs, whether each was seen recently
 * Needs DATABASE_URL (the production database). The code is single use and is only ever shown here.
 */
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    label: { type: 'string' },
    by: { type: 'string', default: 'cli' },
  },
});
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set');
  process.exit(2);
}
const db = await getDb();
try {
  if (positionals[0] === 'pairing-code') {
    const r = await createPairingCode(db, { label: values.label, createdBy: `cli:${values.by}` });
    console.log(`Pairing code: ${r.code}`);
    console.log(`Valid until:  ${r.expiresAt} (10 minutes, single use)`);
  } else if (positionals[0] === 'list') {
    const rows = await db.workers.findMany({ orderBy: { paired_at: 'desc' } });
    for (const w of rows) {
      const seen = w.last_seen_at ? w.last_seen_at.toISOString() : 'never';
      const state = w.revoked_at ? 'REVOKED' : w.paused ? 'paused' : 'active';
      console.log(
        `${w.id}  ${state}  ${w.hostname}  v${w.worker_version}  last seen ${seen}${w.update_required ? '  UPDATE REQUIRED' : ''}`,
      );
    }
    if (rows.length === 0) console.log('No paired workers.');
  } else {
    console.error('Usage: workers:pairing-code [--label <text>] | workers:list');
    process.exitCode = 2;
  }
} finally {
  await db.$disconnect();
}
