import { describe, expect, it } from 'vitest';
import { gameIdentityKey, materialHash } from '../../../packages/shared/src/events/identity.js';
import type { GameCompletedPayload } from '../../../packages/shared/src/events/payloads.js';
import {
  isoWeekLabel,
  renderDedupeKey,
  scheduleSlotLabel,
} from '../../../packages/shared/src/schedule/keys.js';

describe('dedupe keys and labels', () => {
  it('calculates ISO week labels correctly including year boundaries', () => {
    // 2026-01-01 is Thursday -> 2026-W01
    expect(isoWeekLabel({ year: 2026, month: 1, day: 1 })).toBe('2026-W01');

    // 2026-12-31 is Thursday -> 2026-W53
    expect(isoWeekLabel({ year: 2026, month: 12, day: 31 })).toBe('2026-W53');

    // 2027-01-01 is Friday -> belongs to 2026-W53
    expect(isoWeekLabel({ year: 2027, month: 1, day: 1 })).toBe('2026-W53');

    // 2026-11-20 is Friday in week 47
    expect(isoWeekLabel({ year: 2026, month: 11, day: 20 })).toBe('2026-W47');
  });

  it('formats scheduleSlotLabel in UTC', () => {
    const slot = new Date('2026-11-20T09:00:00Z');
    expect(scheduleSlotLabel(slot)).toBe('s20261120T0900Z');
  });

  it('renders dedupe key with template and variables', () => {
    const rendered = renderDedupeKey('{postType}:{eventId}:{slot}', {
      postType: '1.1',
      eventId: 'pt1-1',
      slot: 's20261120T0900Z',
      date: '2026-11-20',
      week: '2026-W47',
    });
    expect(rendered).toBe('1.1:pt1-1:s20261120T0900Z');

    const withDateAndWeek = renderDedupeKey('{postType}:{date}:{week}', {
      postType: '1.1',
      eventId: 'pt1-1',
      slot: 's20261120T0900Z',
      date: '2026-11-20',
      week: '2026-W47',
    });
    expect(withDateAndWeek).toBe('1.1:2026-11-20:2026-W47');
  });

  it('throws on unknown placeholder', () => {
    expect(() =>
      renderDedupeKey('{postType}:{invalidPlaceholder}', {
        postType: '1.1',
        eventId: 'pt1-1',
        slot: 's20261120T0900Z',
        date: '2026-11-20',
        week: '2026-W47',
      }),
    ).toThrow(RangeError);
  });

  it('[AC-02] produces one stable key across two sources, re-delivery, and result corrections', () => {
    const k1 = gameIdentityKey('wcc-2026', 'classical', 7);
    const k2 = gameIdentityKey('wcc-2026', 'classical', 7);
    expect(k1).toBe('wcc-2026:game-7:result');
    expect(k1).toBe(k2);

    const basePayload: GameCompletedPayload = {
      kind: 'game_completed',
      postTypeId: '1.1',
      identityKey: k1,
      occurredAt: '2026-11-20T14:00:00Z',
      cycleKey: 'wcc-2026',
      gameNumber: 7,
      gameKind: 'classical',
      result: '1-0',
      players: {
        white: { name: 'Gukesh D' },
        black: { name: 'Sindarov J' },
      },
      scoreAfter: { a: 4, b: 3 },
      verification: 'verified',
      sourceIds: ['D1'],
    };

    // Re-delivery from a second source / different retrieved timestamp keeps the same materialHash
    const redelivered: GameCompletedPayload = {
      ...basePayload,
      occurredAt: '2026-11-20T14:05:00Z',
      sourceIds: ['D3'],
    };
    expect(materialHash(redelivered)).toBe(materialHash(basePayload));

    // Corrected result keeps the same identityKey/dedupeKey while changing materialHash (bumps version)
    const corrected: GameCompletedPayload = {
      ...basePayload,
      result: '1/2-1/2',
      scoreAfter: { a: 3.5, b: 3.5 },
    };
    expect(corrected.identityKey).toBe(basePayload.identityKey);
    expect(materialHash(corrected)).not.toBe(materialHash(basePayload));
  });
});
