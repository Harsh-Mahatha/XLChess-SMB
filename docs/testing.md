# Testing Guide

All automated checks run completely offline against deterministic fixtures, virtual clocks, and localhost HTTP fakes (`installNoNetworkGuard` in `tests/support/no-network.ts` rejects any outbound non-loopback network connection).

## Running Tests

| Suite | Command | Database needed? |
|---|---|---|
| Static gates (types, lint, format, config, fixtures) | `npm run typecheck && npm run lint && npm run format:check && npm run config:validate && npm run fixtures:check` | No |
| Unit & property tests | `npm test` | No |
| DB & HTTP integration tests | `npm run test:integration` | Yes |
| End-to-end suites (all 14 flows) | `npm run test:e2e` | Yes |
| Coverage (unit + integration) | `npm run test:coverage` | Yes |
| Everything sequentially | `npm run test:all` | Yes |

### Running DB & E2E Tests Without Docker

Point `SMB_TEST_DATABASE_URL` at any PostgreSQL 17 instance with roles `anon`, `authenticated`, and `service_role` present (for example `embedded-postgres` running in a scratch directory outside the repo):

```powershell
$env:SMB_TEST_DATABASE_URL = "postgresql://postgres:postgres@localhost:54329/postgres"
npm run test:integration
npm run test:e2e
npm run test:coverage
```

Every integration and E2E test rebuilds the `smb` schema cleanly via migrations + `supabase/seed.sql` inside `freshDb()`.

## Defects & Test Seams Fixed in Phase 1.20

Every production code change made during Phase 1.20 is listed below with its commit:

| Commit | Scope | Description |
|---|---|---|
| `15c5e34` | Defect fix | Checked `config.enabled` before `postType.enabled` in `apps/api/src/scheduling/tick.ts` so config-level disable overrides are reported as `config_disabled` instead of shadowed by `post_types.enabled`. |
| `570ebc8` | Contract hardening | Added `.strict()`, string max lengths, record size caps (`PromptVersionMap`), and `.max(100)` (`SelfTestResultWire.steps`) to `packages/shared/src/worker/index.ts`. |
| `e9fa0ac` | Validation fix | Rejected whitespace-only candidate headlines/captions (`.refine((s) => s.trim().length > 0)`) and unrendered channel Markdown in `packages/shared/src/generation/schemas.ts` and `validate.ts`. |
| `33fc0c6` | Resilience fix | Capped `Retry-After` rate-limit pause in `apps/api/src/sources/http.ts` (`Math.max(limits.rateLimitBackoffMs, 300_000)`). |
| `0b2b424` | Input hardening | Enforced `.strict()` on mutating `/v1` request schemas in `apps/api/src/http/routes/{admin,scheduling,workflow}.ts` and `apps/api/src/publishing/schemas.ts`. |
| `052181b` | Defect fix | Mapped malformed JSON (`400 bad_json`) and oversized payloads (`413 payload_too_large`) in `apps/api/src/http/errors.ts` instead of falling through to `500 internal_error`. |
| `459e8b7` | Test seam | Added optional `onStep` hook on `WorkflowDeps` (`apps/api/src/workflow/types.ts`, `runner.ts`) and optional `onAfterSend` hook on `PublishDeps` (`apps/api/src/publishing/service.ts`) for deterministic crash-recovery simulation (defaulting to no-op). |

## Coverage Baseline

> Measured by `npm run test:coverage` (unit + integration combined, Vitest `v8` provider). Enforced thresholds in [`vitest.coverage.config.ts`](../vitest.coverage.config.ts).

| Area | Statements / Lines | Branches | Functions | Threshold status |
|---|---|---|---|---|
| `packages/shared/src` | _Pending final gate run_ | — | — | — |
| `apps/api/src` | _Pending final gate run_ | — | — | — |
| `apps/worker/src` | _Pending final gate run_ | — | — | — |
| **All files** | _Pending final gate run_ | — | — | — |

## Fixtures Provenance & Skipped Tests Policy

- **Source fixtures (`tests/fixtures/sources/`):** Hand-constructed synthetic JSON and PGN snippets checked in under MIT/project ownership; verified by `npm run fixtures:check` (`tests/fixtures/check-fixtures.ts`). No real upstream captures carrying PII or third-party text.
- **Reference image fixtures (`tests/fixtures/images/reference/`):** Deterministically generated 1600×1200 PNG portraits (`player-a.png`, `player-b.png`) hashed in `hashes.json`.
- **Permitted skips:** No test may use `.skip`, `.todo`, or `.only` unconditionally. The only allowed conditional skips are:
  1. `tests/unit/assets/reference-assets.real.test.ts` (skips cleanly via `describe.skipIf(!process.env.SMB_REFERENCE_ASSETS_DIR)` when optional external reference photos are not supplied).
  2. Existing env-gated live integration smoke tests (`tests/unit/sources/live.test.ts`, `tests/unit/images/live.test.ts`), which require explicit opt-in env vars.
