import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PublishError } from '../../apps/api/src/publishing/index.js';
import { createE2eHarness, type E2eHarness } from './support.js';

let h: E2eHarness;

beforeAll(async () => {
  h = await createE2eHarness({ enableFacebook: true });
}, 180_000);

afterAll(async () => {
  await h.stop();
});

describe('[AC-10][AC-11] E2E Partial Multi-Channel Publication', () => {
  it('publishes X, marks Facebook failed as partially_published, then retries Facebook only without re-posting X', async () => {
    let failFacebook = true;
    h.extraPublishers.facebook = {
      async publish() {
        if (failFacebook) {
          throw new PublishError('permanent', 'fb_outage', 'Facebook API returned 500');
        }
        return {
          kind: 'published',
          externalId: 'fb-e2e-1',
          url: 'https://facebook.com/posts/fb-e2e-1',
          publishedAt: new Date(),
          response: { id: 'fb-e2e-1' },
        };
      },
      async lookup() {
        return { kind: 'absent' };
      },
      async getStatus() {
        return 'ok';
      },
    };

    const cycleId = await h.registerAndStartMatch('wcc-partial-2026');
    await h.confirmGame(cycleId, 1, '1-0');

    await h.driveUntil(async () => {
      return (await h.prisma.post_opportunities.count({ where: { status: 'awaiting_review' } })) > 0;
    });

    const revToken = await h.mintJwt('reviewer', 'part-rev');
    const admToken = await h.mintJwt('admin', 'part-adm');
    const opp = await h.prisma.post_opportunities.findFirstOrThrow({
      where: { status: 'awaiting_review' },
    });
    const detail = await request(h.app)
      .get(`/v1/opportunities/${opp.id}`)
      .set('Authorization', `Bearer ${revToken}`)
      .expect(200);
    const chosen = detail.body.candidates[0];

    const approved = await request(h.app)
      .post(`/v1/revisions/${chosen.currentRevision.id}/approve`)
      .set('Authorization', `Bearer ${revToken}`)
      .send({
        contentHash: chosen.currentRevision.contentHash,
        channels: ['x', 'facebook'],
        acknowledgeFailedChecks: true,
      })
      .expect(201);
    const fbPub = (approved.body.publications as { id: string; channel: string }[]).find(
      (p) => p.channel === 'facebook',
    )!;

    await h.driveUntil(async () => {
      const o = await h.prisma.post_opportunities.findUniqueOrThrow({ where: { id: opp.id } });
      return o.status === 'partially_published';
    });
    expect(h.fakeX.tweets).toHaveLength(1);

    failFacebook = false;
    await request(h.app)
      .post(`/v1/publications/${fbPub.id}/retry`)
      .set('Authorization', `Bearer ${admToken}`)
      .send({ reason: 'Facebook outage resolved' })
      .expect(200);

    await h.driveUntil(async () => {
      const o = await h.prisma.post_opportunities.findUniqueOrThrow({ where: { id: opp.id } });
      return o.status === 'published';
    });
    expect(h.fakeX.tweets).toHaveLength(1);
    expect(h.fakeX.recorded.filter((r) => r.path === '/2/tweets')).toHaveLength(1);
  });
});
