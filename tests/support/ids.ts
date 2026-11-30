export interface IdGenerator {
  nextInt: (max?: number) => number;
  nextHex: (bytes?: number) => string;
  nextUuid: () => string;
  reset: () => void;
}

/**
 * Deterministic seeded PRNG (Mulberry32) and UUID/hex generator for tests (D15).
 */
export function createIdGenerator(seed = 1): IdGenerator {
  let state = seed >>> 0;
  let counter = 0;

  const nextUint32 = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };

  return {
    nextInt(max = 1_000_000) {
      return nextUint32() % max;
    },
    nextHex(bytes = 32) {
      let out = '';
      while (out.length < bytes * 2) {
        out += nextUint32().toString(16).padStart(8, '0');
      }
      return out.slice(0, bytes * 2);
    },
    nextUuid() {
      counter++;
      const a = nextUint32().toString(16).padStart(8, '0');
      const b = (nextUint32() & 0xffff).toString(16).padStart(4, '0');
      const c = (0x4000 | (nextUint32() & 0x0fff)).toString(16).padStart(4, '0');
      const d = (0x8000 | (nextUint32() & 0x3fff)).toString(16).padStart(4, '0');
      const e = `${nextUint32().toString(16).padStart(8, '0')}${counter.toString(16).padStart(4, '0').slice(-4)}`;
      return `${a}-${b}-${c}-${d}-${e}`;
    },
    reset() {
      state = seed >>> 0;
      counter = 0;
    },
  };
}
