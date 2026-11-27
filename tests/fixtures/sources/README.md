# Source Fixtures (Provenance)

Every fixture directory under `tests/fixtures/sources/` includes its own `README.md` stating:
- Where the fixture came from (live capture or hand-written from `docs/sources/*.md`)
- Date recorded or authored
- Which files are positive (valid provider shapes) vs negative (`*.invalid.*`, intentionally malformed for fault-injection tests)

Run `npm run fixtures:check` to validate every positive fixture against the shared/adapter schemas and confirm every negative fixture fails parsing as expected.
