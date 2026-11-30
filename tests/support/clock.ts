export type ClockAdvance =
  | number
  | {
      ms?: number;
      seconds?: number;
      minutes?: number;
      hours?: number;
      days?: number;
    };

export interface VirtualClock {
  /** Current virtual instant (returns a fresh Date copy). */
  now: () => Date;
  /** Current virtual epoch milliseconds. */
  ms: () => number;
  /** Moves the clock forward by milliseconds or named units. */
  advance: (delta: ClockAdvance) => Date;
  /** Jumps to an explicit instant. */
  set: (at: Date | string | number) => Date;
}

function toMs(input: Date | string | number): number {
  const n = input instanceof Date ? input.getTime() : new Date(input).getTime();
  if (!Number.isFinite(n)) {
    throw new RangeError(`Invalid clock instant: ${String(input)}`);
  }
  return n;
}

/**
 * Deterministic virtual clock for tests. Never reads the system clock once created.
 */
export function createClock(start: Date | string | number = '2026-11-20T10:00:00.000Z'): VirtualClock {
  let currentMs = toMs(start);

  return {
    now: () => new Date(currentMs),
    ms: () => currentMs,
    advance: (delta: ClockAdvance) => {
      if (typeof delta === 'number') {
        currentMs += delta;
      } else {
        const ms = delta.ms ?? 0;
        const seconds = (delta.seconds ?? 0) * 1000;
        const minutes = (delta.minutes ?? 0) * 60_000;
        const hours = (delta.hours ?? 0) * 3_600_000;
        const days = (delta.days ?? 0) * 86_400_000;
        currentMs += ms + seconds + minutes + hours + days;
      }
      return new Date(currentMs);
    },
    set: (at: Date | string | number) => {
      currentMs = toMs(at);
      return new Date(currentMs);
    },
  };
}
