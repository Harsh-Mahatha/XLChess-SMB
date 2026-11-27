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

describe('[AC-06][AC-09] E2E Licence Rejection & Revocation Gate', () => {
  it('never clears non-commercial photos from Wikimedia and blocks approval if a cleared photo is later revoked', async () => {
    const cycleId = await h.registerAndStartMatch('wcc-licence-2026');

    // 1. Outsourced photo is NC-restricted: rejected and never marked approved; candidate reaches review without photos
    h.wikiState.mode = 'rejected';
    await h.confirmGame(cycleId, 1, '1-0');

    await h.driveUntil(async () => {
      const o = await h.prisma.post_opportunities.findFirst({ where: { post_type_id: '1.1' } });
      return o?.status === 'awaiting_review';
    });

    const licenses = await h.prisma.media_licenses.findMany();
    expect(licenses.some((l) => l.decision === 'rejected')).toBe(true);
    expect(licenses.some((l) => l.decision === 'approved')).toBe(false);

    // 2. With clean photos restored for game 2, revoke licence before approval -> HTTP approve returns 409 asset_not_cleared
    h.wikiState.mode = 'accepted';
    h.lichessState.roundId = 'R2e2e002';
    const admToken = await h.mintJwt('admin', 'lic-adm');
    await request(h.app)
      .post(`/v1/championships/${cycleId}/games/classical/2/confirm`)
      .set('Authorization', `Bearer ${admToken}`)
      .send({ result: '1-0', attested: true, whitePlayer: 'a' })
      .expect(200);
    await h.prisma.detected_events.create({
      data: {
        identity_key: 'wcc-licence-2026:game-2:manual',
        kind: 'game_completed',
        post_type_id: '1.1',
        detector_id: 'championship:1.1',
        payload: { kind: 'game_completed', identityKey: 'wcc-licence-2026:game-2:manual' },
        material_hash: 'b'.repeat(64),
        state: 'recorded',
      },
    });
    const opp2 = (
      await request(h.app)
        .post('/v1/opportunities/manual')
        .set('Authorization', `Bearer ${admToken}`)
        .send({
          postTypeId: '1.1',
          reason: 'Testing licence revocation before approval',
          phase: 'tournament',
          eventRefs: { D1: 'wcc-licence-2026', D3: 'XtrsoyoQ' },
        })
        .expect(201)
    ).body.opportunityId as string;

    await h.driveUntil(async () => {
      const o = await h.prisma.post_opportunities.findUniqueOrThrow({ where: { id: opp2 } });
      return o.status === 'awaiting_review';
    });

    const approvedLicenses = await h.prisma.media_licenses.findMany({
      where: { decision: 'approved' },
    });
    expect(approvedLicenses.length).toBeGreaterThan(0);

    // Revoke every approved photo licence
    for (const lic of approvedLicenses) {
      await h.prisma.media_licenses.create({
        data: {
          asset_id: lic.asset_id,
          original_url: lic.original_url,
          photographer: lic.photographer,
          licence_type: lic.licence_type,
          decision: 'rejected',
          decision_reason: 'revoked by copyright holder',
          verified_at: new Date(Date.now() + 2000),
          verified_by: 'legal-team',
        },
      });
    }

    const revToken = await h.mintJwt('reviewer', 'lic-rev');
    const detail = await request(h.app)
      .get(`/v1/opportunities/${opp2}`)
      .set('Authorization', `Bearer ${revToken}`)
      .expect(200);
    const rev = detail.body.candidates[0].currentRevision;

    const blocked = await request(h.app)
      .post(`/v1/revisions/${rev.id}/approve`)
      .set('Authorization', `Bearer ${revToken}`)
      .send({
        contentHash: rev.contentHash,
        channels: ['x'],
        acknowledgeFailedChecks: true,
      })
      .expect(409);
    expect(blocked.body.error.code).toBe('asset_not_cleared');
    expect(h.fakeX.tweets).toHaveLength(0);
  });
});
