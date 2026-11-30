# D6 Lichess Puzzles

Checked 2026-11-30 against the live API. Source id `D6`, adapter `apps/api/src/sources/lichess/puzzles.ts`.

## What it gives

| Request | Returns |
|---|---|
| `GET https://lichess.org/api/puzzle/next?angle=<theme>` | A random puzzle with that theme (`mateIn1`, `mateIn2`, `advantage`, ...) |
| `GET https://lichess.org/api/puzzle/{id}` | One puzzle |
| `GET https://lichess.org/api/puzzle/daily` | Today's puzzle |

No token is needed for these three (they answered 200 without one). The response holds the starting position
(`puzzle.fen`, solver to move), the solution as UCI moves (solver's move first), the themes, the rating and the
game the puzzle was taken from.

## Terms

The Lichess puzzle database is released under **CC0**. The API follows the Lichess terms of service: one request
at a time, and wait at least a minute after an HTTP 429 (the gateway's `rateLimitBackoffMs` does this).

## What SMB keeps

Only the position, the solution, the themes and the rating. The game the puzzle came from is made of real people's
games, so its players, usernames and PGN are never stored or shown: the adapter drops them before the raw payload is
saved (`normalisePuzzle`). The recorded fixtures in `tests/fixtures/sources/lichess-puzzles/` are cut the same way.

## How it is checked

`apps/api/src/research/puzzle.ts` loads the position and replays every move of the solution with chess.js. A
puzzle with an illegal move, or one themed `mateInN` that does not end in checkmate after N moves, is excluded and
reported as `puzzle_invalid`. Reliability is `structured_feed`, so every puzzle claim is `single_source`.

## Not done

A rating or difficulty filter: `puzzle/next` can filter by difficulty only with a token. Add a token and the
`difficulty` parameter if the owner wants easier or harder puzzles.
