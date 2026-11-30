import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ChessGame } from '@smb/shared';
import { loadConfigSet } from '../../../apps/api/src/config/loader.js';
import { assess, type Observation } from '../../../apps/api/src/research/verify.js';
import {
  InMemorySourceRecordStore,
  SourceError,
  createSourceGateway,
  type SourceErrorCode,
} from '../../../apps/api/src/sources/index.js';
import { createClock } from '../../support/clock.js';
import { FaultyTransport } from '../../support/faults.js';

const FIXTURES_DIR = resolve(import.meta.dirname, '../../fixtures/sources');
const readFix = (...parts: string[]) => readFileSync(join(FIXTURES_DIR, ...parts), 'utf8');

async function errorOf(p: Promise<unknown>): Promise<SourceError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(SourceError);
    return err as SourceError;
  }
  throw new Error('expected SourceError');
}

function makeFaultGateway(
  transport: FaultyTransport,
  opts: { clock?: ReturnType<typeof createClock>; minIntervalMs?: number; maxRetries?: number } = {},
) {
  const clock = opts.clock ?? createClock('2026-11-20T10:00:00Z');
  const registry = structuredClone(loadConfigSet().sources);
  for (const s of registry.sources) {
    if (s.kind === 'data' && s.id === 'D3') {
      if (opts.minIntervalMs !== undefined) s.limits.minIntervalMs = opts.minIntervalMs;
      if (opts.maxRetries !== undefined) s.limits.maxRetries = opts.maxRetries;
    }
  }
  const sleeps: number[] = [];
  const store = new InMemorySourceRecordStore();
  const gateway = createSourceGateway(registry, store, {
    fetchImpl: transport.fetch,
    now: clock.now,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.advance(ms);
    },
  });
  return { gateway, store, clock, sleeps };
}

describe('[AC-03][AC-13] SourceGateway fault injection', () => {
  it('[AC-13] 429 with huge Retry-After caps the wait via virtual clock, retries once, and succeeds', async () => {
    const clock = createClock('2026-11-20T10:00:00Z');
    const transport = new FaultyTransport({
      sleep: async (ms) => {
        clock.advance(ms);
      },
    });
    transport.status(429, 86400).ok(readFix('lichess', 'tour.json'));

    const { gateway, sleeps } = makeFaultGateway(transport, { clock, minIntervalMs: 0 });
    const res = await gateway.fetch('D3', 'events', { externalId: 'XtrsoyoQ' });
    expect(res.items).toHaveLength(1);
    expect(transport.requests).toHaveLength(2);
    // Capped at 300_000 ms (5 minutes), never waiting 86,400 seconds
    expect(sleeps.every((ms) => ms <= 300_000)).toBe(true);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(300_000);
  });

  it('[AC-13] 500 then 500 then 200 retries with backoff and succeeds', async () => {
    const transport = new FaultyTransport();
    transport.status(500).status(500).ok(readFix('lichess', 'round.pgn'), {
      headers: { 'content-type': 'application/x-chess-pgn' },
    });

    const { gateway, sleeps } = makeFaultGateway(transport, { minIntervalMs: 0, maxRetries: 2 });
    const res = await gateway.fetch('D3', 'games', { roundExternalId: 'QI8NMsem' });
    expect(res.items).toHaveLength(3);
    expect(transport.requests).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
  });

  it('[AC-03] timeout, reset, truncated body, invalid JSON, malformed PGN, and truncated NDJSON give typed SourceErrors without storing partial records', async () => {
    const cases: Array<{
      name: string;
      cap: 'events' | 'games';
      query: Record<string, unknown>;
      setup: (t: FaultyTransport) => void;
      expectedCode: SourceErrorCode;
    }> = [
      {
        name: 'timeout',
        cap: 'games',
        query: { roundExternalId: 'R1' },
        setup: (t) => t.timeout().timeout().timeout(),
        expectedCode: 'upstream_unavailable',
      },
      {
        name: 'connection reset',
        cap: 'games',
        query: { roundExternalId: 'R1' },
        setup: (t) => t.reset().reset().reset(),
        expectedCode: 'upstream_unavailable',
      },
      {
        name: 'truncated JSON body',
        cap: 'events',
        query: { externalId: 'XtrsoyoQ' },
        setup: (t) => t.truncatedBody('{"tour":{"id":', false),
        expectedCode: 'invalid_response',
      },
      {
        name: 'truncated stream failure',
        cap: 'events',
        query: { externalId: 'XtrsoyoQ' },
        setup: (t) => t.truncatedBody('{"tour":', true).truncatedBody('{"tour":', true).truncatedBody('{"tour":', true),
        expectedCode: 'upstream_unavailable',
      },
      {
        name: 'invalid JSON',
        cap: 'events',
        query: { externalId: 'XtrsoyoQ' },
        setup: (t) => t.badJson('{bad'),
        expectedCode: 'invalid_response',
      },
      {
        name: 'malformed PGN',
        cap: 'games',
        query: { roundExternalId: 'R1' },
        setup: (t) => t.ok(readFix('lichess', 'malformed.invalid.pgn')),
        expectedCode: 'invalid_response',
      },
      {
        name: 'NDJSON line cut in half',
        cap: 'events',
        query: {},
        setup: (t) => t.ok(readFix('lichess', 'truncated.invalid.ndjson')),
        expectedCode: 'invalid_response',
      },
    ];

    for (const c of cases) {
      const transport = new FaultyTransport();
      c.setup(transport);
      const { gateway, store } = makeFaultGateway(transport, { minIntervalMs: 0, maxRetries: 2 });
      const err = await errorOf(gateway.fetch('D3', c.cap, c.query as never));
      expect(err.code, c.name).toBe(c.expectedCode);
      expect(store.records, `${c.name} must not store partial records`).toHaveLength(0);
    }
  });

  it('[AC-03] rejects schema drift naming the missing field and does not poison the cache', async () => {
    const transport = new FaultyTransport();
    transport
      .ok({ tour: { id: 'XtrsoyoQ', name: 'Bad' } }) // missing tour.url and rounds
      .ok(readFix('lichess', 'tour.json'));

    const { gateway } = makeFaultGateway(transport, { minIntervalMs: 0 });
    const err = await errorOf(gateway.fetch('D3', 'events', { externalId: 'XtrsoyoQ' }));
    expect(err.code).toBe('invalid_response');
    expect(JSON.stringify(err.details)).toMatch(/rounds|url/);

    // Subsequent valid response is fetched fresh (bad response was not cached)
    const ok = await gateway.fetch('D3', 'events', { externalId: 'XtrsoyoQ' });
    expect(ok.fromCache).toBe(false);
    expect(ok.items[0]?.data.externalId).toBe('XtrsoyoQ');
  });

  it('[AC-03][AC-13] serves cached entry within TTL when source is down, refuses after TTL, and never caches failures', async () => {
    const clock = createClock('2026-11-20T10:00:00Z');
    const transport = new FaultyTransport();
    transport
      .status(500)
      .status(500)
      .status(500)
      .ok(readFix('lichess', 'round.pgn'))
      .status(500)
      .status(500)
      .status(500);

    const { gateway } = makeFaultGateway(transport, { clock, minIntervalMs: 0, maxRetries: 2 });

    // Failure is not cached
    await expect(gateway.fetch('D3', 'games', { roundExternalId: 'QI8NMsem' })).rejects.toThrow(
      SourceError,
    );

    // Populates cache on recovery
    const first = await gateway.fetch('D3', 'games', { roundExternalId: 'QI8NMsem' });
    expect(first.fromCache).toBe(false);

    // Within 60s TTL: served from cache even though next transport calls are 500
    clock.advance({ seconds: 30 });
    const cached = await gateway.fetch('D3', 'games', { roundExternalId: 'QI8NMsem' });
    expect(cached.fromCache).toBe(true);
    expect(cached.items).toHaveLength(3);

    // After TTL expires: hits source and fails rather than returning expired data
    clock.advance({ seconds: 31 });
    await expect(gateway.fetch('D3', 'games', { roundExternalId: 'QI8NMsem' })).rejects.toThrow(
      SourceError,
    );
  });

  it('[AC-13] rate limiter caps concurrent callers and spreads bursts by minIntervalMs', async () => {
    const clock = createClock('2026-11-20T10:00:00Z');
    let active = 0;
    let maxActive = 0;
    const startedAt: number[] = [];

    const registry = structuredClone(loadConfigSet().sources);
    const d3 = registry.sources.find((s) => s.id === 'D3' && s.kind === 'data')!;
    if (d3.kind === 'data') {
      d3.limits.maxConcurrent = 1;
      d3.limits.minIntervalMs = 500;
      d3.limits.cacheTtlSeconds = {};
    }

    const body = readFix('lichess', 'tour.json');
    const fetchImpl: typeof fetch = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      startedAt.push(clock.ms());
      await Promise.resolve();
      active--;
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const gateway = createSourceGateway(registry, new InMemorySourceRecordStore(), {
      fetchImpl,
      now: clock.now,
      sleep: async (ms) => {
        clock.advance(ms);
      },
    });

    await Promise.all([
      gateway.fetch('D3', 'events', { externalId: 'XtrsoyoQ' }),
      gateway.fetch('D3', 'events', { externalId: 'XtrsoyoQ' }),
      gateway.fetch('D3', 'events', { externalId: 'XtrsoyoQ' }),
    ]);

    expect(maxActive).toBe(1);
    expect(startedAt).toHaveLength(3);
    expect(startedAt[1]! - startedAt[0]!).toBeGreaterThanOrEqual(500);
    expect(startedAt[2]! - startedAt[1]!).toBeGreaterThanOrEqual(500);
  });

  it('[AC-03] conflicting fixture pair produces unverified/conflicting claim with both values recorded', () => {
    const conflict = JSON.parse(readFix('conflicts', 'game-conflict.json')) as {
      sources: Array<{ sourceId: string; reliability: Observation['reliability']; game: ChessGame }>;
    };
    const observations: Observation[] = conflict.sources.map((s, idx) => ({
      sourceId: s.sourceId,
      reliability: s.reliability,
      value: s.game.result,
      recordId: `rec-${s.sourceId}-${idx}`,
      payloadHash: `${idx}`.repeat(64),
    }));

    const assessed = assess(observations);
    expect(assessed.verification).toBe('conflicting');
    expect(assessed.conflict?.resolved).toBe(false);
    expect(assessed.conflict?.candidates).toEqual([
      { sourceId: 'D3', value: '1-0' },
      { sourceId: 'D4', value: '0-1' },
    ]);
  });
});
