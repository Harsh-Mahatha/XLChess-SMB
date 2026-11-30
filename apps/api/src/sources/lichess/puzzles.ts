import { z } from 'zod';
import type { ChessPuzzle } from '@smb/shared';
import { SourceError } from '../errors.js';
import type { AdapterContext, ChessDataSource, RawItem } from '../types.js';

export const LICHESS_PUZZLES_SOURCE_ID = 'D6';
export const LICHESS_PUZZLES_ADAPTER_VERSION = 'lichess-puzzles/1.0.0';

/** The part of a Lichess puzzle response SMB uses. Everything else, including the players, is ignored. */
const LichessPuzzleResponse = z
  .object({
    game: z
      .object({
        id: z.string().min(1),
        perf: z.object({ key: z.string() }).passthrough().optional(),
        rated: z.boolean().optional(),
      })
      .passthrough()
      .optional(),
    puzzle: z
      .object({
        id: z.string().min(1),
        rating: z.number().int().positive(),
        plays: z.number().int().optional(),
        solution: z.array(z.string()).min(1),
        themes: z.array(z.string()),
        fen: z.string().min(10),
        initialPly: z.number().int().optional(),
        lastMove: z.string().optional(),
      })
      .passthrough(),
  })
  .passthrough();

export const puzzleUrl = (id: string): string =>
  `https://lichess.org/training/${encodeURIComponent(id)}`;

/**
 * Normalises one response. The raw payload kept as evidence leaves out the players of the source game (names and
 * usernames of private people): only the puzzle and the id of the game it came from are stored.
 */
export function normalisePuzzle(body: unknown, where: string): RawItem<ChessPuzzle> {
  const parsed = LichessPuzzleResponse.safeParse(body);
  if (!parsed.success) {
    throw new SourceError(
      'invalid_response',
      LICHESS_PUZZLES_SOURCE_ID,
      `puzzle response from ${where} has an unexpected shape`,
      parsed.error.issues,
    );
  }
  const { puzzle, game } = parsed.data;
  return {
    url: puzzleUrl(puzzle.id),
    raw: {
      puzzle,
      game: game ? { id: game.id, perf: game.perf?.key, rated: game.rated } : undefined,
    },
    data: {
      sourceId: LICHESS_PUZZLES_SOURCE_ID,
      externalId: puzzle.id,
      url: puzzleUrl(puzzle.id),
      fen: puzzle.fen,
      solution: puzzle.solution,
      themes: puzzle.themes,
      rating: puzzle.rating,
    },
  };
}

function parseJson(text: string, url: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new SourceError(
      'invalid_response',
      LICHESS_PUZZLES_SOURCE_ID,
      `${url} did not return JSON`,
    );
  }
}

/** Lichess puzzles (D6): one puzzle by id, a random puzzle for a theme, or the daily puzzle. */
export const lichessPuzzlesAdapter: ChessDataSource = {
  id: LICHESS_PUZZLES_SOURCE_ID,
  adapterVersion: LICHESS_PUZZLES_ADAPTER_VERSION,

  async fetchPuzzles(query, ctx: AdapterContext) {
    const url = query.externalId
      ? `${ctx.baseUrl}puzzle/${encodeURIComponent(query.externalId)}`
      : query.theme
        ? `${ctx.baseUrl}puzzle/next?angle=${encodeURIComponent(query.theme)}`
        : `${ctx.baseUrl}puzzle/daily`;
    const res = await ctx.http.get(url, { accept: 'application/json' });
    return [normalisePuzzle(parseJson(res.text, url), url)];
  },
};
