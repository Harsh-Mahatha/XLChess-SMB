# SMB — Completion & Integration Audit

Audit date: 2026-12-01 · Repository state: `main` @ `bbcd624` (working tree clean apart from `Temp Prompt.txt`) · Auditor: Claude (read-only; **no source, config, migration or database was changed**; the only file written to the repo is this report).

How to read this report:

- **Confirmed** = I traced it in source (or reproduced it with a safe command) and the evidence is cited.
- **Suspected** = plausible from the code, but needs a real machine, a database or a live service to settle. These are never counted as defects.
- "Home PC absent" is **not** treated as a gap anywhere. Sections that touch the PC separate *code that can be finished now* from *validation that needs the real machine*.
- Graphify was used as the starting point for the TypeScript areas (`graphify query` on the job/claim/lease flow, `worker_selftest` and ComfyUI usage). Every finding below was then checked in the source. `installer/`, `config/`, `supabase/` and `docs/` are not in the graph and were read directly.

---

## A. Executive Summary

### Current implementation status

SMB is a nearly complete, well-tested **server + worker** system for the X channel, with a Windows installer that is more capable than a typical first version. The unit suite, type checks, lint, config validation, fixture checks and installer Pester tests all pass. The architecture is coherent: one Postgres job table, two lanes (`server` / `gpu`), a device-token worker protocol, and an external XLChess app that reviews through a minted-JWT proxy.

What is **not** finished is mostly the *glue around deployment and operation*, not the core pipeline:

1. There is **no tooling to perform the first manual step of the target experience**: creating the pairing code (no CLI, no XLChess screen/proxy for any worker-admin or ops route).
2. **All deployment/handover documentation and hosting artifacts are missing** (phase 1.21 docs were deliberately deferred).
3. **ComfyUI + Z-Image-Turbo (~22 GB) is installed and gates the installer, but no production job ever uses it.**
4. **There is no worker update script**, although the protocol (`worker_outdated`, `updateRequired`) and the docs depend on one.
5. A few **misconfiguration footguns** (all loops default off, `SMB_TRUST_PROXY=0` blocks every worker call behind a TLS proxy, `/health` is not a readiness probe).

### Overall architecture (one paragraph)

`apps/api` (Express 5 + Prisma client over SQL-first Supabase migrations) owns config, scheduling, event ingestion, research, story selection, images/licensing, graphics, review/approval, publishing and metrics. A Postgres `jobs` table feeds an in-process **server-lane** runner (`research_build`, `story_select`, `images_discover`, `graphics_render`, `assets_purge`) and a **gpu lane** that only paired workers claim over `/worker/v1/*` (`candidates_generate`, `revision_from_feedback`, `worker_selftest`). `apps/worker` is a Node 22 agent (bundled to `worker.cjs`) that drives Ollama (`qwen3.5:9b`) and a headless ComfyUI one GPU stage at a time. `installer/` prepares the Windows PC. `packages/shared` holds the Zod contracts, prompts and validators used on both sides. The XLChess web app (separate repo) is the only UI.

### Major completed components (all evidenced by passing offline suites)

- Config loader/validator/versioning, source gateway + adapters (D1 operator-confirmed, D3 Lichess, D6 puzzles), research packages and fact verification, story selection, prompts/validators, image licensing and integrity, SVG/Sharp graphics, review/approval binding, feedback learning, X publishing with duplicate safeguards and `dry_run` default, scheduling, championship lifecycle, event ingestion, workflow orchestration with lease reaper, security/worker protocol, KPIs/cost, operator entries.
- Worker: pairing, DPAPI token read, claim/heartbeat/complete/fail loop, checkpoint recovery, sequential GPU stages with VRAM-release verification, health file, local self-test.
- Installer: preflight, pinned/verified downloads, resumable idempotent steps, WinSW service (virtual account with LocalSystem fallback), watchdog task, firewall, power settings, shortcuts, repair/diagnose/uninstall, packaging.
- XLChess side (verified by reading `../Chess-Project`): backend proxy + permission model for review, metrics and operator entries, with frontend pages for review, metrics and entries.

### Major outstanding gaps (details in Section E)

| ID | Gap | Severity |
|---|---|---|
| G-01 | No tool to create pairing codes / operate workers, publish mode, jobs, publications (no CLI, no XLChess proxy/UI) | High |
| G-02 | No deployment/operations/handover docs, hosting config, or first-run runbook | High |
| G-03 | Image model path is disconnected from production (ComfyUI installed, never used by a job) | High |
| G-04 | No worker update script; `worker_outdated` runbook points at a file that does not exist | High |
| G-05 | Flagship World Championship flow depends on operator-confirmed data, and the XLChess screens for confirming games/championships do not exist | High |
| G-06 | Installer never verifies the server-side end-to-end test, and API URL problems surface only after a ~31 GB download | Medium |
| G-07 | OpenAPI contract omits 7 mounted routes | Medium |
| G-08 | Server loops all default off; the lease reaper lives inside the workflow tick | Medium |
| G-09 | `SMB_TRUST_PROXY` default blocks all worker traffic behind a TLS-terminating proxy; `/health` is not readiness | Medium |
| G-10 | Revoked/unauthorised worker silently stops claiming but reports healthy | Medium |
| G-11 | Runtime/installer code paths with no automated tests; CI skips installer tests and packaging | Medium |
| G-17 / G-18 | D1/D7 adapters ignored the gateway's database; key moments lost when D1 is listed first (both found by the integration run, **fixed**) | Medium |
| G-19 | 2 integration tests in `recovery.test.ts` still failing, cause not yet established | Low–Medium |

### Estimated readiness (judgement, with the basis stated)

| Area | Estimate | Basis |
|---|---|---|
| Server pipeline (X, dry-run) as code | ~90% | Everything built and offline-tested; integration/E2E not re-run here (no isolated DB confirmed) |
| Worker as code | ~85% | Full protocol implemented; production image stage and a few runtime paths untested/unwired |
| Installer as code | ~80% | Complete happy path; missing update, API-side verification, early URL validation |
| Operability / handover | ~40% | No runbook, no pairing tooling, no hosting artifacts, no admin UI for ops |
| Physically validated on target hardware | 0% by design | Home PC not configured (not counted as a gap) |

These are judgement bands, not measurements. The only measured facts are in Section G.

---

## B. Architecture Overview

```text
XLChess frontend ──cookie session──▶ XLChess backend ──(mints ≤5 min JWT: sub, smb_role)──▶ SMB API  /v1/*
                                                                                              │
              ┌───────────────────────────── Postgres (Supabase, schema smb) ◀──────────────┤
              │   jobs table: lane = server | gpu     Storage: originals, derived, renders,  │
              │                                       generated, evidence (private)          │
              ▼                                                                              ▼
   in-process server-lane runner                                          /worker/v1/*  (device token smbw_…)
   research_build → story_select → images_discover → graphics_render           ▲  outbound HTTPS only
   assets_purge (daily)                                                         │
                                                                    Home PC: worker.cjs (WinSW service)
                                                                    ├─ Ollama  qwen3.5:9b   (127.0.0.1:11434)
                                                                    └─ ComfyUI z-image-turbo (127.0.0.1:8188, self-test only today)
```

| Component | Responsibility | Key files |
|---|---|---|
| **API** `apps/api` | REST (`/v1`, `/worker/v1`, `/health`, OpenAPI), JWT verification, scheduler, event pollers, workflow tick + runner, source gateway, research, story, image pipeline, graphics, review, X publishing, metrics, `ops` CLI | `src/server.ts`, `src/app.ts`, `src/env.ts`, `src/workflow/*`, `src/workers/*`, `src/http/routes/*` |
| **Worker** `apps/worker` | Pair, heartbeat, claim GPU jobs, run Ollama stages sequentially, verify VRAM release, report results, health file | `src/index.ts`, `src/jobs.ts`, `src/stages.ts`, `src/runtimes/*` |
| **Installer** `installer/` | Preflight, download/verify runtimes + models, config.json, DPAPI pairing, WinSW service, watchdog, firewall, power, self-test, repair/diagnose/uninstall | `setup-xlchess-worker.ps1`, `lib/*.psm1`, `manifest.json` |
| **Shared** `packages/shared` | Zod contracts (config, jobs, worker wire, generation), prompts + `promptVersions()`, validators, AI providers (stub/Ollama) | `src/worker`, `src/jobs`, `src/generation`, `src/ai` |
| **Config** `config/` | 8 post types (of 134 taxonomy subtypes), 11 sources, 4 channels (only `x` enabled), 8 graphic templates | `config/*.json` |
| **DB** `supabase/` | 29 SQL migrations (source of truth), dev seed, bucket creation inside migrations | `supabase/migrations/*` |

Boundaries worth remembering:

- **Lane split.** Story selection runs on the server (deterministic code, not a model). Only candidate writing and revision-from-feedback need the PC. With `SMB_AI_PROVIDER=stub` the gpu lane runs in-process with a stub; **production requires `worker`** (enforced in `env.ts`).
- **Auth split.** XLChess JWT cannot reach `/worker/v1/*`; device tokens cannot reach `/v1/*`. Social credentials never leave the API host.
- **XLChess is a separate repo** (`../Chess-Project`, currently on branch `feature/smb-operator-entries-ui`). Its proxy only forwards the calls listed in `config/smb-review.ts` (see G-01).

---

## C. Implementation Inventory

Legend: ✅ implemented and tested offline · 🟡 partial/untested path · ❌ missing

### C.1 API (`apps/api`)

| Module | Status | Notes / files |
|---|---|---|
| HTTP, auth, route policy | ✅ | `http/*`, `auth/*`; 77-entry `ROUTE_POLICY`; HS256/RS256 verify; security headers; rate limits (in-memory, per instance) |
| OpenAPI | 🟡 | 69 documented ops; **7 mounted routes missing** (G-07) |
| Config + sync | ✅ | `config/*`; refuses to boot on invalid config; hash-versioned `post_configs` |
| Sources | ✅/🟡 | D1 (manual, operator-confirmed), D3 Lichess, D6 puzzles approved. D2/D4/D5 are `pending_verification` with no capabilities (by design) |
| Research + verification | ✅ | `research/*`; result facts need `verified` (official or ≥2 sources) |
| Story selection, generation, validation | ✅ | `story/*`, `generation/*`, shared validators |
| Images, licensing, integrity, storage | ✅ | `images/*`, `assets/*`, `storage/*`; buckets created by migrations |
| Graphics | ✅/🟡 | SVG+Sharp. Mappers exist for 4 of 8 templates (`player-vs-player`/`game-result`, `upcoming-tournament`, `chess-puzzle`, `xlchess-update`) — exactly the 4 that configured post types use. `chess-news`, `player-ranking`, `rating-movement`, `tournament-result` have no mapper but no post type uses them |
| Review/approval/revision/feedback | ✅ | `review/*`; approval bound to content hash |
| Publishing | ✅/🟡 | X only (`publishers: { x }` in `server.ts`); `dry_run` default; live needs 3 env gates + typed confirmation. Facebook/Instagram/Discord ❌ (1.23, post-V1) |
| Scheduling, championship, events | ✅ | Loops are **off by default** (G-08) |
| Workflow orchestration + recovery | ✅ | `workflow/*`, `jobs/*`; lease reaper, stale expiry, retries, corrections |
| Worker protocol | ✅ | `workers/*`, `http/routes/worker.ts` |
| Metrics/KPIs/cost | ✅ | `metrics/*`; computed on read |
| Operator entries | ✅ | `http/routes/operator-entries.ts`, `operator/*`; **absent from OpenAPI** |
| `ops` CLI | 🟡 | 28 commands. **No command for worker pairing codes, worker admin, publish mode, or token minting** (G-01) |

### C.2 Worker (`apps/worker`)

| Module | Status | Notes |
|---|---|---|
| CLI modes `--version`, `--selftest-local`, `--pair`, service | ✅ | `index.ts`. Bundle builds with esbuild and `--version` runs (reproduced, see G) |
| Config + paths | ✅ | `config.ts`; matches installer `Get-InstallPaths` field for field |
| API client | ✅ | outbound-only, 20 s timeout, Zod-validated replies, HTTPS enforced except localhost |
| Job loop, heartbeat, checkpoint, retry | ✅ | `jobs.ts`; completion retried until lease expiry; checkpoint → `worker_restarted` fail on start |
| GPU stage runner | ✅ | serialised, VRAM released and verified via `nvidia-smi` |
| Ollama runtime | ✅/🟡 | binds 127.0.0.1, 1 model, 1 parallel; **no `think` control** (S-01) |
| ComfyUI runtime | 🟡 | correct flags (`--listen 127.0.0.1`, `--disable-all-custom-nodes`, `--offline`); **only used by the self-test** (G-03) |
| DPAPI token read | 🟡 | via `powershell.exe`; **no test** (G-11) |
| Health file / status heartbeat | ✅ | `health.ts`, `heartbeat.ts` (30 s) |
| Job kinds | ✅ | `candidates_generate`, `revision_from_feedback`, `worker_selftest`. ❌ no image-generation job |

### C.3 Installer (`installer/`)

| Capability | Status | Notes |
|---|---|---|
| Preflight (Windows build, GPU/VRAM/driver, RAM, disk per drive, network, API, ports, existing install, power) | ✅ | `Preflight.psm1` |
| Pinned, size+SHA-256-verified, resumable downloads | ✅ | Manifest URLs all resolve; sizes match; Node, 7zr, WinSW hashes re-verified by me (G.5) |
| Node, 7-Zip, Ollama + `qwen3.5:9b`, ComfyUI portable, Z-Image-Turbo files | ✅ | idempotent via markers; models preserved across ComfyUI upgrades |
| `config.json`, ACLs on `secrets/` | ✅ | |
| DPAPI pairing with 3 retries and plain-language advice | ✅ | code via stdin, never argv |
| WinSW service (Virtual → LocalSystem fallback), watchdog (5 min, SYSTEM), firewall block rules, power settings (with backup), shortcuts | ✅ | |
| Local GPU self-test | ✅ | runs before the service exists |
| Repair / Diagnose / Uninstall | ✅ | `-Restart`, `-Repair`, `-Verify`, `-NewPairing` |
| Update | ❌ | no `update-xlchess-worker.ps1` (G-04); re-running setup is the only path |
| API-side end-to-end verification | ❌ | G-06 |
| Reboot-resume | 🟡 | re-running `install.cmd` resumes; no automatic resume after a forced reboot |

### C.4 Shared, config, database

- `packages/shared`: ✅. 42 Prisma models (plus 10 enums) ↔ 42 `create table` statements agree at table level. Column-level parity is only exercised by the DB integration suite (not run here).
- `config/`: ✅ `npm run config:validate` → 8 post types (all enabled), 11 sources, 4 channels, 8 templates.
- `supabase/`: ✅ 29 migrations; seed rows for `publish_settings`, `retention_policies`, `cost_rates` are inside migrations (so `db push` is enough, `seed.sql` is dev-only); private buckets `originals`, `evidence`, `derived`, `renders`, `generated` are created by migrations when `storage.buckets` exists.

---

## D. End-to-End Workflow Analysis

### D.1 Opportunity → awaiting review (server + gpu lanes)

1. **Entry**: scheduler tick (`SMB_SCHEDULER_ENABLED`), event pollers (`SMB_EVENTS_ENABLED`), championship sync, or `POST /v1/opportunities/manual` (admin). Each produces one `post_opportunities` row with a dedupe key.
2. **Orchestration**: `runWorkflowTick` (advisory lock, every `SMB_WORKFLOW_TICK_SECONDS`) → `advanceOpportunity` queues the next missing step via idempotent `enqueueJob`.
3. **Server lane** (`runAvailableJobs`, concurrency 2): `research_build` → gate `assertReadyForGeneration` → `story_select` → `images_discover`.
4. **GPU lane**: `candidates_generate` is queued once a story is selected; images and candidates run concurrently (D7); `graphics_render` per candidate when both settle.
5. **Handoff** to the worker: see D.2. Result is saved by `saveGeneration` (re-validated server-side), job marked `succeeded`, opportunity advanced → `awaiting_review`.

**Status:** connected end to end in tests (`tests/end-to-end/lifecycle.happy-path.e2e.test.ts`, `worker.e2e.test.ts`). Not executed here (needs an isolated DB — see G).

**Break points identified:** nothing advances unless `SMB_WORKFLOW_ENABLED=true` (G-08); tournament result posts stay `partial` until an official/second source confirms (G-05).

### D.2 GPU job lifecycle (API ↔ worker)

| Step | API | Worker | Verified compatible? |
|---|---|---|---|
| Pair | `POST /worker/v1/pair` (code hash, 10-min TTL, single use, 5/min/IP) → creates `workers` row, queues `worker_selftest`, audits | `--pair` reads code from stdin, installer encrypts token (DPAPI machine scope) | ✅ code + tests |
| Config | `GET /worker/v1/config` | applies `paused`, poll/heartbeat seconds, `updateRequired` | ✅ (worker **ignores** the advertised `models`, Low item G-16) |
| Status | `POST /worker/v1/status` every 30 s → `last_seen_at` (online = <90 s) | `startHeartbeat` | ✅ |
| Claim | `claimWorkerJob`: paused→204; protocol/prompt mismatch→409 `worker_outdated`; `SKIP LOCKED` lease; input prepared at claim time | `startJobLoop` | ✅ |
| Run | – | `GpuStageRunner.runLlmStage` → `runGeneration`/`runRevision` with `OllamaProvider` | ✅ unit-tested with fakes; real model unvalidated (S-01) |
| Heartbeat | extends lease, returns `{cancel}` | 60 s timer | ✅ |
| Complete | wire-schema + prompt-version check, `saveGeneration`/`saveRevision`, `completeJob`, `advanceOpportunity` | retries transient errors until lease expiry; `lease_lost` handled | ✅ |
| Fail | prefixes `worker_`, backoff from post-type `retryPolicy` | classifies `AiError`/`VramNotReleasedError` | ✅ |
| Crash | lease reaper (inside workflow tick) re-queues or marks `dead` | startup `recoverCheckpoint` reports `worker_restarted` | ✅ |
| Revoke | `401 worker_revoked` | claim loop **returns and never resumes** (G-10) | 🟡 |

Save-then-complete is two transactions by design; a crash between them is healed by the reaper plus idempotent saves (documented in ARCHITECTURE D9).

### D.3 Pairing and onboarding (the target "turnkey" experience)

| Step in the target flow | Reality | Status |
|---|---|---|
| API + Supabase deployed, migrations applied, buckets exist, env set | Migrations create buckets; no deploy docs, no hosting artifact, no first-run checklist | ❌ G-02 |
| **Admin generates a pairing code** | Only `POST /v1/admin/workers/pairing-codes` with an admin JWT. No ops command, XLChess backend does not proxy it, no screen | ❌ **G-01** |
| Manager runs `install.cmd`, supplies API URL + code | ✅ (URL scheme not validated early, G-06) |
| Installer prepares runtimes/models | ✅ |
| Pairing stores DPAPI token | ✅ |
| Local GPU self-test, firewall, power, service | ✅ (physical validation pending) |
| Worker operational and claims jobs | ✅ in code; the server-side `worker_selftest` result is never surfaced by the installer (G-06) |

### D.4 Review → approval → publish (XLChess ↔ SMB)

1. Browser → XLChess backend (`/api/admin/smb/*`, cookie session, `SMB_REVIEW` permission, trusted-origin check) → SMB `/v1/*` with a freshly minted ≤5-minute JWT (`sub`, `smb_role` reviewer/admin).
2. Proxied today (verified in `Chess-Project/backend/src/config/smb-review.ts`): review queue, opportunity detail, create revision, approve, reject/defer/regenerate/request-research/reopen, metrics dashboard/streak/operations/cost/health, per-opportunity cost, cost-rates, plus operator entries.
3. **Not proxied / no UI:** worker pairing codes + worker list/pause/resume/revoke/self-test, publish mode, admin jobs/retry/cancel, publications list/retry/reconcile/resolve, schedules, championships (create/confirm games/phase/conclude), event pollers, config overrides, audit log. These exist in SMB (all `admin`), but nothing in XLChess calls them (G-01, G-05).
4. Approval → `publications` rows (mode stamped at approval) → `publishDue` loop (`SMB_PUBLISHER_ENABLED`) → X adapter. `dry_run` by default; `uncertain` handling does a timeline lookup before any retry (tested).

### D.5 Failure and recovery matrix

| Scenario | Handling | Evidence | Gap? |
|---|---|---|---|
| Worker crash mid-job | lease expiry → reaper → re-queue, `dead` after `maxAttempts` | `jobs/queue.ts`, `workflow/tick.ts`, `recovery.test.ts` | reaper only runs with workflow loop on (G-08) |
| Worker restart | checkpoint → `fail(worker_restarted, retryable)` | `jobs.ts` | ✅ |
| Network down at completion | exponential retry until lease deadline; then `lease_lost` | `submitCompletion` | ✅ |
| Network down while idle | claim error → sleep and retry; status heartbeat logs once per outage | ✅ | ✅ |
| Duplicate claim | `SKIP LOCKED` + lease id on every call | ✅ | ✅ |
| Duplicate publish | `uncertain` + lookup-before-retry, per-channel rows | e2e tests | ✅ |
| VRAM not released | stage fails `vram_not_released`, retryable | `stages.ts` | ✅ |
| Revoked token | `401` on claim | | worker goes inert but looks healthy (G-10) |
| Outdated worker | `409 worker_outdated`, `update_required` | | flag is sticky until the PC restarts; no update tool (G-04) |
| Source outage | adapter retries; research step fails alone; partial packages flagged | `failure.source-outage` e2e | ✅ |

### D.6 Configuration compatibility (verified)

- `installer` `Write-WorkerConfig` → `{schemaVersion:1, programDir, dataDir, ollama{port,model,numCtx}, comfy{port}, apiUrl?}`; worker `WorkerConfig` Zod schema accepts exactly that shape.
- Installer `Get-InstallPaths` vs worker `derivePaths`: identical for exe, models, workflows (`worker\workflows`), token (`secrets\device-token.bin`), health (`state\health.json`), checkpoints, logs. The three ComfyUI scratch folders (`comfy-temp/input/user`) are created by the worker at runtime.
- `manifest.models.llm.name` (`qwen3.5:9b`) = worker default = `SMB_WORKER_LLM_MODEL` default; `z-image-turbo` likewise.
- `installerVersion` (0.1.0) must equal `apps/worker/package.json` version (enforced by `build-package.ps1`).

---

## E. Gap Register

Severity scale: **Critical** blocks a working system · **High** blocks the turnkey/operable target · **Medium** hurts reliability or causes avoidable failures · **Low** polish/maintenance.
No Critical gaps were found: the core pipeline works in tests, and nothing was found that makes the system fundamentally non-functional.

### E.1 Confirmed gaps

#### G-01 — No tooling for the first onboarding step and for worker/ops administration · **High**
- **Affected:** `apps/api/src/ops-commands.ts`, `apps/api/src/http/routes/admin.ts`, `../Chess-Project/backend/src/config/smb-review.ts` (`SMB_PATH`), `../Chess-Project/backend/src/routes/admin-smb-*.routes.ts`.
- **Expected:** An admin can generate a pairing code, then see/pause/revoke workers, raise publish mode, retry jobs/publications, from XLChess or at least from a documented CLI (the target flow says "an admin pairing code generated").
- **Current:** `POST /v1/admin/workers/pairing-codes` exists, but (a) `OPS_COMMANDS` has no worker/publish-mode/token command, (b) the XLChess proxy forwards only review + metrics + cost-rates + entries, (c) there is no token-minting helper. The only route is hand-crafting an HS256/RS256 JWT with `iss`, `aud`, `sub`, `smb_role=admin` and calling the API with curl.
- **Why a gap:** Without it, step 1 of the manager's installation depends on a developer improvising. The same applies to revoking a lost PC (documented as a runbook step in `docs/security/worker-pc.md`) and to raising publish mode.
- **Dependencies:** G-02 (runbook). XLChess repo for the UI half.
- **Recommended solution (smallest first):** add `ops` commands `workers:pairing-code`, `workers:list`, `workers:revoke`, `publish-mode:get|set` calling the existing service functions (no new HTTP surface); then add an XLChess "Workers" admin page + proxy entries for pairing codes and worker list/pause/revoke, and a publish-mode control.

#### G-02 — No deployment, operations or handover documentation; no hosting artifact · **High**
- **Affected:** `docs/` (no deployment/admin guide), `README.md` (dev quick-start only), repo root (no Dockerfile/Procfile/process-manager config), `docs/devphases/1.21-*.md` (scope), `docs/ARCHITECTURE.md` (stale in places, see G-14).
- **Expected:** 1.21 "done when": a developer can deploy the first X workflow and an admin can operate/recover it from documented steps. The guide also requires documentation for adding a post type, source, template and channel.
- **Current:** only scattered runbook fragments inside ARCHITECTURE (module 1.18) and `docs/security/worker-pc.md`. Missing: Supabase project creation/`supabase link`/`db push`, bucket verification, `DATABASE_URL`/pooler guidance, full production env matrix, how to start the API (`npm run build` → `npm start`), which loops to enable, X app/credential setup, first admin bootstrap, going-live checklist ordering. The project notes already record that these were deferred to the end.
- **Why a gap:** "Run it with the API URL and pairing code" is impossible to reproduce by anyone but the author.
- **Recommended solution:** write the 1.21 documents (Deployment, Admin/Operations, Extending, Troubleshooting) and add one reference hosting definition for the API; record the exact env set for `production`.

#### G-03 — The image-generation stack is installed but disconnected from production · **High**
- **Affected:** `installer/manifest.json` (ComfyUI 1.96 GB + ~20.7 GB of model files), `apps/worker/src/{execute,selftest,stages}.ts`, `apps/api/src/assets/generated.ts`, `packages/shared/src/jobs/index.ts`, `config/templates/*`.
- **Expected:** Whatever the installer downloads and gates on should be used by a production job. The ARCHITECTURE and phase specs allow AI decorative backgrounds; the owner confirmed Z-Image-Turbo as the image model.
- **Current (verified):** `GPU_JOB_KINDS` = `candidates_generate`, `revision_from_feedback`, `worker_selftest`. `runImageStage` is called only from the self-test. `registerGeneratedAsset` is referenced only by `tests/integration/db/purge.test.ts`. No template slot consumes a generated image (ARCHITECTURE 1.10 states this explicitly). `models.image` returned by `/worker/v1/config` is ignored by the worker. Yet the installer **fails** if the image model/GPU test fails.
- **Why a gap:** ~22 GB of download, ~2 min of VRAM-heavy self-test, a second runtime to supervise and a failure mode (image self-test) with no production benefit today.
- **Dependencies:** product decision.
- **Recommended solution:** decide explicitly. **(a)** Wire it: new `image_generate` job kind (server lane enqueues, worker runs ComfyUI, API calls `registerGeneratedAsset`), a template slot for generated backgrounds, and E2E tests; or **(b)** make ComfyUI/Z-Image optional in the installer for V1 (skip the image self-test stage) and add it when the job exists. Do not leave it half-way.

#### G-04 — No worker update script; the `worker_outdated` path has no tool · **High**
- **Affected:** `installer/` (no `update-xlchess-worker.ps1`), `docs/ARCHITECTURE.md` runbook line "deploy … `update-xlchess-worker.ps1`", `apps/worker/src/jobs.ts`, `apps/api/src/workers/protocol.ts`.
- **Expected:** The guide requires "scripted worker update". Any change to prompts or protocol bumps `promptVersions()`; the API then answers every claim with `409 worker_outdated` until the PC runs a matching bundle.
- **Current:** the only update path is running the whole new package's `install.cmd` (all steps re-evaluated, preflight re-run, the self-test re-run, pairing skipped). The referenced script does not exist. After a mismatch the worker sets `state.updateRequired=true` and stops claiming; the server flag clears only on a successful claim, so it stays set until the service restarts with a new bundle.
- **Why a gap:** a normal prompt tweak on the server would stall the worker with no one-command remedy for the manager. Also the dev-built package in `dist/installer` is stale (built 2026-11-11; sources changed 2026-11-30; `apps/worker/bundle` currently empty) — packaging must be rerun for every release.
- **Recommended solution:** add a lightweight `update-xlchess-worker.ps1` (stop service → replace `worker.cjs` + workflows → restart → wait healthy → confirm version via `/worker/v1/status`), skipping downloads/self-test unless the manifest changed. Make the update path part of release docs. Optionally let the worker clear its local `updateRequired` when `/worker/v1/config` says no update is needed.

#### G-05 — The World Championship flow needs operator-confirmed data and XLChess screens that do not exist · **High**
- **Affected:** `config/sources.json` (D1 `manual`, D3 `structured_feed`; D2/D4/D5 `pending_verification`), `docs/ARCHITECTURE.md` research gate, `apps/api/src/http/routes/{championships,events,operator-entries}.ts`, `../Chess-Project/frontend/src/pages/Admin/SocialEntries/*` (branch `feature/smb-operator-entries-ui`, not on `main`).
- **Expected:** The reference use case (tournament phase: post after each completed game) reaches `awaiting_review` automatically.
- **Current:** result facts (`game.result`, `match.score`, …) require `verified` = official source or two independent sources. With only Lichess approved, tournament packages are `partial` and cannot go to generation (documented). They become `complete` only when an operator confirms the official record through SMB's operator-entry/championship endpoints. XLChess has an entries page on a feature branch; there is **no** XLChess UI/proxy for championship setup, game confirmation, phase changes or flags.
- **Why a gap:** the first product post type cannot run unattended and cannot be operated without direct API calls.
- **Dependencies:** G-01; merge status of the XLChess branch.
- **Recommended solution:** either approve a second automated source for results (a policy/legal step: D2/D4/D5 notes say terms are unclear) or ship the XLChess admin screens for championships and game confirmation; schedule-driven post types (upcoming tournaments, puzzles, XLChess updates) work without this.

#### G-06 — Installer verification stops at the PC; URL/API problems surface late · **Medium**
- **Affected:** `installer/setup-xlchess-worker.ps1` (step order), `lib/Preflight.psm1` (`Get-ApiCheck`), `lib/Runtimes.psm1` (`Write-WorkerConfig`), `apps/worker/src/config.ts` (`validateApiUrl`).
- **Expected:** (guide 2.1) run an end-to-end test job, upload its output to XLChess and show a concise success/diagnostic report; fail early on bad input.
- **Current:** (1) Pairing queues a server-side `worker_selftest`, but the installer never waits for or displays its outcome; setup ends after the service reports healthy. (2) `-ApiUrl` is checked only for reachability of `/health`; `http://` for a non-localhost host passes preflight and is written to `config.json`; the worker then refuses to load it, so `--pair` prints no JSON and the installer reports "The worker gave no pairing result". This happens at the pairing step, after ~31 GB of downloads. (3) If no `-ApiUrl` is supplied, the URL is requested only at the pairing step.
- **Recommended solution:** validate scheme/format in preflight (same rule as `validateApiUrl`), ask for URL + code up front, and after the service starts poll `GET /v1/admin/workers`-equivalent data or add a worker-side "selftest result" check (e.g. wait for the first status ack, then for the selftest job via a new worker-visible endpoint) and print a one-line pass/fail.

#### G-07 — OpenAPI contract is missing 7 mounted routes · **Medium**
- **Affected:** `apps/api/src/http/openapi.ts` vs `route-policy.ts`.
- **Reproduced:** comparing `buildOpenApiDocument()` with `ROUTE_POLICY` (read-only script): policy 77 entries, OpenAPI 69. Missing from OpenAPI: `GET/POST /v1/admin/operator-entries`, `GET /v1/admin/jobs`, `POST /v1/admin/jobs/:id/cancel`, `POST /v1/admin/jobs/:id/reprioritise`, `GET /v1/opportunities/:id/workflow`, `POST /v1/admin/opportunities/:id/retry` (plus `GET /v1/openapi.json` itself, which is reasonable).
- **Why a gap:** ARCHITECTURE promises XLChess can generate a typed client; these routes are therefore not typed, and no test asserts OpenAPI ⊇ policy.
- **Recommended solution:** register the seven operations and add a test that fails on any `ROUTE_POLICY` route without an OpenAPI path (excluding the openapi route).

#### G-08 — Background loops default to off, and the reaper depends on one of them · **Medium**
- **Affected:** `apps/api/src/env.ts`, `server.ts`, `workflow/tick.ts`, `.env.example`.
- **Current:** `SMB_WORKFLOW_ENABLED`, `SMB_PUBLISHER_ENABLED`, `SMB_SCHEDULER_ENABLED`, `SMB_EVENTS_ENABLED` all default `false`; production validation does not require or warn about them. The lease reaper, stale-job expiry, correction handling, daily purge job and the alert loop all run inside the workflow tick / its flag. With the flag off in production, no opportunity advances and a crashed worker's leases are never reaped, while `/health` stays green.
- **Recommended solution:** log a startup `warn` per disabled loop in production; document the "production profile"; consider running the reaper in its own always-on loop or when `SMB_AI_PROVIDER=worker`.

#### G-09 — Reverse-proxy and readiness footguns for the worker endpoint · **Medium**
- **Affected:** `apps/api/src/http/security.ts`, `env.ts` (`SMB_TRUST_PROXY` default 0), `http/routes/health.ts`, `installer/lib/Preflight.psm1`.
- **Current:** `/worker/v1/*` rejects with `403 https_required` unless `req.secure`; behind a TLS-terminating host `req.secure` is only true when `SMB_TRUST_PROXY ≥ 1`. The default is 0 and nothing in production validation checks it. Separately `/health` returns `ok` without touching the database, and when the DB/Supabase env is missing the server starts in "health only" mode without mounting `/v1` or `/worker/v1` — so the installer's preflight says "SMB API is healthy" while pairing would 404.
- **Recommended solution:** require/validate `SMB_TRUST_PROXY` in production docs and warn when `SMB_REQUIRE_HTTPS` is true and no proxy is configured; add readiness fields to `/health` (`db`, `storage`, `workerRoutes`, loops enabled) and have the installer preflight read them.

#### G-10 — A rejected device token leaves the worker idle but "healthy" · **Medium**
- **Affected:** `apps/worker/src/jobs.ts` (`if (err.status === 401) { … return; }`), `health.ts`, `diagnose-xlchess-worker.ps1`, `Service.psm1` watchdog.
- **Current:** on `401` the job loop logs "re-pair this PC" and exits its loop; the process, health file and Ollama supervisor keep running, so the watchdog and the status shortcut report healthy while the PC never claims work. The heartbeat also keeps logging errors (acceptable). A sticky `updateRequired` behaves similarly (G-04).
- **Recommended solution:** write an `authFailed` / `updateRequired` flag into `health.json`, show it in `diagnose`, and have the watchdog log (not restart) so a human sees it. Consider retrying `401` slowly in case an admin re-enables a token.

#### G-11 — Test and CI coverage gaps in the PC-facing code · **Medium**
- **Current:** no tests reference `readDeviceToken` (`token.ts`), `ManagedProcess` (`process.ts`), `ComfyRuntime`, `OllamaRuntime`, `runService` wiring (`index.ts`), or the status payload builder beyond `protocol.test.ts`. Pester covers `Common`, `Download`, `Pairing`, `Preflight`, `Service` but not `Runtimes.psm1`, `Power.psm1` (partly in Common tests), the setup/repair/diagnose/uninstall scripts or `build-package.ps1`. CI (`.github/workflows/ci.yml`) has static, unit and integration/E2E jobs only: **no Windows job, no Pester, no bundle/package build** (the bundle itself builds fine locally, reproduced).
- **Recommended solution:** add a `windows-latest` CI job running Pester and `npm run installer:package`; add unit tests for `token.ts` (non-win32 path + mock for win32), `process.ts` (spawn/kill) and the Ollama/Comfy runtimes against the existing `FakeOllamaServer`.

#### G-12 — Baseline and gate evidence not recorded · **Low**
- `docs/testing.md` still shows the coverage table as "_Pending final gate run_"; the coverage thresholds in `vitest.coverage.config.ts` have no recorded baseline. `docs/acceptance.md` is "proposed, pending confirmation from the manager" (open point 3), so the 15 acceptance conditions are not formally agreed.

#### G-13 — `npm run format:check` fails on this Windows working tree · **Low**
- **Observed:** "Code style issues found in 252 files" (exit 1). **Cause (verified):** `core.autocrlf=true` produced CRLF working files while Prettier expects LF; for the 57 files still failing with `--end-of-line auto` I checked the *index* content and every one formats clean. CI (Linux) is unaffected. Fix: add `"endOfLine": "lf"` handling via `.gitattributes` (`* text=auto eol=lf`, keeping the CRLF override for `.ps1/.psm1/.cmd`) or document `git config core.autocrlf input`.

#### G-14 — Stale or missing documents referenced by code and docs · **Low**
- Code comments and `installer/README.md` cite `docs/installer-v1-plan.md` and `docs/SMB_Local_AI_Models_and_Sequential_Execution.md` (absent); `docs/README.md` references `DEVELOPMENT_GUIDE.md`/`FEATURES.md` (absent). ARCHITECTURE §2/§6 still say "Qwen3 8B", "NSSM", Playwright and Testcontainers, while the implementation is Qwen3.5 9B, WinSW, Sharp and `SMB_TEST_DATABASE_URL`; it is headed "Draft for review" and has no sections for 1.21–1.23.

#### G-15 — Channels and post types beyond V1 core are not implemented · **Scope note**
- Only X is wired (`publishers: { x }`). Facebook, Instagram and Discord (1.23) are disabled in `config/channels.json` and have no adapter. 8 of 134 taxonomy subtypes have configs (the guide's "completion" wording mentions all 18 categories and all channels; the repo plans these as post-V1). This is a scope decision to confirm, not a defect in the X V1 path.

#### G-16 — Worker ignores server-advertised models · **Low**
- `GET /worker/v1/config` returns `models.{llm,image}` from `SMB_WORKER_*_MODEL`, but `applyDesiredState` uses only state fields; the model comes from the installer's `config.json`. Changing the env var has no effect on workers. Either use it (with a "model not installed" error) or drop it from the contract.

#### G-17 — D1/D7 source adapters bypassed the gateway's database · **Medium · FIXED 2026-12-01**
- **Found by:** running the integration suite against a local Supabase. `officialRecordAdapter()` and `operatorEntriesAdapter()` defaulted to the process-wide `getDb()`, which reads `DATABASE_URL`, while the gateway's record store used the injected client. Without `DATABASE_URL` in the environment every `research_build` that touched D1 failed with `Environment variable not found: DATABASE_URL` (`error_code: unexpected`); with it set, the adapters could read a different database from the one the rest of the run used. CI sets only `SMB_TEST_DATABASE_URL`, so the same tests would fail there.
- **Fix applied:** `createSourceGateway` now builds D1/D7 with the store's own client when the store is a `PrismaSourceRecordStore` (`sources/index.ts`; `store.ts` exposes `db`). An explicit `adapters` override still wins.

#### G-18 — Key moments lost when the operator-confirmed record is listed first · **Medium · FIXED 2026-12-01**
- **Found by:** tracing `research_not_ready: missing game.key_moments (no_data)` in the recovery tests. `assessGames` used `chosen ??= check`, i.e. the first valid record, and D1 (the confirmed result, no evaluated PGN) comes before D3. So whenever both sources reported a game, `game.key_moments` had no data, the package stayed `partial` and a required fact blocked generation. This affects the real World Championship tournament phase, not just tests.
- **Fix applied:** `research/games.ts` now prefers a valid record that has engine evaluations over an earlier one that does not. Unit suite unchanged (762 passed); the `recovery` lease/recovery test now runs the full workflow.

#### G-19 — Integration tests that disagreed with the code or with each other · **Low**
- **Fixed 2026-12-01:** (a) the 1.18 env-mismatch message did not name `X_CREDENTIALS_DEPLOYMENT`, but `publishing-failures` expects it; the message now includes both variable names (the older unit test's substring still matches). (b) `sources-outages` "completes research on the next tick" read `second[0]`, which was another test's leftover job once the clock advanced; it now judges only its own job. (c) `recovery.test.ts`: the gateway's `sleep` was a no-op on a frozen virtual clock, so the rate limiter's wait loop spun forever and blocked the event loop (this is what made the file hang); the fake Lichess data had no engine evaluations and no upcoming round, so research could never be `complete`; the downtime test copied `configs[0]`, which is now a post type with a `subject` and therefore held for review; the sandbox env call lacked X credentials.
- **Still failing (2 tests, both in `tests/integration/db/recovery.test.ts`):**
  1. "recovers cleanly from a crash after each workflow step and post-send publish crash": the five workflow-step crashes now work, but `publishDue(pubCrashDeps)` resolves `[]` instead of throwing the simulated crash, i.e. the approved sandbox publication is not due or not selected. Not diagnosed.
  2. "handles 3 days of downtime": after the fixture fix, the daily 08:00 rule for the temporary post type `98.1` still opens no opportunity after 72 virtual hours. Not diagnosed; `scheduling` integration tests pass, so this is either test setup (the anchor tick / `staleAfterMinutes`) or a scheduler behaviour change that the test does not expect.
- **Why it matters:** these two are the crash-after-send and downtime halves of AC-13. They should be explained (test bug vs. product bug) before sign-off.

### E.2 Suspected gaps (need validation; not counted as defects)

| ID | Suspicion | Why plausible | How to settle | Severity if real |
|---|---|---|---|---|
| S-01 | **Qwen3.5 may "think" before answering.** `OllamaProvider` sends `format` (schema), `stream:false`, `num_ctx`, but never `think:false`. A hybrid-reasoning model could spend its `maxTokens` budget on reasoning, truncating JSON or hitting the 300 s per-call timeout | `packages/shared/src/ai/ollama.ts` has no `think` parameter | Run `--selftest-local` and a real `candidates:generate` against the pinned model on any 12 GB GPU or via the stub-free Ollama on a dev box; check latency and `done_reason` | High |
| S-02 | Re-running `install.cmd` to update while the service is running: the `ollama`/`comfyui` steps may delete locked runtime folders, and the `selftest-local` step starts a second `ollama serve` on 11434 (preflight tolerates ports owned by our folders) and measures VRAM while a job may hold the GPU | `setup-xlchess-worker.ps1` has no "stop service first" step; `Install-ArchiveComponent` deletes the destination | Run update on a PC with the service running; or add a stop step and a test | Medium |
| S-03 | Virtual-account read access to the DPAPI token: `secrets/` is locked to SYSTEM+Administrators, the token is written during the pairing step, and the service account is granted read afterwards by `Set-ServiceFolderAccess` (no `/T`). Inheritance should propagate, and a LocalSystem fallback exists, but the fallback is only triggered by *GPU visibility*, not by a token read failure | `Pairing.psm1`, `Service.psm1`, `token.ts` returns `null` on any error → worker logs "not paired" and stays idle | Install on a real Windows machine (a VM is enough for this part) and check `health` + `/v1/admin/workers` | High |
| S-04 | Allowed-host list in preflight (github.com, huggingface.co, registry.ollama.ai, nodejs.org) omits the CDN hosts these downloads redirect to; a strict proxy/firewall may pass preflight yet fail mid-download | redirects observed during my HEAD checks (GitHub → release assets, HF → xet/CDN) | Test behind the manager's network | Low |
| S-05 | Supabase pooler: Prisma needs the `pgbouncer=true` URL flag on the transaction pooler. Positive finding: all advisory locks are transaction-scoped (`pg_advisory_xact_lock`), so pooling is safe in principle | `DATABASE_URL` is "pooled" in `.env.example` | Document the exact URLs; smoke test on the real project | Medium |
| S-06 | VRAM fit on a 12 GB GPU: `z_image_turbo_bf16` is 12.3 GB plus an 8.0 GB text encoder; relies on ComfyUI offloading. Moot if G-03 resolves by dropping the image stage | `minVramMiB = 11500` | Real self-test on the target GPU | Medium |
| S-07 | WinSW stop semantics and orphan cleanup (`taskkill /T`, Ollama child adoption) under real service stop/restart/reboot | logic is sound on paper | Real machine; kill/restart tests | Medium |
| S-08 | Windows 10 end of support (consumer ESU ended 2026-10-13); preflight only warns | `docs/security/worker-pc.md` covers mitigation and migration | Confirm the manager's OS | Low |

---

## F. Installer, Home PC & API Deployment Readiness

### F.1 What the installer already does automatically (verified in code)

1. Elevates (`install.cmd`), runs preflight with plain-language remedies, and changes nothing if any required check fails.
2. Creates `C:\Program Files\XLChessWorker` and `C:\ProgramData\XLChessWorker` trees, locks `secrets\`.
3. Downloads (resumable, size + SHA-256 verified, atomic swap) 7-Zip, Node 22.23.4, worker bundle (from the package), Ollama 0.40.16, `qwen3.5:9b` (via `ollama pull`, then blob size check), ComfyUI portable 0.45.0 (cu126, embedded Python), Z-Image-Turbo files pinned to a HF commit.
4. Writes `config.json`; pairs via stdin with 3 retries; stores the DPAPI token (machine scope).
5. Runs the local GPU self-test (text model resident in VRAM; CUDA device used; PNG produced; memory released).
6. Registers WinSW service, watchdog task (5-minute SYSTEM task), inbound-block firewall rules for 11434/8188, AC sleep/hibernate off (with backup and consent), Start-menu Restart/Status shortcuts, copies management scripts so the package can be deleted.

### F.2 Everything the PC owner must (still) have / do

| Item | Type |
|---|---|
| Windows 10 22H2 (19045) or Windows 11, 64-bit; admin rights | Hardware/OS assumption (min build in manifest) |
| NVIDIA GPU with ≥ ~11.5 GB VRAM and driver ≥ 560.76; `nvidia-smi` working | Hardware assumption |
| RAM ≥ 15 GB (60 GB recommended), disk headroom (downloads ≈ **31 GB** + 10 GB headroom, split across program/data drives) | Hardware assumption |
| Outbound HTTPS to GitHub, Hugging Face, Ollama registry, nodejs.org **and their CDN redirects** (S-04), plus the SMB API | Network assumption |
| A sensible BIOS "restore on AC power loss" setting | Manual (installer prints a reminder) |
| API URL (https) and a fresh 10-minute pairing code | Environment provisioning (G-01) |

### F.3 What the API/Supabase deployment must provide for the worker to run

| Requirement | Present in code | Documented |
|---|---|---|
| Supabase project with `smb` schema migrations applied (`supabase db push`) | ✅ 29 migrations incl. buckets, `publish_settings`, `retention_policies`, `cost_rates` | ❌ |
| `DATABASE_URL` (pooler) and `DIRECT_URL`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | ✅ required by production validation | ❌ (S-05) |
| `NODE_ENV=production`, `SMB_DEPLOYMENT=production`, `SMB_AI_PROVIDER=worker`, complete XLChess JWT settings (issuer, audience, ≥32-char HS256 secret or JWKS) | ✅ enforced at boot | partial |
| Public HTTPS URL + `SMB_TRUST_PROXY` if behind a TLS proxy | ✅ knob exists | ❌ (G-09) |
| `SMB_WORKFLOW_ENABLED=true` (+ scheduler/events/publisher as needed) | ✅ | ❌ (G-08) |
| XLChess backend env `SMB_API_URL` + `SMB_TOKEN_SECRET` (same secret/issuer/audience as SMB) | ✅ in `Chess-Project` env validation | ❌ |
| Admin pairing code | ✅ endpoint | ❌ tooling (G-01) |
| X credentials (only for sandbox/live), `SMB_CONTACT` for Wikimedia | ✅ | partial |
| A reachable `/health` (readiness) | 🟡 liveness only | – (G-09) |

### F.4 What can be completed now vs later

**Can and should be completed before touching the Home PC (code/docs work):** G-01 (ops commands first), G-02, G-03 decision (+ implementation or installer trim), G-04, G-06, G-07, G-08/G-09 hardening, G-10, G-11 (tests/CI), G-13, G-14, S-01 (testable on any machine with Ollama and a modest GPU or even CPU for correctness), S-05 (test against the real Supabase project), S-03 (testable on a Windows VM for the ACL/DPAPI part).
**Only possible on the Home PC / real environment:** actual GPU performance and VRAM headroom (S-06), service stop/restart/reboot behaviour (S-07), real download time and network filtering (S-04), power settings and BIOS, Windows 10 vs 11 specifics (S-08), first real `candidates_generate` quality with the pinned model.
**Needs external action:** XLChess PR(s) for worker admin UI and championship/entry screens; X API tier and credentials (sandbox smoke per `docs/acceptance-manual.md`); manager confirmation of acceptance conditions; a legal/policy decision on any additional automated results source (G-05).

---

## G. Testing & Verification

### G.1 Checks run during this audit (all read-only/safe)

| Command | Result |
|---|---|
| `npm run typecheck` | **pass** |
| `npm run lint` | **pass** |
| `npm run format:check` | **fail** — 252 files, all line-ending artifacts of the Windows checkout (index content verified clean for the 57 files that still failed with `--end-of-line auto`); CI on Linux unaffected (G-13) |
| `npm run config:validate` | **pass** — 8 post types (8 enabled) of 134, 11 sources, 4 channels, 8 templates |
| `npm run fixtures:check` | **pass** — 22 source fixtures |
| `npm test` | **pass** — 70 files passed, 3 skipped; **762 tests passed, 4 skipped** (skips are the env-gated live-source/live-image/real-reference-photo tests) |
| `npm run installer:test` (Pester 3.x) | **pass** — 119 passed, 0 failed, 3 skipped |
| Worker bundle (esbuild equivalent of `npm run bundle`, output to a scratch folder) | **builds**; `node worker.cjs --version` → `0.1.0` |
| Installer manifest URLs (HEAD requests) | 7 URLs checked (all 5 components + 2 of the 3 Hugging Face files) return 200 with `Content-Length` equal to `sizeBytes`; SHA-256 recomputed for Node, 7zr and WinSW — **match the manifest**. Ollama, ComfyUI and the two large model files: size match only (hashes not recomputed, ~24 GB). The `qwen3.5:9b` blobs come from the Ollama registry and were not checked |
| OpenAPI vs `ROUTE_POLICY` comparison | 77 vs 69; 7 mounted routes undocumented (G-07) |

### G.2 Integration tests run against a local Supabase (added after the first pass)

After a local Supabase (DB port 54332) became available the integration suite was run with `SMB_TEST_DATABASE_URL` (not `DATABASE_URL`). First run: 447 passed, **5 failed** (`publishing-failures` 1, `recovery` 3, `sources-outages` 1). After the fixes in G-17, G-18 and G-19: **41 files, 450 passed, 2 failed** (both in `recovery.test.ts`, described in G-19). Typecheck and lint are clean and the unit suite is unchanged (70 files, 762 passed, 4 skipped). Coverage is still not measured; **`npm run test:e2e` and `npm run test:coverage` have not been run**.

### G.2a Not run

- `npm run test:e2e`, `npm run test:coverage`. CI (`ci.yml`) runs them against a `supabase/postgres:17.11` service container.
- Pester tests for real service/firewall/DPAPI behaviour need a Windows machine with admin rights; the existing Pester suite mocks these.

### G.3 Suite inventory

- Unit/property: `tests/unit/**` (+ `apps/api/src/*.test.ts`, `packages/shared/src/*.test.ts`), including `acceptance/traceability.test.ts` (AC-01…AC-15 each need a tagged test).
- Integration (DB + HTTP): 44 files in `tests/integration/db/`. E2E: 14 flow files in `tests/end-to-end/` (happy path, regeneration, rejection, request-research, correction, 5 failure modes, recovery/restart, metrics, security, worker).
- Installer: 5 Pester files (`Common`, `Download`, `Pairing`, `Preflight`, `Service`).

### G.4 Skipped / conditional

`tests/unit/images/live.test.ts`, `tests/unit/sources/live.test.ts`, `tests/unit/assets/reference-assets.real.test.ts` are opt-in by env var (documented policy: no unconditional `.skip/.todo/.only`). Pester skips: 3 (not investigated individually).

### G.5 Missing tests / verification (see G-11)

Unit tests for `token.ts`, `process.ts`, `OllamaRuntime`, `ComfyRuntime`, `index.ts` wiring; Pester for `Runtimes.psm1`, setup/repair/diagnose/uninstall flows; CI job on Windows; an OpenAPI-covers-routes test; a production-profile boot test (all loops flags, trust proxy); a test that a revoked worker surfaces in health; an `update` flow test once G-04 exists.

### G.6 Verification needed before go-live (requires environment, from `docs/acceptance-manual.md`)

DB/E2E suites on an isolated database; real Ollama `qwen3.5:9b` structured-output smoke (S-01); real GPU self-test; X sandbox publish; reference photo run; first live post observation; all pending items in the "Going Live Gate".

---

## H. Implementation Roadmap

Ordered by dependency. Items on the same line can proceed in parallel.

**Phase 0 — Establish ground truth (no new features)**
1. Run `test:integration`, `test:e2e`, `test:coverage` against an isolated local Postgres (`SMB_TEST_DATABASE_URL`); record coverage baseline in `docs/testing.md` (G-12).
2. S-01: run the pinned `qwen3.5:9b` through the real `OllamaProvider` on any dev GPU; decide on `think:false` / token budget; fix if needed.
3. G-13: fix line endings so `format:check` is green locally.

**Phase 1 — Unblock onboarding and operations (must precede packaging)**
4. G-01a: ops commands for pairing codes, worker list/revoke/pause, publish mode (and a documented token-minting helper).
5. G-09/G-08 hardening: production startup warnings, readiness fields on `/health`, installer preflight reads them.
6. G-07: complete OpenAPI + coverage test.
7. G-10: expose `authFailed`/`updateRequired` in `health.json` and diagnose.

**Phase 2 — Resolve the image stack decision (blocks installer finalisation)**
8. G-03: decide wire vs. drop for V1. If wired: job kind + worker handler + API registration + template slot + tests. If dropped: make ComfyUI/Z-Image optional in `manifest.json`/`setup`/self-test and update docs. Re-pin the manifest accordingly.

**Phase 3 — Installer completion (depends on 4 and 8)**
9. G-04: `update-xlchess-worker.ps1`; stop-service-first rule for re-runs (S-02); stale package rebuild process.
10. G-06: early API URL validation, up-front prompts, post-start server-side self-test confirmation and a final one-line report.
11. G-11: Windows CI job (Pester + package build); missing worker/installer tests.
12. S-03: VM test of ACLs/DPAPI/Virtual account; fall back to LocalSystem if the token cannot be read.

**Phase 4 — Handover documentation (depends on 4–10 being stable)**
13. G-02/G-14: Deployment guide (Supabase, env matrix, hosting, TLS/proxy, loops), Admin/Operations guide (pairing, revoke, update, publish-mode ladder, "why is this post stuck", recovery), Extending guide (post type/source/template/channel), installer README for the manager. Refresh ARCHITECTURE; add reference hosting definition.

**Phase 5 — XLChess side (parallel, separate repo)**
14. G-01b/G-05: Workers admin page + proxy entries; championship/game-confirmation screens; merge `feature/smb-operator-entries-ui`; send `activeSeconds` (already built).

**Phase 6 — Environment and validation (requires hardware/accounts)**
15. Provision Supabase prod project and API host; run migrations; configure env; create admin token; generate pairing code.
16. Install on the Home PC; S-04/S-06/S-07 validation; first end-to-end jobs; X sandbox smoke; manager acceptance sign-off; go-live gate.

---

## I. Final Completion Checklist

SMB is **software-ready** when every box below is ticked. Items marked ⚙ are code/doc work that can be finished before the Home PC is configured; items marked 🖥 are environment steps for later.

**Ground truth**
- [ ] ⚙ `npm run typecheck`, `lint`, `format:check`, `config:validate`, `fixtures:check`, `npm test` all green on a clean checkout
- [ ] ⚙ `npm run test:integration`, `test:e2e`, `test:coverage` green against an isolated DB; coverage baseline recorded (G-12)
- [ ] ⚙ `npm run installer:test` green, and the same Pester suite + package build run in CI on Windows (G-11)

**API / server**
- [ ] ⚙ Ops commands (or equivalent) for pairing-code creation and worker/publish-mode administration exist and are documented (G-01)
- [ ] ⚙ OpenAPI covers every mounted `/v1` route, enforced by a test (G-07)
- [ ] ⚙ Production boot warns on disabled loops and on missing proxy trust; `/health` reports readiness (G-08, G-09)
- [ ] ⚙ Decision recorded on how results become `verified` for the World Championship flow, and the supporting XLChess screens exist (G-05)
- [ ] 🖥 Supabase project created, migrations applied, five buckets present, service key stored only on the API host
- [ ] 🖥 Production env set exactly per the deployment guide; `dry_run` confirmed via `/v1/admin/publish-mode`

**Worker**
- [ ] ⚙ Real `qwen3.5:9b` structured-output run validated; `think` behaviour settled (S-01)
- [ ] ⚙ Image stack either wired to a production job or removed from the V1 install path (G-03)
- [ ] ⚙ Revoked/outdated state visible in `health.json` and diagnostics (G-10); optional use of server-advertised models decided (G-16)
- [ ] ⚙ Tests for token/process/runtimes added (G-11)

**Installer**
- [ ] ⚙ `update-xlchess-worker.ps1` (or equivalent) exists, stops the service before replacing files, and is covered by Pester (G-04, S-02)
- [ ] ⚙ API URL validated early (https, reachable, readiness) and collected before any download (G-06)
- [ ] ⚙ Installer confirms the server-side self-test job passed and prints a concise report (G-06)
- [ ] ⚙ Fresh package built from the current commit; `worker.cjs` version equals manifest version; checksum recorded
- [ ] 🖥 Full run on a Windows VM/PC: DPAPI token readable by the service account, firewall rules present, watchdog restarts a killed worker, service survives reboot (S-03, S-07)

**Documentation**
- [ ] ⚙ Deployment, Operations/Recovery, Extending (post type/source/template/channel) and manager-facing install guides written (G-02)
- [ ] ⚙ ARCHITECTURE refreshed; missing referenced documents created or references removed (G-14)

**Go-live (environment)**
- [ ] 🖥 Home PC: GPU self-test passes with VRAM released between stages; 12 GB headroom confirmed (S-06)
- [ ] 🖥 Worker appears online in `/v1/admin/workers`; first `candidates_generate` reaches `awaiting_review`
- [ ] 🖥 X sandbox publish verified; manager confirms `docs/acceptance.md`; live gate completed per `docs/acceptance-manual.md`

---

## J. Changes made for the first Home-PC setup (2026-12-01)

Made after the audit, to get the installer and the API ready for the first real install. Step-by-step instructions: [docs/worker-pc-setup-guide.md](docs/worker-pc-setup-guide.md).

| Audit item | Status | What changed |
|---|---|---|
| G-01 (pairing code tooling) | **Partly closed** | `npm run workers:pairing-code` and `npm run workers:list` (`apps/api/src/workers/cli.ts`, also under `npm run ops --`). No XLChess screen yet; revoke/pause/publish-mode still need the admin API |
| G-04 (update path) | **Partly closed** | Updating = run the new package's `install.cmd`. Setup now stops a running worker service first (new step `stop-worker`), so files are not replaced under a live worker and the self-test no longer competes with it (S-02). A dedicated `update-xlchess-worker.ps1` was not written |
| G-06 (late URL failures) | **Closed for the PC side** | The API address is asked for before anything is downloaded; the preflight now fails on a non-https address (`Test-ApiUrlFormat`); pairing moved to just after the worker is installed, so the 10-minute code is used before the 31 GB of downloads, and a wrong address/code shows up in the first minutes. After the service starts, the installer calls `GET /worker/v1/config` with the stored token (`Test-WorkerApiAccess`) and reports 401/403/404 in plain words. It still does not wait for the server-side `worker_selftest` result (no worker-visible endpoint) |
| S-03 (service account cannot read the token) | **Mitigated** | After the service starts, the installer reads the worker log; if the worker says it is not paired although a token exists, it switches to the LocalSystem account (as it already did for GPU visibility) |
| Packaging | Fixed | `build-package.ps1` used `Compress-Archive`, which failed intermittently with sharing errors on this machine; it now uses `ZipFile.CreateFromDirectory`. The package in `dist/installer/` was rebuilt from the current sources |
| Pester | 125 tests pass (3 new for `Test-ApiUrlFormat`) | |

Still open for the PC day (unchanged): S-01 (Qwen thinking behaviour, only observable with the model on the 12 GB GPU), S-04, S-06, S-07, G-03 (image model unused in production), G-05, G-10.

