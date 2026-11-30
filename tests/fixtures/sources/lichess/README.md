# D3 Lichess Broadcast Fixtures

- **Source:**
  - `broadcasts.ndjson`, `tour.json`, `round.pgn`: recorded from Lichess Broadcast API (`https://lichess.org/api/broadcast`) on 2026-11-04.
  - `round-in-progress.pgn`, `round-abandoned.pgn`, `broadcast-empty.json`, `malformed.invalid.pgn`, `truncated.invalid.ndjson`: hand-written from `docs/sources/D3-lichess-broadcasts.md` on 2026-11-27.

## Files

- `broadcasts.ndjson` — NDJSON stream of 3 recent broadcasts.
- `tour.json` — single tournament with completed, ongoing, and upcoming rounds.
- `round.pgn` — finished round PGN with engine evaluations.
- `round-in-progress.pgn` — round with ongoing games (`Result "*"`).
- `round-abandoned.pgn` — round with an abandoned game (`Termination "abandoned"`).
- `broadcast-empty.json` — broadcast tournament whose rounds have no games yet.
- `malformed.invalid.pgn` — malformed PGN for parser/fault tests.
- `truncated.invalid.ndjson` — NDJSON stream cut mid-line for fault tests.
