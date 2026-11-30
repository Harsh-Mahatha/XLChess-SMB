import request from 'supertest';
import { StubProvider } from '@smb/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createE2eHarness, type E2eHarness } from './support.js';

let h: E2eHarness;

beforeAll(async () => {
  h = await createE2eHarness();
}, 180_000);

afterAll(async () => {
  await h.stop();
});

describe('[AC-05] E2E Invalid Data & Validation Guardrails', () => {
  it('flags hallucinated model output as failed checks and refuses unacknowledged approval', async () => {
    h.setProvider(
      new StubProvider({
        handlers: {
          candidate: (task) => {
            const t = task.input as { slot: string };
            return {
              headline: `Hallucinated Rating ${t.slot}`,
              caption: `Gukesh (rated 2950) scored 5-0 in slot ${t.slot}.`,
              channelTexts: { x: `Gukesh rated 2950 scored 5-0 (${t.slot}).` },
              claimKeys: ['game.result'],
              hashtags: ['#chess'],
            };
          },
        },
      }),
    );

    const cycleId = await h.registerAndStartMatch('wcc-invalid-2026');
    await h.confirmGame(cycleId, 1, '1-0');

    await h.driveUntil(async () => {
      const n = await h.prisma.post_opportunities.count({ where: { status: 'awaiting_review' } });
      return n > 0;
    });

    const revToken = await h.mintJwt('reviewer', 'inv-rev');
    const queue = await request(h.app)
      .get('/v1/review/queue')
      .set('Authorization', `Bearer ${revToken}`)
      .expect(200);
    const oppId = queue.body.items[0].id as string;

    const detail = await request(h.app)
      .get(`/v1/opportunities/${oppId}`)
      .set('Authorization', `Bearer ${revToken}`)
      .expect(200);

    for (const c of detail.body.candidates) {
      expect(c.validation.passed).toBe(false);
    }

    const chosen = detail.body.candidates[0];
    // Unacknowledged failed checks refused (422)
    const refused = await request(h.app)
      .post(`/v1/revisions/${chosen.currentRevision.id}/approve`)
      .set('Authorization', `Bearer ${revToken}`)
      .send({
        contentHash: chosen.currentRevision.contentHash,
        channels: ['x'],
      })
      .expect(422);
    expect(refused.body.error.code).toBe('failed_checks');

    // Unknown extra request field refused (400)
    await request(h.app)
      .post(`/v1/revisions/${chosen.currentRevision.id}/approve`)
      .set('Authorization', `Bearer ${revToken}`)
      .send({
        contentHash: chosen.currentRevision.contentHash,
        channels: ['x'],
        unexpectedField: true,
      })
      .expect(400);

    expect(h.fakeX.tweets).toHaveLength(0);
  });
});
