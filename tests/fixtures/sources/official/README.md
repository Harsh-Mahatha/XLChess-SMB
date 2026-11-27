# D1 Official Championship Record Fixtures

- **Source:** Hand-written from `docs/sources/D1-fide-confirmed-record.md` and `apps/api/src/sources/official/adapter.ts`.
- **Date:** 2026-11-27
- **Status:** Hand-written (D1 reads SMB's operator-confirmed championship record rather than scraping FIDE).

## Files

- `game-finished.json` — valid cycle + confirmed game 7 (`1-0`).
- `game-corrected.json` — valid cycle + corrected game 7 (`1/2-1/2`, `resultVersion: 2`).
- `missing-field.invalid.json` — intentionally missing required fields (`cycle_key`, `title`) for schema rejection tests.
