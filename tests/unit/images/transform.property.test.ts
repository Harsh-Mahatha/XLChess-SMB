import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  PhotoTransform,
  TRANSFORM_KEYS,
  transformProblems,
  transformedSize,
} from '@smb/shared';

const PERMITTED_KEYS = new Set<string>(TRANSFORM_KEYS);

describe('[AC-07] transform planner property tests', () => {
  it('valid PhotoTransform plans only emit crop, rotate, resize, encode and produce positive sizes', () => {
    fc.assert(
      fc.property(
        fc.record({
          spec: fc.constant(1 as const),
          crop: fc.option(
            fc.record({
              left: fc.integer({ min: 0, max: 200 }),
              top: fc.integer({ min: 0, max: 200 }),
              width: fc.integer({ min: 50, max: 800 }),
              height: fc.integer({ min: 50, max: 600 }),
            }),
            { nil: undefined },
          ),
          rotate: fc.option(
            fc.record({
              degrees: fc.constantFrom(-90, 0, 90, 180, 270),
            }),
            { nil: undefined },
          ),
          resize: fc.option(
            fc.record({
              width: fc.integer({ min: 100, max: 2000 }),
              height: fc.integer({ min: 100, max: 2000 }),
              fit: fc.constantFrom('inside' as const, 'cover' as const),
            }),
            { nil: undefined },
          ),
          encode: fc.record({
            format: fc.constantFrom('jpeg' as const, 'png' as const, 'webp' as const),
          }),
        }),
        (raw) => {
          const parsed = PhotoTransform.parse(raw);
          for (const key of Object.keys(parsed)) {
            expect(PERMITTED_KEYS.has(key)).toBe(true);
          }
          expect(transformProblems(parsed)).toEqual([]);

          const dim = transformedSize(parsed, 1600, 1200);
          expect(dim.width).toBeGreaterThan(0);
          expect(dim.height).toBeGreaterThan(0);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('always rejects any unpermitted transform operation outside crop/rotate/resize/encode', () => {
    const forbiddenOps = [
      'blur',
      'sharpen',
      'recolour',
      'filter',
      'flip',
      'composite',
      'inpaint',
      'upscale',
    ] as const;

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom(...forbiddenOps),
          fc.stringMatching(/^[a-z]{3,16}$/).filter((k) => !PERMITTED_KEYS.has(k)),
        ),
        (extraOp) => {
          const tainted = {
            spec: 1,
            encode: { format: 'jpeg' },
            [extraOp]: true,
          };
          expect(PhotoTransform.safeParse(tainted).success).toBe(false);
          expect(transformProblems(tainted).length).toBeGreaterThan(0);
        },
      ),
      { numRuns: 200 },
    );
  });
});
