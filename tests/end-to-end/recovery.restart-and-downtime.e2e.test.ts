import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { publishDue } from '../../apps/api/src/publishing/index.js';
import { createE2eHarness, type E2eHarness } from './support.js';
import { SimulatedCrash } from '../support/faults.js';

let h: E2eHarness;

beforeAll(async () => {
  h = await createE2eHarness();
}, 180_000);

afterAll(async () => {
  await h.stop();
});

describe('[AC-13] E2E Crash Restart & Downtime Recovery', () => {
  it('recovers from publish post-send crash with 1 tweet and skips stale unapproved work after 3-day downtime', async () => {
    const cycleId = await h.registerAndStartMatch('wcc-recovery-2026');
    await h.confirmGame(cycleId, 1, '1-0');

    await h.driveUntil(async () => {
      return (await h.prisma.post_opportunities.count({ where: { status: 'awaiting_review' } })) > 0;
    });

    const revToken = await h.mintJwt('reviewer', 'rec-rev');
    const admToken = await h.mintJwt('admin', 'rec-adm');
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
        channels: ['x'],
        acknowledgeFailedChecks: true,
      })
      .expect(201);
    const pubId = approved.body.publications[0].id as string;

    // Crash immediately after FakeX receives tweet, before DB persists published status
    let crashEnabled = true;
    h.publishHooks.onAfterSend = (id) => {
      if (id === pubId && crashEnabled) {
        crashEnabled = false;
        throw new SimulatedCrash('process died after X send');
      }
    };
    await expect(publishDue(h.makePublishDeps())).rejects.toBeInstanceOf(SimulatedCrash);
    h.publishHooks.onAfterSend = undefined;
    expect(h.fakeX.tweets).toHaveLength(1);

    // Restart after stale crash timeout -> recovers -> reconciles -> published without duplicating
    h.clock.advance({ seconds: 300 });
    await h.driveUntil(async () => {
      const p = await h.prisma.publications.findUniqueOrThrow({ where: { id: pubId } });
      return p.status === 'published';
    });
    expect(h.fakeX.tweets).toHaveLength(1);

    // 3-day downtime: an unapproved manual opportunity whose not_after expired is skipped as stale
    const configRow = await h.prisma.post_configs.findFirstOrThrow({
      where: { post_type_id: '1.1', is_active: true },
    });
    const [staleOpp] = (await h.pgc.query(
      `insert into smb.post_opportunities (post_type_id, post_config_id, dedupe_key, trigger_kind, status, not_after)
       values ('1.1', $1, 'e2e:downtime:stale-1', 'manual', 'researching', $2) returning id`,
      [configRow.id, new Date(h.clock.now().getTime() + 3600_000)],
    ).then((r) => r.rows)) as { id: string }[];

    // Simulate 3 days offline
    h.clock.advance({ hours: 72 });

    await h.driveUntil(async () => {
      const o = await h.prisma.post_opportunities.findUniqueOrThrow({ where: { id: staleOpp!.id } });
      return o.status === 'skipped';
    });

    const finalStale = await request(h.app)
      .get(`/v1/opportunities/${staleOpp!.id}/workflow`)
      .set('Authorization', `Bearer ${admToken}`)
      .expect(200);
    expect(finalStale.body.opportunity.status).toBe('skipped');
  });
});
