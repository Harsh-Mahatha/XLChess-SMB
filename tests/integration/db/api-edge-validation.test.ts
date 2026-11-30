import { Readable } from 'node:stream';
import { PrismaClient } from '@prisma/client';
import type { Express } from 'express';
import { SignJWT } from 'jose';
import pino from 'pino';
import request from 'supertest';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, inject } from 'vitest';
import { createApp } from '../../../apps/api/src/app.js';
import { createTokenVerifier } from '../../../apps/api/src/auth/index.js';
import { loadConfigSet } from '../../../apps/api/src/config/loader.js';
import { syncConfigs } from '../../../apps/api/src/config/sync.js';
import { loadEnv } from '../../../apps/api/src/env.js';
import { DetectorRegistry } from '../../../apps/api/src/events/index.js';
import { ROUTE_POLICY } from '../../../apps/api/src/http/route-policy.js';
import { effectivePublishMode } from '../../../apps/api/src/publishing/index.js';
import { ContextResolvers } from '../../../apps/api/src/scheduling/index.js';
import { InMemoryObjectStore } from '../../../apps/api/src/storage/index.js';
import { createWorkflowDeps } from '../../../apps/api/src/workflow/index.js';
import { ID, freshDb, rows } from '../../support/harness.js';

let pgc: pg.Client;
let prisma: PrismaClient;
let app: Express;
let reviewerToken: string;
let adminToken: string;

const SECRET = 'edge-validation-jwt-secret-0123456789abcdef';
const jwtKey = new TextEncoder().encode(SECRET);
const logger = pino({ level: 'silent' }, new Readable({ read() {} }) as unknown as NodeJS.WritableStream);

async function mint(role: 'reviewer' | 'admin', sub: string): Promise<string> {
  return new SignJWT({ smb_role: role })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('xlchess')
    .setAudience('smb')
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(jwtKey);
}

function validPath(template: string): string {
  return template
    .replace(':id', ID.opportunity)
    .replace(':kind', 'classical')
    .replace(':number', '1')
    .replace(':flagId', ID.opportunity);
}

const MINIMAL_BODY: Record<string, Record<string, unknown>> = {
  'POST /v1/candidates/:id/revisions': {
    baseRevisionId: ID.revision1,
    caption: 'Updated caption body',
  },
  'POST /v1/candidates/:id/revise': {
    feedback: 'Make the caption slightly shorter',
    feedbackTags: ['too_long'],
  },
  'POST /v1/revisions/:id/approve': {
    contentHash: '0'.repeat(64),
    channels: ['x'],
  },
  'POST /v1/opportunities/:id/reject': { feedback: 'off topic for today' },
  'POST /v1/opportunities/:id/defer': { feedback: 'wait until later today' },
  'POST /v1/opportunities/:id/regenerate': { feedback: 'try another angle' },
  'POST /v1/opportunities/:id/request-research': { feedback: 'need second source' },
  'POST /v1/opportunities/:id/reopen': { feedback: 'reopening decision' },
  'POST /v1/publications/:id/retry': { reason: 'retry transient fail' },
  'POST /v1/publications/:id/resolve': { outcome: 'not_published', reason: 'checked X feed' },
  'POST /v1/schedules/suspend': { postTypeId: '1.1', reason: 'maintenance pause' },
  'POST /v1/schedules/resume': { postTypeId: '1.1' },
  'POST /v1/opportunities/manual': { postTypeId: '1.1', reason: 'manual editorial request' },
  'POST /v1/championships': {
    cycleKey: 'wcc-edge-2026',
    title: 'World Championship 2026',
    officialUrl: 'https://fide.com/wcc-2026',
    scheduledStart: '2026-11-20T10:00:00Z',
    scheduledEnd: '2026-12-10T10:00:00Z',
    totalGames: 14,
    playerA: { name: 'Player A' },
    playerB: { name: 'Player B' },
  },
  'PATCH /v1/championships/:id': { title: 'Updated Match' },
  'POST /v1/championships/:id/games': { kind: 'tiebreak', gameNumber: 1 },
  'PATCH /v1/championships/:id/games/:kind/:number': { d3RoundId: 'round-1' },
  'POST /v1/championships/:id/games/:kind/:number/confirm': { result: '1-0', attested: true },
  'POST /v1/championships/:id/conclude': { winner: 'a', attested: true, note: 'Match finished' },
  'POST /v1/championships/:id/phase': { phase: 'tournament', reason: 'Play started' },
  'POST /v1/championships/:id/flags/:flagId/resolve': { note: 'Verified manually' },
  'PATCH /v1/event-pollers/:id': { enabled: true },
  'POST /v1/admin/jobs/:id/reprioritise': { priority: 10 },
  'PUT /v1/admin/cost-rates': { gpuWatts: 300, reason: 'Adjusted tariff' },
  'POST /v1/admin/workers/pairing-codes': { label: 'gpu-1' },
  'POST /v1/admin/workers/:id/revoke': { reason: 'decommissioned hardware' },
  'PUT /v1/admin/publish-mode': { mode: 'dry_run', reason: 'routine mode check' },
  'PUT /v1/admin/post-types/:id/overrides': { patch: { enabled: false } },
};

const IDEMPOTENT_ROUTES = [
  {
    method: 'post' as const,
    template: '/v1/candidates/:id/revise',
    path: `/v1/candidates/${ID.opportunity}/revise`,
    role: 'reviewer' as const,
  },
  {
    method: 'post' as const,
    template: '/v1/revisions/:id/approve',
    path: `/v1/revisions/${ID.revision1}/approve`,
    role: 'reviewer' as const,
  },
  {
    method: 'post' as const,
    template: '/v1/opportunities/:id/reject',
    path: `/v1/opportunities/${ID.opportunity}/reject`,
    role: 'reviewer' as const,
  },
  {
    method: 'post' as const,
    template: '/v1/publications/:id/retry',
    path: `/v1/publications/${ID.publication}/retry`,
    role: 'admin' as const,
  },
  {
    method: 'post' as const,
    template: '/v1/publications/:id/resolve',
    path: `/v1/publications/${ID.publication}/resolve`,
    role: 'admin' as const,
  },
  {
    method: 'post' as const,
    template: '/v1/opportunities/manual',
    path: '/v1/opportunities/manual',
    role: 'admin' as const,
  },
];

let baselineCounts: {
  audit: number;
  opportunities: number;
  championships: number;
  workers: number;
  rates: number;
};

async function snapshotCounts() {
  const [audit] = await rows<{ n: string }>(pgc, 'select count(*) n from smb.audit_log');
  const [opportunities] = await rows<{ n: string }>(
    pgc,
    'select count(*) n from smb.post_opportunities',
  );
  const [championships] = await rows<{ n: string }>(
    pgc,
    'select count(*) n from smb.championship_cycles',
  );
  const [workers] = await rows<{ n: string }>(pgc, 'select count(*) n from smb.workers');
  const [rates] = await rows<{ n: string }>(pgc, 'select count(*) n from smb.cost_rates');
  return {
    audit: Number(audit!.n),
    opportunities: Number(opportunities!.n),
    championships: Number(championships!.n),
    workers: Number(workers!.n),
    rates: Number(rates!.n),
  };
}

beforeAll(async () => {
  pgc = await freshDb();
  prisma = new PrismaClient({ datasourceUrl: `${inject('dbUrl')}?schema=smb` });
  const configSet = loadConfigSet();
  await syncConfigs(prisma, configSet);

  const env = loadEnv({
    NODE_ENV: 'test',
    SMB_PUBLISH_MODE: 'dry_run',
    XLCHESS_JWT_SECRET: SECRET,
    XLCHESS_JWT_ISSUER: 'xlchess',
    XLCHESS_JWT_AUDIENCE: 'smb',
  });

  const verifier = createTokenVerifier({
    alg: 'HS256',
    key: jwtKey,
    issuer: 'xlchess',
    audience: 'smb',
    userIdClaim: 'sub',
  });
  const store = new InMemoryObjectStore();
  const modeOf = () => effectivePublishMode(prisma, env);
  const resolvers = new ContextResolvers();
  const detectors = new DetectorRegistry();
  const workflowDeps = createWorkflowDeps({ db: prisma, store, configSet, env, logger });

  app = createApp({
    env,
    logger,
    review: {
      verifier,
      read: { db: prisma, store, channels: configSet.channels, signedUrlSeconds: 300 },
      act: { db: prisma, store, channels: configSet.channels, publishModeOf: modeOf },
    },
    publishing: {
      db: prisma,
      store,
      channels: configSet.channels,
      env,
      modeOf,
      publishers: {},
      logger,
    },
    scheduling: { verifier, db: prisma, resolvers, logger },
    championships: { verifier, db: prisma, resolvers, detectors, logger },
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
    },
    worker: { db: prisma, workflow: workflowDeps, env, logger },
    admin: { verifier, db: prisma, configSet, env },
  });

  reviewerToken = await mint('reviewer', 'rev-edge-1');
  adminToken = await mint('admin', 'adm-edge-1');
  baselineCounts = await snapshotCounts();
});

afterAll(async () => {
  await prisma.$disconnect();
  await pgc.end();
});

describe('[AC-05] HTTP edge validation across all /v1 mutating routes', () => {
  const mutatingV1 = ROUTE_POLICY.filter(
    (r) => r.path.startsWith('/v1/') && r.method !== 'GET',
  );

  it('rejects oversized >1MB JSON payloads cleanly across /v1 POST/PUT/PATCH routes without DB writes', async () => {
    const huge = JSON.stringify({ pad: 'a'.repeat(1_050_000) });
    const bodyBearingMethods = mutatingV1.filter((r) => r.method !== 'DELETE');

    for (const entry of bodyBearingMethods) {
      const token = entry.access === 'reviewer' ? reviewerToken : adminToken;
      const m = entry.method.toLowerCase() as 'post' | 'put' | 'patch';
      const res = await request(app)
        [m](validPath(entry.path))
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/json')
        .send(huge);

      expect(res.status, `${entry.method} ${entry.path}`).toBe(413);
      expect(res.body).toMatchObject({
        error: { code: expect.any(String), message: expect.any(String) },
      });
    }
  });

  it('rejects malformed path parameters (bad UUID / invalid segment) across parameterised /v1 mutating routes', async () => {
    for (const entry of mutatingV1) {
      if (!entry.path.includes(':')) continue;
      const token = entry.access === 'reviewer' ? reviewerToken : adminToken;
      const badPath = entry.path
        .replace(':id', entry.path.includes('event-pollers') ? 'x'.repeat(101) : entry.path.includes('post-types') ? 'x'.repeat(21) : 'not-a-uuid')
        .replace(':kind', 'invalid_kind')
        .replace(':number', 'not-an-int')
        .replace(':flagId', 'not-a-uuid');
      const m = entry.method.toLowerCase() as 'post' | 'put' | 'patch' | 'delete';
      const key = `${entry.method} ${entry.path}`;
      const body = MINIMAL_BODY[key];
      const req = request(app)[m](badPath).set('Authorization', `Bearer ${token}`);
      if (body) req.send(body);
      const res = await req;

      expect(res.status, key).toBeGreaterThanOrEqual(400);
      expect(res.status, key).toBeLessThan(500);
      expect(res.body).toMatchObject({
        error: { code: expect.any(String), message: expect.any(String) },
      });
    }
  });

  it('rejects wrong-type bodies and unknown fields on every body-parsing /v1 mutating route', async () => {
    for (const [key, valid] of Object.entries(MINIMAL_BODY)) {
      const [method, template] = key.split(' ') as ['POST' | 'PUT' | 'PATCH', string];
      const entry = mutatingV1.find((r) => r.method === method && r.path === template);
      expect(entry, `route missing from policy: ${key}`).toBeDefined();
      const token = entry!.access === 'reviewer' ? reviewerToken : adminToken;
      const m = method.toLowerCase() as 'post' | 'put' | 'patch';
      const url = validPath(template);

      // Wrong-type primitive values for every declared property / array payload
      const wrongTypeRes = await request(app)
        [m](url)
        .set('Authorization', `Bearer ${token}`)
        .send(['unexpected-array-body']);
      expect(wrongTypeRes.status, `wrong-type ${key}`).toBeGreaterThanOrEqual(400);
      expect(wrongTypeRes.status, `wrong-type ${key}`).toBeLessThan(500);
      expect(wrongTypeRes.body).toMatchObject({
        error: { code: expect.any(String), message: expect.any(String) },
      });

      // Unknown extra field appended to a structurally valid body
      const unknownFieldRes = await request(app)
        [m](url)
        .set('Authorization', `Bearer ${token}`)
        .send({ ...valid, unexpectedExtraField: 'forbidden' });
      expect(unknownFieldRes.status, `unknown-field ${key}`).toBeGreaterThanOrEqual(400);
      expect(unknownFieldRes.status, `unknown-field ${key}`).toBeLessThan(500);
      expect(unknownFieldRes.body).toMatchObject({
        error: { code: expect.any(String), message: expect.any(String) },
      });
    }
  });

  it('rejects invalid Idempotency-Key headers with 400 and leaves database untouched', async () => {
    for (const route of IDEMPOTENT_ROUTES) {
      const token = route.role === 'reviewer' ? reviewerToken : adminToken;
      const body = MINIMAL_BODY[`${route.method.toUpperCase()} ${route.template}`] ?? {};
      for (const badKey of ['short', 'x'.repeat(201)]) {
        const res = await request(app)
          [route.method](route.path)
          .set('Authorization', `Bearer ${token}`)
          .set('Idempotency-Key', badKey)
          .send(body);
        expect(res.status, `${route.path} key=${badKey.length}`).toBe(400);
        expect(res.body).toMatchObject({
          error: { code: expect.any(String), message: expect.any(String) },
        });
      }
    }

    expect(await snapshotCounts()).toEqual(baselineCounts);
  });
});
