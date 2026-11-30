import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ChessPuzzle } from '@smb/shared';
import { checkPuzzle } from '../../../apps/api/src/research/puzzle.js';
import { normalisePuzzle } from '../../../apps/api/src/sources/lichess/puzzles.js';

const load = (name: string): unknown =>
  JSON.parse(
    readFileSync(
      resolve(import.meta.dirname, '../../fixtures/sources/lichess-puzzles', `${name}.json`),
      'utf8',
    ),
  );
const puzzle = (name: string): ChessPuzzle => normalisePuzzle(load(name), name).data;

describe('D6 normalisation', () => {
  it('keeps the position, solution, themes and rating, and nothing about the source game', () => {
    const item = normalisePuzzle(load('mate-in-2'), 'x');
    expect(item.data).toMatchObject({
      sourceId: 'D6',
      externalId: 'hNlnG',
      rating: 1284,
      solution: ['g4f5', 'g7g6', 'e8h8'],
    });
    expect(item.url).toBe('https://lichess.org/training/hNlnG');
    expect(JSON.stringify(item)).not.toMatch(/players|username|pgn/i);
  });

  it('refuses a response of the wrong shape', () => {
    expect(() => normalisePuzzle({ puzzle: { id: 'x' } }, 'x')).toThrow(/unexpected shape/);
  });

  it('drops the players even if the provider sends them', () => {
    const body = {
      ...(load('mate-in-1') as object),
      game: { id: 'g1', players: [{ name: 'someone' }], pgn: 'e4 e5' },
    };
    expect(JSON.stringify(normalisePuzzle(body, 'x').raw)).not.toContain('someone');
  });
});

describe('checkPuzzle', () => {
  it.each([
    ['mate-in-1', 1],
    ['mate-in-2', 2],
    ['mate-in-5', 5],
  ])('proves %s ends in checkmate after %i moves by the solver', (name, n) => {
    const r = checkPuzzle(puzzle(name));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.mateIn).toBe(n);
  });

  it('accepts a puzzle that is not a mate, with no mate count', () => {
    const r = checkPuzzle(puzzle('best-move'));
    expect(r.ok && r.mateIn).toBe(null);
  });

  it('reports who is to move and the solution in standard notation', () => {
    const r = checkPuzzle(puzzle('mate-in-2'));
    expect(r.ok && r.sideToMove).toBe('white');
    expect(r.ok && r.san).toHaveLength(3);
  });

  it('rejects an illegal solution move', () => {
    const p = { ...puzzle('mate-in-2'), solution: ['a1a8', 'g7g6', 'e8h8'] };
    const r = checkPuzzle(p);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.detail).toMatch(/not legal/);
  });

  it('rejects a position that does not load', () => {
    expect(checkPuzzle({ ...puzzle('mate-in-1'), fen: 'not a position at all' }).ok).toBe(false);
  });

  it('rejects a mate theme the solution does not deliver', () => {
    const r = checkPuzzle({ ...puzzle('mate-in-2'), themes: ['mateIn3'] });
    expect(!r.ok && r.detail).toMatch(/mate in 3/);
    const notMate = checkPuzzle({ ...puzzle('best-move'), themes: ['mateIn2'] });
    expect(!notMate.ok && notMate.detail).toMatch(/does not end in checkmate/);
  });
});
