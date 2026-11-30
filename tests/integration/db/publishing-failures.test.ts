import { Writable } from 'node:stream';
import { PrismaClient } from '@prisma/client';
import type { Express } from 'express';
import { SignJWT } from 'jose';
import sharp from 'sharp';
import request from 'supertest';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, inject } from 'vitest';
import type { ChannelsRegistry } from '@smb/shared';
import { createApp } from '../../../apps/api/src/app.js';
import { verifyOriginal } from '../../../apps/api/src/assets/index.js';
import { createTokenVerifier, type TokenVerifier } from '../../../apps/api/src/auth/index.js';
import {
  buildConfigSet,
  loadConfigSet,
  readConfigDir,
} from '../../../apps/api/src/config/loader.js';
import { syncConfigs } from '../../../apps/api/src/config/sync.js';
import { loadEnv, type Env } from '../../../apps/api/src/env.js';
import { DetectorRegistry } from '../../../apps/api/src/events/index.js';
import { revisionHash } from '../../../apps/api/src/generation/index.js';
import {
  SAMPLE_DATA,
  loadTemplates,
  renderGraphic,
  type RenderDeps,
} from '../../../apps/api/src/graphics/index.js';
import { createLogger } from '../../../apps/api/src/logger.js';
import { healthReport } from '../../../apps/api/src/metrics/health.js';
import {
  PublishError,
  XClient,
  XPublisher,
  effectivePublishMode,
  publishDue,
  publishPublication,
  reconcilePublication,
  type PublishDeps,
  type SocialPublisher,
} from '../../../apps/api/src/publishing/index.js';
import {
  approveRevision,
  type ActionContext,
  type ReviewActor,
} from '../../../apps/api/src/review/index.js';
import { ContextResolvers } from '../../../apps/api/src/scheduling/index.js';
import {
  BUCKETS,
  InMemoryObjectStore,
  contentPath,
  sha256Hex,
} from '../../../apps/api/src/storage/index.js';
import { createWorkflowDeps } from '../../../apps/api/src/workflow/index.js';
import { createClock } from '../../support/clock.js';
import { FakeXServer } from '../../support/fake-x.js';
import { ID, freshDb } from '../../support/harness.js';
import { syntheticPhoto } from '../../unit/images/pictures.js';

let pgc: pg.Client;
let prisma: PrismaClient;
let store: InMemoryObjectStore;
let renderDeps: RenderDeps;
let channels: ChannelsRegistry;
let multiChannels: ChannelsRegistry;
let app: Express;
let verifier: TokenVerifier;
let xPublisher: XPublisher;
let env: Env;
const fakeX = new FakeXServer();
const logLines: string[] = [];
let counter = 0;

const FAKE_CREDS = {
  apiKey: 'FAILURE_TEST_X_API_KEY_SECRET_1111',
  apiSecret: 'FAILURE_TEST_X_API_SECRET_2222',
  accessToken: 'FAILURE_TEST_X_ACCESS_TOKEN_3333',
  accessTokenSecret: 'FAILURE_TEST_X_ACCESS_SECRET_4444',
};
const JWT_SECRET = 'publishing-failures-jwt-secret-0123456789abcdef';
const jwtKey = new TextEncoder().encode(JWT_SECRET);
const alice: ReviewActor = { userId: 'rev-pub-1', role: 'reviewer' };

async function adminJwt(): Promise<string> {
  return new SignJWT({ smb_role: 'admin' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('xlchess')
    .setAudience('smb')
    .setSubject('adm-pub-1')
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(jwtKey);
}

async function seedPhoto(width: number, height: number): Promise<string> {
  const base = await syntheticPhoto(width, height, 'jpeg');
  const bytes = new Uint8Array(
    await sharp(base).linear(1, ++counter).jpeg({ quality: 95 }).toBuffer(),
  );
  const sha256 = sha256Hex(bytes);
  const path = contentPath(sha256, 'jpg');
  await store.put(BUCKETS.originals, path, bytes, 'image/jpeg');
  const row = await prisma.media_assets.create({
    data: {
      kind: 'original',
      bucket: BUCKETS.originals,
      path,
      sha256,
      mime: 'image/jpeg',
      size_bytes: bytes.byteLength,
      width,
      height,
      source_url: 'https://upload.wikimedia.org/x.jpg',
      image_source_id: 'I1',
      opportunity_id: ID.opportunity,
    },
  });
  await prisma.media_licenses.create({
    data: {
      asset_id: row.id,
      original_url: 'https://upload.wikimedia.org/x.jpg',
      source_page_url: 'https://commons.wikimedia.org/wiki/File:X.jpg',
      photographer: 'A. Photographer',
      licence_type: 'CC BY-SA',
      licence_version: '4.0',
      licence_url: 'https://creativecommons.org/licenses/by-sa/4.0/',
      commercial_use_allowed: true,
      modifications_allowed: true,
      attribution_required: true,
      attribution_text: 'Photo: A. Photographer',
      share_alike: true,
      decision: 'accepted',
      decision_reason: 'ok',
      verified_at: new Date(),
      verified_by: 'test',
    },
  });
  await verifyOriginal({ db: prisma, store }, row.id, 'test');
  return row.id;
}

interface ApprovableFixture {
  opportunityId: string;
  packageId: string;
  candidateId: string;
  revisionId: string;
  hash: string;
  renderAssetId: string;
}

async function makeFixture(): Promise<ApprovableFixture> {
  const n = ++counter;
  const opp = await prisma.post_opportunities.create({
    data: {
      post_type_id: '1.1',
      post_config_id: ID.config,
      dedupe_key: `test:pub-fail:${n}`,
      trigger_kind: 'manual',
      status: 'awaiting_review',
    },
  });
  const pkg = await prisma.research_packages.create({
    data: { opportunity_id: opp.id, version: 1, status: 'complete' },
  });
  const claim = await prisma.research_claims.create({
    data: {
      package_id: pkg.id,
      claim_key: 'game.result',
      description: 'Round result',
      value: { result: '1-0' },
      verification: 'verified',
    },
  });
  const rec = await prisma.source_records.create({
    data: {
      source_id: 'D1',
      url: `https://example.org/pub-fail/${n}`,
      retrieved_at: new Date(),
      payload_hash: sha256Hex(new TextEncoder().encode(`pf-${n}`)),
      normalised: {},
    },
  });
  await prisma.research_claim_sources.create({
    data: { claim_id: claim.id, source_record_id: rec.id },
  });
  const photoIds: [string, string] = [await seedPhoto(1600, 1000), await seedPhoto(900, 1200)];
  const c = await prisma.post_candidates.create({
    data: {
      opportunity_id: opp.id,
      research_package_id: pkg.id,
      slot: 'A',
      provider: 'stub',
      prompt_version: 'v1',
      validation: { passed: true },
      visual_plan: { template: 'player-vs-player' },
    },
  });
  const caption = `World Championship update #${n} — Gukesh wins.`;
  const headline = `Update #${n}`;
  const hash = revisionHash({
    headline,
    caption,
    channelTexts: { x: caption, facebook: caption },
    template: 'player-vs-player',
  });
  const rev = await prisma.post_revisions.create({
    data: {
      candidate_id: c.id,
      revision_no: 1,
      caption,
      channel_texts: { x: caption, facebook: caption },
      headline,
      alt_text: 'Gukesh and Sindarov',
      author_kind: 'ai',
      content_hash: hash,
      revision_claims: { create: [{ claim_id: claim.id }] },
    },
  });
  const rendered = await renderGraphic(renderDeps, {
    template: 'game-result',
    aspect: '16:9',
    candidateId: c.id,
    revisionId: rev.id,
    data: {
      ...SAMPLE_DATA['player-vs-player']!,
      photos: { photo_a: { assetId: photoIds[0] }, photo_b: { assetId: photoIds[1] } },
    },
  });
  return {
    opportunityId: opp.id,
    packageId: pkg.id,
    candidateId: c.id,
    revisionId: rev.id,
    hash,
    renderAssetId: rendered.assetId,
  };
}

function makeDeps(overrides: Partial<PublishDeps> = {}): PublishDeps {
  return {
    db: prisma,
    store,
    channels,
    env: {
      SMB_PUBLISH_MODE: 'sandbox',
      SMB_ALLOW_LIVE_PUBLISH: false,
      X_RECONCILE_DELAY_SECONDS: 60,
      X_RECONCILE_MAX_LOOKUPS: 5,
    },
    modeOf: async () => 'sandbox',
    publishers: { x: xPublisher },
    logger: createLogger(
      env,
      new Writable({
        write(chunk, _enc, cb) {
          logLines.push(chunk.toString());
          cb();
        },
      }),
    ),
    ...overrides,
  };
}

beforeAll(async () => {
  pgc = await freshDb();
  prisma = new PrismaClient({ datasourceUrl: `${inject('dbUrl')}?schema=smb` });
  store = new InMemoryObjectStore();
  renderDeps = { db: prisma, store, registry: loadTemplates() };

  const configSet = loadConfigSet();
  await syncConfigs(prisma, configSet);
  channels = configSet.channels;

  const rawMulti = readConfigDir();
  const chanJson = rawMulti.channels as { channels: Array<{ id: string; enabled: boolean }> };
  for (const ch of chanJson.channels) {
    if (ch.id === 'facebook') ch.enabled = true;
  }
  multiChannels = buildConfigSet(rawMulti).channels;

  env = loadEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'debug',
    SMB_PUBLISH_MODE: 'sandbox',
    SMB_ALLOW_LIVE_PUBLISH: 'false',
    XLCHESS_JWT_SECRET: JWT_SECRET,
    XLCHESS_JWT_ISSUER: 'xlchess',
    XLCHESS_JWT_AUDIENCE: 'smb',
    X_API_KEY: FAKE_CREDS.apiKey,
    X_API_SECRET: FAKE_CREDS.apiSecret,
    X_ACCESS_TOKEN: FAKE_CREDS.accessToken,
    X_ACCESS_TOKEN_SECRET: FAKE_CREDS.accessTokenSecret,
    X_USER_ID: '12345678',
  });

  verifier = createTokenVerifier({
    alg: 'HS256',
    key: jwtKey,
    issuer: 'xlchess',
    audience: 'smb',
    userIdClaim: 'sub',
  });

  await fakeX.start();
  const xClient = new XClient({
    baseUrl: fakeX.baseUrl,
    creds: FAKE_CREDS,
    timeoutMs: 250,
  });
  xPublisher = new XPublisher({ client: xClient, userId: '12345678', username: 'smb_bot' });

  const stream = new Writable({
    write(chunk, _enc, cb) {
      logLines.push(chunk.toString());
      cb();
    },
  });
  const logger = createLogger(env, stream);
  const modeOf = () => effectivePublishMode(prisma, env);
  const resolvers = new ContextResolvers();
  const detectors = new DetectorRegistry();
  const workflowDeps = createWorkflowDeps({ db: prisma, store, configSet, env, logger });

  app = createApp({
    env,
    logger,
    review: {
      verifier,
      read: { db: prisma, store, channels, signedUrlSeconds: 300 },
      act: { db: prisma, store, channels, publishModeOf: modeOf },
    },
    publishing: { ...makeDeps({ modeOf }), logger },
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
}, 180_000);

afterAll(async () => {
  await fakeX.stop();
  await prisma.$disconnect();
  await pgc.end();
});

describe('[AC-10][AC-11][AC-14] Publishing failures, reconciliation, retries & live-mode gates', () => {
  it('reconciles hang-before-create (absent -> retry -> 1 tweet) and hang-after-create (found -> 0 extra creates)', async () => {
    fakeX.reset();
    const ctx: ActionContext = { db: prisma, store, channels, publishMode: 'sandbox' };
    const clock = createClock(new Date());

    // 1. Tweet not stored before hang
    const f1 = await makeFixture();
    const a1 = await approveRevision(ctx, alice, {
      revisionId: f1.revisionId,
      contentHash: f1.hash,
      channels: ['x'],
    });
    const pub1 = a1.publications![0]!.id;
    fakeX.hangNextCreate = true;

    await publishDue(makeDeps({ now: () => clock.now() }));
    expect((await prisma.publications.findUniqueOrThrow({ where: { id: pub1 } })).status).toBe(
      'uncertain',
    );

    clock.advance({ minutes: 2 });
    await reconcilePublication(makeDeps({ now: () => clock.now() }), pub1);
    expect((await prisma.publications.findUniqueOrThrow({ where: { id: pub1 } })).status).toBe(
      'pending',
    );

    await publishDue(makeDeps({ now: () => clock.now() }));
    expect((await prisma.publications.findUniqueOrThrow({ where: { id: pub1 } })).status).toBe(
      'published',
    );
    expect(fakeX.tweets).toHaveLength(1);

    // 2. Tweet stored before hang
    fakeX.reset();
    const f2 = await makeFixture();
    const a2 = await approveRevision(ctx, alice, {
      revisionId: f2.revisionId,
      contentHash: f2.hash,
      channels: ['x'],
    });
    const pub2 = a2.publications![0]!.id;
    fakeX.acceptThenHangNextCreate = true;

    await publishDue(makeDeps({ now: () => clock.now() }));
    clock.advance({ minutes: 2 });
    await publishDue(makeDeps({ now: () => clock.now() }));

    expect((await prisma.publications.findUniqueOrThrow({ where: { id: pub2 } })).status).toBe(
      'published',
    );
    expect(fakeX.recorded.filter((r) => r.path === '/2/tweets')).toHaveLength(1);
    expect(fakeX.tweets).toHaveLength(1);
  });

  it('opens publications_uncertain alert when lookup fails repeatedly and clears via admin resolve endpoint', async () => {
    fakeX.reset();
    const ctx: ActionContext = { db: prisma, store, channels, publishMode: 'sandbox' };
    const f = await makeFixture();
    const approved = await approveRevision(ctx, alice, {
      revisionId: f.revisionId,
      contentHash: f.hash,
      channels: ['x'],
    });
    const pubId = approved.publications![0]!.id;

    await prisma.publications.update({ where: { id: pubId }, data: { status: 'publishing' } });
    await prisma.publications.update({
      where: { id: pubId },
      data: { status: 'uncertain', lookup_count: 4, retry_after: new Date() },
    });

    fakeX.failNextLookup = { status: 500, body: { error: 'upstream down' } };
    await reconcilePublication(makeDeps(), pubId);

    const hBefore = await healthReport(prisma, {
      workerOfflineMinutes: 10,
      pollerFailures: 3,
      reviewWaitHours: 6,
    });
    expect(hBefore.alerts.some((a) => a.key === 'publications_uncertain')).toBe(true);

    fakeX.tweets.push({
      id: 'manual-tweet-777',
      text: 'Manual post',
      created_at: new Date().toISOString(),
    });
    const token = await adminJwt();
    const resolved = await request(app)
      .post(`/v1/publications/${pubId}/resolve`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        outcome: 'published',
        externalId: 'manual-tweet-777',
        url: 'https://x.com/smb_bot/status/manual-tweet-777',
      })
      .expect(200);
    expect(resolved.body.publication.status).toBe('published');

    const hAfter = await healthReport(prisma, {
      workerOfflineMinutes: 10,
      pollerFailures: 3,
      reviewWaitHours: 6,
    });
    expect(hAfter.alerts.some((a) => a.key === 'publications_uncertain')).toBe(false);
  });

  it('respects 429 rate-limit reset via virtual clock and retries failed media upload with a fresh media ID', async () => {
    fakeX.reset();
    const clock = createClock(new Date());
    const ctx: ActionContext = { db: prisma, store, channels, publishMode: 'sandbox' };

    const f1 = await makeFixture();
    const a1 = await approveRevision(ctx, alice, {
      revisionId: f1.revisionId,
      contentHash: f1.hash,
      channels: ['x'],
    });
    const pub1 = a1.publications![0]!.id;
    const resetEpoch = Math.floor(clock.now().getTime() / 1000) + 120;
    fakeX.rateLimitNextCreate = { resetEpoch };

    await publishDue(makeDeps({ now: () => clock.now() }));
    const rlRow = await prisma.publications.findUniqueOrThrow({ where: { id: pub1 } });
    expect(rlRow.status).toBe('pending');
    expect(rlRow.attempt_count).toBe(0);

    clock.advance({ seconds: 30 });
    await publishDue(makeDeps({ now: () => clock.now() }));
    expect(fakeX.tweets).toHaveLength(0);

    clock.advance({ seconds: 120 });
    await publishDue(makeDeps({ now: () => clock.now() }));
    expect((await prisma.publications.findUniqueOrThrow({ where: { id: pub1 } })).status).toBe(
      'published',
    );
    expect(fakeX.tweets).toHaveLength(1);

    // Failed media upload: fresh upload happens on retry
    fakeX.reset();
    const f2 = await makeFixture();
    const a2 = await approveRevision(ctx, alice, {
      revisionId: f2.revisionId,
      contentHash: f2.hash,
      channels: ['x'],
    });
    const pub2 = a2.publications![0]!.id;
    fakeX.failNextUpload = { status: 503, body: { error: 'media service unavailable' } };

    await publishDue(makeDeps({ now: () => clock.now() }));
    expect((await prisma.publications.findUniqueOrThrow({ where: { id: pub2 } })).status).toBe(
      'pending',
    );
    expect(fakeX.tweets).toHaveLength(0);

    clock.advance({ minutes: 10 });
    await publishDue(makeDeps({ now: () => clock.now() }));
    expect((await prisma.publications.findUniqueOrThrow({ where: { id: pub2 } })).status).toBe(
      'published',
    );
    expect(fakeX.recorded.filter((r) => r.path === '/2/media/upload')).toHaveLength(2);
    expect(fakeX.tweets).toHaveLength(1);
  });

  it('redacts all OAuth secrets on permanent 401 failure across logs, DB & API responses', async () => {
    fakeX.reset();
    logLines.length = 0;
    const ctx: ActionContext = { db: prisma, store, channels, publishMode: 'sandbox' };
    const f = await makeFixture();
    const a = await approveRevision(ctx, alice, {
      revisionId: f.revisionId,
      contentHash: f.hash,
      channels: ['x'],
    });
    const pubId = a.publications![0]!.id;
    fakeX.failNextCreate = {
      status: 401,
      body: { detail: 'Unauthorized with invalid token' },
    };

    await publishDue(makeDeps());
    const pub = await prisma.publications.findUniqueOrThrow({
      where: { id: pubId },
      include: { publication_attempts: true },
    });
    expect(pub.status).toBe('failed');

    const token = await adminJwt();
    const detail = await request(app)
      .get(`/v1/publications/${pubId}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    const surface = [logLines.join('\n'), JSON.stringify(pub), JSON.stringify(detail.body)].join(
      '\n',
    );
    for (const secret of [
      FAKE_CREDS.apiKey,
      FAKE_CREDS.apiSecret,
      FAKE_CREDS.accessToken,
      FAKE_CREDS.accessTokenSecret,
      'oauth_signature',
    ]) {
      expect(surface).not.toContain(secret);
    }
  });

  it('handles concurrent publishDue calls and replayed publishPublication with exactly one tweet', async () => {
    fakeX.reset();
    const ctx: ActionContext = { db: prisma, store, channels, publishMode: 'sandbox' };
    const f = await makeFixture();
    const a = await approveRevision(ctx, alice, {
      revisionId: f.revisionId,
      contentHash: f.hash,
      channels: ['x'],
    });
    const pubId = a.publications![0]!.id;

    await Promise.all([publishDue(makeDeps()), publishDue(makeDeps())]);
    await publishPublication(makeDeps(), pubId);

    expect(fakeX.recorded.filter((r) => r.path === '/2/tweets')).toHaveLength(1);
    expect(fakeX.tweets).toHaveLength(1);
  });

  it('handles multi-channel partial failure and retries only the failed channel', async () => {
    fakeX.reset();
    const multiCtx: ActionContext = {
      db: prisma,
      store,
      channels: multiChannels,
      publishMode: 'sandbox',
    };
    const f = await makeFixture();
    const approved = await approveRevision(multiCtx, alice, {
      revisionId: f.revisionId,
      contentHash: f.hash,
      channels: ['x', 'facebook'],
    });
    expect(approved.publications).toHaveLength(2);
    const fbPub = approved.publications!.find((p) => p.channel === 'facebook')!;

    let fbShouldFail = true;
    const fbPublisher: SocialPublisher = {
      channel: 'facebook',
      validate() {
        return { ok: true, problems: [] };
      },
      async publish() {
        if (fbShouldFail) {
          throw new PublishError('permanent', 'fb_api_error', 'Facebook graph outage');
        }
        return {
          kind: 'published',
          externalId: 'fb-post-999',
          url: 'https://facebook.com/posts/999',
          publishedAt: new Date(),
          response: { id: 'fb-post-999' },
        };
      },
      async lookup() {
        return { kind: 'absent' };
      },
      async getStatus() {
        return 'live';
      },
    };

    const multiDeps = makeDeps({
      channels: multiChannels,
      publishers: { x: xPublisher, facebook: fbPublisher },
    });
    await publishDue(multiDeps);

    const oppMid = await prisma.post_opportunities.findUniqueOrThrow({
      where: { id: f.opportunityId },
    });
    expect(oppMid.status).toBe('partially_published');
    const xCountAfterFirstSweep = fakeX.recorded.filter((r) => r.path === '/2/tweets').length;
    expect(xCountAfterFirstSweep).toBe(1);

    fbShouldFail = false;
    const token = await adminJwt();
    await request(app)
      .post(`/v1/publications/${fbPub.id}/retry`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Facebook outage cleared' })
      .expect(200);

    await publishDue(multiDeps);

    const oppDone = await prisma.post_opportunities.findUniqueOrThrow({
      where: { id: f.opportunityId },
    });
    expect(oppDone.status).toBe('published');
    expect(fakeX.recorded.filter((r) => r.path === '/2/tweets')).toHaveLength(1);
    const pkgRow = await prisma.research_packages.findUniqueOrThrow({
      where: { id: f.packageId },
    });
    expect(pkgRow.status).toBe('complete');
    const assetRow = await prisma.media_assets.findUniqueOrThrow({
      where: { id: f.renderAssetId },
    });
    expect(assetRow.deleted_at).toBeNull();
  });

  it('never sends or upgrades dry_run_recorded rows even if mode rises later, and enforces all 3 live gates', async () => {
    fakeX.reset();
    const dryCtx: ActionContext = { db: prisma, store, channels, publishMode: 'dry_run' };
    const f = await makeFixture();
    const approved = await approveRevision(dryCtx, alice, {
      revisionId: f.revisionId,
      contentHash: f.hash,
      channels: ['x'],
    });
    const pubId = approved.publications![0]!.id;

    await publishDue(makeDeps());
    expect((await prisma.publications.findUniqueOrThrow({ where: { id: pubId } })).status).toBe(
      'dry_run_recorded',
    );
    expect(fakeX.recorded).toHaveLength(0);

    // Raising mode to sandbox and running publishDue leaves dry_run_recorded untouched
    await publishDue(makeDeps({ modeOf: async () => 'sandbox' }));
    expect((await prisma.publications.findUniqueOrThrow({ where: { id: pubId } })).status).toBe(
      'dry_run_recorded',
    );
    expect(fakeX.recorded).toHaveLength(0);

    // Live env gate 2: SMB_PUBLISH_MODE=live without SMB_ALLOW_LIVE_PUBLISH=true throws at boot
    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        SMB_AI_PROVIDER: 'worker',
        SMB_PUBLISH_MODE: 'live',
        SMB_ALLOW_LIVE_PUBLISH: 'false',
        SMB_DEPLOYMENT: 'production',
        X_CREDENTIALS_DEPLOYMENT: 'production',
        DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/postgres?schema=smb',
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'sr-key',
        XLCHESS_JWT_ALG: 'HS256',
        XLCHESS_JWT_SECRET: 's'.repeat(32),
        XLCHESS_JWT_ISSUER: 'xlchess',
        XLCHESS_JWT_AUDIENCE: 'smb',
        X_API_KEY: 'k',
        X_API_SECRET: 's',
        X_ACCESS_TOKEN: 'at',
        X_ACCESS_TOKEN_SECRET: 'ats',
        X_USER_ID: '12345678',
      }),
    ).toThrow(/SMB_ALLOW_LIVE_PUBLISH/);

    // Missing any 1 of the remaining ceiling/deployment gates blocks live mode in admin API
    const gateCases: Array<{
      env: Partial<Record<string, string>>;
      expectedCode: string;
    }> = [
      {
        env: {
          SMB_PUBLISH_MODE: 'sandbox',
          SMB_ALLOW_LIVE_PUBLISH: 'true',
          SMB_DEPLOYMENT: 'production',
        },
        expectedCode: 'mode_above_ceiling',
      },
      {
        env: {
          SMB_PUBLISH_MODE: 'live',
          SMB_ALLOW_LIVE_PUBLISH: 'true',
          SMB_DEPLOYMENT: 'staging',
        },
        expectedCode: 'live_not_allowed',
      },
    ];
    for (const gate of gateCases) {
      const testEnv = loadEnv({
        NODE_ENV: 'production',
        SMB_AI_PROVIDER: 'worker',
        DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/postgres?schema=smb',
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'sr-key',
        XLCHESS_JWT_ALG: 'HS256',
        XLCHESS_JWT_SECRET: 's'.repeat(32),
        XLCHESS_JWT_ISSUER: 'xlchess',
        XLCHESS_JWT_AUDIENCE: 'smb',
        X_API_KEY: 'k',
        X_API_SECRET: 's',
        X_ACCESS_TOKEN: 'at',
        X_ACCESS_TOKEN_SECRET: 'ats',
        X_USER_ID: '12345678',
        X_CREDENTIALS_DEPLOYMENT: gate.env.SMB_DEPLOYMENT ?? 'production',
        ...gate.env,
      });
      const cfg = loadConfigSet();
      const gatedApp = createApp({
        env: testEnv,
        logger: createLogger(
          testEnv,
          new Writable({
            write(_c, _e, cb) {
              cb();
            },
          }),
        ),
        admin: { verifier, db: prisma, configSet: cfg, env: testEnv },
      });
      const token = await adminJwt();

      await request(gatedApp)
        .put('/v1/admin/publish-mode')
        .set('Authorization', `Bearer ${token}`)
        .send({ mode: 'live', reason: 'Missing confirmation phrase' })
        .expect(400);

      const blocked = await request(gatedApp)
        .put('/v1/admin/publish-mode')
        .set('Authorization', `Bearer ${token}`)
        .send({ mode: 'live', reason: 'Missing live gate', confirm: 'PUBLISH LIVE' });
      expect(blocked.status).toBe(409);
      expect(blocked.body.error.code).toBe(gate.expectedCode);
    }

    // Mismatched X_CREDENTIALS_DEPLOYMENT throws at boot
    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        SMB_AI_PROVIDER: 'worker',
        SMB_DEPLOYMENT: 'staging',
        X_CREDENTIALS_DEPLOYMENT: 'production',
        DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/postgres?schema=smb',
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'sr-key',
        XLCHESS_JWT_ALG: 'HS256',
        XLCHESS_JWT_SECRET: 's'.repeat(32),
        XLCHESS_JWT_ISSUER: 'xlchess',
        XLCHESS_JWT_AUDIENCE: 'smb',
        X_API_KEY: 'k',
        X_API_SECRET: 's',
        X_ACCESS_TOKEN: 'at',
        X_ACCESS_TOKEN_SECRET: 'ats',
        X_USER_ID: '12345678',
      }),
    ).toThrow(/X_CREDENTIALS_DEPLOYMENT/);
  });
});
