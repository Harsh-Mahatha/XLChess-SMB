import { Readable } from 'node:stream';
import { PrismaClient } from '@prisma/client';
import type { Express } from 'express';
import { SignJWT } from 'jose';
import pino from 'pino';
import sharp from 'sharp';
import request from 'supertest';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, inject } from 'vitest';
import type { ChannelsRegistry } from '@smb/shared';
import { verifyOriginal } from '../../../apps/api/src/assets/index.js';
import { createApp } from '../../../apps/api/src/app.js';
import { createTokenVerifier, type TokenVerifier } from '../../../apps/api/src/auth/index.js';
import { loadConfigSet } from '../../../apps/api/src/config/loader.js';
import { syncConfigs } from '../../../apps/api/src/config/sync.js';
import { loadEnv } from '../../../apps/api/src/env.js';
import { DetectorRegistry } from '../../../apps/api/src/events/index.js';
import { revisionHash } from '../../../apps/api/src/generation/index.js';
import {
  SAMPLE_DATA,
  loadTemplates,
  renderGraphic,
  type RenderDeps,
} from '../../../apps/api/src/graphics/index.js';
import {
  XClient,
  XPublisher,
  effectivePublishMode,
  publishDue,
  type PublishDeps,
} from '../../../apps/api/src/publishing/index.js';
import {
  ReviewError,
  approveRevision,
  editCandidate,
  transitionOpportunity,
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
import { FakeXServer } from '../../support/fake-x.js';
import { ID, freshDb, rows } from '../../support/harness.js';
import { syntheticPhoto } from '../../unit/images/pictures.js';

let pgc: pg.Client;
let prisma: PrismaClient;
let store: InMemoryObjectStore;
let renderDeps: RenderDeps;
let channels: ChannelsRegistry;
let ctx: ActionContext;
let app: Express;
let verifier: TokenVerifier;
let publishDeps: PublishDeps;
const fakeX = new FakeXServer();
let counter = 0;

const SECRET = 'review-locks-secret-0123456789abcdef012345';
const jwtKey = new TextEncoder().encode(SECRET);
const logger = pino(
  { level: 'silent' },
  new Readable({ read() {} }) as unknown as NodeJS.WritableStream,
);

const alice: ReviewActor = { userId: 'user-alice', role: 'reviewer' };
const bob: ReviewActor = { userId: 'user-bob', role: 'reviewer' };

async function mint(
  claims: Record<string, unknown> = { smb_role: 'reviewer' },
  opts: { issuer?: string; audience?: string; iat?: number; exp?: string; sub?: string } = {},
): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(opts.issuer ?? 'xlchess')
    .setAudience(opts.audience ?? 'smb')
    .setSubject(opts.sub ?? 'user-http')
    .setIssuedAt(opts.iat)
    .setExpirationTime(opts.exp ?? '5m')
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

interface ReviewFixture {
  opportunityId: string;
  photoIds: [string, string];
  candidates: { id: string; slot: string; revisionId: string; hash: string }[];
}

async function seedReviewOpportunity(withRender = true): Promise<ReviewFixture> {
  const n = ++counter;
  const opp = await prisma.post_opportunities.create({
    data: {
      post_type_id: '1.1',
      post_config_id: ID.config,
      dedupe_key: `test:review-locks:${n}`,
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
      url: `https://example.org/r/${n}`,
      retrieved_at: new Date(),
      payload_hash: sha256Hex(new TextEncoder().encode(`lock-${n}`)),
      normalised: {},
    },
  });
  await prisma.research_claim_sources.create({
    data: { claim_id: claim.id, source_record_id: rec.id },
  });

  const photoIds: [string, string] = [await seedPhoto(1600, 1000), await seedPhoto(900, 1200)];
  const candidates: ReviewFixture['candidates'] = [];
  for (const slot of ['A', 'B']) {
    const caption = `Gukesh beat Sindarov in game ${n} (${slot}).`;
    const headline = `Game ${n} ${slot}`;
    const c = await prisma.post_candidates.create({
      data: {
        opportunity_id: opp.id,
        research_package_id: pkg.id,
        slot,
        provider: 'stub',
        prompt_version: 'v1',
        validation: { passed: true },
        visual_plan: { template: 'player-vs-player' },
      },
    });
    const hash = revisionHash({
      headline,
      caption,
      channelTexts: { x: caption },
      template: 'player-vs-player',
    });
    const r = await prisma.post_revisions.create({
      data: {
        candidate_id: c.id,
        revision_no: 1,
        caption,
        channel_texts: { x: caption },
        headline,
        alt_text: 'Gukesh and Sindarov',
        author_kind: 'ai',
        content_hash: hash,
        revision_claims: { create: [{ claim_id: claim.id }] },
      },
    });
    candidates.push({ id: c.id, slot, revisionId: r.id, hash });
  }
  if (withRender) {
    await renderGraphic(renderDeps, {
      template: 'game-result',
      aspect: '16:9',
      candidateId: candidates[0]!.id,
      revisionId: candidates[0]!.revisionId,
      data: {
        ...SAMPLE_DATA['player-vs-player']!,
        photos: { photo_a: { assetId: photoIds[0] }, photo_b: { assetId: photoIds[1] } },
      },
    });
  }
  return { opportunityId: opp.id, photoIds, candidates };
}

beforeAll(async () => {
  pgc = await freshDb();
  prisma = new PrismaClient({ datasourceUrl: `${inject('dbUrl')}?schema=smb` });
  const configSet = loadConfigSet();
  await syncConfigs(prisma, configSet);
  channels = configSet.channels;
  store = new InMemoryObjectStore();
  renderDeps = { db: prisma, store, registry: loadTemplates() };

  const env = loadEnv({
    NODE_ENV: 'test',
    SMB_PUBLISH_MODE: 'sandbox',
    SMB_ALLOW_LIVE_PUBLISH: 'false',
    XLCHESS_JWT_SECRET: SECRET,
    XLCHESS_JWT_ISSUER: 'xlchess',
    XLCHESS_JWT_AUDIENCE: 'smb',
    X_API_KEY: 'k',
    X_API_SECRET: 's',
    X_ACCESS_TOKEN: 't',
    X_ACCESS_TOKEN_SECRET: 'ts',
    X_USER_ID: '999',
  });
  verifier = createTokenVerifier({
    alg: 'HS256',
    key: jwtKey,
    issuer: 'xlchess',
    audience: 'smb',
    userIdClaim: 'sub',
  });
  const modeOf = () => effectivePublishMode(prisma, env);
  ctx = { db: prisma, store, channels, publishMode: 'sandbox' };

  await fakeX.start();
  const xClient = new XClient({
    baseUrl: fakeX.baseUrl,
    creds: { apiKey: 'k', apiSecret: 's', accessToken: 't', accessTokenSecret: 'ts' },
    timeoutMs: 1000,
  });
  const xPublisher = new XPublisher({ client: xClient, userId: '999', username: 'smb_bot' });

  publishDeps = {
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
    logger,
  };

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
    publishing: { ...publishDeps, logger },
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

describe('[AC-09] Approval concurrency, optimistic locks, pre-checks, RBAC & tamper gates', () => {
  it('concurrent approvals via Promise.all produce exactly one approval & one publication; loser receives 409', async () => {
    const f = await seedReviewOpportunity();
    const res = await Promise.allSettled([
      approveRevision(ctx, alice, {
        revisionId: f.candidates[0]!.revisionId,
        contentHash: f.candidates[0]!.hash,
        channels: ['x'],
      }),
      approveRevision(ctx, bob, {
        revisionId: f.candidates[1]!.revisionId,
        contentHash: f.candidates[1]!.hash,
        channels: ['x'],
      }),
    ]);

    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = res.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(ReviewError);
    expect((rejected[0]!.reason as ReviewError).status).toBe(409);

    const approvals = await rows(
      pgc,
      "select id from smb.review_actions where opportunity_id = $1 and action = 'approve'",
      [f.opportunityId],
    );
    const pubs = await rows(pgc, 'select id from smb.publications where approval_id = $1', [
      (approvals[0] as { id: string }).id,
    ]);
    expect(approvals).toHaveLength(1);
    expect(pubs).toHaveLength(1);
  });

  it('concurrent edits on same revision allow one winner and reject the second with revision_superseded (409)', async () => {
    const f = await seedReviewOpportunity(false);
    const res = await Promise.allSettled([
      editCandidate(ctx, alice, f.candidates[0]!.id, {
        baseRevisionId: f.candidates[0]!.revisionId,
        caption: 'Alice simultaneous edit.',
      }),
      editCandidate(ctx, bob, f.candidates[0]!.id, {
        baseRevisionId: f.candidates[0]!.revisionId,
        caption: 'Bob simultaneous edit.',
      }),
    ]);

    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = res.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect((rejected[0]!.reason as ReviewError).code).toBe('revision_superseded');
    expect((rejected[0]!.reason as ReviewError).status).toBe(409);

    const revs = await rows(
      pgc,
      'select revision_no from smb.post_revisions where candidate_id = $1 order by revision_no',
      [f.candidates[0]!.id],
    );
    expect(revs).toHaveLength(2);
  });

  it('withdraws prior approval when edited and refuses stale_hash on approval', async () => {
    const f = await seedReviewOpportunity();
    const first = await approveRevision(ctx, alice, {
      revisionId: f.candidates[0]!.revisionId,
      contentHash: f.candidates[0]!.hash,
      channels: ['x'],
    });

    const edited = await editCandidate(ctx, bob, f.candidates[0]!.id, {
      baseRevisionId: first.revisionId,
      caption: 'Edited after Alice approved.',
    });
    expect(edited.approvalWithdrawn).toBe(true);

    const [cancelledPub] = await rows<{ status: string }>(
      pgc,
      'select status from smb.publications where approval_id = $1',
      [first.approvalId],
    );
    expect(cancelledPub?.status).toBe('cancelled');

    await expect(
      approveRevision(ctx, alice, {
        revisionId: edited.revisionId,
        contentHash: f.candidates[0]!.hash,
        channels: ['x'],
      }),
    ).rejects.toMatchObject({ code: 'stale_hash', status: 409 });
  });

  it('blocks approval on stale graphic, revoked photo licence, disabled channel, past schedule, and schedule past not_after', async () => {
    const f1 = await seedReviewOpportunity();
    const headlineEdit = await editCandidate(ctx, alice, f1.candidates[0]!.id, {
      baseRevisionId: f1.candidates[0]!.revisionId,
      headline: 'New headline without re-render',
    });
    await expect(
      approveRevision(ctx, alice, {
        revisionId: headlineEdit.revisionId,
        contentHash: headlineEdit.contentHash,
        channels: ['x'],
      }),
    ).rejects.toMatchObject({ code: 'graphic_stale', status: 409 });

    const f2 = await seedReviewOpportunity();
    await prisma.media_licenses.create({
      data: {
        asset_id: f2.photoIds[0],
        original_url: 'https://upload.wikimedia.org/x.jpg',
        source_page_url: 'https://commons.wikimedia.org/wiki/File:X.jpg',
        photographer: 'A. Photographer',
        licence_type: 'CC BY-SA',
        licence_version: '4.0',
        licence_url: 'https://creativecommons.org/licenses/by-sa/4.0/',
        commercial_use_allowed: false,
        modifications_allowed: false,
        attribution_required: true,
        attribution_text: 'Photo: A. Photographer',
        share_alike: false,
        decision: 'rejected',
        decision_reason: 'revoked',
        verified_at: new Date(Date.now() + 1000),
        verified_by: 'admin-1',
      },
    });
    await expect(
      approveRevision(ctx, alice, {
        revisionId: f2.candidates[0]!.revisionId,
        contentHash: f2.candidates[0]!.hash,
        channels: ['x'],
      }),
    ).rejects.toMatchObject({ code: 'asset_not_cleared', status: 409 });

    const f3 = await seedReviewOpportunity();
    await expect(
      approveRevision(ctx, alice, {
        revisionId: f3.candidates[1]!.revisionId,
        contentHash: f3.candidates[1]!.hash,
        channels: ['instagram'],
      }),
    ).rejects.toMatchObject({ code: 'channel_disabled', status: 422 });
    await expect(
      approveRevision(ctx, alice, {
        revisionId: f3.candidates[1]!.revisionId,
        contentHash: f3.candidates[1]!.hash,
        channels: ['x'],
        scheduledFor: new Date(Date.now() - 30_000),
      }),
    ).rejects.toMatchObject({ code: 'schedule_in_past', status: 422 });

    await prisma.post_opportunities.update({
      where: { id: f3.opportunityId },
      data: { not_after: new Date(Date.now() + 600_000) },
    });
    await expect(
      approveRevision(ctx, alice, {
        revisionId: f3.candidates[1]!.revisionId,
        contentHash: f3.candidates[1]!.hash,
        channels: ['x'],
        scheduledFor: new Date(Date.now() + 1_200_000),
      }),
    ).rejects.toMatchObject({ code: 'schedule_after_expiry', status: 422 });
  });

  it('enforces RBAC and strict JWT claim checks over HTTP', async () => {
    const f = await seedReviewOpportunity();
    const reviewerJwt = await mint({ smb_role: 'reviewer' }, { sub: 'rev-rbac' });
    const adminJwt = await mint({ smb_role: 'admin' }, { sub: 'adm-rbac' });

    const adminRoutes: [
      'get' | 'post' | 'put' | 'patch' | 'delete',
      string,
      Record<string, unknown>?,
    ][] = [
      ['get', '/v1/publications'],
      ['put', '/v1/admin/publish-mode', { mode: 'dry_run', reason: 'should fail for reviewer' }],
      ['post', '/v1/schedules/suspend', { postTypeId: '1.1', reason: 'nope' }],
      ['patch', '/v1/event-pollers/D3', { enabled: false }],
      ['delete', '/v1/admin/post-types/1.1/overrides'],
      ['get', '/v1/admin/metrics/health'],
    ];
    for (const [m, p, body] of adminRoutes) {
      const req = request(app)[m](p).set('Authorization', `Bearer ${reviewerJwt}`);
      if (body) req.send(body);
      await req.expect(403);
    }

    await request(app)
      .get('/v1/review/queue')
      .set('Authorization', `Bearer ${adminJwt}`)
      .expect(200);
    await request(app)
      .post(`/v1/opportunities/${f.opportunityId}/defer`)
      .set('Authorization', `Bearer ${adminJwt}`)
      .send({ feedback: 'deferring as admin' })
      .expect(201);

    const staleIat = Math.floor(Date.now() / 1000) - 600;
    const expiredJwt = await mint({ smb_role: 'admin' }, { iat: staleIat, exp: '-1s' });
    const oldIatJwt = await mint({ smb_role: 'admin' }, { iat: staleIat, exp: '1h' });
    const wrongAudJwt = await mint({ smb_role: 'admin' }, { audience: 'wrong-aud' });
    const wrongIssJwt = await mint({ smb_role: 'admin' }, { issuer: 'wrong-iss' });

    for (const badToken of [expiredJwt, oldIatJwt, wrongAudJwt, wrongIssJwt]) {
      await request(app)
        .get('/v1/review/queue')
        .set('Authorization', `Bearer ${badToken}`)
        .expect(401);
    }
  });

  it('catches DB text tamper before publishing and never publishes rejected or deferred opportunities', async () => {
    fakeX.reset();
    const tampered = await seedReviewOpportunity();
    const approved = await approveRevision(ctx, alice, {
      revisionId: tampered.candidates[0]!.revisionId,
      contentHash: tampered.candidates[0]!.hash,
      channels: ['x'],
    });
    await pgc.query('ALTER TABLE smb.post_revisions DISABLE TRIGGER post_revisions_immutable');
    await prisma.post_revisions.update({
      where: { id: approved.revisionId },
      data: { caption: 'Tampered after approval!' },
    });
    await pgc.query('ALTER TABLE smb.post_revisions ENABLE TRIGGER post_revisions_immutable');

    const rejectedOpp = await seedReviewOpportunity();
    await transitionOpportunity(ctx, alice, rejectedOpp.opportunityId, 'reject', {
      feedback: 'not good enough',
    });
    const deferredOpp = await seedReviewOpportunity();
    await transitionOpportunity(ctx, bob, deferredOpp.opportunityId, 'defer', {
      feedback: 'hold for later',
    });

    await publishDue(publishDeps);

    const pub = await prisma.publications.findUniqueOrThrow({
      where: { id: approved.publications![0]!.id },
    });
    expect(pub.status).toBe('failed');
    expect(pub.last_error).toContain('hash_mismatch');
    expect(fakeX.recorded).toHaveLength(0);
  });
});
