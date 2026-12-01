import type { SourcesRegistry } from '@smb/shared';
import { SourceGateway } from './gateway.js';
import { lichessAdapter } from './lichess/adapter.js';
import { officialRecordAdapter } from './official/adapter.js';
import { lichessPuzzlesAdapter } from './lichess/puzzles.js';
import { operatorEntriesAdapter } from './operator/adapter.js';
import { PrismaSourceRecordStore, type SourceRecordStore } from './store.js';
import type { ChessDataSource } from './types.js';

export * from './errors.js';
export * from './gateway.js';
export * from './store.js';
export * from './types.js';
export { lichessAdapter } from './lichess/adapter.js';
export { officialRecordAdapter } from './official/adapter.js';
export { lichessPuzzlesAdapter } from './lichess/puzzles.js';
export { operatorEntriesAdapter } from './operator/adapter.js';

/** Every adapter that exists in code. Registering one here is not enough: config/sources.json must also approve it. */
export const ADAPTERS: ChessDataSource[] = [
  officialRecordAdapter(),
  lichessAdapter,
  lichessPuzzlesAdapter,
  operatorEntriesAdapter(),
];

export const USER_AGENT = 'XLChess-SMB/0.1 (chess news research bot)';

export function createSourceGateway(
  registry: SourcesRegistry,
  store: SourceRecordStore,
  extra: Partial<ConstructorParameters<typeof SourceGateway>[0]> = {},
): SourceGateway {
  // D1 and D7 read SMB's own tables. When the store is database-backed they use its database, not the
  // process-wide client (which needs DATABASE_URL in the environment), so one gateway never mixes databases.
  const adapters =
    store instanceof PrismaSourceRecordStore
      ? [
          officialRecordAdapter(() => store.db),
          lichessAdapter,
          lichessPuzzlesAdapter,
          operatorEntriesAdapter(() => store.db),
        ]
      : ADAPTERS;
  return new SourceGateway({
    registry,
    adapters,
    store,
    userAgent: USER_AGENT,
    ...extra,
  });
}
