import { describe, expect, it } from 'vitest';
import { clinched, matchScore, uniqueWinner, type ScoredGame } from '@smb/shared';

describe('championship scoring', () => {
  const games: ScoredGame[] = [
    { kind: 'classical', state: 'confirmed', result: '1-0', whitePlayer: 'a' }, // A +1
    { kind: 'classical', state: 'confirmed', result: '1/2-1/2', whitePlayer: 'b' }, // A +0.5, B +0.5
    { kind: 'classical', state: 'confirmed', result: '0-1', whitePlayer: 'b' }, // A +1 (B was white and lost)
    { kind: 'classical', state: 'result_observed', result: '0-1', whitePlayer: 'a' }, // ignored
    { kind: 'classical', state: 'in_progress', result: null, whitePlayer: 'b' }, // ignored
    { kind: 'classical', state: 'scheduled', result: null, whitePlayer: null }, // ignored
    { kind: 'tiebreak', state: 'confirmed', result: '0-1', whitePlayer: 'a' }, // B +1 (tiebreak)
  ];

  it('counts only confirmed games and respects whitePlayer', () => {
    expect(matchScore(games, 'classical')).toEqual({ a: 2.5, b: 0.5, confirmed: 3 });
    expect(matchScore(games, 'tiebreak')).toEqual({ a: 0, b: 1, confirmed: 1 });
    expect(matchScore(games)).toEqual({ a: 2.5, b: 1.5, confirmed: 4 });
  });

  it('clinched requires strictly more than half of totalGames', () => {
    expect(clinched({ a: 7.5, b: 2.5 }, 14)).toBe('a');
    expect(clinched({ a: 7.0, b: 3.0 }, 14)).toBeNull();
    expect(clinched({ a: 3.0, b: 7.5 }, 14)).toBe('b');
  });

  it('uniqueWinner returns null on ties and the leader otherwise', () => {
    expect(uniqueWinner({ a: 7, b: 7 })).toBeNull();
    expect(uniqueWinner({ a: 7.5, b: 6.5 })).toBe('a');
    expect(uniqueWinner({ a: 6.5, b: 7.5 })).toBe('b');
  });

  it('[AC-04] computes a 14-game match ending 7.5 to 6.5, forfeits/unplayed, and flips on result correction', () => {
    const match14: ScoredGame[] = [
      ...Array.from({ length: 12 }, (_, idx) => ({
        kind: 'classical' as const,
        state: 'confirmed' as const,
        result: '1/2-1/2' as const,
        whitePlayer: (idx % 2 === 0 ? 'a' : 'b') as 'a' | 'b',
      })),
      { kind: 'classical', state: 'confirmed', result: '1-0', whitePlayer: 'a' }, // A wins game 13 (forfeit or decisive)
      { kind: 'classical', state: 'confirmed', result: '1/2-1/2', whitePlayer: 'b' },
    ];
    const score = matchScore(match14, 'classical');
    expect(score).toEqual({ a: 7.5, b: 6.5, confirmed: 14 });
    expect(clinched(score, 14)).toBe('a');
    expect(uniqueWinner(score)).toBe('a');

    // If game 13 result flips after a correction from 1-0 to 0-1, B wins 7.5-6.5 instead
    const corrected: ScoredGame[] = match14.map((g, idx) =>
      idx === 12 ? { ...g, result: '0-1' } : g,
    );
    const flipped = matchScore(corrected, 'classical');
    expect(flipped).toEqual({ a: 6.5, b: 7.5, confirmed: 14 });
    expect(clinched(flipped, 14)).toBe('b');
    expect(uniqueWinner(flipped)).toBe('b');
  });
});
