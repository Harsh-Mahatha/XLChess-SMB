import type { Prisma, PrismaClient } from '@prisma/client';
import type { ChessEvent, PostTypeConfig, PostTypeSubject } from '@smb/shared';
import { championshipResolver } from '../championship/resolver.js';
import { SourceError } from '../sources/errors.js';
import type { SourceGateway } from '../sources/gateway.js';
import { ContextResolvers, type ContextResolver } from './context.js';

type Db = PrismaClient | Prisma.TransactionClient;
type Subject<K extends PostTypeSubject['kind']> = Extract<PostTypeSubject, { kind: K }>;
type Gateway = Pick<SourceGateway, 'fetch' | 'capabilitiesOf'>;

const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------

/** True when this post type already has an opportunity about the thing at `path` of its research subject. */
async function alreadyPosted(
  db: Db,
  postTypeId: string,
  path: string[],
  value: string,
): Promise<boolean> {
  const found = await db.post_opportunities.findFirst({
    where: { post_type_id: postTypeId, trigger_ref: { path, equals: value } },
    select: { id: true },
  });
  return found !== null;
}

const noSubject = (reason: string) => ({ kind: 'hold' as const, code: 'no_subject', reason });
const sourceDown = (err: SourceError) => ({
  kind: 'hold' as const,
  code: 'source_unavailable',
  reason: `${err.sourceId} could not be read (${err.code}); trying again at the next slot`,
});

// ---------------------------------------------------------------------------------------------
// Broadcast (upcoming tournaments)
// ---------------------------------------------------------------------------------------------

/** True when an upcoming broadcast has what an announcement needs and is the kind this post type covers. */
export function broadcastMatches(
  subject: Subject<'broadcast'>,
  event: ChessEvent,
  now: Date,
): boolean {
  if (event.status !== 'upcoming' || !event.startDate || !event.location) return false;
  const starts = Date.parse(event.startDate);
  if (!(starts > now.getTime()) || starts > now.getTime() + subject.leadDays * DAY_MS) return false;
  if ((event.tier ?? 0) < subject.minTier) return false;
  if (subject.nameIncludes.length === 0) return true;
  const name = event.name.toLowerCase();
  return subject.nameIncludes.some((n) => name.includes(n.toLowerCase()));
}

/**
 * A post type with no name filter ("other major tournaments") must not repeat what a named post type (Tata Steel,
 * Norway Chess, ...) already covers, so a broadcast any enabled named post type matches is left to that one.
 */
export function claimedByNamedType(
  event: ChessEvent,
  now: Date,
  others: { id: string; enabled: boolean; subject: Subject<'broadcast'> }[],
): boolean {
  return others.some(
    (o) =>
      o.enabled && o.subject.nameIncludes.length > 0 && broadcastMatches(o.subject, event, now),
  );
}

async function broadcastConfigs(db: Db, exceptId: string) {
  const rows = await db.post_configs.findMany({
    where: { is_active: true, post_type_id: { not: exceptId } },
    select: { config_json: true },
  });
  const out: { id: string; enabled: boolean; subject: Subject<'broadcast'> }[] = [];
  for (const row of rows) {
    const cfg = row.config_json as unknown as PostTypeConfig;
    if (cfg.subject?.kind === 'broadcast') {
      out.push({ id: cfg.id, enabled: cfg.enabled, subject: cfg.subject });
    }
  }
  return out;
}

/** Picks the earliest upcoming broadcast this post type covers and has not posted about yet. */
export function broadcastResolver(gateway: Gateway): ContextResolver {
  return {
    deferred: true,
    async resolve({ postTypeId, config, now, db }) {
      const subject = config.subject;
      if (subject?.kind !== 'broadcast') return noSubject('the post type has no broadcast subject');
      const sourceId = config.sources.find(
        (id) => id !== 'D1' && gateway.capabilitiesOf(id).includes('events'),
      );
      if (!sourceId) return noSubject('no approved source lists events for this post type');
      let events: ChessEvent[];
      try {
        events = (await gateway.fetch(sourceId, 'events', { limit: 100 })).items.map((i) => i.data);
      } catch (err) {
        if (err instanceof SourceError) return sourceDown(err);
        throw err;
      }

      const named = subject.nameIncludes.length === 0 ? await broadcastConfigs(db, postTypeId) : [];
      const candidates = events
        .filter((e) => broadcastMatches(subject, e, now) && !claimedByNamedType(e, now, named))
        .sort((a, b) => Date.parse(a.startDate!) - Date.parse(b.startDate!));
      for (const event of candidates) {
        if (await alreadyPosted(db, postTypeId, ['eventRefs', sourceId], event.externalId)) {
          continue;
        }
        return {
          kind: 'ready',
          context: {
            phase: null,
            subject: { eventRefs: { [sourceId]: event.externalId } },
            eventKey: event.externalId,
          },
        };
      }
      return noSubject(
        `no upcoming broadcast in the next ${subject.leadDays} days is new for this post type`,
      );
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Puzzle
// ---------------------------------------------------------------------------------------------

/** The theme for a day: the themes take turns, so a post type with several never repeats one all week. */
export function themeForDay(themes: string[], now: Date): string {
  return themes[Math.floor(now.getTime() / DAY_MS) % themes.length]!;
}

const PUZZLE_TRIES = 3;

/** Asks Lichess for a random puzzle with today's theme, and skips one this post type has already used. */
export function puzzleResolver(gateway: Gateway): ContextResolver {
  return {
    deferred: true,
    async resolve({ postTypeId, config, now, db }) {
      const subject = config.subject;
      if (subject?.kind !== 'puzzle') return noSubject('the post type has no puzzle subject');
      const sourceId = config.sources.find((id) => gateway.capabilitiesOf(id).includes('puzzles'));
      if (!sourceId) return noSubject('no approved source supplies puzzles for this post type');
      const theme = themeForDay(subject.themes, now);
      for (let i = 0; i < PUZZLE_TRIES; i++) {
        let id: string;
        try {
          const res = await gateway.fetch(sourceId, 'puzzles', { theme });
          id = res.items[0]!.data.externalId;
        } catch (err) {
          if (err instanceof SourceError) return sourceDown(err);
          throw err;
        }
        if (await alreadyPosted(db, postTypeId, ['puzzleRef', 'externalId'], id)) continue;
        return {
          kind: 'ready',
          context: {
            phase: null,
            subject: { eventRefs: {}, puzzleRef: { sourceId, externalId: id } },
            eventKey: id,
          },
        };
      }
      return noSubject(`every puzzle Lichess offered for "${theme}" has already been used`);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Operator entry
// ---------------------------------------------------------------------------------------------

/** Picks the oldest entry in the stream that has no post yet. */
export function operatorEntryResolver(): ContextResolver {
  return {
    deferred: true,
    async resolve({ postTypeId, config, db }) {
      const subject = config.subject;
      if (subject?.kind !== 'operator_entry') {
        return noSubject('the post type has no operator entry subject');
      }
      const sourceId = config.sources.find((id) => id === 'D7') ?? config.sources[0]!;
      const entries = await db.operator_entries.findMany({
        where: { stream: subject.stream },
        orderBy: { released_at: 'asc' },
        take: 50,
      });
      for (const entry of entries) {
        if (await alreadyPosted(db, postTypeId, ['entryRef', 'externalId'], entry.id)) continue;
        return {
          kind: 'ready',
          context: {
            phase: null,
            subject: { eventRefs: {}, entryRef: { sourceId, externalId: entry.id } },
            eventKey: entry.id,
          },
        };
      }
      return noSubject(`no new entry in "${subject.stream}"`);
    },
  };
}

// ---------------------------------------------------------------------------------------------

/** Every resolver SMB ships, registered the way the API, the scheduler CLI and the events CLI all need them. */
export function buildResolvers(deps: { db: PrismaClient; gateway: Gateway }): ContextResolvers {
  const resolvers = new ContextResolvers();
  resolvers.register('1.1', championshipResolver(deps.db));
  resolvers.registerKind('championship', championshipResolver(deps.db));
  resolvers.registerKind('broadcast', broadcastResolver(deps.gateway));
  resolvers.registerKind('puzzle', puzzleResolver(deps.gateway));
  resolvers.registerKind('operator_entry', operatorEntryResolver());
  return resolvers;
}
