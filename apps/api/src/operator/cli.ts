/* eslint-disable no-console -- command-line tool */
import { parseArgs } from 'node:util';
import { getDb } from '../db/client.js';
import { OperatorEntryBody } from '../http/routes/operator-entries.js';

/**
 * Official updates for source D7 (module 1.22).
 *   npm run entries:add -- --title "..." --summary "..." --url https://... [--version v2.1] [--stream xlchess_updates] [--released <ISO>] [--by <name>]
 *   npm run entries:list [-- --stream xlchess_updates]
 * Needs DATABASE_URL. Entries cannot be edited: add a new one to correct a mistake.
 */
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    stream: { type: 'string', default: 'xlchess_updates' },
    title: { type: 'string' },
    summary: { type: 'string' },
    url: { type: 'string' },
    version: { type: 'string' },
    released: { type: 'string' },
    by: { type: 'string', default: 'cli' },
  },
});
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set');
  process.exit(2);
}
const db = await getDb();
try {
  if (positionals[0] === 'add') {
    const parsed = OperatorEntryBody.safeParse({
      stream: values.stream,
      title: values.title,
      summary: values.summary,
      url: values.url,
      version: values.version,
      releasedAt: values.released ?? new Date().toISOString(),
    });
    if (!parsed.success) {
      console.error(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n'));
      process.exitCode = 2;
    } else {
      const b = parsed.data;
      const row = await db.operator_entries.create({
        data: {
          stream: b.stream,
          title: b.title,
          summary: b.summary,
          version: b.version,
          url: b.url,
          released_at: new Date(b.releasedAt),
          attested_by: values.by ?? 'cli',
        },
      });
      console.log(`Added entry ${row.id} to ${row.stream}`);
    }
  } else {
    const rows = await db.operator_entries.findMany({
      where: values.stream ? { stream: values.stream } : {},
      orderBy: { released_at: 'desc' },
      take: 50,
    });
    for (const r of rows) {
      console.log(`${r.id}  ${r.released_at.toISOString().slice(0, 10)}  ${r.stream}  ${r.title}`);
    }
    if (rows.length === 0) console.log('No entries.');
  }
} finally {
  await db.$disconnect();
}
