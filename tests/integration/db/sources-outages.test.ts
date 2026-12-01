import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import type pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, inject } from 'vitest';
import { StubProvider, type ChannelsRegistry, type SourcesRegistry } from '@smb/shared';
import { loadConfigSet } from '../../../apps/api/src/config/loader.js';
import { syncSources } from '../../../apps/api/src/config/sources-sync.js';
import { syncConfigs } from '../../../apps/api/src/config/sync.js';
import { loadTemplates } from '../../../apps/api/src/graphics/registry.js';
import {
  ResearchNotReadyError,
  assertReadyForGeneration,
  buildResearchPackage,
} from '../../../apps/api/src/research/index.js';
import {
  PrismaSourceRecordStore,
  createSourceGateway,
} from '../../../apps/api/src/sources/index.js';
import { InMemoryObjectStore } from '../../../apps/api/src/storage/index.js';
import {
  advanceOpportunity,
  runAvailableJobs,
  type WorkflowDeps,
} from '../../../apps/api/src/workflow/index.js';
import { createClock } from '../../support/clock.js';
import { FaultyTransport } from '../../support/faults.js';
import { freshDb, rows } from '../../support/harness.js';

const FIXTURES = resolve(import.meta.dirname, '../../fixtures/sources/lichess');
const readLichess = (file: string) => readFileSync(join(FIXTURES, file), 'utf8');

let pgc: pg.Client;
let prisma: PrismaClient;
let registry: SourcesRegistry;
let channels: ChannelsRegistry;
let configId: string;
let counter = 0;
const logger = pino({ level: 'silent' });

beforeAll(async () => {
  pgc = await freshDb();
  prisma = new PrismaClient({ datasourceUrl: `${inject('dbUrl')}?schema=smb` });
  const set = loadConfigSet();
  registry = structuredClone(set.sources);
  for (const s of registry.sources) {
    if (s.kind === 'data' && s.id === 'D3') {
      s.limits.minIntervalMs = 0;
    }
  }
  channels = set.channels;
  await syncSources(prisma, registry);
  await syncConfigs(prisma, set);
  const [active] = await rows<{ id: string }>(
    pgc,
    "select id from smb.post_configs where post_type_id = '1.1' and is_active",
  );
  configId = active!.id;
});

afterAll(async () => {
  await prisma.$disconnect();
  await pgc.end();
});

async function createTournamentOpp(phase: string | null = 'tournament'): Promise<string> {
  const n = ++counter;
  const subject = {
    eventRefs: { D3: 'XtrsoyoQ' },
    gameRef: { sourceId: 'D3', externalId: 'mapcPrAc' },
  };
  const [row] = await rows<{ id: string }>(
    pgc,
    `insert into smb.post_opportunities (post_type_id, post_config_id, dedupe_key, trigger_kind, trigger_ref, phase, status)
     values ('1.1', $1, $2, 'manual', $3::jsonb, $4, 'pending') returning id`,
    [configId, `test:outage:${n}`, JSON.stringify(subject), phase],
  );
  return row!.id;
}

function makeDeps(transport: FaultyTransport, clock: ReturnType<typeof createClock>): WorkflowDeps {
  const gateway = createSourceGateway(registry, new PrismaSourceRecordStore(prisma), {
    fetchImpl: transport.fetch,
    now: clock.now,
    sleep: async (ms) => {
      clock.advance(ms);
    },
  });
  return {
    db: prisma,
    store: new InMemoryObjectStore(),
    channels,
    logger,
    gateway,
    sources: registry,
    templates: loadTemplates(),
    imageRuntimes: new Map(),
    downloader: {} as WorkflowDeps['downloader'],
    provider: new StubProvider(),
    now: clock.now,
  };
}

describe('[AC-03][AC-13] Source outages in research & workflow', () => {
  it('[AC-13] 500 on every attempt fails research job alone with sources_failed (retryable) and no complete package', async () => {
    const clock = createClock(new Date(Date.now() + 5000));
    const transport = new FaultyTransport();
    // D3 makes 2 calls (events + games), each gets 1 initial + 2 retries = 3x500
    for (let i = 0; i < 6; i++) transport.status(500);

    const oppId = await createTournamentOpp('tournament');
    const deps = makeDeps(transport, clock);
    await advanceOpportunity(deps, oppId);
    const ran = await runAvailableJobs(deps, { budget: 5 });

    expect(ran).toHaveLength(1);
    expect(ran[0]!.outcome).toBe('requeued');

    const [job] = await rows<{ status: string; error_code: string; attempts: number }>(
      pgc,
      'select status, error_code, attempts from smb.jobs where opportunity_id = $1 order by created_at desc limit 1',
      [oppId],
    );
    expect(job!.status).toBe('queued');
    expect(job!.error_code).toBe('sources_failed');
    expect(job!.attempts).toBe(1);

    const pkgs = await rows<{ status: string }>(
      pgc,
      'select status from smb.research_packages where opportunity_id = $1',
      [oppId],
    );
    expect(pkgs.every((p) => p.status !== 'complete')).toBe(true);
  });

  it('[AC-03] one of two sources down stores partial package, keeps missing fact unverified, and blocks generation', async () => {
    const clock = createClock('2026-11-20T10:00:00Z');
    const transport = new FaultyTransport();
    // D3 events succeeds, D3 games fails with 500s -> partial package with missing game.result
    transport.ok(readLichess('tour.json')).status(500).status(500).status(500);

    const oppId = await createTournamentOpp('tournament');
    const gateway = createSourceGateway(registry, new PrismaSourceRecordStore(prisma), {
      fetchImpl: transport.fetch,
      now: clock.now,
      sleep: async (ms) => {
        clock.advance(ms);
      },
    });
    const built = await buildResearchPackage({ db: prisma, gateway, registry }, oppId);
    expect(built.status).toBe('partial');

    const [pkg] = await rows<{ status: string; summary: { sourceErrors: unknown[] } }>(
      pgc,
      'select status, summary from smb.research_packages where id = $1',
      [built.packageId],
    );
    expect(pkg!.status).toBe('partial');
    expect(pkg!.summary.sourceErrors.length).toBeGreaterThan(0);

    await expect(assertReadyForGeneration(prisma, built.packageId)).rejects.toBeInstanceOf(
      ResearchNotReadyError,
    );
  });

  it('[AC-13] completes research on the next tick once the source recovers after an outage', async () => {
    const clock = createClock(new Date(Date.now() + 5000));
    let outage = true;
    const okTransport = new FaultyTransport()
      .ok(readLichess('tour.json'))
      .ok(readLichess('round.pgn'), { headers: { 'content-type': 'application/x-chess-pgn' } });
    const switchFetch: typeof fetch = async (input, init) => {
      if (outage) {
        return new Response(JSON.stringify({ error: 'HTTP 500' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      return okTransport.fetch(input, init);
    };

    const oppId = await createTournamentOpp('pre_tournament');
    const gateway = createSourceGateway(registry, new PrismaSourceRecordStore(prisma), {
      fetchImpl: switchFetch,
      now: clock.now,
      sleep: async (ms) => {
        clock.advance(ms);
      },
    });
    const deps: WorkflowDeps = {
      db: prisma,
      store: new InMemoryObjectStore(),
      channels,
      logger,
      gateway,
      sources: registry,
      templates: loadTemplates(),
      imageRuntimes: new Map(),
      downloader: {} as WorkflowDeps['downloader'],
      provider: new StubProvider(),
      now: clock.now,
    };
    await advanceOpportunity(deps, oppId);

    // Earlier tests in this file leave jobs of their own in the queue: judge only this opportunity's job.
    const [ownJob] = await rows<{ id: string }>(
      pgc,
      "select id from smb.jobs where opportunity_id = $1 and kind = 'research_build'",
      [oppId],
    );
    const first = await runAvailableJobs(deps, { budget: 5 });
    expect(first.find((r) => r.jobId === ownJob!.id)?.outcome).toBe('requeued');

    // Advance past job backoff, source is now healthy
    outage = false;
    clock.advance({ minutes: 10 });
    const second = await runAvailableJobs(deps, { budget: 5 });
    expect(second.find((r) => r.jobId === ownJob!.id)?.outcome).toBe('completed');

    const [pkg] = await rows<{ status: string }>(
      pgc,
      'select status from smb.research_packages where opportunity_id = $1 order by version desc limit 1',
      [oppId],
    );
    expect(pkg!.status).toBe('complete');
  });
});
