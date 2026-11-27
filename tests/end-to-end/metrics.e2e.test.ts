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

describe('[AC-12] E2E Monitoring, Cost & Quality Metrics', () => {
  it('computes accurate pipeline, operations, cost, streak, and health KPIs after an E2E post lifecycle', async () => {
    const cycleId = await h.registerAndStartMatch('wcc-metrics-2026');
    await h.confirmGame(cycleId, 1, '1-0');

    await h.driveUntil(async () => {
      return (await h.prisma.post_opportunities.count({ where: { status: 'awaiting_review' } })) > 0;
    });

    const revToken = await h.mintJwt('reviewer', 'met-rev');
    const admToken = await h.mintJwt('admin', 'met-adm');
    const opp = await h.prisma.post_opportunities.findFirstOrThrow({
      where: { status: 'awaiting_review' },
    });

    const detail = await request(h.app)
      .get(`/v1/opportunities/${opp.id}`)
      .set('Authorization', `Bearer ${revToken}`)
      .expect(200);
    const chosen = detail.body.candidates[0];

    await request(h.app)
      .post(`/v1/revisions/${chosen.currentRevision.id}/approve`)
      .set('Authorization', `Bearer ${revToken}`)
      .send({
        contentHash: chosen.currentRevision.contentHash,
        channels: ['x'],
        activeSeconds: 45,
        acknowledgeFailedChecks: true,
      })
      .expect(201);

    await h.driveUntil(async () => {
      const o = await h.prisma.post_opportunities.findUniqueOrThrow({ where: { id: opp.id } });
      return o.status === 'published';
    });

    const dash = await request(h.app)
      .get('/v1/admin/metrics/dashboard')
      .set('Authorization', `Bearer ${admToken}`)
      .expect(200);
    expect(dash.body).toHaveProperty('streak');
    expect(dash.body).toHaveProperty('operations');
    expect(dash.body).toHaveProperty('cost');

    const ops = await request(h.app)
      .get('/v1/admin/metrics/operations')
      .set('Authorization', `Bearer ${admToken}`)
      .expect(200);
    const totalPipeline = (ops.body.pipeline as Array<{ postType: string | null; opened: number; published: number }>).find(
      (p) => p.postType === null,
    );
    expect(totalPipeline?.opened).toBeGreaterThanOrEqual(1);
    expect(totalPipeline?.published).toBeGreaterThanOrEqual(1);

    const oppCost = await request(h.app)
      .get(`/v1/admin/metrics/opportunities/${opp.id}/cost`)
      .set('Authorization', `Bearer ${admToken}`)
      .expect(200);
    expect(oppCost.body.opportunityId).toBe(opp.id);
    expect(oppCost.body.reviewSeconds).toBe(45);

    const cost = await request(h.app)
      .get('/v1/admin/metrics/cost')
      .set('Authorization', `Bearer ${admToken}`)
      .expect(200);
    expect(cost.body.approvedPosts).toBeGreaterThanOrEqual(1);

    const health = await request(h.app)
      .get('/v1/admin/metrics/health')
      .set('Authorization', `Bearer ${admToken}`)
      .expect(200);
    expect(health.body.ok).toBe(true);
  });
});
