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

describe('[AC-04][AC-09] E2E Regeneration', () => {
  it('generates cycle 2 carrying reviewer feedback while preserving cycle 1 intact', async () => {
    const cycleId = await h.registerAndStartMatch('wcc-regen-2026');
    await h.confirmGame(cycleId, 1, '1-0');

    await h.driveUntil(async () => {
      return (await h.prisma.post_opportunities.count({ where: { status: 'awaiting_review' } })) > 0;
    });

    const revToken = await h.mintJwt('reviewer', 'regen-rev');
    const opp = await h.prisma.post_opportunities.findFirstOrThrow({
      where: { status: 'awaiting_review' },
    });

    await request(h.app)
      .post(`/v1/opportunities/${opp.id}/regenerate`)
      .set('Authorization', `Bearer ${revToken}`)
      .send({ feedback: 'Highlight endgame precision more strongly', feedbackTags: ['tone'] })
      .expect(201);

    await h.driveUntil(async () => {
      const c2 = await h.prisma.post_candidates.count({
        where: { opportunity_id: opp.id, generation_cycle: 2 },
      });
      const o = await h.prisma.post_opportunities.findUniqueOrThrow({ where: { id: opp.id } });
      return c2 === 3 && o.status === 'awaiting_review';
    });

    const all = await h.prisma.post_candidates.findMany({ where: { opportunity_id: opp.id } });
    expect(all).toHaveLength(6);

    const detail = await request(h.app)
      .get(`/v1/opportunities/${opp.id}`)
      .set('Authorization', `Bearer ${revToken}`)
      .expect(200);
    const chosen = detail.body.candidates[0];
    expect(chosen.generationCycle).toBe(2);

    await request(h.app)
      .post(`/v1/revisions/${chosen.currentRevision.id}/approve`)
      .set('Authorization', `Bearer ${revToken}`)
      .send({
        contentHash: chosen.currentRevision.contentHash,
        channels: ['x'],
        acknowledgeFailedChecks: true,
      })
      .expect(201);

    await h.driveUntil(async () => {
      return (await h.prisma.post_opportunities.findUniqueOrThrow({ where: { id: opp.id } })).status === 'published';
    });
    expect(h.fakeX.tweets).toHaveLength(1);
  });
});
