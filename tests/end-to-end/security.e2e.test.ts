import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SignJWT } from 'jose';
import { E2E_SECRETS, createE2eHarness, type E2eHarness } from './support.js';

let h: E2eHarness;

beforeAll(async () => {
  h = await createE2eHarness();
}, 180_000);

afterAll(async () => {
  await h.stop();
});

describe('[AC-11][AC-14] E2E Security, RBAC, Mode Gates & Secret Redaction', () => {
  it('enforces auth/RBAC/mode gates and leaks zero secrets across logs, DB & API responses', async () => {
    const revToken = await h.mintJwt('reviewer', 'sec-rev');
    const admToken = await h.mintJwt('admin', 'sec-adm');

    // 1. Auth & RBAC enforcement
    await request(h.app).get('/v1/review/queue').expect(401);
    await request(h.app)
      .get('/v1/admin/metrics/health')
      .set('Authorization', `Bearer ${revToken}`)
      .expect(403);
    await request(h.app)
      .put('/v1/admin/publish-mode')
      .set('Authorization', `Bearer ${revToken}`)
      .send({ mode: 'dry_run', reason: 'reviewer cannot change mode' })
      .expect(403);

    const badSigJwt = await new SignJWT({ smb_role: 'admin' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('xlchess')
      .setAudience('smb')
      .setSubject('forged')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('wrong-secret-0123456789abcdef012345'));
    await request(h.app)
      .get('/v1/admin/metrics/health')
      .set('Authorization', `Bearer ${badSigJwt}`)
      .expect(401);

    // 2. Live mode confirmation & ceiling gate
    await request(h.app)
      .put('/v1/admin/publish-mode')
      .set('Authorization', `Bearer ${admToken}`)
      .send({ mode: 'live', reason: 'attempt without confirmation' })
      .expect(400);
    await request(h.app)
      .put('/v1/admin/publish-mode')
      .set('Authorization', `Bearer ${admToken}`)
      .send({ mode: 'live', reason: 'attempt above sandbox ceiling', confirm: 'PUBLISH LIVE' })
      .expect(409);

    // 3. Run full post with forced X 401 failure and confirm zero credential leaks anywhere
    const cycleId = await h.registerAndStartMatch('wcc-sec-2026');
    await h.confirmGame(cycleId, 1, '1-0');
    await h.driveUntil(async () => {
      return (await h.prisma.post_opportunities.count({ where: { status: 'awaiting_review' } })) > 0;
    });

    const opp = await h.prisma.post_opportunities.findFirstOrThrow({
      where: { status: 'awaiting_review' },
    });
    const detailRes = await request(h.app)
      .get(`/v1/opportunities/${opp.id}`)
      .set('Authorization', `Bearer ${revToken}`)
      .expect(200);
    const rev = detailRes.body.candidates[0].currentRevision;
    const approved = await request(h.app)
      .post(`/v1/revisions/${rev.id}/approve`)
      .set('Authorization', `Bearer ${revToken}`)
      .send({
        contentHash: rev.contentHash,
        channels: ['x'],
        acknowledgeFailedChecks: true,
      })
      .expect(201);
    const pubId = approved.body.publications[0].id as string;

    h.fakeX.failNextCreate = { status: 401, body: { detail: 'Bad credentials' } };
    await h.driveUntil(async () => {
      const p = await h.prisma.publications.findUniqueOrThrow({ where: { id: pubId } });
      return p.status === 'failed';
    });

    const pubDetail = await request(h.app)
      .get(`/v1/publications/${pubId}`)
      .set('Authorization', `Bearer ${admToken}`)
      .expect(200);
    const auditRes = await request(h.app)
      .get('/v1/admin/audit')
      .set('Authorization', `Bearer ${admToken}`)
      .expect(200);

    const dump = [
      h.logLines.join('\n'),
      JSON.stringify(detailRes.body),
      JSON.stringify(pubDetail.body),
      JSON.stringify(auditRes.body),
      JSON.stringify(await h.prisma.publication_attempts.findMany()),
    ].join('\n');

    for (const secret of [
      E2E_SECRETS.jwtSecret,
      E2E_SECRETS.xApiKey,
      E2E_SECRETS.xApiSecret,
      E2E_SECRETS.xAccessToken,
      E2E_SECRETS.xAccessTokenSecret,
      'oauth_signature',
    ]) {
      expect(dump).not.toContain(secret);
    }
  });
});
