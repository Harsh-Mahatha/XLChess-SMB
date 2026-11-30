import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createE2eHarness, type E2eHarness } from './support.js';

let h: E2eHarness;

beforeAll(async () => {
  h = await createE2eHarness();
}, 180_000);

afterAll(async () => {
  await h.stop();
});

describe('[AC-01][AC-02][AC-03][AC-04][AC-06][AC-07][AC-08][AC-09][AC-10][AC-12] E2E Happy Path', () => {
  it('runs championship game confirmation through research, photo checks, generation, render, approval, and X publish', async () => {
    const cycleId = await h.registerAndStartMatch('wcc-happy-2026');
    await h.confirmGame(cycleId, 1, '1-0');

    await h.driveUntil(async () => {
      const n = await h.prisma.post_opportunities.count({
        where: { post_type_id: '1.1', status: 'awaiting_review' },
      });
      return n > 0;
    });

    const revToken = await h.mintJwt('reviewer', 'happy-reviewer');
    const queueRes = await request(h.app)
      .get('/v1/review/queue')
      .set('Authorization', `Bearer ${revToken}`)
      .expect(200);
    expect(queueRes.body.items).toHaveLength(1);
    const oppId = queueRes.body.items[0].id as string;

    const detail = await request(h.app)
      .get(`/v1/opportunities/${oppId}`)
      .set('Authorization', `Bearer ${revToken}`)
      .expect(200);
    expect(detail.body.candidates).toHaveLength(3);
    expect(detail.body.candidates.some((c: { validation: { passed: boolean } }) => c.validation.passed)).toBe(true);

    const chosen = detail.body.candidates[0];
    const edited = await request(h.app)
      .post(`/v1/candidates/${chosen.id}/revisions`)
      .set('Authorization', `Bearer ${revToken}`)
      .send({
        baseRevisionId: chosen.currentRevision.id,
        caption: 'Gukesh wins Game 1 of the World Championship 2026!',
        changeNote: 'Tightened opening line',
      })
      .expect(201);

    await request(h.app)
      .post(`/v1/revisions/${edited.body.revisionId}/approve`)
      .set('Authorization', `Bearer ${revToken}`)
      .set('Idempotency-Key', 'e2e-happy-approve-1')
      .send({
        contentHash: edited.body.contentHash,
        channels: ['x'],
        acknowledgeFailedChecks: true,
      })
      .expect(201);

    await h.driveUntil(async () => {
      const opp = await h.prisma.post_opportunities.findUniqueOrThrow({ where: { id: oppId } });
      return opp.status === 'published';
    });

    expect(h.fakeX.tweets).toHaveLength(1);
    const oppFinal = await h.prisma.post_opportunities.findUniqueOrThrow({ where: { id: oppId } });
    expect(oppFinal.status).toBe('published');

    const auditApprove = await h.prisma.audit_log.findFirst({
      where: { action: 'review.approve', target_id: edited.body.revisionId },
    });
    const auditPub = await h.prisma.audit_log.findFirst({
      where: { action: 'publication.published' },
    });
    expect(auditApprove).not.toBeNull();
    expect(auditPub).not.toBeNull();
  });
});
