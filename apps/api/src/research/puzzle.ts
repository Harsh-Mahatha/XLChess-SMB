import { Chess } from 'chess.js';
import type { ChessPuzzle } from '@smb/shared';

export type PuzzleCheck =
  | {
      ok: true;
      fen: string;
      sideToMove: 'white' | 'black';
      /** The solution in standard notation, replayed move by move. */
      san: string[];
      /** Moves the solving side plays. Set only when the last move gives checkmate. */
      mateIn: number | null;
    }
  | { ok: false; detail: string };

const MATE_THEME = /^mateIn(\d+)$/;

/**
 * Proves a puzzle before any claim exists: the starting position must load, every move of the solution must be legal
 * in turn, and a puzzle that says "mate in N" must really end in checkmate after N moves by the solver. Nothing is
 * taken on the provider's word.
 */
export function checkPuzzle(puzzle: ChessPuzzle): PuzzleCheck {
  let chess: Chess;
  try {
    chess = new Chess(puzzle.fen);
  } catch (err) {
    return { ok: false, detail: `the starting position does not load: ${(err as Error).message}` };
  }
  const sideToMove = chess.turn() === 'w' ? 'white' : 'black';
  const san: string[] = [];
  for (const [i, uci] of puzzle.solution.entries()) {
    try {
      const move = chess.move({
        from: uci.slice(0, 2),
        to: uci.slice(2, 4),
        ...(uci.length === 5 ? { promotion: uci[4] } : {}),
      });
      san.push(move.san);
    } catch {
      return { ok: false, detail: `solution move ${i + 1} (${uci}) is not legal in the position` };
    }
  }
  const mated = chess.isCheckmate();
  const mateIn = mated ? Math.ceil(puzzle.solution.length / 2) : null;

  const claimed = puzzle.themes.map((t) => MATE_THEME.exec(t)).find((m) => m !== null);
  if (claimed) {
    const n = Number(claimed[1]);
    if (mateIn === null)
      return {
        ok: false,
        detail: `themed mate in ${n} but the solution does not end in checkmate`,
      };
    if (mateIn !== n)
      return { ok: false, detail: `themed mate in ${n} but the solution mates in ${mateIn}` };
  }
  return { ok: true, fen: puzzle.fen, sideToMove, san, mateIn };
}
