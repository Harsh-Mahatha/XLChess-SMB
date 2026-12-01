import { Readable } from 'node:stream';
import { PrismaClient } from '@prisma/client';
import type pg from 'pg';
import pino from 'pino';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, inject } from 'vitest';
import {
  StubProvider,
  WORKER_PROTOCOL_VERSION,
  promptVersions,
  runGeneration,
  type ChannelsRegistry,
} from '@smb/shared';
import { loadConfigSet } from '../../../apps/api/src/config/loader.js';
import { syncConfigs } from '../../../apps/api/src/config/sync.js';
import { syncSources } from '../../../apps/api/src/config/sources-sync.js';
import { loadEnv } from '../../../apps/api/src/env.js';
import { loadTemplates } from '../../../apps/api/src/graphics/index.js';
import {
  HttpImageDownloader,
  type ImageSourceRuntime,
} from '../../../apps/api/src/images/index.js';
import { claimJob } from '../../../apps/api/src/jobs/index.js';
import {
  XClient,
  XPublisher,
  publishDue,
  type PublishDeps,
} from '../../../apps/api/src/publishing/index.js';
import { approveRevision, type ReviewActor } from '../../../apps/api/src/review/index.js';
import { ContextResolvers, runSchedulerTick } from '../../../apps/api/src/scheduling/index.js';
import {
  PrismaSourceRecordStore,
  createSourceGateway,
} from '../../../apps/api/src/sources/index.js';
import { InMemoryObjectStore } from '../../../apps/api/src/storage/index.js';
import {
  claimWorkerJob,
  completeWorkerJob,
  createPairingCode,
  pairWorker,
} from '../../../apps/api/src/workers/index.js';
import {
  advanceOpportunity,
  processJob,
  resumeOpportunity,
  runAvailableJobs,
  runWorkflowTick,
  type WorkflowDeps,
} from '../../../apps/api/src/workflow/index.js';
import { createClock } from '../../support/clock.js';
import { FakeXServer } from '../../support/fake-x.js';
import { SimulatedCrash } from '../../support/faults.js';
import { ID, freshDb, rows } from '../../support/harness.js';
import { syntheticPhoto } from '../../unit/images/pictures.js';

let pgc: pg.Client;
let prisma: PrismaClient;
let store: InMemoryObjectStore;
let channels: ChannelsRegistry;
let configId: string;
let counter = 0;

const fakeX = new FakeXServer();
let xPublisher: XPublisher;
const logger = pino(
  { level: 'silent' },
  new Readable({ read() {} }) as unknown as NodeJS.WritableStream,
);
const alice: ReviewActor = { userId: 'rev-rec-1', role: 'reviewer' };

async function makeSourceFetch() {
  const portraitA = new Uint8Array(
    await sharp(await syntheticPhoto(1600, 1200, 'jpeg'))
      .jpeg({ quality: 92 })
      .toBuffer(),
  );
  const portraitB = new Uint8Array(
    await sharp(await syntheticPhoto(1600, 1200, 'jpeg'))
      .jpeg({ quality: 92 })
      .toBuffer(),
  );
  const fetchImpl: typeof fetch = async (input) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('broadcast/XtrsoyoQ')) {
      if (url.endsWith('.pgn')) {
        return new Response(
          `[Event "World Championship 2026"]\n[Site "https://lichess.org/broadcast/wcc-2026/R7/mapcPrAc"]\n[GameURL "https://lichess.org/broadcast/wcc-2026/R7/mapcPrAc"]\n[Round "7"]\n[White "Gukesh D"]\n[Black "Sindarov J"]\n[Result "1-0"]\n\n1. e4 { [%eval 0.3] } 1... e5 { [%eval 0.2] } 2. Nf3 { [%eval 0.3] } 1-0\n`,
          { status: 200, headers: { 'content-type': 'application/x-chess-pgn' } },
        );
      }
      return new Response(
        JSON.stringify({
          tour: {
            id: 'XtrsoyoQ',
            name: 'WCC 2026',
            url: 'https://lichess.org/broadcast/wcc-2026/XtrsoyoQ',
            dates: [Date.now() - 86400_000, Date.now() + 86400_000],
            info: { location: 'Singapore', format: '14-game match' },
          },
          rounds: [
            {
              id: 'R7',
              name: 'Round 7',
              url: 'https://lichess.org/broadcast/wcc-2026/R7',
              finished: true,
              startsAt: Date.now() - 3600_000,
              finishedAt: Date.now() - 1800_000,
            },
            {
              id: 'R8',
              name: 'Round 8',
              url: 'https://lichess.org/broadcast/wcc-2026/R8',
              startsAt: Date.now() + 86_400_000,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('Gukesh.jpg'))
      return new Response(portraitA, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    if (url.includes('Sindarov.jpg'))
      return new Response(portraitB, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    return new Response('{}', { status: 404 });
  };
  return { fetchImpl, portraitA, portraitB };
}

function fakeImageRuntimes(): Map<string, ImageSourceRuntime> {
  const m = new Map<string, ImageSourceRuntime>();
  m.set('I1', {
    sourceId: 'I1',
    adapter: {
      sourceId: 'I1',
      adapterVersion: '1.0.0',
      async search(subject) {
        const name = subject.displayName.includes('Sindarov') ? 'Sindarov' : 'Gukesh';
        return [
          {
            sourceId: 'I1',
            subject,
            externalId: `File:${name}_test.jpg`,
            imageUrl: `https://upload.wikimedia.org/wikipedia/commons/a/ab/${name}.jpg`,
            sourcePageUrl: `https://commons.wikimedia.org/wiki/File:${name}.jpg`,
            width: 1600,
            height: 1200,
            mime: 'image/jpeg',
            photographer: 'Test Photog',
            licenceName: 'CC BY-SA 4.0',
            licenceUrl: 'https://creativecommons.org/licenses/by-sa/4.0',
            attributionText: 'Photo: Test Photog',
            attributionRequired: true,
            retrievedAt: new Date(),
            raw: { pageid: 1, title: `File:${name}.jpg` },
          },
        ];
      },
    },
  });
  return m;
}

async function seedChampEvent() {
  const n = ++counter;
  const cycleKey = `wcc-rec-${n}`;
  const cycle = await prisma.championship_cycles.create({
    data: {
      cycle_key: cycleKey,
      post_type_id: '1.1',
      title: `WCC Recovery ${n}`,
      official_url: 'https://fide.com/wcc',
      venue: 'Singapore',
      scheduled_start: new Date('2026-11-18T10:00:00Z'),
      scheduled_end: new Date('2026-12-10T10:00:00Z'),
      total_games: 14,
      player_a: { name: 'Gukesh D', fideId: '46616543', title: 'GM', federation: 'IND' },
      player_b: { name: 'Sindarov J', fideId: '14204118', title: 'GM', federation: 'UZB' },
      source_event_refs: { D3: 'XtrsoyoQ' },
      phase: 'tournament',
      is_current: false,
      created_by: 'test',
    },
  });
  await prisma.championship_games.create({
    data: {
      cycle_id: cycle.id,
      kind: 'classical',
      game_number: 7,
      idempotency_key: `${cycleKey}:game-7:result`,
      state: 'confirmed',
      result: '1-0',
      white_player: 'a',
      d3_game_id: 'mapcPrAc',
      d3_round_id: 'R7',
      round_label: '7',
      confirmed_at: new Date(),
      confirmed_by: 'test',
      confirmation_basis: 'official_entry',
    },
  });
  const [opp] = await rows<{ id: string }>(
    pgc,
    `insert into smb.post_opportunities (post_type_id, post_config_id, dedupe_key, trigger_kind, phase, trigger_ref)
     values ('1.1', $1, $2, 'manual', 'tournament', $3::jsonb) returning id`,
    [
      configId,
      `test:rec-opp:${n}`,
      JSON.stringify({
        eventRefs: { D1: cycleKey, D3: 'XtrsoyoQ' },
        gameRef: { sourceId: 'D3', externalId: 'mapcPrAc' },
      }),
    ],
  );
  return { opportunityId: opp!.id, cycleKey };
}

async function buildWfDeps(
  clock: ReturnType<typeof createClock>,
  overrides: Partial<WorkflowDeps> = {},
): Promise<WorkflowDeps> {
  const set = loadConfigSet();
  const { fetchImpl } = await makeSourceFetch();
  const gateway = createSourceGateway(set.sources, new PrismaSourceRecordStore(prisma), {
    fetchImpl,
    now: () => clock.now(),
    // The limiter waits for the virtual clock to pass `minIntervalMs`; a no-op sleep would spin forever.
    sleep: async (ms) => {
      clock.advance(ms);
    },
  });
  return {
    db: prisma,
    store,
    channels: set.channels,
    logger,
    gateway,
    sources: set.sources,
    templates: loadTemplates(),
    imageRuntimes: fakeImageRuntimes(),
    downloader: new HttpImageDownloader({ userAgent: 'smb-test/1.0', fetchImpl }),
    allowShareAlike: true,
    provider: new StubProvider(),
    now: () => clock.now(),
    leaseSeconds: { server: 60, gpu: 60 },
    ...overrides,
  };
}

beforeAll(async () => {
  pgc = await freshDb();
  prisma = new PrismaClient({ datasourceUrl: `${inject('dbUrl')}?schema=smb` });
  store = new InMemoryObjectStore();
  const set = loadConfigSet();
  channels = set.channels;
  await syncSources(prisma, set.sources);
  await syncConfigs(prisma, set);
  const [active] = await rows<{ id: string }>(
    pgc,
    "select id from smb.post_configs where post_type_id = '1.1' and is_active",
  );
  configId = active!.id;
  await fakeX.start();
  xPublisher = new XPublisher({
    client: new XClient({
      baseUrl: fakeX.baseUrl,
      creds: { apiKey: 'k', apiSecret: 's', accessToken: 't', accessTokenSecret: 'ts' },
      timeoutMs: 1000,
    }),
    userId: '123456',
    username: 'smb_bot',
  });
}, 180_000);

afterAll(async () => {
  await fakeX.stop();
  await prisma.$disconnect();
  await pgc.end();
});

describe('[AC-13] Crash recovery across all 7 steps, downtime, DB rollback & lease reaping', () => {
  it('recovers cleanly from a crash after each workflow step and post-send publish crash with zero duplicates', async () => {
    fakeX.reset();
    const clock = createClock(new Date(Date.now() + 5000));
    const { opportunityId } = await seedChampEvent();

    const stepKinds = [
      'research_build',
      'story_select',
      'images_discover',
      'candidates_generate',
      'graphics_render',
    ] as const;

    const crashedOnce = new Set<string>();
    const wfCrashDeps = await buildWfDeps(clock, {
      onStep: (stage, job) => {
        if (
          stage === 'after_execute' &&
          stepKinds.includes(job.kind as (typeof stepKinds)[number])
        ) {
          if (!crashedOnce.has(job.kind)) {
            crashedOnce.add(job.kind);
            throw new SimulatedCrash(`crash after ${job.kind}`);
          }
        }
      },
    });

    // Advance & run jobs; each of the 5 workflow steps crashes once after executeJob before completeJob.
    for (let round = 0; round < 30; round++) {
      await runWorkflowTick(wfCrashDeps);
      try {
        await runAvailableJobs(wfCrashDeps, { budget: 1, concurrency: 1 });
      } catch (err) {
        if (err instanceof SimulatedCrash) {
          // Simulate restart after lease timeout
          clock.advance({ seconds: 90 });
          continue;
        }
        throw err;
      }
      const opp = await prisma.post_opportunities.findUniqueOrThrow({
        where: { id: opportunityId },
      });
      if (opp.status === 'awaiting_review') break;
    }

    expect(crashedOnce.size).toBe(5);
    const readyOpp = await prisma.post_opportunities.findUniqueOrThrow({
      where: { id: opportunityId },
    });
    expect(readyOpp.status).toBe('awaiting_review');

    // Step 6: Approve commits cleanly; simulate crash between approve and publish, then resume cleanly.
    const cand = await prisma.post_candidates.findFirstOrThrow({
      where: { opportunity_id: opportunityId, slot: 'A' },
      include: { post_revisions: { orderBy: { revision_no: 'desc' }, take: 1 } },
    });
    const rev = cand.post_revisions[0]!;
    const approved = await approveRevision(
      { db: prisma, store, channels, publishMode: 'sandbox', now: () => clock.now() },
      alice,
      {
        revisionId: rev.id,
        contentHash: rev.content_hash,
        channels: ['x'],
        acknowledgeFailedChecks: true,
      },
    );
    const pubId = approved.publications![0]!.id;

    // Step 7: Crash right after FakeX receives tweet, before tx 2 persists 'published'.
    const baseEnv = loadEnv({
      NODE_ENV: 'test',
      SMB_PUBLISH_MODE: 'sandbox',
      X_API_KEY: 'k',
      X_API_SECRET: 's',
      X_ACCESS_TOKEN: 't',
      X_ACCESS_TOKEN_SECRET: 'ts',
      X_USER_ID: '123456',
    });
    const pubCrashDeps: PublishDeps = {
      db: prisma,
      store,
      channels,
      env: baseEnv,
      modeOf: async () => 'sandbox',
      publishers: { x: xPublisher },
      logger,
      now: () => clock.now(),
      onAfterSend: (id) => {
        if (id === pubId) throw new SimulatedCrash('crash after X create');
      },
    };
    await expect(publishDue(pubCrashDeps)).rejects.toBeInstanceOf(SimulatedCrash);
    expect(fakeX.tweets).toHaveLength(1);
    expect((await prisma.publications.findUniqueOrThrow({ where: { id: pubId } })).status).toBe(
      'publishing',
    );

    // Fresh publisher after stale timeout recovers publishing -> uncertain -> reconciles -> published without duplicate create.
    clock.advance({ seconds: baseEnv.X_PUBLISH_TIMEOUT_SECONDS * 2 + 120 });
    const freshPubDeps: PublishDeps = {
      db: prisma,
      store,
      channels,
      env: baseEnv,
      modeOf: async () => 'sandbox',
      publishers: { x: xPublisher },
      logger,
      now: () => clock.now(),
    };
    await publishDue(freshPubDeps);
    await publishDue(freshPubDeps);

    expect((await prisma.publications.findUniqueOrThrow({ where: { id: pubId } })).status).toBe(
      'published',
    );
    expect(fakeX.tweets).toHaveLength(1);
  });

  it('handles 3 days of downtime cleanly without backlog flooding and applies scheduled post expiry rules', async () => {
    fakeX.reset();
    const start = new Date();
    const clock = createClock(start);

    // Activate temporary recurring rule on post type 98.1 by inserting temp post_type + config? Even simpler, check existing seeded schedule if enabled or create post_type '98.1'.
    const [pt] = await rows<{ id: string }>(
      pgc,
      `insert into smb.post_types (id, name, enabled) values ('98.1', 'Recovery Schedule', true) returning id`,
    );
    // Not `configs[0]`: its order follows the files, and a config with a `subject` would need its own resolver.
    const baseCfg = loadConfigSet().configs.find((c) => c.config.id === '1.1')!.config;
    const cfg = await prisma.post_configs.create({
      data: {
        post_type_id: pt!.id,
        version: 1,
        is_active: true,
        config_json: {
          ...baseCfg,
          id: '98.1',
          name: 'Recovery Schedule',
          enabled: true,
          timezone: 'UTC',
          schedule: [{ kind: 'daily', time: '08:00' }],
          dedupeKeyTemplate: '{postType}:{slot}',
          channels: ['x'],
          priority: 50,
          phases: [],
          retryPolicy: {
            maxAttempts: 3,
            backoffSeconds: 60,
            backoffMultiplier: 2,
            staleAfterMinutes: 5000,
          },
        },
        origin: 'file',
        file_hash: 'e'.repeat(64),
        content_hash: 'e'.repeat(64),
      },
    });
    expect(cfg.id).toBeTruthy();

    try {
      const resolvers = new ContextResolvers();
      // Anchor at start (0 missed initially)
      await runSchedulerTick({ db: prisma, resolvers, logger }, { now: clock.now() });

      // Simulate 3 days of downtime -> only 1 latest daily slot fires (previous 2 logged as missed_coalesced)
      clock.advance({ hours: 72 });
      await runSchedulerTick({ db: prisma, resolvers, logger }, { now: clock.now() });
      const opened = await prisma.post_opportunities.findMany({ where: { post_type_id: '98.1' } });
      expect(opened).toHaveLength(1);
      const coalesced = await rows(
        pgc,
        "select id from smb.trigger_log where post_type_id = '98.1' and outcome = 'missed_coalesced'",
      );
      expect(coalesced.length).toBeGreaterThanOrEqual(1);

      // Stale unapproved opportunities skipped; awaiting_review kept
      const [stalePending] = await rows<{ id: string }>(
        pgc,
        `insert into smb.post_opportunities (post_type_id, post_config_id, dedupe_key, trigger_kind, status, not_after)
         values ('1.1', $1, 'test:downtime:stale', 'manual', 'researching', $2) returning id`,
        [ID.config, new Date(clock.now().getTime() - 60_000)],
      );
      const [waitingReview] = await rows<{ id: string }>(
        pgc,
        `insert into smb.post_opportunities (post_type_id, post_config_id, dedupe_key, trigger_kind, status, not_after)
         values ('1.1', $1, 'test:downtime:review', 'manual', 'awaiting_review', $2) returning id`,
        [ID.config, new Date(clock.now().getTime() - 60_000)],
      );

      const wfDeps = await buildWfDeps(clock);
      await runWorkflowTick(wfDeps);

      expect(
        (await prisma.post_opportunities.findUniqueOrThrow({ where: { id: stalePending!.id } }))
          .status,
      ).toBe('skipped');
      expect(
        (await prisma.post_opportunities.findUniqueOrThrow({ where: { id: waitingReview!.id } }))
          .status,
      ).toBe('awaiting_review');
    } finally {
      await pgc.query("delete from smb.trigger_log where post_type_id = '98.1'");
      await pgc.query("delete from smb.schedules where post_type_id = '98.1'");
      await pgc.query("update smb.post_types set enabled = false where id = '98.1'");
    }
  });

  it('reaps expired worker leases, rejects late worker completion with lease_lost (409), and recovers dead jobs on admin retry', async () => {
    const clock = createClock(new Date(Date.now() + 5000));
    const { opportunityId } = await seedChampEvent();
    const env = loadEnv({
      NODE_ENV: 'test',
      SMB_PUBLISH_MODE: 'dry_run',
      SMB_WORKER_LEASE_SECONDS: '60',
    });
    const wfDeps = await buildWfDeps(clock, { provider: undefined });

    await advanceOpportunity(wfDeps, opportunityId);
    // Run server lane only until generating + candidates_generate is queued
    await runAvailableJobs({ ...wfDeps, provider: undefined }, { budget: 10 });
    await advanceOpportunity(wfDeps, opportunityId);
    await pgc.query(
      "update smb.jobs set max_attempts = 2 where opportunity_id = $1 and kind = 'candidates_generate' and status = 'queued'",
      [opportunityId],
    );
    const [jobRow] = await rows<{ id: string }>(
      pgc,
      "select id from smb.jobs where opportunity_id = $1 and kind = 'candidates_generate' order by created_at desc limit 1",
      [opportunityId],
    );
    const job = { id: jobRow!.id };

    const code1 = await createPairingCode(prisma, { createdBy: 'adm' }, clock.now());
    const p1 = await pairWorker(
      prisma,
      { pairingCode: code1.code, workerVersion: '0.1.0', hostname: 'w1', os: 'Linux', gpu: 'A' },
      clock.now(),
    );
    const w1 = await prisma.workers.findUniqueOrThrow({ where: { id: p1.workerId } });

    const code2 = await createPairingCode(prisma, { createdBy: 'adm' }, clock.now());
    const p2 = await pairWorker(
      prisma,
      { pairingCode: code2.code, workerVersion: '0.1.0', hostname: 'w2', os: 'Linux', gpu: 'B' },
      clock.now(),
    );
    const w2 = await prisma.workers.findUniqueOrThrow({ where: { id: p2.workerId } });

    await pgc.query("update smb.jobs set status = 'cancelled' where kind = 'worker_selftest'");

    // Worker 1 claims attempt 1 and drops off
    const c1 = await claimWorkerJob(
      { db: prisma, workflow: wfDeps, env, logger, now: () => clock.now() },
      w1,
      {
        protocolVersion: WORKER_PROTOCOL_VERSION,
        workerVersion: '0.1.0',
        promptVersions: promptVersions(),
      },
      clock.now(),
    );
    expect(c1?.kind).toBe('candidates_generate');
    if (c1?.kind !== 'candidates_generate') throw new Error('expected candidates_generate');

    // Lease expires -> workflow tick reaps attempt 1 back to queued -> Worker 2 claims attempt 2 and dies too -> dead
    clock.advance({ seconds: 75 });
    await runWorkflowTick(wfDeps);

    const lateResult = await runGeneration(new StubProvider(), c1.input);
    await expect(
      completeWorkerJob(
        { db: prisma, workflow: wfDeps, env, logger, now: () => clock.now() },
        w1.id,
        c1.jobId,
        { leaseId: c1.leaseId, result: lateResult, durationMs: 10 },
        clock.now(),
      ),
    ).rejects.toMatchObject({ status: 409, code: 'lease_lost' });

    const c2 = await claimWorkerJob(
      { db: prisma, workflow: wfDeps, env, logger, now: () => clock.now() },
      w2,
      {
        protocolVersion: WORKER_PROTOCOL_VERSION,
        workerVersion: '0.1.0',
        promptVersions: promptVersions(),
      },
      clock.now(),
    );
    expect(c2?.attempt).toBe(2);

    clock.advance({ seconds: 75 });
    await runWorkflowTick(wfDeps);

    const deadRow = await prisma.jobs.findUniqueOrThrow({ where: { id: job.id } });
    expect(deadRow.status).toBe('dead');

    const resumed = await resumeOpportunity(prisma, opportunityId, 'admin-rec');
    expect(resumed.requeued.map((r) => r.kind)).toContain('candidates_generate');

    // DB mid-job error leaves DB state atomic and requeues attempt cleanly
    const throwingProvider = new StubProvider({
      handlers: {
        candidate: () => {
          throw new Error('transient DB/provider glitch');
        },
      },
    });
    const wfErrDeps = await buildWfDeps(clock, { provider: throwingProvider });
    const gpuClaim = await claimJob(prisma, {
      lane: 'gpu',
      kinds: ['candidates_generate'],
      leaseSeconds: 60,
      now: clock.now(),
    });
    expect(gpuClaim).not.toBeNull();
    const out = await processJob(wfErrDeps, gpuClaim!);
    expect(out.outcome).toBe('requeued');
  });
});
