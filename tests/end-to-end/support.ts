import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { PrismaClient } from '@prisma/client';
import type { Express } from 'express';
import { SignJWT } from 'jose';
import sharp from 'sharp';
import request from 'supertest';
import { StubProvider, type AiProvider, type ChannelsRegistry } from '@smb/shared';
import { createApp } from '../../apps/api/src/app.js';
import { createTokenVerifier, type TokenVerifier } from '../../apps/api/src/auth/index.js';
import { championshipDetector } from '../../apps/api/src/championship/index.js';
import { buildConfigSet, loadConfigSet, readConfigDir } from '../../apps/api/src/config/loader.js';
import { syncConfigs } from '../../apps/api/src/config/sync.js';
import { syncSources } from '../../apps/api/src/config/sources-sync.js';
import { loadEnv, type Env } from '../../apps/api/src/env.js';
import { DetectorRegistry, runEventPoll } from '../../apps/api/src/events/index.js';
import { loadTemplates } from '../../apps/api/src/graphics/registry.js';
import { HttpImageDownloader, createImageRuntimes } from '../../apps/api/src/images/index.js';
import { createLogger } from '../../apps/api/src/logger.js';
import {
  XClient,
  XPublisher,
  effectivePublishMode,
  publishDue,
  type ChannelPublisher,
  type PublishDeps,
} from '../../apps/api/src/publishing/index.js';
import { buildResolvers, runSchedulerTick } from '../../apps/api/src/scheduling/index.js';
import { PrismaSourceRecordStore, createSourceGateway } from '../../apps/api/src/sources/index.js';
import { InMemoryObjectStore } from '../../apps/api/src/storage/index.js';
import {
  runAvailableJobs,
  runWorkflowTick,
  type WorkflowDeps,
} from '../../apps/api/src/workflow/index.js';
import { createClock, type VirtualClock } from '../support/clock.js';
import { FakeXServer } from '../support/fake-x.js';
import { freshDb } from '../support/harness.js';

export const E2E_SECRETS = {
  jwtSecret: 'e2e-test-jwt-secret-0123456789abcdef-e2e-secret',
  xApiKey: 'E2E_X_API_KEY_SECRET_VAL',
  xApiSecret: 'E2E_X_API_SECRET_VAL',
  xAccessToken: 'E2E_X_ACCESS_TOKEN_VAL',
  xAccessTokenSecret: 'E2E_X_ACCESS_SECRET_VAL',
};

/** An upcoming Lichess broadcast the fake server lists (module 1.22). */
export interface FakeBroadcast {
  id: string;
  name: string;
  startsAt: number;
  location?: string;
  tier: number;
}

export interface FakeLichessState {
  /** Upcoming broadcasts, listed at /api/broadcast. */
  broadcasts: FakeBroadcast[];
  /** Real puzzle responses by theme. Each request takes the next one, wrapping round. */
  puzzles: Record<string, unknown[]>;
  puzzleRequests: string[];
  statusOverride?: number;
  retryAfterSeconds?: number;
  tourId: string;
  roundId: string;
  white: string;
  black: string;
  result: string;
  finished: boolean;
}

export interface FakeWikimediaState {
  mode: 'accepted' | 'rejected' | 'empty' | 'status_500';
}

export async function createE2eHarness(
  opts: {
    providerMode?: 'stub' | 'worker';
    enableFacebook?: boolean;
    publishMode?: 'dry_run' | 'sandbox';
  } = {},
) {
  const pgc = await freshDb();
  const dbUrl = (await import('vitest')).inject('dbUrl');
  const prisma = new PrismaClient({ datasourceUrl: `${dbUrl}?schema=smb` });

  const raw = readConfigDir();
  if (opts.enableFacebook) {
    const chJson = raw.channels as { channels: Array<{ id: string; enabled: boolean }> };
    for (const c of chJson.channels) {
      if (c.id === 'facebook') c.enabled = true;
    }
  }
  const configSet = buildConfigSet(raw);
  await syncSources(prisma, configSet.sources);
  await syncConfigs(prisma, configSet);

  const channels: ChannelsRegistry = configSet.channels;
  const clock: VirtualClock = createClock(new Date(Date.now() + 5000));
  const store = new InMemoryObjectStore();
  const logLines: string[] = [];

  const env: Env = loadEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'debug',
    SMB_PUBLISH_MODE: opts.publishMode ?? 'sandbox',
    SMB_ALLOW_LIVE_PUBLISH: 'false',
    SMB_AI_PROVIDER: opts.providerMode ?? 'stub',
    SMB_WORKER_LEASE_SECONDS: '60',
    XLCHESS_JWT_SECRET: E2E_SECRETS.jwtSecret,
    XLCHESS_JWT_ISSUER: 'xlchess',
    XLCHESS_JWT_AUDIENCE: 'smb',
    X_API_KEY: E2E_SECRETS.xApiKey,
    X_API_SECRET: E2E_SECRETS.xApiSecret,
    X_ACCESS_TOKEN: E2E_SECRETS.xAccessToken,
    X_ACCESS_TOKEN_SECRET: E2E_SECRETS.xAccessTokenSecret,
    X_USER_ID: '12345678',
    X_PUBLISH_TIMEOUT_SECONDS: '1',
    X_RECONCILE_DELAY_SECONDS: '60',
    X_RECONCILE_MAX_LOOKUPS: '3',
  });

  const logger = createLogger(
    env,
    new Writable({
      write(chunk, _enc, cb) {
        logLines.push(chunk.toString());
        cb();
      },
    }),
  );

  // Reference portraits converted from tests/fixtures/images/reference/ to crisp portrait JPEGs
  const root = join(import.meta.dirname, '../..');
  const refA = readFileSync(join(root, 'tests/fixtures/images/reference/player-a.png'));
  const refB = readFileSync(join(root, 'tests/fixtures/images/reference/player-b.png'));
  const jpegA = new Uint8Array(await sharp(refA).jpeg({ quality: 92 }).toBuffer());
  const jpegB = new Uint8Array(await sharp(refB).jpeg({ quality: 92 }).toBuffer());

  const lichessState: FakeLichessState = {
    broadcasts: [],
    puzzles: {},
    puzzleRequests: [],
    tourId: 'XtrsoyoQ',
    roundId: 'R1e2e001',
    white: 'Gukesh D',
    black: 'Sindarov J',
    result: '1-0',
    finished: true,
  };

  const lichessServer = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (lichessState.statusOverride) {
      if (lichessState.retryAfterSeconds) {
        res.setHeader('retry-after', String(lichessState.retryAfterSeconds));
      }
      res.writeHead(lichessState.statusOverride, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `HTTP ${lichessState.statusOverride}` }));
      return;
    }
    const fakeBroadcast = (b: FakeBroadcast) => ({
      tour: {
        id: b.id,
        name: b.name,
        slug: b.id,
        url: `https://lichess.org/broadcast/${b.id}/${b.id}`,
        tier: b.tier,
        dates: [b.startsAt, b.startsAt + 9 * 86_400_000],
        info: { format: '10-player round-robin', tc: '90 min + 30 sec', location: b.location },
      },
      rounds: [
        {
          id: `${b.id}r1`,
          name: 'Round 1',
          slug: 'round-1',
          startsAt: b.startsAt,
          url: `https://lichess.org/broadcast/${b.id}/round-1/${b.id}r1`,
        },
      ],
    });
    if (reqUrl.pathname === '/api/broadcast') {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end(lichessState.broadcasts.map((b) => JSON.stringify(fakeBroadcast(b))).join('\n'));
      return;
    }
    const listed = lichessState.broadcasts.find(
      (b) => reqUrl.pathname === `/api/broadcast/${b.id}` || reqUrl.pathname === `/api/broadcast/${b.id}.pgn`,
    );
    if (listed) {
      if (reqUrl.pathname.endsWith('.pgn')) {
        res.writeHead(200, { 'content-type': 'application/x-chess-pgn' });
        res.end('');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(fakeBroadcast(listed)));
      }
      return;
    }
    if (reqUrl.pathname === '/api/puzzle/next') {
      const angle = reqUrl.searchParams.get('angle') ?? '';
      lichessState.puzzleRequests.push(angle);
      const list = lichessState.puzzles[angle] ?? [];
      if (list.length === 0) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'no puzzle' }));
        return;
      }
      const next = list.shift()!;
      list.push(next);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(next));
      return;
    }
    if (reqUrl.pathname.startsWith('/api/puzzle/')) {
      const id = reqUrl.pathname.slice('/api/puzzle/'.length);
      const all = Object.values(lichessState.puzzles).flat() as { puzzle: { id: string } }[];
      const found = all.find((p) => p.puzzle.id === id);
      res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(found ?? { error: 'not found' }));
      return;
    }
    const baseMs = clock.now().getTime();
    if (reqUrl.pathname === `/api/broadcast/${lichessState.tourId}`) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          tour: {
            id: lichessState.tourId,
            name: 'World Championship 2026',
            slug: 'wcc-2026',
            dates: [baseMs - 86_400_000, baseMs + 14 * 86_400_000],
          },
          rounds: [
            {
              id: lichessState.roundId,
              name: 'Round 1',
              slug: 'round-1',
              finished: lichessState.finished,
              ongoing: !lichessState.finished,
              startsAt: baseMs - 14_400_000,
              finishedAt: lichessState.finished ? baseMs - 600_000 : undefined,
              url: `https://lichess.org/broadcast/wcc-2026/round-1/${lichessState.roundId}`,
            },
          ],
        }),
      );
      return;
    }
    if (reqUrl.pathname.endsWith('.pgn')) {
      const pgn = [
        `[Event "Round 1: ${lichessState.white} - ${lichessState.black}"]`,
        `[Site "https://lichess.org/broadcast/wcc-2026/round-1/${lichessState.roundId}/game1"]`,
        '[Date "2026.11.20"]',
        '[Round "1.1"]',
        `[White "${lichessState.white}"]`,
        `[Black "${lichessState.black}"]`,
        `[Result "${lichessState.result}"]`,
        '[WhiteFideId "46616543"]',
        '[BlackFideId "14204118"]',
        '[TimeControl "90+30"]',
        '',
        `1. e4 e5 2. Nf3 Nc6 ${lichessState.result}`,
        '',
      ].join('\n');
      res.writeHead(200, { 'content-type': 'application/x-chess-pgn' });
      res.end(pgn);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  const wikiState: FakeWikimediaState = { mode: 'accepted' };
  const wikiServer = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (wikiState.mode === 'status_500') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'wikimedia error' }));
      return;
    }
    if (reqUrl.pathname === '/images/Gukesh.jpg') {
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end(jpegA);
      return;
    }
    if (reqUrl.pathname === '/images/Sindarov.jpg') {
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end(jpegB);
      return;
    }
    const action = reqUrl.searchParams.get('action');
    const list = reqUrl.searchParams.get('list');
    const srsearch = reqUrl.searchParams.get('srsearch') ?? '';
    const ids = reqUrl.searchParams.get('ids') ?? '';
    const titles = reqUrl.searchParams.get('titles') ?? '';

    if (action === 'query' && list === 'search') {
      if (wikiState.mode === 'empty') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ query: { search: [] } }));
        return;
      }
      if (srsearch.includes('46616543')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ query: { search: [{ ns: 0, title: 'Q28056817' }] } }));
        return;
      }
      if (srsearch.includes('14204118')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ query: { search: [{ ns: 0, title: 'Q28056818' }] } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ query: { search: [] } }));
      return;
    }

    if (action === 'wbgetentities') {
      res.writeHead(200, { 'content-type': 'application/json' });
      const fileName = ids === 'Q28056818' ? 'Sindarov_2026.jpg' : 'Gukesh_2026.jpg';
      res.end(
        JSON.stringify({
          entities: {
            [ids]: {
              claims: {
                P18: [
                  { rank: 'normal', mainsnak: { datavalue: { value: fileName, type: 'string' } } },
                ],
              },
            },
          },
        }),
      );
      return;
    }

    if (action === 'query' && reqUrl.searchParams.get('prop') === 'imageinfo') {
      const wantB = titles.includes('Sindarov');
      const isRejected = wikiState.mode === 'rejected';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          batchcomplete: true,
          query: {
            pages: [
              {
                pageid: wantB ? 102 : 101,
                ns: 6,
                title: wantB ? 'File:Sindarov_2026.jpg' : 'File:Gukesh_2026.jpg',
                imageinfo: [
                  {
                    url: wantB
                      ? 'https://upload.wikimedia.org/images/Sindarov.jpg'
                      : 'https://upload.wikimedia.org/images/Gukesh.jpg',
                    descriptionurl: wantB
                      ? 'https://commons.wikimedia.org/wiki/File:Sindarov_2026.jpg'
                      : 'https://commons.wikimedia.org/wiki/File:Gukesh_2026.jpg',
                    width: 1600,
                    height: 1200,
                    size: wantB ? jpegB.byteLength : jpegA.byteLength,
                    mime: 'image/jpeg',
                    extmetadata: isRejected
                      ? {
                          LicenseShortName: { value: 'CC BY-NC-SA 4.0' },
                          LicenseUrl: {
                            value: 'https://creativecommons.org/licenses/by-nc-sa/4.0/',
                          },
                          Artist: { value: 'Restricted Photog' },
                          AttributionRequired: { value: 'true' },
                          NonFree: { value: 'true' },
                        }
                      : {
                          LicenseShortName: { value: 'CC BY-SA 4.0' },
                          LicenseUrl: { value: 'https://creativecommons.org/licenses/by-sa/4.0' },
                          Artist: { value: 'ChessPhotog' },
                          AttributionRequired: { value: 'true' },
                        },
                  },
                ],
              },
            ],
          },
        }),
      );
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ query: {} }));
  });

  await Promise.all([
    new Promise<void>((r) => lichessServer.listen(0, '127.0.0.1', r)),
    new Promise<void>((r) => wikiServer.listen(0, '127.0.0.1', r)),
  ]);
  const lichessAddr = lichessServer.address() as { port: number };
  const wikiAddr = wikiServer.address() as { port: number };

  const fakeX = new FakeXServer();
  await fakeX.start();

  const routedFetch: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(rawUrl);
    let target = rawUrl;
    if (u.hostname === 'lichess.org') {
      target = `http://127.0.0.1:${lichessAddr.port}${u.pathname}${u.search}`;
    } else if (
      u.hostname === 'commons.wikimedia.org' ||
      u.hostname === 'upload.wikimedia.org' ||
      u.hostname === 'www.wikidata.org'
    ) {
      target = `http://127.0.0.1:${wikiAddr.port}${u.pathname}${u.search}`;
    }
    return globalThis.fetch(target, init);
  };

  const gateway = createSourceGateway(configSet.sources, new PrismaSourceRecordStore(prisma), {
    fetchImpl: routedFetch,
    now: () => clock.now(),
    sleep: async () => {},
  });
  const imageRuntimes = createImageRuntimes(configSet.sources, {
    userAgent: 'smb-e2e/1.0',
    fetchImpl: routedFetch,
    sleep: async () => {},
  });
  const downloader = new HttpImageDownloader({
    userAgent: 'smb-e2e/1.0',
    fetchImpl: routedFetch,
  });

  let activeProvider: AiProvider | undefined =
    opts.providerMode === 'worker' ? undefined : new StubProvider();

  const workflowDeps: WorkflowDeps = {
    db: prisma,
    store,
    channels,
    logger,
    gateway,
    sources: configSet.sources,
    templates: loadTemplates(),
    imageRuntimes,
    downloader,
    allowShareAlike: true,
    get provider() {
      return activeProvider;
    },
    now: () => clock.now(),
    leaseSeconds: { server: 60, gpu: 30 },
  };

  const resolvers = buildResolvers({ db: prisma, gateway });
  const detectors = new DetectorRegistry();
  detectors.register(
    championshipDetector({
      db: prisma,
      gateway,
      registry: configSet.sources,
      resolvers,
      logger,
      stabilitySeconds: 0,
    }),
  );

  const xClient = new XClient({
    baseUrl: fakeX.baseUrl,
    creds: {
      apiKey: E2E_SECRETS.xApiKey,
      apiSecret: E2E_SECRETS.xApiSecret,
      accessToken: E2E_SECRETS.xAccessToken,
      accessTokenSecret: E2E_SECRETS.xAccessTokenSecret,
    },
    timeoutMs: 300,
  });
  const xPublisher = new XPublisher({
    client: xClient,
    userId: '12345678',
    username: 'smb_bot',
  });
  const extraPublishers: Record<string, ChannelPublisher> = {};
  const publishHooks: { onAfterSend?: (pubId: string) => void | Promise<void> } = {};
  const modeOf = () => effectivePublishMode(prisma, env);

  const makePublishDeps = (): PublishDeps => ({
    db: prisma,
    store,
    channels,
    env,
    modeOf,
    publishers: { x: xPublisher, ...extraPublishers },
    logger,
    now: () => clock.now(),
    onAfterSend: (id) => publishHooks.onAfterSend?.(id),
  });

  const jwtKey = new TextEncoder().encode(E2E_SECRETS.jwtSecret);
  const verifier: TokenVerifier = createTokenVerifier({
    alg: 'HS256',
    key: jwtKey,
    issuer: 'xlchess',
    audience: 'smb',
    userIdClaim: 'sub',
  });

  const app: Express = createApp({
    env,
    logger,
    review: {
      verifier,
      read: { db: prisma, store, channels, signedUrlSeconds: 300, now: () => clock.now() },
      act: {
        db: prisma,
        store,
        channels,
        publishModeOf: modeOf,
        now: () => clock.now(),
      },
    },
    publishing: { ...makePublishDeps(), logger },
    scheduling: { verifier, db: prisma, resolvers, logger },
    championships: {
      verifier,
      db: prisma,
      gateway,
      registry: configSet.sources,
      resolvers,
      detectors,
      logger,
    },
    events: { verifier, db: prisma, detectors, logger },
    workflow: { verifier, db: prisma },
    metrics: {
      verifier,
      db: prisma,
      config: {
        timezone: 'UTC',
        requiredDailyVolume: 1,
        thresholds: { workerOfflineMinutes: 10, pollerFailures: 3, reviewWaitHours: 6 },
      },
      now: () => clock.now(),
    },
    worker: { db: prisma, workflow: workflowDeps, env, logger, now: () => clock.now() },
    admin: { verifier, db: prisma, configSet, env, now: () => clock.now() },
  });

  const apiServer: Server = createServer(app);
  await new Promise<void>((r) => apiServer.listen(0, '127.0.0.1', r));
  const apiAddr = apiServer.address() as { port: number };
  const serverUrl = `http://127.0.0.1:${apiAddr.port}`;

  async function mintJwt(role: 'reviewer' | 'admin', sub = `${role}-e2e`): Promise<string> {
    return new SignJWT({ smb_role: role })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('xlchess')
      .setAudience('smb')
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(jwtKey);
  }

  async function driveUntil(
    predicate: () => Promise<boolean> | boolean,
    optsDrive: { maxSteps?: number; stepSeconds?: number; withPublish?: boolean } = {},
  ): Promise<void> {
    const maxSteps = optsDrive.maxSteps ?? 40;
    const stepSeconds = optsDrive.stepSeconds ?? 30;
    for (let i = 0; i < maxSteps; i++) {
      if (await predicate()) return;
      await runSchedulerTick({ db: prisma, resolvers, logger, now: () => clock.now() });
      await runEventPoll({ db: prisma, detectors, logger }, { now: clock.now() });
      await runWorkflowTick(workflowDeps);
      await runAvailableJobs(workflowDeps, { budget: 10, concurrency: 1 });
      if (optsDrive.withPublish !== false) {
        await publishDue(makePublishDeps());
      }
      if (await predicate()) return;
      clock.advance({ seconds: stepSeconds });
    }
    throw new Error(`driveUntil timed out after ${maxSteps} steps`);
  }

  async function registerAndStartMatch(cycleKey = 'wcc-e2e-2026'): Promise<string> {
    const token = await mintJwt('admin');
    const created = await request(app)
      .post('/v1/championships')
      .set('Authorization', `Bearer ${token}`)
      .send({
        cycleKey,
        title: 'FIDE World Championship 2026',
        officialUrl: 'https://fide.com/wcc-2026',
        venue: 'Singapore',
        scheduledStart: new Date(clock.now().getTime() - 86_400_000).toISOString(),
        scheduledEnd: new Date(clock.now().getTime() + 14 * 86_400_000).toISOString(),
        totalGames: 14,
        playerA: { name: 'Gukesh D', fideId: '46616543', title: 'GM', federation: 'IND' },
        playerB: { name: 'Sindarov J', fideId: '14204118', title: 'GM', federation: 'UZB' },
        sourceEventRefs: { D3: lichessState.tourId },
      })
      .expect(201);

    const id = created.body.cycle.id as string;
    await request(app)
      .post(`/v1/championships/${id}/phase`)
      .set('Authorization', `Bearer ${token}`)
      .send({ phase: 'tournament', reason: 'Round 1 started' })
      .expect(200);
    return id;
  }

  async function confirmGame(cycleId: string, gameNumber = 1, result = '1-0') {
    const token = await mintJwt('admin');
    await request(app)
      .post(`/v1/championships/${cycleId}/games/classical/${gameNumber}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .send({ result, attested: true, whitePlayer: 'a' })
      .expect(200);
    await request(app)
      .post(`/v1/championships/${cycleId}/sync`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
  }

  return {
    pgc,
    prisma,
    store,
    env,
    configSet,
    channels,
    clock,
    app,
    serverUrl,
    logger,
    logLines,
    fakeX,
    lichessState,
    wikiState,
    workflowDeps,
    resolvers,
    detectors,
    extraPublishers,
    publishHooks,
    makePublishDeps,
    setProvider(p: AiProvider | undefined) {
      activeProvider = p;
    },
    mintJwt,
    driveUntil,
    registerAndStartMatch,
    confirmGame,
    async stop() {
      await Promise.all([
        new Promise<void>((r) => apiServer.close(() => r())),
        new Promise<void>((r) => lichessServer.close(() => r())),
        new Promise<void>((r) => wikiServer.close(() => r())),
        fakeX.stop(),
      ]);
      await prisma.$disconnect();
      await pgc.end();
    },
  };
}

export type E2eHarness = Awaited<ReturnType<typeof createE2eHarness>>;

export { loadConfigSet };
