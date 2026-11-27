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

describe('[AC-03][AC-13] E2E Source Outage & Recovery', () => {
  it('moves opportunity to failed after Lichess outage exhausts retries, then completes on recovery + admin retry', async () => {
    const cycleId = await h.registerAndStartMatch('wcc-outage-2026');
    await h.confirmGame(cycleId, 1, '1-0');

    // Simulate prolonged D3 outage while research_build exhausts retry attempts
    h.lichessState.statusOverride = 500;
    await h.driveUntil(
      async () => {
        const opp = await h.prisma.post_opportunities.findFirst({ where: { post_type_id: '1.1' } });
        return opp?.status === 'failed';
      },
      { maxSteps: 60, stepSeconds: 600 },
    );

    const failedOpp = await h.prisma.post_opportunities.findFirstOrThrow({
      where: { post_type_id: '1.1' },
    });
    expect(failedOpp.status).toBe('failed');
    expect(failedOpp.failed_step).toBe('researching');

    // Outage clears; admin retries failed opportunity
    h.lichessState.statusOverride = undefined;
    const admToken = await h.mintJwt('admin', 'outage-adm');
    await request(h.app)
      .post(`/v1/admin/opportunities/${failedOpp.id}/retry`)
      .set('Authorization', `Bearer ${admToken}`)
      .expect(200);

    await h.driveUntil(async () => {
      const o = await h.prisma.post_opportunities.findUniqueOrThrow({ where: { id: failedOpp.id } });
      return o.status === 'awaiting_review';
    });

    const recovered = await h.prisma.post_opportunities.findUniqueOrThrow({
      where: { id: failedOpp.id },
    });
    expect(recovered.status).toBe('awaiting_review');
  });
});
