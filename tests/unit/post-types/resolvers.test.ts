import { describe, expect, it } from 'vitest';
import type { ChessEvent, PostTypeConfig } from '@smb/shared';
import { ContextResolvers } from '../../../apps/api/src/scheduling/context.js';
import {
  broadcastMatches,
  claimedByNamedType,
  themeForDay,
} from '../../../apps/api/src/scheduling/resolvers.js';

const NOW = new Date('2026-12-01T10:00:00Z');
const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000).toISOString();
const event = (over: Partial<ChessEvent> = {}): ChessEvent => ({
  sourceId: 'D3',
  externalId: 'e1',
  name: 'Tata Steel Chess Masters 2027',
  url: 'https://lichess.org/broadcast/x/e1',
  status: 'upcoming',
  startDate: day(10),
  location: 'Wijk aan Zee',
  tier: 5,
  rounds: [],
  ...over,
});
const subject = (over: Record<string, unknown> = {}) => ({
  kind: 'broadcast' as const,
  nameIncludes: [] as string[],
  minTier: 4,
  leadDays: 45,
  ...over,
});

describe('broadcastMatches', () => {
  it('accepts an upcoming, located, high-tier broadcast inside the lead window', () => {
    expect(broadcastMatches(subject(), event(), NOW)).toBe(true);
  });
  it.each([
    ['already started', { status: 'in_progress' as const }],
    ['without a start date', { startDate: undefined }],
    ['without a location', { location: undefined }],
    ['too far ahead', { startDate: day(60) }],
    ['in the past', { startDate: day(-1) }],
    ['low tier', { tier: 3 }],
    ['without a tier', { tier: undefined }],
  ])('rejects a broadcast that is %s', (_why, over) => {
    expect(broadcastMatches(subject(), event(over), NOW)).toBe(false);
  });
  it('matches names case-insensitively when the post type is named', () => {
    const s = subject({ nameIncludes: ['tata steel'], minTier: 3 });
    expect(broadcastMatches(s, event(), NOW)).toBe(true);
    expect(broadcastMatches(s, event({ name: 'Norway Chess 2027' }), NOW)).toBe(false);
  });
});

describe('claimedByNamedType', () => {
  const named = [
    { id: '1.8', enabled: true, subject: subject({ nameIncludes: ['Tata Steel'], minTier: 3 }) },
  ];
  it('leaves a broadcast to the named post type that matches it', () => {
    expect(claimedByNamedType(event(), NOW, named)).toBe(true);
  });
  it('does not claim a broadcast no named type matches, or when the named type is off', () => {
    expect(claimedByNamedType(event({ name: 'Open Festival' }), NOW, named)).toBe(false);
    expect(claimedByNamedType(event(), NOW, [{ ...named[0]!, enabled: false }])).toBe(false);
  });
});

describe('themeForDay', () => {
  it('rotates through the themes day by day', () => {
    const themes = ['a', 'b', 'c'];
    const seen = [0, 1, 2, 3].map((n) =>
      themeForDay(themes, new Date(NOW.getTime() + n * 86_400_000)),
    );
    expect(new Set(seen.slice(0, 3)).size).toBe(3);
    expect(seen[3]).toBe(seen[0]);
  });
});

describe('ContextResolvers.for', () => {
  const cfg = (kind: string) => ({ id: '9.9', subject: { kind } }) as unknown as PostTypeConfig;
  const hold = (code: string) => ({
    async resolve() {
      return { kind: 'hold' as const, code, reason: code };
    },
  });
  it('uses the resolver for the subject kind', () => {
    const r = new ContextResolvers();
    const mine = hold('x');
    r.registerKind('puzzle', mine);
    expect(r.for('9.9', cfg('puzzle'))).toBe(mine);
  });
  it('lets a resolver registered for the id win', () => {
    const r = new ContextResolvers();
    const byId = hold('id');
    r.register('9.9', byId);
    expect(r.for('9.9', cfg('puzzle'))).toBe(byId);
  });
  it('holds, and never falls back to the empty default, when a kind has no resolver', async () => {
    const res = await new ContextResolvers().for('9.9', cfg('puzzle')).resolve({} as never);
    expect(res).toMatchObject({ kind: 'hold', code: 'no_resolver' });
  });
});
