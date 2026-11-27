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

describe('[AC-02][AC-13] E2E Fact Correction Flow', () => {
  it('rewinds an approved unpublished opportunity to research on corrected event, withdraws old approval, and avoids duplicate opportunities', async () => {
    const cycleId = await h.registerAndStartMatch('wcc-correction-2026');
    await h.confirmGame(cycleId, 1, '1-0');

    await h.driveUntil(async () => {
      return (await h.prisma.post_opportunities.count({ where: { status: 'awaiting_review' } })) > 0;
    });

    const revToken = await h.mintJwt('reviewer', 'corr-rev');
    const admToken = await h.mintJwt('admin', 'corr-adm');
    const opp = await h.prisma.post_opportunities.findFirstOrThrow({
      where: { status: 'awaiting_review' },
    });
    const detail = await request(h.app)
      .get(`/v1/opportunities/${opp.id}`)
      .set('Authorization', `Bearer ${revToken}`)
      .expect(200);
    const chosen = detail.body.candidates[0];

    // Approve scheduled in the future so it has not been published yet
    const futureAt = new Date(h.clock.now().getTime() + 2 * 3600_000).toISOString();
    await request(h.app)
      .post(`/v1/revisions/${chosen.currentRevision.id}/approve`)
      .set('Authorization', `Bearer ${revToken}`)
      .send({
        contentHash: chosen.currentRevision.contentHash,
        channels: ['x'],
        scheduledFor: futureAt,
        acknowledgeFailedChecks: true,
      })
      .expect(201);

    // Official record and Lichess feed are corrected to 0-1 before publication
    h.lichessState.result = '0-1';
    await request(h.app)
      .post(`/v1/championships/${cycleId}/games/classical/1/confirm`)
      .set('Authorization', `Bearer ${admToken}`)
      .send({ result: '0-1', attested: true, whitePlayer: 'a', reason: 'arbiter corrected score' })
      .expect(200);
    await request(h.app)
      .post(`/v1/championships/${cycleId}/sync`)
      .set('Authorization', `Bearer ${admToken}`)
      .expect(200);

    // Drive workflow: applyCorrections withdraws approval, cancels pending publication, and rebuilds same opportunity
    await h.driveUntil(
      async () => {
        const pkgs = await h.prisma.research_packages.count({ where: { opportunity_id: opp.id } });
        const o = await h.prisma.post_opportunities.findUniqueOrThrow({ where: { id: opp.id } });
        return pkgs >= 2 && o.status === 'awaiting_review';
      },
      { withPublish: false },
    );

    const allOpps = await h.prisma.post_opportunities.findMany({ where: { post_type_id: '1.1' } });
    expect(allOpps).toHaveLength(1);

    const withdrawnPub = await h.prisma.publications.findFirstOrThrow({
      where: { review_actions: { opportunity_id: opp.id } },
    });
    expect(withdrawnPub.status).toBe('cancelled');
    expect(h.fakeX.tweets).toHaveLength(0);
  });
});
