import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { publishDue } from '../../apps/api/src/publishing/index.js';
import { createE2eHarness, type E2eHarness } from './support.js';

let h: E2eHarness;

beforeAll(async () => {
  h = await createE2eHarness();
}, 180_000);

afterAll(async () => {
  await h.stop();
});

describe('[AC-10][AC-13] E2E Uncertain Publish & Manual Resolution', () => {
  it('reconciles hang-after-create without duplicates and lets admin resolve persistent uncertain publications', async () => {
    const cycleId = await h.registerAndStartMatch('wcc-uncertain-2026');
    await h.confirmGame(cycleId, 1, '1-0');

    await h.driveUntil(async () => {
      return (await h.prisma.post_opportunities.count({ where: { status: 'awaiting_review' } })) > 0;
    });

    const revToken = await h.mintJwt('reviewer', 'unc-rev');
    const admToken = await h.mintJwt('admin', 'unc-adm');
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
        acknowledgeFailedChecks: true,
      })
      .expect(201);

    h.fakeX.acceptThenHangNextCreate = true;
    await h.driveUntil(
      async () => {
        const o = await h.prisma.post_opportunities.findUniqueOrThrow({ where: { id: opp.id } });
        return o.status === 'published';
      },
      { maxSteps: 20, stepSeconds: 90 },
    );
    expect(h.fakeX.tweets).toHaveLength(1);
    expect(h.fakeX.recorded.filter((r) => r.path === '/2/tweets')).toHaveLength(1);

    // Second manual opportunity tests lookup outage -> uncertain alert -> admin resolve
    h.fakeX.reset();
    const opp2 = (
      await request(h.app)
        .post('/v1/opportunities/manual')
        .set('Authorization', `Bearer ${admToken}`)
        .send({
          postTypeId: '1.1',
          reason: 'Verify uncertain alert resolution',
          phase: 'tournament',
          eventRefs: { D1: 'wcc-uncertain-2026', D3: 'XtrsoyoQ' },
        })
        .expect(201)
    ).body.opportunityId as string;

    await h.driveUntil(async () => {
      const o = await h.prisma.post_opportunities.findUniqueOrThrow({ where: { id: opp2 } });
      return o.status === 'awaiting_review';
    });

    const d2 = await request(h.app)
      .get(`/v1/opportunities/${opp2}`)
      .set('Authorization', `Bearer ${revToken}`)
      .expect(200);
    const rev2 = d2.body.candidates[0].currentRevision;
    const app2 = await request(h.app)
      .post(`/v1/revisions/${rev2.id}/approve`)
      .set('Authorization', `Bearer ${revToken}`)
      .send({
        contentHash: rev2.contentHash,
        channels: ['x'],
        acknowledgeFailedChecks: true,
      })
      .expect(201);
    const pubId2 = app2.body.publications[0].id as string;

    h.fakeX.hangNextCreate = true;
    h.fakeX.failNextLookup = { status: 500, body: { error: 'lookup down' } };
    // Drive publish + 3 failed lookups (X_RECONCILE_MAX_LOOKUPS = 3)
    for (let i = 0; i < 6; i++) {
      const row = await h.prisma.publications.findUniqueOrThrow({ where: { id: pubId2 } });
      if (row.last_error === 'needs_manual_resolution') break;
      h.fakeX.failNextLookup = { status: 500, body: { error: 'lookup down' } };
      await h.prisma.publications.updateMany({
        where: { id: pubId2, retry_after: { not: null } },
        data: { retry_after: new Date(h.clock.now().getTime() - 1000) },
      });
      await publishDue(h.makePublishDeps());
      h.clock.advance({ minutes: 15 });
    }

    const healthBefore = await request(h.app)
      .get('/v1/admin/metrics/health')
      .set('Authorization', `Bearer ${admToken}`)
      .expect(200);
    expect(
      (healthBefore.body.alerts as { key: string }[]).some(
        (a) => a.key === 'publications_uncertain',
      ),
    ).toBe(true);

    await request(h.app)
      .post(`/v1/publications/${pubId2}/resolve`)
      .set('Authorization', `Bearer ${admToken}`)
      .send({ outcome: 'abandon', reason: 'Verified not posted externally' })
      .expect(200);

    const healthAfter = await request(h.app)
      .get('/v1/admin/metrics/health')
      .set('Authorization', `Bearer ${admToken}`)
      .expect(200);
    expect(
      (healthAfter.body.alerts as { key: string }[]).some(
        (a) => a.key === 'publications_uncertain',
      ),
    ).toBe(false);
  });
});
