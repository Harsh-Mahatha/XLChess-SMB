import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { occurrencesBetween, renderDedupeKey, type TimedRule } from '@smb/shared';

const ZONES = ['UTC', 'America/New_York', 'Europe/London', 'Asia/Kolkata', 'Asia/Tokyo'] as const;

describe('schedule property tests', () => {
  it('occurrencesBetween produces strictly increasing timestamps strictly inside (after, upTo]', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ZONES),
        fc.integer({ min: 0, max: 23 }),
        fc.integer({ min: 0, max: 59 }),
        fc.integer({ min: 1_700_000_000_000, max: 1_850_000_000_000 }),
        fc.integer({ min: 1, max: 14 * 24 * 3600 * 1000 }),
        (tz, hour, minute, startMs, spanMs) => {
          const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
          const rule: TimedRule = { kind: 'daily', times: [time], staleAfterMinutes: 60 };
          const after = new Date(startMs);
          const upTo = new Date(startMs + spanMs);

          const occs = occurrencesBetween(rule, tz, after, upTo);
          for (let i = 0; i < occs.length; i++) {
            const t = occs[i]!.getTime();
            expect(t).toBeGreaterThan(after.getTime());
            expect(t).toBeLessThanOrEqual(upTo.getTime());
            if (i > 0) expect(t).toBeGreaterThan(occs[i - 1]!.getTime());
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it('renderDedupeKey is deterministic and collision-free across distinct tuple inputs', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^\d{1,2}\.\d{1,2}$/),
        fc.stringMatching(/^[a-z0-9-]{3,20}$/),
        fc.stringMatching(/^[a-z0-9-]{3,20}$/),
        fc.date({ min: new Date('2024-01-01T00:00:00Z'), max: new Date('2030-01-01T00:00:00Z') }),
        (postType, eventA, eventB, slot) => {
          fc.pre(!Number.isNaN(slot.getTime()) && eventA !== eventB);
          const template = '{postType}:{eventId}:{slot}';
          const k1 = renderDedupeKey(template, { postType, eventId: eventA, slot }, 'UTC');
          const k1Repeat = renderDedupeKey(template, { postType, eventId: eventA, slot }, 'UTC');
          const k2 = renderDedupeKey(template, { postType, eventId: eventB, slot }, 'UTC');

          expect(k1).toBe(k1Repeat);
          expect(k1).not.toBe(k2);
        },
      ),
      { numRuns: 200 },
    );
  });
});
