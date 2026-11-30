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

describe('[AC-09] E2E Rejection & Deferral', () => {
  it('terminally rejects an opportunity with feedback and never publishes it', async () => {
    const cycleId = await h.registerAndStartMatch('wcc-reject-2026');
    await h.confirmGame(cycleId, 1, '1-0');

    await h.driveUntil(async () => {
      const n = await h.prisma.post_opportunities.count({ where: { status: 'awaiting_review' } });
      return n > 0;
    });

    const revToken = await h.mintJwt('reviewer', 'reject-rev');
    const queue = await request(h.app)
      .get('/v1/review/queue')
      .set('Authorization', `Bearer ${revToken}`)
      .expect(200);
    const oppId = queue.body.items[0].id as string;

    await request(h.app)
      .post(`/v1/opportunities/${oppId}/reject`)
      .set('Authorization', `Bearer ${revToken}`)
      .send({ feedback: 'Routine draw / skip angle', feedbackTags: ['wrong_angle'] })
      .expect(201);

    const pubsAfterSweep = await h.makePublishDeps();
    await (await import('../../apps/api/src/publishing/index.js')).publishDue(pubsAfterSweep);
    expect(h.fakeX.tweets).toHaveLength(0);
    expect(
      (await h.prisma.post_opportunities.findUniqueOrThrow({ where: { id: oppId } })).status,
    ).toBe('rejected');

    const pubs = await h.prisma.publications.count({
      where: { review_actions: { opportunity_id: oppId } },
    });
    expect(pubs).toBe(0);
  });
});
