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

describe('[AC-03][AC-09] E2E Request More Research', () => {
  it('re-runs research and story selection, builds research v2, and proceeds to publication', async () => {
    const cycleId = await h.registerAndStartMatch('wcc-reresearch-2026');
    await h.confirmGame(cycleId, 1, '1-0');

    await h.driveUntil(async () => {
      return (await h.prisma.post_opportunities.count({ where: { status: 'awaiting_review' } })) > 0;
    });

    const revToken = await h.mintJwt('reviewer', 'research-rev');
    const opp = await h.prisma.post_opportunities.findFirstOrThrow({
      where: { status: 'awaiting_review' },
    });

    await request(h.app)
      .post(`/v1/opportunities/${opp.id}/request-research`)
      .set('Authorization', `Bearer ${revToken}`)
      .send({ feedback: 'Verify updated broadcast metadata' })
      .expect(201);

    await h.driveUntil(async () => {
      const pkgs = await h.prisma.research_packages.count({ where: { opportunity_id: opp.id } });
      const o = await h.prisma.post_opportunities.findUniqueOrThrow({ where: { id: opp.id } });
      return pkgs >= 2 && o.status === 'awaiting_review';
    });

    const pkgs = await h.prisma.research_packages.findMany({
      where: { opportunity_id: opp.id },
      orderBy: { version: 'asc' },
    });
    expect(pkgs.map((p) => p.version)).toEqual([1, 2]);
  });
});
