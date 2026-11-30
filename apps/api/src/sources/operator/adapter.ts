import type { PrismaClient } from '@prisma/client';
import type { OperatorEntry } from '@smb/shared';
import { getDb as defaultGetDb } from '../../db/client.js';
import type { ChessDataSource, RawItem } from '../types.js';

export const OPERATOR_SOURCE_ID = 'D7';
export const OPERATOR_ADAPTER_VERSION = 'operator-entries/1.0.0';

export interface OperatorEntryRow {
  id: string;
  stream: string;
  title: string;
  summary: string;
  version: string | null;
  url: string;
  released_at: Date;
  attested_by: string;
  attested_at: Date;
}

export function mapEntry(row: OperatorEntryRow): RawItem<OperatorEntry> {
  const releasedAt = row.released_at.toISOString();
  return {
    url: row.url,
    eventTime: releasedAt,
    // Everything an administrator typed, and who attested it, is kept as the evidence.
    raw: { ...row, released_at: releasedAt, attested_at: row.attested_at.toISOString() },
    data: {
      sourceId: OPERATOR_SOURCE_ID,
      externalId: row.id,
      stream: row.stream,
      title: row.title,
      summary: row.summary,
      ...(row.version ? { version: row.version } : {}),
      url: row.url,
      releasedAt,
    },
  };
}

/**
 * D7: updates an administrator entered and attested in SMB (module 1.22). Like D1, SMB never fetches this from
 * anywhere: the entry is the official record, and `reliability: official` means exactly that.
 */
export function operatorEntriesAdapter(
  getDb: () => Promise<PrismaClient> | PrismaClient = defaultGetDb,
): ChessDataSource {
  return {
    id: OPERATOR_SOURCE_ID,
    adapterVersion: OPERATOR_ADAPTER_VERSION,

    async fetchEntries(query) {
      const db = await getDb();
      const rows = query.externalId
        ? await db.operator_entries.findMany({ where: { id: query.externalId } })
        : await db.operator_entries.findMany({
            where: query.stream ? { stream: query.stream } : {},
            orderBy: { released_at: 'desc' },
            take: query.limit ?? 10,
          });
      return rows.map(mapEntry);
    },
  };
}
