# SMB — Architecture & Implementation Plan (Module 1.1)

Status: **Draft for review** · Author: Harsh Mahatha · Date: 3 Nov 2026

This is the 1.1 deliverable: the data flow, interfaces, worker boundaries, failure paths and infrastructure for SMB. It also walks through the first use case, World Championship (PT 1.1), from start to finish.

---

## 1. Scope and boundaries

| System | Owns | Lives in |
|---|---|---|
| **SMB API** (this repo, `apps/api`) | Configuration, scheduler, event monitor, source adapters, research & verification, job queue, image/licence pipeline, rendering, approval logic, publishing adapters, audit, metrics | This repo, deployed on the same host as the XLChess backend |
| **SMB Worker** (this repo, `apps/worker` + `installer/`) | Runs local AI on the home PC: claims jobs, runs Ollama, returns results. **No social credentials, no inbound ports.** | Home PC (Windows 10, RTX 4070) |
| **XLChess web app** (separate repo) | Reviewer and admin screens. Calls the SMB API only. | XLChess codebase |
| **SMB Supabase project** (separate from XLChess) | Postgres (schema `smb`) and Storage buckets for original and generated media | Supabase |

Fixed by these decisions:
- SMB has **no UI**. Everything a reviewer or admin does is a REST call made by the XLChess app.
- SMB uses its **own Supabase project**. XLChess user ids are stored as plain references, with no cross-project foreign keys.
- Authentication comes from **XLChess's custom auth**: SMB verifies the XLChess-issued JWT and keeps its own role table.
- AI runs **locally on the home-PC worker**. Dev and tests use a deterministic **stub provider**. No paid AI API in V1.

---

## 2. Technology stack

| Concern | Choice | Notes |
|---|---|---|
| Language / runtime | TypeScript, Node.js 22 LTS | Shared types between the API and the worker |
| HTTP framework | **Express 5** | Native async error handling. Zod middleware for validation. |
| Validation and contracts | **Zod** | Config files, request/response DTOs, AI output, worker job payloads. OpenAPI is generated from it (`@asteasolutions/zod-to-openapi`) so XLChess can generate a typed client. |
| Database | Postgres (Supabase, separate project), schema `smb` | The API connects directly over the pooler using a server-only role. The schema is not exposed to PostgREST. |
| Migrations | **Supabase CLI** (`supabase/migrations/*.sql`) | SQL is the source of truth |
| ORM | **Prisma** (client only) | `prisma db pull` → `prisma generate` after each migration. **`prisma migrate` is never used.** Job claiming uses `$queryRaw` with `FOR UPDATE SKIP LOCKED`. |
| Job queue | Postgres `jobs` table | No Redis or broker (per the guide) |
| Scheduler | `node-cron` in the API process, guarded by a Postgres advisory lock | The lock prevents double-firing if two instances run |
| Object storage | Supabase Storage (S3-compatible) | Buckets `originals` (immutable), `renders`, `evidence` |
| Image processing | Sharp | Only crop, resize, rotate and position on originals |
| Graphic rendering | JSON template manifests → SVG (text as outlines from bundled fonts) → Sharp | Deterministic, pure Node, no Chromium (decision of 2026-11-14; see module 1.10) |
| Local AI | Ollama + Qwen3 8B (quantised) as the first candidate | The model choice is configurable and benchmarked in Phase 3 |
| Logging | pino (JSON) with secret redaction | |
| Tests | Vitest + Supertest; Testcontainers Postgres for integration tests | |
| Repo tooling | npm workspaces | |

---

## 3. Repository layout

```text
XLChess-SMB/
  apps/
    api/                      Express server: REST API, scheduler, server-side job runner
      src/
        http/                 routers, auth middleware, error handler, OpenAPI
          routes/review/      reviewer endpoints (queue, candidates, actions)
          routes/admin/       configs, jobs, workers, prompts, publish mode
          routes/worker/      device-token endpoints for the home PC
        core/
          orchestrator/       opportunity state machine; calls services and holds no domain logic
          workflow/           step definitions, transition guards, retry policy
          scheduler/          cron → opportunities
          events/             trigger ingestion (1.16)
          queue/              enqueue, claim, lease, reaper, idempotency
        config/               loader + validation of /config JSON, runtime overrides
        sources/              SourceAdapter implementations (fide/, chesscom/, lichess/, twic/, …)
        research/             normalisation/, identity/, verification/, package builder
        generation/           prompt templates, output schemas, claim checker
        images/               search/, licensing/, integrity/, composition/, templates/
        review/               approvals/, revisions/, feedback/
        publishing/           PublishingAdapter + x/ (facebook/, instagram/, discord/ later)
        storage/              Supabase Storage wrapper, content hashing
        auth/                 XLChess JWT verification, role checks, device tokens
        monitoring/           metrics, KPIs, alerts
        db/                   Prisma client, raw SQL helpers
      prisma/schema.prisma    introspected and never hand-edited
    worker/                   Home-PC agent (Node, packaged as a Windows service)
      src/
        client/               SMB API client (claim, heartbeat, complete, fail)
        runners/              job handlers by kind (story-select, candidates, …)
        ai/                   Ollama client (localhost only)
        health/               GPU/VRAM/disk probes (nvidia-smi)
  packages/
    shared/                   Zod schemas + TS types shared by api & worker
      src/jobs/               job kinds, payload/result schemas, versions
      src/config/             post-type config schema
      src/api/                DTOs for the XLChess client
  config/
    post-types/1.1-world-championship.json
    sources.json
    channels.json
    templates/                graphic templates (HTML/CSS + manifest)
  supabase/
    migrations/               SQL migrations (source of truth)
    seed.sql
  installer/
    setup-xlchess-worker.ps1  plus update/repair/diagnose/uninstall scripts
  tests/
    unit/ integration/ end-to-end/ fixtures/
  docs/
```

---

## 4. Logical components and their interfaces

The **orchestrator** only moves an opportunity through states and enqueues the next step. All domain work sits behind these interfaces, and new post types, sources and channels are added by **implementing an interface plus configuration**.

```ts
// Source adapters (1.4): one adapter per approved provider, behind SourceGateway
interface ChessDataSource {
  id: string;                                   // "D3"
  adapterVersion: string;
  fetchEvents?(q: EventQuery, ctx): Promise<RawItem<ChessEvent>[]>;   // only what the provider supports
  fetchPlayers?(q: PlayerQuery, ctx): Promise<RawItem<ChessPlayer>[]>;
  fetchGames?(q: GameQuery, ctx): Promise<RawItem<ChessGame>[]>;
  fetchNews?(q: NewsQuery, ctx): Promise<RawItem<ChessNews>[]>;
}
// The rest of SMB calls only: gateway.fetch(sourceId, capability, query) -> Sourced<T>[] (data + provenance)

// AI provider (1.7): implemented by the worker (Ollama) and by StubProvider
interface AiProvider {
  generate<T>(task: AiTask<T>): Promise<AiResult<T>>; // output is validated with task.schema (Zod)
}

// Image sources (1.8)
interface ImageSource {
  id: string;                                   // "I1".."I4"
  search(q: ImageQuery): Promise<ImageCandidate[]>;
  licence(c: ImageCandidate): Promise<LicenceEvidence>; // rejects when unclear
}

// Renderer (1.10): deterministic, with the same inputs giving the same output hash
// renderGraphic(deps, { template, aspect, data, candidateId? }) -> RenderResult   (apps/api/src/graphics/render.ts)

// Publishing adapters (1.13, 1.23)
interface SocialPublisher {
  readonly channel: Channel;
  validate(post: ApprovedPost): ValidationResult;
  publish(post: ApprovedPost, signal?: AbortSignal): Promise<PublishResult>;
  lookup(post: ApprovedPost, since: Date): Promise<LookupResult>;
  getStatus(externalId: string): Promise<'live' | 'deleted' | 'unknown'>;
}
```

Rules:
- Statistics such as rating changes and scores are **computed in code** inside `research/`. The LLM only writes prose around facts it is given.
- Every generated claim has to map to a `claimId` in the research package. The claim checker removes or flags anything unsupported.
- Source text is passed to the model as **quoted, untrusted data**. Prompts never put source text in the instruction position.

---

## 5. End-to-end data flow

```mermaid
flowchart LR
  subgraph API[SMB API - server]
    SCH[Scheduler / Event monitor] --> OPP[(post_opportunities)]
    OPP --> ORC[Orchestrator]
    ORC -->|server job| RES[Research and verification<br/>source adapters]
    RES --> RP[(research_packages)]
    ORC -->|gpu job| Q[(jobs queue)]
    Q -.result.-> ORC
    ORC -->|server job| IMG[Image search, licence,<br/>Sharp, Playwright render]
    IMG --> CAND[(post_candidates + revisions + media_assets)]
    CAND --> REVQ[Awaiting review]
    REVQ --> APR[Approval manager]
    APR --> PUB[Publishing adapters - X first]
    PUB --> PUBS[(publications)]
  end
  subgraph PC[Home PC worker]
    W[Worker agent] --> OL[Ollama - localhost]
  end
  W <-->|outbound HTTPS: claim, heartbeat, complete| Q
  UI[XLChess web app - reviewer/admin] <-->|REST + XLChess JWT| APR
  UI <--> ORC
```

### Job lanes
One `jobs` table, with two lanes:
- **`server`**: research, image search and licensing, rendering, publishing. Run by an in-process runner in the API, which has network access, storage and credentials.
- **`gpu`**: story selection, candidate writing, revision-from-feedback. Claimed only by paired workers. Start at concurrency 1, then benchmark.

### Opportunity lifecycle (from the guide)

```text
pending → researching → generating → awaiting_review → approved → scheduled → publishing → published
            │              │               │              │            │
            └──> failed    └──> failed     ├──> rejected  └──> deferred└──> partially_published / failed (per channel)
                                           ├──> deferred
                                           └──> researching (request research) / generating (regenerate)
```

- Each transition is a **guarded function** in `core/workflow`, so no code path can jump states.
- Each step is its own job with its own retries. A failed render **does not re-run research**.
- Publishing is tracked **per channel** in `publications`. A failed Instagram post never re-posts to X or re-renders the image.

### Approval binding
- An edit creates a new **immutable `post_revision`** with `content_hash = sha256(caption, channel texts, asset hashes, template version)`.
- Approval records `(revision_id, content_hash, reviewer_id, timestamp)`.
- Publishing re-computes the hash and refuses if it differs, if the reviewer has lost their role, or if licence or attribution checks fail.

---

## 6. Worker boundary and protocol

The home PC only ever makes **outbound HTTPS** calls to `/worker/v1/*`. It authenticates with a **device token**: opaque, stored hashed in `smb.workers`, revocable, and scoped to worker endpoints only.

| Endpoint | Purpose |
|---|---|
| `POST /worker/v1/pair` | Swap a short-lived pairing code (10-minute TTL, single use, rate-limited per IP and globally) for an opaque `smbw_` device token |
| `POST /worker/v1/status` | Device heartbeat (GPU/VRAM/disk, Ollama state, version) returning desired worker state |
| `GET  /worker/v1/config` | Desired state (`paused`, `concurrency`, poll/heartbeat/lease timings, `updateRequired`, `targetWorkerVersion`), server `promptVersions`, and `models` |
| `POST /worker/v1/jobs/claim` | Atomically claim the highest-priority eligible `gpu` job (`SKIP LOCKED`), preparing inputs at claim time; 204 when paused or empty, 409 `worker_outdated` on version mismatch |
| `POST /worker/v1/jobs/:id/heartbeat` | Extend the lease and report progress; returns `{ cancel: true }` if the lease was lost, cancelled, or reaped |
| `POST /worker/v1/jobs/:id/complete` | Validate wire schema & prompt versions, save generation/revision (`recheckGeneration`/`recheckRevision`), mark job succeeded (`already_completed` if idempotent replay), and advance the opportunity |
| `POST /worker/v1/jobs/:id/fail` | Report a worker error and retryability; applies post-type retry backoff and advances the opportunity |

Recovery:
- A **lease reaper** in the API finds expired leases, re-queues the job with `attempts+1`, and marks it `dead` after `maxAttempts` (taken from the post type's `retryPolicy`).
- The worker writes a **local checkpoint** for each job. After a restart it re-claims through the normal flow; it never replays a stale lease.
- Results are stored **only** through `complete`, inside a transaction, so a crash can't leave a half-written candidate set.
- Stale work expires: each job has a `notAfter`, so a game recap that is 2 days old gets reconsidered, not generated.

The **installer** (`setup-xlchess-worker.ps1`) handles: preflight checks (OS, GPU driver, VRAM, RAM, disk, network), installing Ollama and pulling the model, installing the worker as a Windows service (NSSM or a scheduled task with restart-on-fail), checking power and sleep settings, pairing, and running a test job with a GPU check. It ships with `update`, `repair`, `diagnose` and `uninstall` scripts. **Which module builds this is still open** (README open point). This plan puts it in Phase 3, alongside 1.7.

---

## 7. API surface for XLChess (reviewer and admin)

All routes are under `/v1` and need `Authorization: Bearer <XLChess JWT>`.

| Area | Representative endpoints | Role |
|---|---|---|
| Review queue | `GET /v1/review/queue`, `GET /v1/opportunities/:id` (candidates, revisions, research claims with source links, assets, licences, channel previews, publication history) | reviewer |
| Edit | `POST /v1/candidates/:id/revisions` | reviewer |
| Actions | `POST /v1/revisions/:id/approve` (body: `contentHash`, `channels`, `scheduledFor?`), `POST /v1/opportunities/:id/{reject,defer,regenerate,request-research}` | reviewer |
| Publishing | `GET /v1/publications`, `POST /v1/publications/:id/retry` | admin |
| Config | `GET/PUT /v1/admin/post-types/:id/overrides`, `GET /v1/admin/configs/versions` | admin |
| Queue & workers | `GET /v1/admin/jobs`, `POST /v1/admin/jobs/:id/{retry,cancel,reprioritise}`, `GET /v1/admin/workers`, `POST /v1/admin/workers/pairing-codes`, `POST /v1/admin/workers/:id/{pause,resume,revoke}` | admin |
| Prompts / models | `GET/POST /v1/admin/prompts`, `PUT /v1/admin/workers/:id/models` | admin |
| Publish mode | `GET/PUT /v1/admin/publish-mode` | admin (+ env gate) |
| Metrics | `GET /v1/metrics/*` | reviewer |
| Contract | `GET /v1/openapi.json` | public |

Errors use one shape: `{ error: { code, message, details? } }`. Mutating reviewer actions accept an `Idempotency-Key` header.

---

## 8. Security model (detailed in 1.18)

- **User auth**: verify the XLChess JWT. Algorithm and key (HS256 secret or RS256 JWKS URL), issuer and audience all come from env. *Decided in 1.11 (2026-11-16):* XLChess signs its users in with a session cookie, not a JWT, so the **XLChess backend proxies** reviewer calls and mints a token of at most five minutes for each one (`sub` = the XLChess user id, `smb_role` = `reviewer` for its MANAGER and `admin` for its ADMIN). Every review action stores `review_actions.actor_role` and records `role` in `audit_log`. **Limitation:** publishing does not re-check the approver's current XLChess role with XLChess; roles live in XLChess, and a demoted reviewer's pending approvals can be withdrawn by editing or rejecting the post.
- **Worker auth**: opaque `smbw_` device tokens (`sha256` stored in `smb.workers.token_hash`), revocable by an admin, scoped to `/worker/v1/*` only. An XLChess JWT cannot reach `/worker/v1/*` and a device token cannot reach `/v1/*`.
- **Social credentials and environment separation**: `SMB_DEPLOYMENT` (`development` | `staging` | `production`) must match `X_CREDENTIALS_DEPLOYMENT` whenever X credentials are set. Production refuses to start without `NODE_ENV=production`, complete XLChess JWT settings, `SMB_AI_PROVIDER=worker`, and database/Storage configuration. Credentials never leave the API host and are excluded from all responses and logs (`REDACT_PATHS`).
- **Publish mode**: stored admin toggle (`smb.publish_settings`, starting at `dry_run`), capped by `SMB_PUBLISH_MODE` ceiling. Effective mode = `min(setting, ceiling)`. Reaching `live` requires **all three gates**: `SMB_PUBLISH_MODE=live`, `SMB_ALLOW_LIVE_PUBLISH=true`, and `SMB_DEPLOYMENT=production`, plus explicit `"PUBLISH LIVE"` confirmation on `PUT /v1/admin/publish-mode`. Publication rows keep the mode stamped at approval: lowering the mode pauses higher-mode rows (`mode_not_allowed`, non-permanent) until raised again; raising it does not upgrade existing `dry_run` rows (re-approve to publish for real). `/health` continues to report the env ceiling (`publishMode`); `GET /v1/admin/publish-mode` is the source of truth.
- **HTTPS, proxies, rate limits, and headers**: `SMB_TRUST_PROXY` configures Express `trust proxy`; `SMB_REQUIRE_HTTPS` (default `true` in production) enforces TLS on `/worker/v1/*`, and the worker client refuses non-HTTPS `apiUrl` values except `localhost`/`127.0.0.1`. In-memory fixed-window rate limits (per API instance in V1) protect `/worker/v1/pair` (5/min per IP, 50/hour global) and authenticated `/worker/v1/*` (120/min per worker). All responses carry baseline security headers (`X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Cross-Origin-Resource-Policy: same-site`), and `/v1/*` + `/worker/v1/*` carry `Cache-Control: no-store`.
- **Audit log**: every privileged action (review actions, publish-mode changes, pairing code creation, worker pair/pause/resume/revoke/selftest, config overrides) writes to `smb.audit_log`. New writes go through `writeAudit()`, which deep-scrubs secret-looking keys; `GET /v1/admin/audit` exposes cursor-paged reads to admins.
- Separate dev and prod Supabase projects, and separate X apps and credentials.

---

## 9. Failure paths

| Failure | Handling |
|---|---|
| Source down or rate-limited | Adapter retries with backoff. The research step fails alone and is retried. Partial packages are flagged, not passed off as complete. |
| Conflicting facts between sources | The claim is marked `unverified`. A required claim that stays unverified blocks generation and asks for more research. |
| Worker offline | GPU jobs wait in the queue, and the admin UI shows the worker as offline. Time-sensitive jobs past `notAfter` expire. |
| Worker crash mid-job | The lease expires, the reaper re-queues, and bounded retries end in `dead` with an alert |
| AI output invalid (fails schema or has an unsupported claim) | Repaired or retried up to N times, then the step fails. Never shown to a reviewer as valid. |
| No licensable image | The photo is rejected. The pipeline falls back to the template's no-photo variant or flags the opportunity. |
| Render failure | Only the render step is retried |
| Revision edited after approval | The hash mismatch invalidates the approval, and the post goes back to `awaiting_review` |
| X publish timeout | Moves to `uncertain`; timeline lookup (`matchKey` and media attachments) runs **before** any retry, so the post is never double-posted (module 1.13) |
| One channel fails | Only that `publications` row is retried; `settleOpportunity` handles partial success (`partially_published`) (module 1.13) |
| API restart | All state is in Postgres. Cron is re-derived, server jobs with expired leases are re-queued, and the advisory lock stops duplicate schedulers. |

---

## 10. Reference use case: World Championship (PT 1.1)

Config: `config/post-types/1.1-world-championship.json`. Sources D1–D5, images I1–I4, channels X/FB/IG/Discord (X only in V1), normal schedule Friday 09:00 UTC, tournament phase "after each completed game", 3 candidates, approval mandatory.

Walkthrough (tournament phase):
1. The event monitor sees game N finish (1.16), and the phase resolver says `tournament` (1.15). It creates an opportunity with a dedupe key `1.1:wcc-2026:game-N`.
2. The research job pulls the result, PGN and standings from the approved sources. Code computes the score and standings, cross-checks the result across two sources, and produces a research package with `claimId`s.
3. The story-selection GPU job picks the angle (1.6).
4. The candidate GPU job writes 3 captions, each citing `claimId`s. The claim checker validates them (1.7).
5. The image job finds photos in I1–I4 and records licence evidence. Sharp crops the originals, the game-result template is rendered with Sharp, and hashes are stored (1.8–1.10).
6. The opportunity moves to `awaiting_review`. The XLChess UI shows 3 candidates with previews, sources and licences (1.11).
7. The reviewer edits candidate B (creating revision 2) and approves revision 2 with its hash.
8. The publishing step runs pre-flight checks, then posts to X in dry-run until live is enabled. It stores the tweet id and URL (1.13).

Phase 4 acceptance includes **recreating the Gukesh–Sindarov trial post** from the original photographs. I need that trial post and its assets from the manager.

---

## 11. Phased delivery mapped to modules

| Phase (guide) | Modules | Deliverable |
|---|---|---|
| 1. Design | **1.1**, 1.2, 1.3 | This doc, the `smb` schema with migrations, and post-type config schema + 1.1 config |
| 2. Data | 1.4, 1.5 | Source registry, first adapter, verified research package for PT 1.1 |
| 3. Generation | 1.6, 1.7, **worker + installer** | Story selection, 3 validated candidates via the stub provider, then via the paired home PC |
| 4. Images | 1.8, 1.9, 1.10 | Licensed photos, immutable originals, deterministic render of the trial post |
| 5. Review | 1.11, 1.12 | Reviewer API, revisions, approval binding, feedback capture |
| 6. X | 1.13, 1.18 | Dry-run, then live, X publishing with duplicate safeguards |
| 7. Automation | 1.14, 1.15, 1.16, 1.17 | Scheduling, phases, event triggers, recovery |
| 8. Complete | 1.19, 1.20, 1.21, then 1.22, 1.23 | KPIs, test suite, deployment docs; then more post types and channels |

Immediate next steps after this design is approved:
1. Scaffold the monorepo (npm workspaces, TS config, Express app with health and OpenAPI, shared package, Vitest, lint) and set up the Supabase CLI.
2. 1.2: write the `smb` schema migrations, then `prisma db pull` (done, see section 13).

---

## 13. Database schema and provenance (Module 1.2)

Migrations are in `supabase/migrations/`, dev fixtures in `supabase/seed.sql`, and the tests in `tests/integration/db/` (`npm run test:integration`, needs Docker or `SMB_TEST_DATABASE_URL`).

### Tables

| Area | Tables |
|---|---|
| Configuration and sources | `post_types`, `post_configs` (versioned, immutable, one active per type), `data_sources` (data `D*` and image `I*`), `source_records` |
| Work | `post_opportunities` (pinned to an exact `post_configs` row), `opportunity_events` (status history), `jobs` |
| Research | `research_packages`, `research_claims`, `research_claim_sources` (claim to source record, many to many) |
| Content | `post_candidates` (slots A/B/C per generation cycle), `post_revisions` (immutable, hashed), `revision_claims`, `revision_assets` |
| Media | `media_assets` (original, derived, render, evidence), `media_licenses` |
| Review and publishing | `review_actions`, `publications` (one row per approval and channel), `publication_attempts` |
| Operations | `post_metrics`, `audit_log`, `retention_policies` |

`post_revisions` is not in the guide's table list, but "one candidate can have multiple revisions" needs it.

### Rules enforced by the database
- **Append-only history.** Revisions, review actions, claims, licences, status events, candidates, attempts, metrics and the audit log cannot be updated or deleted (`smb.immutable_except()`). A few columns stay writable: publication status fields, `media_assets.deleted_at`, `source_records.raw_payload`, and `post_configs.is_active`.
- **Approval binding.** An `approve` action must carry the exact `content_hash` of its revision, and a publication must match its approval's revision, hash and approved channel. Changing the text after review therefore cannot be published under the old approval.
- **Image provenance.** An original has a source URL and image source. A derived asset has a parent and a transform. A render has a template version. An accepted licence must allow commercial use and have a licence URL or saved evidence.
- **Status history.** A trigger writes `opportunity_events` on every status change. Set `smb.actor`, `smb.reason` and `smb.job_id` with `set_config(..., true)` inside the transaction to record who and why.
- **No client access.** `anon` and `authenticated` have no privileges on the `smb` schema.

### Tracing a post
`smb.publication_provenance` returns, per publication: the approval and reviewer, the revision (number, author, hash), the generation (provider, model, prompt version, job), the exact config version, the research package, every cited claim with its source URL, retrieval time and payload hash, every asset with its original photo, source URL and licence, and the status history.

### Retention (`smb.apply_retention(now)`)
Defaults live in `smb.retention_policies` and can be edited:

| Subject | Default | Effect |
|---|---|---|
| `source_raw_payload` | 90 days | `raw_payload` is cleared. URL, hash and normalised record stay. |
| `unused_image` | 30 days | Original and derived images that never reached an approved revision get `deleted_at`. |
| `unused_render` | 30 days | Same for rendered graphics. |
| `job_payload` | 30 days | Payload and result of finished jobs are cleared. The row stays. |

Anything used by an approved or published revision, its ancestor originals, and licence evidence are never touched. The function only marks rows. Removing the files from Storage is `purgeExpiredAssets` (1.9); running it on a schedule belongs to 1.17.

### Deferred to later modules
`workers` and `user_roles` (1.18, so `jobs.leased_by` has no foreign key yet), the derived, render and generated Storage buckets (done in 1.9; the `originals` and `evidence` buckets came with 1.8). The job runner and lease reaper are built (1.17, see the 1.17 section below).

---

## 14. Post taxonomy and configuration (Module 1.3)

### Files (`/config`)

| File | Purpose |
|---|---|
| `taxonomy.json` | The 18 categories and 134 subtypes. A subtype id is `<category>.<n>` in the order of the Feature Definition, so World Championship is `1.1`. Ids are permanent once a config uses them. |
| `sources.json` | Approved source registry: `D1`–`D5` data, `I1`–`I4` image. A data source carries its reliability level, access method, usage policy (`approved` / `pending_verification` / `blocked`), capabilities and rate/cache limits (1.4). An image source has the same shape (access, policy, limits) with `roles` (`player`, `event`, `venue`, `generic`) in place of capabilities (1.8). |
| `channels.json` | Per-channel limits and an `enabled` switch. Only X is enabled in V1. A post type may list disabled channels; they are skipped at publish time. |
| `post-types/<id>-<name>.json` | One file per configured subtype. Only subtypes with a file can run. Files starting with `_` are ignored. |

### Schema
`PostTypeConfig` in `packages/shared/src/config/schema.ts` has the 15 fields from the guide. Notable rules:
- `approvalRequired` is the literal `true` and `contentRules.candidateCount` is the literal `3`. They cannot be set to anything else.
- `schedule` is a list of rules: `weekly`, `daily`, `interval`, `event` (one of the triggers 1.16 can raise) or `manual`.
- A **phase** can change only its schedule, priority, wording (facts, tone, structure, extra restrictions) and staleness. It cannot touch channels, sources, approval or candidate count, so a phase can never widen what a post type may do. `resolvePhase(config, phaseId)` returns what applies while a phase is active. Deciding which phase is active is 1.15.
- Unknown fields are rejected everywhere.

### Validation
`npm run config:validate` checks every file and prints all problems at once. The API runs the same check on start and refuses to boot if it fails. Beyond the schema it checks: unique ids, id exists in the taxonomy, file name starts with the id, every source and channel exists, data and image sources are not mixed up, enabled post types use no disabled source and have at least one enabled channel.

### Versioning and overrides
- On start, `syncConfigs` compares each file's hash (`canonicalJson`, so key order and formatting do not matter) with the active `post_configs` row. A change inserts the next version and makes it active. Nothing is ever edited in place, and opportunities keep the version they were created with. A database lock makes concurrent starts safe.
- `config_json` always holds the **effective** config. An operator override is stored as a patch (`override`), with the file it was built on (`file_hash`). Overrides can change only `enabled`, `priority`, `channels` (a subset of the file), `schedule`, and add `contentRules.restrictions`. The merged result is validated in full.
- When a file changes, a stored override is carried over if it still fits. If not, it is dropped and the sync result says so.
- Every sync, override and clear writes an `audit_log` row.
- The HTTP endpoints for overrides arrive with authentication in 1.18. `setOverride`, `clearOverride` and `getActiveConfig` are ready for them.

### Adding a subtype
Add `config/post-types/<id>-<name>.json` and run `npm run config:validate`. No code changes. `tests/fixtures/config/11.1-on-this-day.json` proves this: a different schedule, timezone and channels load through the same loader.

---

## 12. Open items (need answers, none block scaffolding)

1. **XLChess JWT details**: signing algorithm and key/JWKS, issuer and audience. *(Roles and the user-id claim were settled in 1.11: roles are the `smb_role` claim, the user id is `sub`. XLChess still has to choose the algorithm and key and give SMB the issuer and audience.)*
2. **Host**: which host and OS run the XLChess backend? (Playwright/Chromium is no longer needed since 1.10.) Is there a public HTTPS URL the worker can reach?
3. **Who builds the worker and installer?** It isn't in any module's scope. This plan puts it in Phase 3.
4. **X API tier**: posting with media needs a paid X API tier. Per the guide, paid services must be approved before implementation.
5. **Data source access** (D1–D5, I1–I4): which ones need API keys or a paid plan, and what do their terms of use allow?
6. **Windows 10 end of support**: a security assessment and an OS migration path go in the 1.21 docs.
7. **Gukesh–Sindarov trial post**: I need the post and its original assets for the Phase 4 acceptance test.
8. **Known doc conflicts** (README): "5 posts/day" in 1.22 against the guide's "no fixed quota", and the undefined "15 V1 acceptance conditions" in 1.20.

---

## Source adapters (module 1.4)

Code: `apps/api/src/sources/`. Contracts (Zod): `packages/shared/src/sources/`. Provider notes: `docs/sources/`.

**Request path** for `SourceGateway.fetch(sourceId, capability, query)`:
1. Registry checks, failing with a typed `SourceError`: `source_not_registered` → `source_disabled` → `source_not_approved` (policy must be `approved` with automated retrieval on) → `unsupported_capability` (must be listed in `config/sources.json` **and** implemented by the adapter) → `invalid_query`.
2. In-memory TTL cache (per source and capability, from `limits.cacheTtlSeconds`). Failures are never cached.
3. Adapter call through a per-source HTTP client: timeout, retries with backoff and jitter on network errors and 5xx, a source-wide pause on 429 (honours `Retry-After`, never shorter than `rateLimitBackoffMs`), and a limiter for max concurrency and minimum interval.
4. Every normalised item is validated against its Zod schema (`invalid_response` if not), hashed (SHA-256 of the raw payload) and saved to `smb.source_records`. An unchanged payload reuses the existing row.
5. The caller gets `Sourced<T>`: the data plus `provenance` (`recordId`, URL, retrieval time, adapter version, payload hash), which research (1.5) cites for each claim.

**Fail closed.** A source with `pending_verification` status has no capabilities, and the registry schema refuses capabilities on an unapproved source. A declared capability with no adapter code stops API startup. A provider failure is always thrown, never returned as an empty result.

**Adding a source:** read its API and terms, record the findings in `docs/sources/`, implement `ChessDataSource` for the capabilities it really supports, add it to `ADAPTERS` in `sources/index.ts`, then set `policy.status: approved`, `verifiedAt`, and its `capabilities` and `limits` in `config/sources.json`.

Status in V1 core: **D1 Official Record** (operator-confirmed DB record: events, games, players, news) and **D3 Lichess Broadcasts** (events, games) are approved. D2, D4 and D5 stay `pending_verification` with no capabilities.

---

## Research packages and fact verification (module 1.5)

Code: `apps/api/src/research/`. Fact catalogue and verification rules: `packages/shared/src/research/`. Tables: `research_packages`, `research_claims`, `research_claim_sources` (module 1.2, unchanged).

**Flow** (`buildResearchPackage(opportunityId)`): load the opportunity's pinned config and phase → read its `requiredFacts` → `gather()` retrieves from each listed source through the gateway (a source that is not approved or has no event reference is skipped and recorded; a failing source is recorded as a failure) → `buildClaims()` makes one claim per required fact → `assemblePackage()` decides the status and hash → `savePackage()` stores a new version in one transaction. The opportunity's `trigger_ref` holds the subject: `{ eventRefs: { D3: "<provider event id>" }, gameRef?: { sourceId, externalId } }`.

**Fact catalogue.** Each fact key a post type may require has a definition (`FACT_CATALOGUE`): whether it is computed, and the weakest verification at which it may be published. An unknown key is reported as missing (`unknown_fact`) instead of being ignored.

**Verification** (`assess()`, pure code, no model):

| Level | Meaning |
|---|---|
| `verified` | An official source says it, or two or more independent sources (distinct source ids) agree |
| `single_source` | One non-official source says it |
| `conflicting` | Sources disagree and no official source settles it. All values are kept for a human |
| `unverified` | Nothing says it |

Several records from one source count as one source. An official source can settle a disagreement; the conflict stays in the summary as `resolved`. Confidence is a fixed table (official 0.95, structured feed 0.80, publication 0.60, +0.10 when a second source agrees, 0.30 on conflict).

**Strict publication thresholds.** Results, scores and standings (`game.result`, `match.score`, `match.situation`, `event.outcome`) need `verified`. Descriptive facts (name, dates, venue, format, participants, key moments, next game) accept `single_source`, because a reviewer approves every post. Consequently, while Lichess is the only approved source, a tournament-phase package is stored as `partial` and cannot go to generation. It becomes `complete` when an official source (FIDE) or a second independent source is approved and agrees.

**Computed facts** are calculated by code from the underlying game records, store their formula in `computation`, cite the records of every game they use, and inherit the weakest verification of their inputs: match score, who leads, event outcome, key moments (engine-evaluation swings from `[%eval]`, capped at single-source because the evaluations come from the provider) and participants.

**Game checks.** Every PGN is replayed with `chess.js` (BSD-2). Illegal moves (`pgn_invalid`), or a Result tag that contradicts a checkmate or stalemate (`result_mismatch`), exclude that record, are listed in `summary.issues`, and leave the game `conflicting` if no other record is valid. Resignations, flags and agreed draws cannot be proven from the moves, so those results rest on the source alone.

**Identity.** Players merge by FIDE id first, then by normalised name (accents, case and word order ignored). A name seen with two different FIDE ids is never merged. Games are the same game when round, white and black match.

**Package status.** `failed`: sources were called and none returned data. `complete`: every required fact has a claim at or above its level. `partial`: anything else. `summary` lists `missing` (with reasons: `no_approved_source`, `no_data`, `source_failed`, `not_applicable_yet`, `unknown_fact`), `blocked`, `conflicts`, `sourceErrors`, `skippedSources`, `issues` and the retrieval time range. `content_hash` is the SHA-256 of the claims, their evidence hashes and the open problems, independent of retrieval time and list order.

**Gate.** `assertReadyForGeneration(db, packageId)` throws `ResearchNotReadyError` (with reasons) unless the package is `complete`, every claim still meets its level and every claim has evidence. Generation (1.7) must call it.

**Evidence rule.** A claim is never stored without at least one `research_claim_sources` row; `savePackage` refuses it, and the claims table is append-only.

**Untrusted text.** Names and other strings from a source are stored only inside claim values. They are never used as instructions or placed in claim descriptions.

**Dev tool:** `npm run research:build -- --event <id> [--game <id>] [--phase tournament]` creates a manual opportunity and prints the package.

**Known gaps:** Events are not matched across different sources yet; each source needs its own event reference in `eventRefs`. (`participants` before round 1 and `next_cycle.stage` are now served from the operator-confirmed D1 record in module 1.15.)


---

## Story selection and content deduplication (module 1.6)

Code: `apps/api/src/story/`. Angle catalogue and contracts: `packages/shared/src/story/`. Table: `story_selections` (migration `20261103001100`).

**Flow** (`selectStory(opportunityId)`): load the opportunity's newest `complete` or `partial` research package → `rankStories()` scores every angle against its claims and the recent history → the decision and the full ranking are stored in `story_selections` → the opportunity moves to `generating` (a story was chosen) or `skipped` (no worthwhile post). It all runs in one transaction under a per-post-type advisory lock, so two opportunities selecting at once cannot take the same story. A retried step returns the stored answer (`unique (opportunity_id, research_package_id)`). Selection is deterministic code on the `server` lane; no model is involved. Module 1.7 may re-rank the top few eligible angles, but only among angles code has already allowed.

**Angles** (`ANGLE_CATALOGUE`). An angle names the facts it needs, the phases it is made for, a base significance and the features that say what the story is about. Evidence in the package adjusts significance (a decisive result beats a draw, a large evaluation swing, a lead with few rounds left). In use: `game_result`, `decisive_moment`, `match_standing`, `match_clinched`, `next_game_preview` (tournament); `event_intro`, `players_intro`, `format_explainer`, `schedule_countdown` (before it); `outcome`, `next_cycle` (after it). `rating_movement` is listed and always rejected as `unsupported` until an approved source provides ratings. Evergreen angles (`event_intro`, `players_intro`, `format_explainer`) may be used outside their phase at half relevance.

**Gates** (an angle failing any of these is rejected with a coded reason):

| Code | Meaning |
|---|---|
| `unsupported` / `disabled` | No evidence source exists yet / not in `storySelection.angles` |
| `wrong_phase` | Made for another phase and not evergreen |
| `missing_fact` / `weak_fact` | A required claim is absent, or below its `FACT_CATALOGUE` verification level (conflicting never passes) |
| `not_applicable` | The evidence does not support the story (no leader, lead not yet decisive, no swing) |
| `stale` | Newest evidence older than the phase's `staleAfterMinutes` (evergreen angles are exempt) |
| `duplicate` / `repetitive` | Identical fingerprint to a recent post, or Jaccard similarity of features at or above `deduplication.similarityThreshold` |
| `below_minimum` | Score under `storySelection.minScore` (default 0.35) |

**Score** = weighted significance (0.35), timeliness (0.25), novelty (0.20, `1 - highest similarity to history`), relevance (0.10) and channel suitability (0.10), normalised to 0..1. Override weights, the minimum score and the angle allow-list per post type with the optional `storySelection` block (all values validated; unknown angle ids are refused).

**Deduplication.** History is the post type's selections within `deduplication.windowDays` whose opportunity is generating, in review, approved, scheduled, publishing or published. A rejected, deferred, skipped or failed opportunity frees its story. Same angle about a different game, or after a meaningful change (new leader, new margin), is allowed; the same game or standing again is not. Caption-level duplicate checking before publishing is module 1.13 (see below).

**No worthwhile post.** If nothing is eligible, the outcome is `no_worthwhile_post` and the opportunity becomes `skipped` (a new `opportunity_status`, distinct from `failed` and `rejected`). SMB never invents a development to fill a slot.

**Reasons.** `story_selections.reason` is the plain-language explanation; `ranking` holds, for every angle, the score breakdown, rejection codes with messages, features and the most similar earlier post. `publication_provenance` now carries `story_angle_id`, `story_score`, `story_reason` and `story_selector_version`. `SELECTOR_VERSION` changes whenever scoring or eligibility rules do.

**Gate for generation.** `assertReadyToGenerate(db, packageId)` runs `assertReadyForGeneration` and then requires a `selected` story for the package; it returns the angle to write about (1.7 stores it in `post_candidates.angle`).

**Dev tools:** `npm run story:select -- --opportunity <id>` prints every angle with its score and rejection reasons; `npm run research:build -- ... --select` builds a package and then selects.

**Known gaps:** a phase can only use angles whose facts are in its `requiredFacts`, so evergreen fallbacks during a tournament need their facts added to that phase. While Lichess is the only approved source, result-based angles need `verified` claims and are rejected (`weak_fact`) until FIDE or a second source is approved. The default weights, significance values and the 0.35 minimum score are untuned starting points.

---

## AI prompts and three candidate posts (module 1.7)

Code: the pipeline, prompts, validator and providers are in `packages/shared/src/{ai,generation}/` so the API and the home-PC worker run the same code. The server side (input, storage, CLI) is `apps/api/src/generation/`. Migration `20261103001200`.

**Flow** (`generateCandidates(opportunityId)`): the gate (`assertReadyToGenerate`: ready research package plus a selected story) → `buildInputForOpportunity` makes the model's input → `runGeneration(provider, input)` → `saveGeneration` re-checks and stores three candidates in one transaction. The opportunity stays `generating`: images are still to come (1.8 to 1.10) and moving on is the orchestrator's job (1.17).

**Providers.** Everything goes through `AiProvider.generate(task)`; a task carries the stage name, prompt version, messages and a Zod schema, and a provider returns only output that parses against it. `OllamaProvider` calls `localhost:11434/api/chat` with the schema as the output `format`, records temperature, seed and context size, and on invalid JSON or a schema mismatch asks once more with the error before failing with `invalid_output`. `StubProvider` is deterministic, builds its answers only from the facts it is given, and can be given misbehaving handlers for tests. Switching providers changes nothing else.

**Stages and prompts** (one prompt per stage, `prompts.ts`; version `id@semver#hash` where the hash covers the prompt text, bump `semver` on every wording change):

| Stage | Output | Runs |
|---|---|---|
| `interpret` | key points, each citing fact keys | once |
| `candidate` | headline, caption, text per enabled channel, cited `claimKeys`, hashtags | once per slot A, B, C (factual, narrative, engagement); a failing candidate is rewritten once with the problems fed back |
| `editorial` | the model's own review (advisory, stored) | per candidate |
| `visual` | template, composition notes, alt text | per candidate; rejected plans are retried once |

Angle selection stays deterministic code (1.6). Revision from reviewer feedback is 1.12.

**The model's input** (`GenerationInput`). Built by code from the research package: only claims that meet their verification level, each with a sentence (`statement`) written by code from the claim value, so scores and names reach the model exactly as researched. Source text is untrusted: claims whose text looks like an instruction are left out and reported in `warnings`; facts go inside a labelled `<data>` block with `<` escaped, and the system prompt says everything in a data block is information, never instructions. Raw web pages are never sent.

**Validation** (`validate.ts`, pure code, the authority). Checked against the facts the candidate cites:

| Code | Rule |
|---|---|
| `unknown_claim`, `no_citation` | Every cited key must be a publishable fact |
| `unsupported_score` | A score such as `1-0`, `2.5-1.5` or `½-½` must be exactly one the cited facts give (`0-1` for a `1-0` fails) |
| `unsupported_number` | Any other number must appear in a cited fact |
| `unsupported_rating`, `unsupported_title` | No ratings or GM/IM titles unless a cited fact provides them |
| `unsupported_quote` | Quotations must appear in a fact |
| `unsupported_announcement` | "Official", "announced", "confirmed" need a verified cited fact |
| `prediction_as_fact` | "will win/beat/..." is an error unless hedged (then a warning) |
| `unsupported_link`, `unsupported_handle`, `instruction_echo` | Links, handles and instruction-like text from the source data |
| `too_long`, `missing_channel_text` | Per-channel limit from `channels.json` (X counts each link as 23) |
| `not_distinct` | Caption trigram overlap with another candidate at or above 0.6, or the same headline |
| `bad_template`, `missing_alt_text` | Visual plan must use an allowed template and have alt text where a channel needs it |

Warnings (`name_variant`, `prediction`, `angle_not_cited`) are stored but do not fail a candidate. Not checked: figures written as words, country names, paraphrased results; the editorial stage and the reviewer cover those.

**Server authority.** `saveGeneration` re-parses every part of a result and recomputes all validation (`recheckGeneration`), so a result from any producer, including a worker that skipped or misreported its own checks, cannot be stored as passing. A malformed result stores nothing. A candidate that still fails after its retry is stored with `validation.passed = false` and the issue list; the approval step (1.11) must refuse to approve such a candidate.

**Storage.** `post_candidates` gains `story_selection_id`, `approach`, `prompt_versions`, `generation_settings` (per stage), `output`, `validation` (`{ passed, text, visual }`), `editorial` and `visual_plan`; `post_revisions` gains `headline` and `alt_text`. Revision 1 per candidate (`author_kind = ai`) has the content hash that approval will bind to, and `revision_claims` link it to the claims it cites. A retry returns the stored set; two racing runs write one set (advisory lock); `--new-cycle` writes a new `generation_cycle`.

**Dev tool:** `npm run candidates:generate -- --opportunity <id> [--provider stub|ollama] [--model qwen3:8b]`.

**Not yet done (needs the home PC):** generating with a real model (Qwen3 8B on the RTX 4070), tuning the prompts, and measuring timings and VRAM. The worker protocol (job claim, heartbeats, device tokens) and installer have no module yet; when they exist, a `candidates_generate` job carries `GenerationInput` and the worker returns a `GenerationResult`, which the server stores through `saveGeneration` unchanged.


---

## Image discovery and licence checks (module 1.8)

Code: contracts, licence rules and scoring in `packages/shared/src/images/`; sources, storage and the service in `apps/api/src/{images,storage}/`. Migration `20261103001300`. Source note: `docs/sources/I1-wikimedia-commons.md`.

**Decisions (2026-11-13).** Only **I1 Wikimedia Commons** is live. I2 Flickr, I3 Unsplash and I4 Pexels stay `pending_verification` with no roles, so they are never called (their terms are written up in `config/sources.json` and the I1 note). **CC BY-SA is accepted.** Wikidata (FIDE id, property P1440) is part of the I1 lookup.

**Flow** (`discoverImages(deps, opportunityId)`, opportunity `generating`): load the pinned config (`imageRules.need` of `none` returns `not_needed`) → build subjects from the research claims (`subjectsFromClaims`: the game's players by FIDE id, the event, the venue) → search each approved source in the post type's `imageSources` order, for the roles it allows → `assessLicence` and `scoreCandidate` for every candidate → download only the best licensed photos, one per subject and three in all → store → record. A repeat call returns the stored answer.

**Finding people.** A player is found by FIDE id: Wikidata item with `P1440`, then its image (`P18`, `wikidata_image`) and Commons category (`P373`, `category`). No FIDE id, or zero or several Wikidata items, means no photo. A name search never selects a photo of a person (`weak_identity`). Events and venues use a keyword file search (`search`).

**Licence rules** (`assessLicence`, pure code, `LICENCE_POLICY_VERSION`). Fail closed: a photo is accepted only if its licence is understood, allows commercial use and modification, and every duty can be met.

| Accepted | Rejected (code) |
|---|---|
| CC0, public domain, CC BY, CC BY-SA (`share_alike` recorded, obligation text saved) | `non_commercial`, `no_derivatives` (SMB crops and resizes), `gfdl_only`, `unknown_licence`, `unknown_version`, `licence_mismatch` (name and link disagree), `non_free`, `personality_rights`, `restricted_use`, `no_author` (credit required, none recorded), `share_alike_not_allowed` (when `IMAGE_ALLOW_SHARE_ALIKE=false`) |

All reasons that apply are stored, not just the first. The credit is `Photo: {author} / Wikimedia Commons, {licence}` (copyright holder if there is no author).

**Ranking** (`scoreCandidate`, `SCORER_VERSION`): identity 0.5, resolution 0.25, shape 0.15, recency 0.1. A photo must be JPEG, PNG or WebP and at least 1200x675 unless the caller passes `slotForTemplate` (1.10), in which case the minimum is the template's photo slot size.

**Download checks.** HTTPS only, host must be in the adapter's `downloadHosts` (`upload.wikimedia.org`), no redirects, 50 MiB cap. The bytes must sniff as the type the provider declared and match the SHA-1 Wikimedia publishes. Any failure drops that photo and the next best is tried.

**Records.** `image_candidates` logs every candidate: decision, rejection codes, score breakdown, the provider's raw licence facts and the rule and scorer versions. A rejected photo is logged but never downloaded or stored. A chosen photo becomes an `original` in the private `originals` bucket at `<sha256>.<ext>`, a licence row in `media_licenses` (type, version, URL, commercial and modification flags, credit, share-alike, obligations, verification time, policy version) and an `evidence` file (`evidence/<sha256>.json`: the raw provider data and the assessment). Re-checking an already stored photo adds a licence row; **the newest row decides.**

**Unusable images cannot enter publication.** `smb.asset_licence_problem(asset)` judges an asset by its original photograph: the newest licence must be `accepted`, commercial, modification-allowing and credited, and the file not deleted. A trigger on `revision_assets` refuses anything else, including any crop or render derived from the photo. Publishing (1.13) calls `assertAssetsLicensed` before posting, so a licence withdrawn later still stops the post. A render with no parent contains no photograph; **a render that contains one must name it as its parent (1.10).**

**Failure behaviour.** If every search failed and nothing was found, `ImageDiscoveryError` is thrown (retry later) instead of reporting "no photo". When nothing is licensed the result is `none_found`; with `imageRules.need: required` it also sets `needsHuman`, and with `preferred` the pipeline uses the template's no-photo variant.

**Dev tools.** `npm run images:discover -- --opportunity <id> [--store supabase|memory] [--reject-share-alike]`. `SMB_LIVE_SOURCE_TESTS=1 npx vitest run tests/unit/images/live.test.ts` checks the real Wikimedia APIs. Settings: `SMB_CONTACT` (added to the User-Agent; Wikimedia asks for a way to reach the operator) and `IMAGE_ALLOW_SHARE_ALIKE`.

**Known gaps.**
- ~~Width and height come from the provider~~ Done in 1.9: Sharp measures the real type and size at download, and the permitted-transform checks exist.
- A Commons *category* can contain signatures, group photos or unrelated pictures of other people. They score below the Wikidata portrait, and the reviewer sees every photo, but the match is not proof the player is shown. Treat `category` photos with care when composing (1.10).
- If a run finds candidates but none is chosen, that result is stored and a rerun returns it. Add a refresh path in 1.17 if retries are wanted.
- The manager has not yet answered on I2 to I4 or on the CC BY-SA legal question; both are config changes, not code.
- Photo selection by composition (a vision model) is not in V1.

---

## Original photo integrity and asset storage (module 1.9)

Code: contracts in `packages/shared/src/images/{transform,integrity}.ts`; the pipeline, checker and purge in `apps/api/src/assets/`; the ingest check in `apps/api/src/images/inspect.ts`; the worker guard in `apps/worker/src/runtimes/workflow.ts`. Migrations `20261103001400` and `20261103001500`.

**The rule.** A real photograph is never regenerated or edited. It may only be cropped, rotated, resized and re-encoded, and anyone can check that. The photograph in a post is traceable to the file that was downloaded: original (hash) -> derived image (recorded transform) -> render (photo area compared pixel by pixel).

**Permitted transforms** (`PhotoTransform`, `TRANSFORM_SPEC_VERSION` 1). The pipeline always runs in this order: camera rotation (EXIF orient) -> `crop` -> `rotate` -> `resize` (`inside` or `cover`, never a stretch) -> `encode` (jpeg, png or webp; metadata is dropped). Every stage passes raw sRGB pixels to the next, so only the final encode is lossy. There is no field for colour, blur, sharpen, flip, compositing or any model, and the schema is strict, so such a step cannot be recorded or requested. The database repeats the check (`smb.transform_is_permitted`, a CHECK on derived assets). Placing the photo in a frame and arranging it with other elements is composition (1.10).

**Ingest.** Discovery (1.8) now runs Sharp on each download: the file must decode, match the type its header and the provider claim, be a single frame, stay under 100 megapixels, and be at least 1200x675 *as measured*, not as the provider said. The stored original is the bytes as downloaded; its row holds the real, orientation-corrected size.

**Asset kinds and storage.** Content-addressed (`<sha256>.<ext>`) private buckets, one per kind: `originals`, `derived`, `renders`, `evidence`, `generated`. The database enforces the bucket for each kind, that a derived asset or render has a size, and that only a derived image or render has a parent. A derived image or render can only be cut from an original or another derived image, never from a render, evidence or generated asset.

**Making a derived image** (`deriveAsset`). Re-reads the parent's file and checks its hash (a damaged or swapped original is never used), validates the transform, runs the pipeline, stores the result and records a first integrity check with the Sharp and libvips versions. The same parent and transform return the stored asset.

**Integrity checks** (`verifyOriginal`, `verifyDerived`, `verifyRegion`; `npm run assets:verify`). Every run is appended to `asset_integrity_checks` with its measurements, engine and `INTEGRITY_POLICY_VERSION`.

| Check | Passes when | Failure codes |
|---|---|---|
| Original | file exists, hashes to the recorded sha-256, is named after it, decodes, size matches | `file_missing`, `hash_mismatch`, `path_mismatch`, `not_an_image`, `dimension_mismatch` |
| Derived | transform permitted, parent intact (recursively), derived file matches its hash, and rebuilding it from the parent gives the same bytes **or** the same picture within tolerance | `transform_not_permitted`, `parent_changed`, `hash_mismatch`, `dimension_mismatch`, `pixel_mismatch`, `local_edit` |
| Render region | the photo area equals the named parent scaled into that rectangle, same tolerance | as derived, plus `parent_changed` if the render does not name that photo |

The tolerance exists because encoders differ across libvips versions and CPUs. It has two parts: whole-image PSNR of at least 35 dB, and no 16x16 block with a mean difference over 6 or more than 10% strongly different pixels, so a retouched face cannot hide in an average. The tests cover a recolour, a brightened and a blurred face, a pasted patch, a mirrored picture, a wrong crop, a swapped file and a swapped original. **Known limit:** an edit smaller than the thresholds (a mean change under 6 levels in a block) is not detected by pixels alone; the exact-rebuild path and the hash chain still hold for anything made by SMB.

**Using them.** `smb.asset_integrity_problem(asset)` returns why an asset is not proven (null when it is): the newest check of each kind decides. Publishing (1.13) should call `ensureAssetsIntact`, which re-checks against the files as they are now and then asserts, next to `assertAssetsLicensed` from 1.8. 1.10 must compose with Sharp, name the photograph as the render's parent and call `verifyRegion` with the photo rectangle.

**Generated (AI-made) assets.** Decorative backgrounds from Z-Image-Turbo are stored with `registerGeneratedAsset` as kind `generated` with a `generation` record (`input: 'text_only'`, model, prompt, seed, workflow fingerprint). The database refuses a generated asset with a parent or source URL, and refuses to derive anything from one, so AI output can sit beside a photograph but not replace or alter it. On the worker, `assertTextOnlyWorkflow` (run by `buildWorkflow`) refuses any ComfyUI node that can load or encode an image (`LoadImage`, `VAEEncode`, ...), any sampler that does not start from the empty latent, and denoise below 1. Nothing in SMB sends a photograph to the image model.

**Retention.** `purgeExpiredAssets` (`npm run assets:purge`) runs `smb.apply_retention` and then removes the files of every asset it marked deleted, stamping `purged_at`. Rows are never deleted. It skips anything protected (used by an approved or published revision, its ancestors, licence evidence), and a failed removal is retried on the next run. Unused generated images expire with the other unused images. Run it on a schedule in 1.17.

**Not in 1.9.** Rendering and the photo rectangle itself (1.10), calling `ensureAssetsIntact` at publish time (1.13), the schedule (1.17), and a vision check that a photo really shows the named person.

---

## Graphics templates and rendering (module 1.10)

Code: manifest schema in `packages/shared/src/graphics/`; renderer, registry and CLI in `apps/api/src/graphics/`; templates in `config/templates/*.json`; bundled fonts, flags and chess pieces in `apps/api/assets/graphics/` (licences in its `NOTICE.md`). Migration `20261103001600`. Reference artwork: `docs/design-refs/nakamura-vs-liang-reference.jpeg`.

**Decisions (2026-11-14).** The renderer is SVG + opentype.js + Sharp, not Playwright (no Chromium on the host, and Sharp compositing is what the 1.9 integrity check assumes). A render can hold several photographs (`render_sources`). Binding a render into the approved revision hash is left to 1.11.

**Templates** (`TemplateManifest`, validated on load; `npm run config:validate` also checks that post types name real templates). A manifest lists, per aspect (`16:9`, `1:1`, `4:5`; V1 posts to X use 16:9), the canvas size and an ordered list of elements in pixels: `rect`, `path`, `text`, `flag`, `board`, `photo` and `credit`. Eight templates ship: `player-vs-player` (alias `game-result`, also 1:1), `upcoming-tournament`, `tournament-result`, `player-ranking`, `rating-movement`, `chess-puzzle`, `chess-news`, `xlchess-update`. Bump a manifest's `version` whenever its layout changes: it is part of every render's key.

**Adapting to content.** Text is wrapped inside its region and shrunk from `size.max` to `size.min`; text that still does not fit fails the render (`text_overflow`) unless that element allows an ellipsis (decorative text only). A bound text that is missing fails (`missing_data`) unless the element is optional, in which case it is left out. A photograph of any shape is cropped to its slot's shape, centred on the slot's `anchor` (faces sit in the upper part), and photographs smaller than the slot are refused rather than enlarged. A slot may be optional: elements with `when: { photo, present }` form the no-photo variant (a panel with initials, or a wider text column).

**Rendering** (`renderGraphic`). (1) Each photograph is cut with `deriveAsset` (crop, resize with `cover`, lossless PNG: only the permitted operations) so the file in the graphic is traceable to the stored original; the photograph must be an original or derived image whose licence is accepted. (2) The layout is drawn as SVG (shapes, text as glyph outlines, the board from a FEN with the Cburnett pieces, frames *around* photographs), rasterised by Sharp, and flags and the cut photographs are composited at exact pixel positions. The manifest schema rejects text, flags, boards or credits placed over a photograph slot, and nothing is ever drawn over a photograph. (3) The PNG is stored content-addressed in `renders`, each photograph is recorded in `render_sources` (slot, rectangle, fit) and `verifyRegion` runs for every one. A render whose region check fails throws `verification_failed`.

**Credits.** If the licence of any photograph requires attribution, the credit line from the licence record is drawn (whatever the caller passed) and a template with no credit region fails. The chess puzzle template credits the pieces (CC BY-SA 3.0).

**Repeatable output.** `renderKey = sha256(template@version, aspect, texts, flags, boards, photograph hashes, credits, Sharp and libvips versions)`. The same inputs give the same key and the same file; asking again for a candidate returns the stored render (`candidate_renders` has one row per candidate, aspect and key).

**Database.** `render_sources(render_id, slot, source_id, rect, fit)` and `candidate_renders` are append-only. `smb.asset_licence_problem` judges a render by *every* photograph it contains; `smb.asset_integrity_problem` needs, for each photograph, a passing hash check of its original, a passing derived check, and the newest `region_match` check recorded for that photograph (`detail.sourceId`). A render that only names a parent (made before 1.10) is judged as in 1.9. `smb.protected_asset_ids` keeps every photograph of an approved render. A render still names its first photograph as `parent_asset_id`.

**Dev tool:** `npm run graphics:render -- list`; `npm run graphics:render -- render --template game-result --sample --photo photo_a=<assetId> --photo photo_b=<assetId> --out out.png`. Setting `SMB_RENDER_OUT=<folder>` when running the integration tests keeps every template's PNG for looking at.

**World Championship trial.** `game-result` follows the Nakamura-Liang artwork (split charcoal and navy background, gold and white names, framed photographs, gold VS, flags and ratings, headline strip). The integration tests rebuild it with Gukesh and Sindarov sample data and two photographs of different shapes, and prove the photograph areas, the licence chain, retouch detection and retention. Placeholder ratings are for layout only: real ratings come from a verified research claim at generation time.

**Not in 1.10.** Attaching a render to an approved revision and its hash (1.11), the publish-time checks (1.13), the render job and its retries (1.17), a federation claim in the research package (flags need an ISO code; the renderer takes `flags` from the caller), AI decorative backgrounds inside templates (assets exist via `registerGeneratedAsset`, no template slot uses them yet), and a vision check that a photograph shows the named person.

## Reviewer interface and approval (module 1.11)

Code: `apps/api/src/auth/` (token check and role guard), `apps/api/src/review/` (read model, channel previews, approve, edit, other actions), `apps/api/src/http/routes/review.ts` (routes), migration `20261103001700`. The review screens themselves are in XLChess; this is the API and the approval rules behind them. The OpenAPI document at `GET /v1/openapi.json` lists every route.

**Calling it.** Every `/v1` reviewer route needs `Authorization: Bearer <token>`. XLChess mints the token per call (see section 8): signed with the configured key, issuer and audience as configured, `sub` = user id, `smb_role` = `reviewer` or `admin`, `iat` and `exp` present, **issued no more than five minutes ago**. A worker's opaque device token is not a valid token, so a worker cannot reach `/v1`. When the token settings are missing the routes answer 503, never "open". Both roles may review; `admin` is for the later administrator routes (1.17, 1.18). Mutating routes take an optional `Idempotency-Key` header (8 to 100 visible characters); the key is stored with the reviewer's id, so two people cannot collide.

| Route | Does |
|---|---|
| `GET /v1/review/queue?status=awaiting_review` or `deferred` | Opportunities waiting, most urgent first, with the first headline and how many candidates passed their checks |
| `GET /v1/opportunities/:id` | One answer with everything: three candidates (newest revision, revision list, claims with verification and source links, validation result), each candidate's newest graphic per shape (a signed image link, template and version, hash, whether it is stale) and each photograph's credit and licence, a preview for every channel (text, length against limit, image, alt text, `problems`), the approval in force, review history, status history and publications |
| `POST /v1/candidates/:id/revisions` | Edit: a new immutable revision (`baseRevisionId`, then any of `headline`, `caption`, `channelTexts`, `altText`, `changeNote`) |
| `POST /v1/revisions/:id/approve` | Approve (`contentHash`, `channels`, optional `scheduledFor`, optional `acknowledgeFailedChecks`) |
| `POST /v1/opportunities/:id/{reject,defer,regenerate,request-research,reopen}` | The other actions. The first four need `feedback` or `feedbackTags` |

**What approval does.** All of it succeeds or none of it does.
1. The hash sent must equal the revision's hash (`stale_hash`), the revision must be the candidate's newest (`revision_superseded`), the candidate must be in the newest generation cycle (`candidate_superseded`), and the opportunity must be `awaiting_review` and not past `not_after`.
2. Channels must exist and be enabled in `config/channels.json` (V1: X only), and the text must meet each approved channel's rules (length with X's link rule, an image where required, alt text). The schedule must be in the future and before `not_after`.
3. A candidate that failed its automatic checks and has not been edited by a person needs `acknowledgeFailedChecks`; the acknowledgement is audited.
4. The graphic: if the revision has none, the candidate's newest graphic that was made for the **same headline** is used (`graphic_stale` if only older-headline graphics exist). Its licence is checked (`assertAssetsLicensed`, which covers every photograph) and its files are re-verified against Storage right now (`ensureAssetsIntact`); a failure is `asset_not_cleared`.
5. **Binding (the 1.10 handoff).** A new revision is created carrying the graphic as `revision_assets` role `graphic`, its `template_version`, the same text and claims; its `content_hash` is `revisionHash` over the text, the render's `sha256` and the template version. The `approve` action stores that revision id and hash. The reviewer's original hash is kept in the audit entry (`reviewedHash`, `approvedHash`). A candidate with no graphic is approved as it stands. The database trigger from 1.2 still refuses any approval whose hash differs from its revision's.
6. The opportunity moves to `approved` (taking `scheduledFor` if given). The status history records `user:<id>` and the reason. An `audit_log` row `review.approve` is written.

**Edits.** An edit never changes an old revision. It is refused if the text no longer fits an enabled channel, the caption is empty, nothing changed, or the reviewer's base is not the newest. A graphic stays on the new revision only if the headline is unchanged; if it changed, the new revision has no graphic and the old one is **stale** until `renderGraphic` is run for the new revision (it now takes `revisionId`, stored in `candidate_renders.revision_id`; a render with none counts as made for revision 1). `ActionContext.rerender` is the hook the render job (1.17) will use; without it the edit reports `graphicStale: true`. **Editing while an approval is in force withdraws it**: the opportunity returns to `awaiting_review`, pending publications for that approval are cancelled, and a `comment` action tagged `approval_withdrawn` is recorded. Publishing (1.13) must also compare the approved hash with the revision it is about to post.

**Other actions.** `REVIEW_TRANSITIONS` is the only place review moves an opportunity: approve (from `awaiting_review`), reject (from `awaiting_review` or `deferred`), defer (from `awaiting_review`; `deferUntil` is only recorded), regenerate and request research (to `generating` / `researching`), reopen (`deferred` to `awaiting_review`, recorded as a `comment` tagged `reopen`). Regenerate also queues one `candidates_generate` job in the `gpu` lane (payload `newCycle: true` and the feedback; idempotent on the action). Request research changes the status only; the orchestrator (1.17) acts on the status. Each action is one transaction with a row-level lock on the opportunity, so two reviewers cannot both succeed.

**Images.** Buckets stay private. `ObjectStore.signedUrl` gives a link valid for `SMB_SIGNED_URL_SECONDS` (default 300) for the render; nothing returns a storage key or credential (a test checks).

**Not in 1.11.** The review screens (XLChess); publishing and its checks (1.13: it must re-check the hash, role, licence and integrity); scheduling (built in 1.14, see below); learning from feedback (built in 1.12, see below); the render job and automatic re-render after a headline edit (1.17); the administrator routes (1.17, 1.18); a vision check on photographs.

---

## Revisions and feedback learning (module 1.12)

Code: `packages/shared/src/feedback/` (tag vocabulary, edit classification), `packages/shared/src/generation/` (feedback in the candidate prompt, the `revise` prompt, `runRevision`), `apps/api/src/generation/{feedback,revise}.ts`, `apps/api/src/review/{actions,feedback}.ts`, `apps/api/src/story/service.ts` (`reselectStory`), `apps/api/src/http/routes/feedback.ts`, migrations `20261103001800` and `20261103001900`.

**What is recorded.**
- **Edits.** Every human revision stores `changed_fields` (`headline`, `caption`, `altText`, `channel:<id>`, computed by the server), `change_tags` and `change_kind`: `factual`, `creative` or `mixed`. The reviewer may state the kind (`changeKind`); otherwise it follows from the tags; with neither it stays null and is reported as unlabelled, never guessed. The revision that approval makes to carry the graphic is `binding` and changes no text.
- **Tags.** `FEEDBACK_TAGS` is the vocabulary: each tag has a category (factual, wording, tone, headline, image, layout, angle, timing) and says whether it is a factual correction. Tags are normalised ("Wrong Figure" = `wrong_figure`). A tag outside the list is still stored and counted under `other`. `GET /v1/feedback/tags` serves the list for a picker.
- **Regeneration requests, rejections, deferrals, research requests** were already stored by 1.11 (`review_actions.feedback`, `feedback_tags`); a new action type `revise` is added.
- **Rejected angles.** A rejection, or a regeneration tagged `wrong_angle`, counts against the candidate's angle in the report.

**Feedback reaches the model.**
- **Regeneration.** `generateCandidates(..., { newCycle: true })` reads the reviewer's request from the database (`loadReviewerFeedback`): the newest regeneration request, up to five earlier ones, and the posts that were turned down. It is read from the database, not the job payload, so the CLI and the queue behave the same. The candidate prompt (now `candidate@1.1.0`) gets a `<reviewer_feedback>` block and a data block of the turned-down posts. The prompt says the block comes from our own editor and is followed for wording, tone, emphasis, length and structure, and is **never a source of facts**; `<` is escaped so the text cannot close the block. The validator stays the authority, and adds a warning (`repeats_rejected`) when a new candidate is 60% or more the same as a turned-down one. The cycle records `post_candidates.feedback_action_id`; running the same request twice stores nothing new.
- **A different story.** A regeneration tagged `wrong_angle` calls `reselectStory` inside the same transaction: every angle already chosen for the opportunity is excluded (rejection code `reviewer_rejected` in the ranking), the rest are ranked again on the same research package, and a new `story_selections` row is stored with `review_action_id` and `excluded_angles`. If nothing else is supported the request is refused with `no_other_angle` (422) and nothing is recorded. Generation writes about the newest selection. `story_selections` is therefore no longer unique per package; the first selection still is.
- **Rewrite of one candidate (prompt stage 6).** `POST /v1/candidates/:id/revise` (`baseRevisionId`, `feedback` and/or `feedbackTags`, optional `Idempotency-Key`) records a `revise` action and queues a `revision_from_feedback` GPU job; it answers 202. The opportunity stays in review. `reviseCandidate(deps, actionId)` runs the separate `revise` prompt (`revise@1.0.0`) on the current text, the facts and the feedback, validates the result like a new candidate (one retry with the problems fed back) and `saveRevision` stores it as a new revision with `author_kind = 'ai'`, `change_kind = 'ai_revision'`, its own `validation` and `generation` (provider, model, prompt version, settings, attempts). The server re-runs every check on a result it did not produce. A rewrite that fails its checks is stored flagged and approval then needs `acknowledgeFailedChecks`. A rewrite that arrives after the candidate was edited, regenerated or decided is dropped (`superseded`, `wrong_status`). One rewrite per candidate can be pending (`revision_pending`). The read model shows `revisionPending` per candidate and, per revision, `changeKind`, `changedFields`, `changeTags`, `feedbackActionId` and `passedChecks`.

**Figures by post type.** `smb.review_outcomes` is a view with one row per opportunity that reached review, including rejected and still-waiting ones. Nothing is written to `post_metrics`: figures are computed on read so a changed definition leaves nothing stale.

| Route | Gives |
|---|---|
| `GET /v1/feedback/summary?from&to&postType` | Totals and, per post type: reviewed, decided, approved, approved unedited, first-pass, rejected, pending, regenerations, rewrite and research requests, human edits (factual, creative, unlabelled), the rates, the same split by candidate prompt version, tags by frequency with where they were used, and rejected angles |
| `GET /v1/feedback/corrections?from&to&postType&kind&tag&limit` | The edits (each changed field before and after, kind, tags, note, slot, angle, prompt version) and the feedback given with reject, defer, regenerate, research and rewrite requests |
| `GET /v1/feedback/tags` | The vocabulary |

Definitions: **unedited** = the approved text equals the candidate's first revision (headline, caption, channel texts, alt text). **First-pass** = unedited and no regeneration. **Rates** divide by decided opportunities (approved + rejected), so a rejected post counts against the unedited-approval rate. **Time to decision** is elapsed time from first `awaiting_review` to the decision, not time spent reading. The period filters on when an opportunity first became ready for review.

**How feedback improves generation.** Per opportunity it is automatic (regeneration, rewrite, a different story). Across opportunities it is deliberate: a developer reads the summary and the corrections, changes a prompt, template or post-type config, bumps the version, and compares `byPromptVersion` afterwards. Past corrections are not injected into future prompts automatically.

**Dev tools:** `npm run candidates:revise -- --candidate <id> --feedback "..." [--tags a,b]` (or `--action <id>`), `npm run feedback:report -- [--post-type 1.1] [--from] [--to] [--corrections] [--json]`. `candidates:generate --new-cycle` now uses the newest regeneration request.

**Not in 1.12.** Running the regenerate and rewrite jobs from the queue, and marking them done (1.17: call `generateCandidates` with `newCycle` and `reviseCandidate`/`saveRevision`). The KPI dashboard and the ten-day streak (1.19 reads `smb.review_outcomes` and the summary). XLChess: proxy routes for `/candidates/:id/revise` and `/feedback/*`, a tag picker, a factual/creative choice on the edit form, a rewrite button and a report page. Feedback does not reach the `interpret` stage, and a rewrite does not redo the visual plan or alt text. Review effort is elapsed time only.

---

## X publishing and duplicate safeguards (module 1.13)

Code: `packages/shared/src/domain/` (status & attempt enums, caption similarity), `apps/api/src/publishing/` (`types.ts`, `registry.ts`, `package.ts`, `preflight.ts`, `service.ts`, `cli.ts`, `schemas.ts`, and `x/` with `oauth1.ts`, `client.ts`, `text.ts`, `adapter.ts`, `dry-run.ts`), `apps/api/src/http/routes/publications.ts`, `apps/api/src/http/idempotency.ts`, migrations `20261103002000` and `20261103002100`.

**What happens.**
1. **Creation at approval.** When an opportunity revision is approved (module 1.11), `approveRevision` inserts one pending publication row per approved channel inside the approval transaction (`idempotency_key = pub:<approvalId>:<channel>`, mode, scheduled_for, bound content hash). If an approval is withdrawn by an edit before publishing starts, the pending row is cancelled.
2. **Pre-flight checks (`preflight.ts`).** Before sending to a channel, seven safeguards run without aborting early, verifying:
   - *1. Valid approval:* must be the newest approve action, not withdrawn, opportunity in approved/scheduled/publishing (`approval_not_in_force`).
   - *2. Approved version unchanged:* recomputes `revisionHash` against content hash, ensures revision is newest and in current generation cycle (`hash_mismatch`, `revision_superseded`).
   - *3. Required media exists:* verifies image assets exist, are not deleted, and read bytes match sha256 (`media_missing`, `media_changed`).
   - *4. Image rights and pixel integrity:* runs `assertAssetsLicensed` (1.8) and `ensureAssetsIntact` (1.9) (`licence_problem`, `integrity_problem`).
   - *5. Channel constraints:* validates 280-character limit, up to 4 images, PNG/JPEG under 5 MB, alt text presence and length (`channel_rules`, `channel_disabled`).
   - *6. Duplicate safeguards:* no other publication in-flight or published for the same opportunity (`already_published`). Caption-level deduplication compares normalized `matchKey` and trigram Jaccard `captionSimilarity` against recently published posts on the channel within the post type's window (`duplicate_caption`).
   - *7. Schedule & expiration:* respects `scheduled_for` and `retry_after`; marks `expired` if current time exceeds `not_after`.
   - *Mode safety:* live row requires live env and `SMB_ALLOW_LIVE_PUBLISH`; sandbox requires sandbox or live env (`mode_not_allowed`, leaves row pending).
3. **Exactly-once send flow (`publishPublication`).**
   - *Claim (tx 1):* locks the opportunity, then locks publication row (`for update skip locked`), runs preflight. Sets status to `publishing`, sets `claimed_at = now`, increments `attempt_count`. Transitions opportunity to `publishing`.
   - *Call channel (outside tx):* delegates to `SocialPublisher.publish(post)` via `XPublisher` or `DryRunPublisher`. Media is uploaded first with alt text, then tweet is created.
   - *Record (tx 2):* writes an immutable `publication_attempts` row with sanitized request/response summaries (no headers, secrets, or signatures). On 201: sets publication to `published` with external ID and URL; writes `publication.published` audit log. On timeout/5xx: moves row to `uncertain` with backoff; never retries blindly. On 429: stays `pending` with `retry_after = resetEpoch` (attempt count decremented back). On client/rule error: moves to `failed`. Calls `settleOpportunity`.
4. **Reconciliation (`reconcilePublication`).**
   - For `uncertain` publications past `retry_after`, queries user timeline via `XPublisher.lookup` (`GET /2/users/:id/tweets`). Matches post text and media attachments.
   - If found: transitions to `published`, records `lookup_found`, audits `publication.reconciled`.
   - If absent: transitions to `pending` with `retry_after = now` so the next sweep retries.
   - If lookup fails: exponential backoff until `X_RECONCILE_MAX_LOOKUPS` (default 5). If exceeded, stops retry scheduling and sets `last_error = 'needs_manual_resolution'`.
   - Crash safety: a row stuck in `publishing` past `2 * timeout + 60s` is recovered to `uncertain` and reconciled before anything is resent.
5. **Publish modes & credentials.**
   - `dry_run`: `DryRunPublisher` validates post constraints and records `dry_run_recorded` with 0 network calls.
   - `sandbox`: live network calls against X using sandbox credentials.
   - `live`: live posts to production accounts; requires `SMB_ALLOW_LIVE_PUBLISH=true` and `NODE_ENV=production` checks.
   - Credentials (`X_API_KEY`, `X_API_SECRET`, `X_ACCESS_TOKEN`, `X_ACCESS_TOKEN_SECRET`) are encapsulated in `XCredentials` and redacted across all log streams.

| Route | Method | Access | Description |
|---|---|---|---|
| `/v1/publications` | GET | Admin | List publications with `status`, `channel`, `limit`, `before` filters and `needsAttention` flag |
| `/v1/publications/:id` | GET | Admin | Publication detail and attempt history (request/response summaries) |
| `/v1/publications/:id/retry` | POST | Admin | Reset `failed` publication to `pending`, resets attempt count to 0, audits `publication.retry` |
| `/v1/publications/:id/reconcile` | POST | Admin | Triggers immediate reconciliation lookup for an `uncertain` publication |
| `/v1/publications/:id/resolve` | POST | Admin | Human decision (`published`, `not_published`, `abandon`) with audit log and opportunity settling |

**Dev tools:**
- `npm run publish:due -- [--limit 10]`
- `npm run publish:one -- --publication <id> [--reconcile]`

**Not in 1.13.** Recurring minute-by-minute scheduling runner (1.17: `publishDue` scheduled via advisory lock). Additional social platforms (1.23: Facebook, Instagram, Discord). XLChess administrative UI screens.

---

## Scheduling and posting opportunities (module 1.14)

Code: `packages/shared/src/schedule/` (`zone.ts`, `occurrences.ts`, `keys.ts`), `apps/api/src/scheduling/` (`types.ts`, `context.ts`, `log.ts`, `open.ts`, `holds.ts`, `tick.ts`, `loop.ts`, `cli.ts`), `apps/api/src/http/routes/scheduling.ts`, migration `20261103002200_scheduling.sql`.

**What happens.**
1. **Clock loop (`runSchedulerTick`).** An in-process loop running every `SMB_SCHEDULER_INTERVAL_SECONDS` (default 60s, off by default via `SMB_SCHEDULER_ENABLED=false`) takes an advisory transaction lock per post type (`pg_advisory_xact_lock(hashtext('smb.sched:' || id))`).
2. **State & Cursor management.** Recurring rules track handled slots in `smb.schedules` via `cursor_at`. A brand-new rule anchors at `cursor_at = now`. When active, slots in `(cursor_at, now]` are handled:
   - *Downtime & Coalescing:* Multiple due slots fire only the latest slot, logging earlier ones as `missed_coalesced`. If the latest slot is older than the phase-effective `staleAfterMinutes`, it is logged as `missed_expired` and creates no opportunity.
   - *Suspension & Inactivity:* If a post type is disabled (`post_type_disabled` or `config_disabled`), suspended by admin hold (`suspended`), replaced by another phase (`phase_inactive`), or held for review by the context resolver (`held_for_review`), its `cursor_at` advances to `now` without firing, preventing backlogs.
   - *Auto-resume:* An administrator hold with an `until` timestamp auto-resumes once `until` passes, deleting the hold and recording `schedule.resume` in `audit_log`.
3. **Common Opportunity Creation (`openOpportunityIn`).** Schedules, events and manual triggers all funnel through one creation path:
   - Validates active configuration, enabled status, and resolves the effective phase (`resolvePhase`).
   - Renders the unique deduplication key (`renderDedupeKey`) with placeholders `{postType}`, `{eventId}`, `{slot}`, `{date}`, `{week}` (or `manual:<postType>:<requestId>` for manual requests).
   - Enforces `INSERT ... ON CONFLICT (dedupe_key) DO NOTHING returning id` via raw SQL. Replays or racing ticks return `duplicate` with the existing opportunity id.
   - Stamped with `trigger_kind`, `trigger_reason`, `triggered_by`, `phase`, `priority`, `scheduled_for`, `not_after`, strict `trigger_ref` (must parse as `ResearchSubject`), and writes to the immutable `smb.trigger_log` and session-audited `opportunity_events`.

### Architectural decisions (D2 to D14)

| Decision | Summary | Rationale |
|---|---|---|
| **D2: DST Rules** | Pure `Intl.DateTimeFormat` timezone maths. Spring-forward gaps fire at first instant after gap using pre-gap offset; fall-back overlaps fire at first occurrence. Recurring rules step local calendar dates (23h or 25h across change). | Standard, predictable, never skips or doubles a post. Node 22 full ICU, no extra dependency (D1). |
| **D3: Poll & Cursor** | Single tick evaluates all active types. Rules track `cursor_at`: slots in `(cursor_at, now]` evaluated, then `cursor_at = now`. | Survives restarts and downtime with zero in-memory state. |
| **D4: Dual-layer Duplication Guard** | Database `dedupe_key` unique constraint with `ON CONFLICT DO NOTHING` is the hard guarantee. Cursor only avoids redundant work. | Database enforces once-only semantics. |
| **D5: Missed Executions** | Only latest slot fires; earlier slots logged as `missed_coalesced`. Expired slots (> `staleAfterMinutes`) logged as `missed_expired`. | Avoids spamming stale content after downtime. |
| **D6: Inactive Backlog Prevention** | Inactive rules advance `cursor_at = now` without firing. Resuming never replays the gap. State transitions logged once. | Resuming weekly schedule after tournament does not flood the channel. |
| **D7: Initial Anchor** | New rules anchor with `cursor_at = anchor_at = now`. | No look-back; deploying never fires past slots. |
| **D8: Phase Suspension** | Effective schedule resolved from `resolvePhase(config, phaseAtNow)`. Replaced rules become `phase_inactive`. | Encoded cleanly in configuration. |
| **D9: Admin Suspension** | Holds per post type stored in `smb.schedule_holds`, audited in `audit_log`. Auto-resumes when `until` expires. | Supports temporary operational blackout periods. |
| **D10: Disabled Meaning** | `post_types.enabled = false` or `config.enabled = false` blocks schedule, event, and manual triggers (`refused: post_type_disabled`). | Consistent definition of "off". |
| **D11: Context Hook** | Pluggable `ContextResolver` registry. Default resolver: phase `null`, `{ eventRefs: {} }`, eventKey `pt<id>`. Returns `ready` or `hold`. | Generic seam ready for 1.15 championship lifecycle. |
| **D12: Event Trigger Guard** | Event triggers require matching event configured in active phase schedule; otherwise `refused: trigger_not_configured`. | Rejects out-of-phase events (e.g. game completion during pre-tournament). |
| **D13: Manual Trigger Isolation** | Manual triggers use `manual:<postType>:<requestId>` derived from `Idempotency-Key` or UUID. Never blocked by schedule suspension. | Allows editorial on-demand posts without colliding with recurring schedules. |
| **D14: Dedupe Key Rendering** | Supports `{postType}`, `{eventId}`, `{slot}`, `{date}`, `{week}` in config templates. | Full placeholder coverage across all post types. |

| Route | Method | Access | Description |
|---|---|---|---|
| `/v1/schedules` | GET | Admin | List recurring schedules, states, next execution times, and active holds |
| `/v1/schedules/suspend` | POST | Admin | Suspend recurring schedules for a post type (`until`, `reason`) |
| `/v1/schedules/resume` | POST | Admin | Resume recurring schedules for a post type (deletes hold, logs audit) |
| `/v1/scheduler/log` | GET | Admin | Query immutable trigger log entries (`outcome`, `postTypeId`, `before`, `limit`) |
| `/v1/opportunities/manual` | POST | Admin | Create manual posting opportunity with optional `Idempotency-Key` header |

**Dev tools:**
- `npm run schedule:tick -- [--now <ISO>]`
- `npm run schedule:status`
- `npm run schedule:preview -- --post-type 1.1 --days 14 [--phase tournament] [--now <ISO>]`

**Hand-off to 1.15.**
Module 1.15 registers the World Championship context resolver with `resolvers.register('1.1', championshipResolver)`. The resolver must compute the active tournament phase (`pre_tournament`, `tournament`, `post_tournament`), populate `eventRefs` and `eventKey`. *Crucial contract:* 1.15 must update its phase in the database/resolver before emitting any event triggers for that phase, otherwise D12 will refuse the event as `trigger_not_configured`.

**Not in 1.14.** Event detection and external provider polling (1.16). World Championship phase state machine (1.15, documented below). Moving created pending opportunities through research, generation and review (orchestrator 1.17: opportunities created in 1.14 remain in `pending`).

---

## World Championship lifecycle (module 1.15)

Code: shared pure rules in `packages/shared/src/championship/` (`score.ts`, `phase.ts`, `flags.ts`), service/sync/emit/resolver/CLI in `apps/api/src/championship/`, official-record adapter in `apps/api/src/sources/official/adapter.ts`, routes in `apps/api/src/http/routes/championships.ts`, migration `20261103002300_championship_lifecycle.sql`.

### Structured championship record
Four tables in `smb` hold the single source of truth for PT 1.1 (`1.1-world-championship.json`):
- `championship_cycles`: tournament identity (`cycle_key`), title, `official_url`, venue, scheduled/confirmed start and end dates, `total_games`, `player_a`/`player_b`, `source_event_refs`, `phase`, `phase_locked`, `is_current` (unique per `post_type_id` where `is_current`), `winner`, `next_cycle`, and sync timestamps.
- `championship_games`: one row per classical game (`1..total_games`) plus optional `tiebreak` rows, with unique `idempotency_key` (`<cycle_key>:game-<n>:result` or `<cycle_key>:tiebreak-<n>:result`), state (`scheduled` → `in_progress` → `result_observed` → `confirmed`), `white_player`, `result`, `confirmation_basis` (`official_entry` or `corroborated`), `result_version`, `opportunity_id`, and `post_status` (`none`, `held`, `opportunity_created`, `stale_skipped`).
- `championship_flags`: `blocking` or `advisory` flags; `auto_clear` flags clear automatically when the condition disappears, while manual flags (`result_corrected`) require an administrator note to resolve.
- `championship_log`: append-only log (`smb.immutable_except()`) of registrations, edits, observations, confirmations, corrections, phase changes, flags, emissions and sync errors.

### Phases, transitions and guard
Phases map 1:1 to `1.1-world-championship.json`: `pre_tournament`, `tournament`, `post_tournament`.
- **Forward-only automatic detection (`detectPhase`)**: calendar dates act only as sanity bounds, never triggers.
  - `pre_tournament → tournament`: feed reports `in_progress`/`completed` (or any game is observed) AND `now >= scheduled_start - 24h`. Earlier starts raise `premature_start` (`blocking`); no start past `scheduled_start + 24h` while feed is healthy raises `late_start` (`blocking`).
  - `tournament → post_tournament`: feed reports `completed` AND all classical games are confirmed AND `uniqueWinner(score)` is non-null. Missing confirmations raise `unconfirmed_games` (`advisory`); an early clinch raises `conclusion_unconfirmed` (`advisory`, awaiting `conclude`); a classical tie raises `no_unique_winner` (`advisory`); feed regression to `upcoming` raises `feed_regressed` (`blocking`); passing `scheduled_end + 48h` raises `overdue_conclusion` (`advisory`); feed outage > 6h raises `feed_unavailable` (`advisory`).
  - `post_tournament`: never changes automatically; registering a subsequent championship moves `is_current` to the new record in `pre_tournament`.
- **Database phase guard**: `smb.guard_championship_phase()` prevents backwards phase updates unless `smb.phase_override = 'on'` is set in the transaction by `forcePhase`.
- **Phase lock**: `forcePhase(..., { lock: true })` stops automatic phase changes (sync still logs what it would have done) until `unlockCycle`.

### Confirmation, D1 official record, order, staleness and corrections
- **D1 (`officialRecordAdapter`)**: operator-confirmed record stored in SMB and exposed as source **D1** (`reliability: official`, `access.method: manual`, `cacheTtlSeconds: 0`). Never scrapes FIDE. Serves `events`, `games` (confirmed games only), `players` (pre-round-1 `participants`), and `news` (`next_cycle.stage`).
- **Two ways a game becomes `confirmed`**: (a) administrator confirmation with `attested: true` (`official_entry`), or (b) corroboration when at least two distinct non-D1 approved sources pass `assessGames` and agree on a final result (`corroborated`). A single feed (`D3` alone) only sets `result_observed` and never emits a post or satisfies `verified` research claims. Since 1.16 the agreement must also be stable: the same result seen in syncs at least `SMB_EVENTS_STABILITY_SECONDS` (120 s) apart, with no source disagreeing in between. Corroboration covers classical games only; tiebreaks are confirmed by an administrator.
- **Order (D9) and staleness (D8)**: `emitPendingGameEvents` holds confirmed games (`post_status = 'held'`) if any earlier classical game is unconfirmed, skips games older than `tournament.staleAfterMinutes` (360m, measured from `played_at` / `observed_at` / `confirmed_at`) as `stale_skipped`, and otherwise calls `openEventOpportunity` (`event: 'game_completed'`, `slot: 'game-<n>:result'`, `gameRef` pointing to D1). Any open `blocking` flag pauses emission and puts the `championshipResolver` on `hold`.
- **Corrections (D10)**: re-confirming a confirmed game with a different result and a `reason` increments `result_version`, logs `game_corrected`, recomputes the score, and opens an advisory manual flag `result_corrected` recording the affected opportunity and whether any publication is `published`. Existing claims, opportunities and publications are never mutated.

### Cadence and background loop
`syncChampionship` enforces polling intervals via `last_synced_at`: `pre_tournament` > 3 days out every 60 min, <= 3 days out every 5 min; `tournament` every 2 min while a round is live, finished in the last 30 min, or starts within 30 min, otherwise every 15 min (1.16); `post_tournament` never. Source outages never alter phase or game state. Since 1.16 the sync runs as the event detector `championship:1.1` from the events loop (`SMB_EVENTS_ENABLED`), which adds a lease and backoff; see the 1.16 section below.

### Admin routes and CLI
All `/v1/championships*` routes require an `admin` XLChess JWT and write `audit_log` on mutations:

| Route | Method | Description |
|---|---|---|
| `/v1/championships` | POST | Register a new championship cycle (409 if current cycle is not `post_tournament`) |
| `/v1/championships` | GET | List championship cycles (`?current=true`) |
| `/v1/championships/:id` | GET | Cycle detail, games, confirmed score, open flags, recent log, and `nextAction` hints |
| `/v1/championships/:id` | PATCH | Edit cycle fields (players in `pre_tournament` only; `nextCycle` in any phase) |
| `/v1/championships/:id/games` | POST | Add a tiebreak game row during `tournament` |
| `/v1/championships/:id/games/:kind/:number` | PATCH | Bind a game to its D3 round or game (`d3RoundId`, `d3GameId`; `force` + `reason` to rebind a confirmed game). Needed for tiebreaks (1.16) |
| `/v1/championships/:id/games/:kind/:number/confirm` | POST | Confirm (`attested: true`) or correct (`reason` required) an official game result |
| `/v1/championships/:id/conclude` | POST | Administrator conclusion (`winner`, `attested: true`, `note`) |
| `/v1/championships/:id/phase` | POST | Force phase (`reason`, `lock`) |
| `/v1/championships/:id/unlock` | POST | Remove phase lock |
| `/v1/championships/:id/flags/:flagId/resolve` | POST | Resolve a manual flag (`note`) |
| `/v1/championships/:id/sync` | POST | Force an immediate feed sync (through the events poller; 409 while a sync is running) |

CLIs: `npm run championship:status`, `npm run championship:sync -- [--force]`, `npm run championship:register -- --file <json>`.

### Operating a championship (runbook)
1. **Register**: call `POST /v1/championships` (or `npm run championship:register -- --file <json>`) with FIDE's official page URL, scheduled dates, players, classical `totalGames`, and `sourceEventRefs: { D3: "<broadcastId>" }`. Weekly `pre_tournament` posts begin on Fridays.
2. **Monitor**: check `GET /v1/championships/:id` or `npm run championship:status`. When the match begins within 24h of `scheduledStart`, sync automatically moves to `tournament` and suspends the weekly rule.
3. **Confirm games**: when D3 observes a finished game (`result_observed`), verify the result on the official FIDE page and confirm it via `POST /v1/championships/:id/games/classical/:n/confirm` with `attested: true`. The opportunity is emitted immediately. **Tiebreaks:** after adding a tiebreak row, bind it to its D3 round (`PATCH /v1/championships/:id/games/tiebreak/:n` with `{ "d3RoundId": "<roundId>" }`) before it starts; until then its feed game is logged once as `unmapped_feed_game` and never observed.
4. **Conclude**: if all classical games are confirmed with a unique winner and D3 reports `completed`, the cycle transitions automatically to `post_tournament`. On an early clinch or tiebreak decision, call `POST /v1/championships/:id/conclude`.
5. **Next cycle**: keep `nextCycle` updated via `PATCH /v1/championships/:id` for post-tournament weekly posts, then register the next championship when ready.

**Not in 1.15.** Generic provider polling and event normalisation for other post types (1.16), opportunity workflow orchestration (1.17), and automated scraping/retrieval from FIDE.

---

## Event detection and trigger ingestion (module 1.16)

Code: contracts in `packages/shared/src/events/` (`payloads.ts`, `identity.ts`, `backoff.ts`), the generic layer in `apps/api/src/events/` (`ingest.ts`, `poll.ts`, `registry.ts`, `types.ts`, `cli.ts`), the World Championship detector in `apps/api/src/championship/` (`detector.ts`, `mapping.ts`, changes to `sync.ts`, `emit.ts`, `service.ts`), routes in `apps/api/src/http/routes/events.ts`, migration `20261103002400_event_ingestion.sql`.

### What happens
1. **Detectors.** A detector watches approved sources for one post type and raises normalised events. V1 has one: `championship:1.1`, the 1.15 feed sync. All detectors run from one events loop (`runEventPoll`), each under a lease in `smb.event_pollers`, so two API instances never run the same detector at once.
2. **Normalised events.** A confirmed championship game becomes a `GameCompletedEvent`. It carries everything the guide requires of a game-completion event: championship and game identifiers (`championship`, `game`, `identityKey`), both players, the official result, the match score after the game (`scoreAfter`), the completion timestamp, source references (D1 first, then the feeds that saw it) and the verification status (`official_entry` or `corroborated`).
3. **Ledger.** `ingestEvent` is the only writer of `smb.detected_events`, one row per identity (`<cycle>:game-7:result`, equal to `championship_games.idempotency_key`):
   - *New identity:* records version 1 and opens the `game_completed` opportunity **in the same transaction**, so a crash never leaves one without the other. The opportunity stores `trigger_event_id` and `trigger_event_version`.
   - *Replay* (same material facts): counts it (`seen_count`, `last_seen_at`) and opens nothing. If the event has no opportunity yet (it was refused, for example because the post type was disabled), it tries again.
   - *Correction* (different facts): only with a reason, from an administrator correcting a confirmed game. It adds a version (`smb.detected_event_versions`, append-only) and never opens a second opportunity.
4. **Opportunities stay unique.** The dedupe keys are unchanged from 1.15 (`1.1:<cycle>:game-<n>:result`), so the database still guarantees one opportunity per game.

### Decisions (D1 to D12)

| Decision | Summary | Rationale |
|---|---|---|
| **D1: Ledger over 1.15** | `detected_events` records every event SMB acts on; `championship_games` keeps owning match state. The championship emitter builds a payload and calls `ingestEvent`. | Adds the normalised record and correction history without rewriting 1.15. Post types in 1.22 only need a detector and a payload. |
| **D2: Poll only** | No push or streaming in V1. No approved provider offers webhooks; Lichess's streaming PGN gains nothing over a 2-minute poll within a 360-minute staleness budget, and adds reconnection and multi-instance problems. `mode: 'push'` is reserved. | Meets "use notifications where the provider supports them" with a recorded reason. |
| **D3: Identity** | `<scope>:<subject>:<kind>`, reusing the 1.15 idempotency key. | No dedupe key changes. |
| **D4: Replay vs correction** | Compared by `material_hash`: SHA-256 of canonical JSON over identity, result, players, score and verification. Timestamps and source URLs are volatile and excluded. | A re-read feed is never mistaken for a correction. |
| **D5: Only the domain corrects** | A payload with different facts and no reason is refused (`EventIdentityConflict`). A feed contradicting a confirmed result raises `game_conflict` and changes nothing. | Only an authoritative path may change confirmed facts. |
| **D6: Correction propagation** | Correcting game *n* versions its event and every later emitted event whose score changed. Opportunities keep the version they were built from; `trigger_event_version < detected_events.version` means the facts changed. The `result_corrected` flag records `detectedEventId`. | The guide: update the content record and flag published posts. Moving the opportunity is 1.17's job. |
| **D7: Sticky, stable observations** | An observed result never goes back because the feed shows `*` (logged once as `feed_regressed_game`). A different final result keeps the first one and opens the advisory flag `observation_changed`. Corroboration needs the same result in syncs `SMB_EVENTS_STABILITY_SECONDS` apart. | A clock stop, broadcast interruption or temporary feed state cannot move or confirm a game. |
| **D8: Explicit mapping** | A feed game maps to a row by its bound D3 game id, then its bound D3 round id (when only one row has it), then a round label `7` or `7.1` for classical games. Anything else (`7.2`, `Tiebreak 1`, blank) is logged once as `unmapped_feed_game` and never guessed. | Games are told apart from rounds; tiebreak formats vary, so an administrator binds them. |
| **D9: Round-aware polling** | During the tournament, games are fetched per round, only for rounds that are live, finished within 30 min, bound to an unconfirmed game, or behind an open game flag (at most 6). Cadence: 2 min near live play, 15 min otherwise. | No games request on rest days. |
| **D10: Backoff** | After a run in which every call failed: `cadence × 2^failures`, ±10% jitter, at most 10 min. A partial failure does not back off. Game flags are not cleared by a run that could read no games. | Bounded detection latency during an outage; health visible to operators. |
| **D11: One loop** | `SMB_EVENTS_ENABLED` / `SMB_EVENTS_TICK_SECONDS` (default off, 30 s) replace `SMB_CHAMPIONSHIP_SYNC_*`, which still work with a startup warning. | One switch for all event polling. |
| **D12: `game_completed` only** | Payload contracts exist for `round_completed`, `tournament_started` and `tournament_completed`, without detectors. `rating_list_published` and `news_published` wait for an approved source (1.22). | No V1 post type uses the others. |

### Routes and CLI
All routes require an `admin` XLChess JWT; mutations write `audit_log`.

| Route | Method | Description |
|---|---|---|
| `/v1/events` | GET | The ledger, newest first. Filters: `postTypeId`, `kind`, `state`, `corrected`, `before`, `limit` (≤ 200) |
| `/v1/events/:id` | GET | Payload, every version, and the linked opportunity with `stale: true` when it was built from an older version |
| `/v1/event-pollers` | GET | Each detector: enabled, next due, last run and success, outcome, consecutive failures, last error, whether it is running |
| `/v1/event-pollers/:id/run` | POST | Run one detector now (409 while it is running) |
| `/v1/event-pollers/:id` | PATCH | `{ "enabled": false }` pauses one detector, independent of `SMB_EVENTS_ENABLED` |

`GET /v1/championships/:id` also returns `poller`, `cycle.nextRoundAt`, `cycle.anyRoundLive`, and per game `observedSources`, `detectedEventId` and `eventVersion`.

CLIs: `npm run events:poll -- [--only <detectorId>] [--force] [--now <ISO>]`, `npm run events:status`, `npm run events:show -- --identity <key> | --id <uuid>`.

Environment: `SMB_EVENTS_ENABLED=false`, `SMB_EVENTS_TICK_SECONDS=30`, `SMB_EVENTS_STABILITY_SECONDS=120`.

### Diagnosing a missing post
1. `npm run events:status`: is the detector paused, backing off (`failures > 0`), or not due?
2. `GET /v1/championships/:id`: is the game `result_observed` (needs confirmation), `held` (an earlier game is unconfirmed), `stale_skipped`, or blocked by a flag?
3. `GET /v1/events?postTypeId=1.1`: is the event `refused`, and with which `refusalCode` (for example `post_type_disabled` or `trigger_not_configured`)? The next sync retries a refused event.
4. Look for `unmapped_feed_game` in the championship log: the feed game may need a binding.

### Hand-off to 1.17
- An opportunity whose `trigger_event_version` is lower than its event's `version` was built from facts that have since changed: if it is not published yet, send it back to research; if it is published, the `result_corrected` flag already asks for review.
- `event_pollers.consecutive_failures`, `last_success_at` and `last_error` are the inputs for source-health alerts (1.19).

**Not in 1.16.** Push or streaming ingestion and provider webhooks (D2). Detectors for rounds, tournaments, rating lists and news (D12). Moving opportunities after a correction (1.17). Approving D2, D4 or D5 for automated retrieval (a terms question, not code). Conditional HTTP requests (ETag): Lichess support for broadcast PGN is not verified, and round-aware polling gives most of the saving.

---

## Workflow orchestration and recovery (module 1.17)

The orchestrator takes an opportunity from `pending` to `awaiting_review` and keeps publishing running. It holds no state of its own: every pass looks at the database, works out which step is missing, and queues it. A crash anywhere leaves the next pass to reach the same answer.

### What runs
- **Jobs** (`apps/api/src/jobs/`): the durable queue in `smb.jobs`. `enqueueJob` is idempotent (a key never queues twice, and only one waiting or running job exists per opportunity, kind and scope). `claimJob` uses `FOR UPDATE SKIP LOCKED`, counts every claim as an attempt, and leases the job. `heartbeatJob` extends the lease, `completeJob` and `failJob` are idempotent on `(jobId, leaseId)`, and `reapExpiredLeases` puts a job whose runner went silent back in the queue (or stops it as `dead` when its attempts are used up).
- **Workflow** (`apps/api/src/workflow/`): `advanceOpportunity` (what is missing, queue it, move the status on), step handlers that wrap the existing services, the runner, `runWorkflowTick`, `resumeOpportunity`, and the corrections and stale rules.

| Kind | Lane | Wraps | Scope |
|---|---|---|---|
| `research_build` | server | `buildResearchPackage` and the readiness gate | |
| `story_select` | server | `selectStory` (deterministic code, so no PC is needed) | |
| `images_discover` | server | `discoverImages` | |
| `graphics_render` | server | `renderForRevision` → `renderGraphic` | candidate id |
| `assets_purge` | server | `purgeExpiredAssets`, queued once a day (`assets_purge:<date>`) | |
| `candidates_generate` | gpu | `generateCandidates` (also queued by review's regenerate) | |
| `revision_from_feedback` | gpu | `reviseCandidate` (queued by review's rewrite request) | action id |

### Flow
`pending` → `researching` (research job, then story selection) → `generating` (photographs and candidates at the same time, then one graphic per candidate) → `awaiting_review`. Everything after review is review's and publishing's: `approved` → `scheduled` → `publishing` → `published` / `partially_published`, tracked per channel. The orchestrator never touches an opportunity once it is in review, so an approval cannot be lost to a retry, and `publishDue` (run by `SMB_PUBLISHER_ENABLED`) handles one channel failing without re-posting another.

### Decisions
- **D1: gpu jobs and workers.** Claiming, leasing and completing jobs are service functions in `jobs/`. The `/worker/v1` endpoints, device tokens and the `workers` table are module 1.18. Until then `SMB_AI_PROVIDER=stub` runs the gpu lane inside the API with the stub provider, which is how the whole pipeline is tested. With `worker`, gpu jobs wait in the queue.
- **D2: story selection runs on the server.** It ranks angles in code with no model, so it does not go to the PC (this differs from section 6's first draft).
- **D3: idempotency keys come from the cause**: `research:<opp>:<time it entered researching>`, `story:<opp>:<package>`, `images:<opp>:<selection>`, `generate:<opp>:<selection>`, `regenerate:<action>`, `render:<candidate>:<revision>`. An admin retry adds `#n`.
- **D4: retries.** A retryable failure goes back to the queue after `backoffSeconds × backoffMultiplier^(attempts-1)` from the post type's `retryPolicy`, up to `maxAttempts`. A permanent failure (a gate that will keep saying no, an invalid model answer, `verification_failed`) stops at once. Unknown errors are retried: the attempt limit bounds the cost. Research that is not ready yet (a required fact still missing) is retryable, since the source may publish it.
- **D5: failure and resume.** A job that ends badly sets the opportunity to `failed` with `failed_step` (`researching` or `generating`) and `failure_reason`. `resumeOpportunity` (`POST /v1/admin/opportunities/:id/retry`, `npm run workflow:retry`) moves it back to that stage and queues a replacement only for the jobs of that step that ended badly. Research is not repeated for a failed graphic, and no review record is touched.
- **D6: graphics.** `buildRenderData` fills the template only from verified claims and stored photographs (V1 maps `player-vs-player`; flags and ratings wait for verified federation and rating claims). Photographs go to the player whose surname matches. Inputs that need a person (`text_overflow`, `photo_*`, `missing_data`, `unknown_flag`) retry once without photographs; if that fails too, the candidate goes to review with no graphic. `verification_failed` stops the job. The headline is part of the render data so that a changed headline gets its own render record: approval refuses a graphic made for a different headline.
- **D7: photographs and candidates run at the same time**, graphics once both are settled. A failed photograph search does not stop a post type whose images are `preferred`; it does when they are `required`.
- **D8: corrections.** `applyCorrections` finds opportunities with `trigger_event_version` below their event's `version`. If unpublished, they return to `researching` on the corrected facts (the same opportunity), the version is updated, any approval is withdrawn (pending publications cancelled, a `comment` tagged `approval_withdrawn` and `facts_corrected`), and active jobs are cancelled. Published posts are left to `result_corrected`.
- **D9: stale work.** An opportunity before review past its `not_after` becomes `skipped` (reason `stale: ...`), and its waiting jobs are cancelled. Jobs past their own `not_after` expire. An opportunity waiting for a reviewer is never expired.
- **D10: loops** (all off by default). `SMB_WORKFLOW_ENABLED` starts the tick (`SMB_WORKFLOW_TICK_SECONDS`, default 15) and the runner (`SMB_RUNNER_CONCURRENCY`, default 2). `SMB_PUBLISHER_ENABLED` runs `publishDue` every `SMB_PUBLISH_INTERVAL_SECONDS`. The tick holds a transaction-scoped advisory lock, so a second API instance does nothing; claims use `SKIP LOCKED`.
- **Re-render after an edit.** `server.ts` gives the review actions a `rerender` hook that calls `renderForRevision`, so an edit that changes the headline gets a new graphic at once.

### Routes and CLI
Admin routes (`admin` role): `GET /v1/admin/jobs`, `POST /v1/admin/jobs/:id/{cancel,reprioritise}`, `GET /v1/opportunities/:id/workflow` (status history and every job), `POST /v1/admin/opportunities/:id/retry`. Retry and cancel write to the audit log. CLI: `npm run workflow:tick`, `workflow:run`, `workflow:status`, `workflow:retry -- --opportunity <id>`.

### Why is this post stuck?
1. `GET /v1/opportunities/:id/workflow` or `npm run workflow:status -- --opportunity <id>`: the status, `failed_step`, `failure_reason`, and each job's attempts and last error.
2. A queued job that never runs: is `SMB_WORKFLOW_ENABLED` on, is its `run_after` in the future (a backoff), or is it a gpu job with no paired worker?
3. `failed`: fix the cause (a source, storage), then retry from the step that failed.
4. `skipped` with `stale`: the post was too old to be worth sending; open a new opportunity if it still matters.
5. A lease that keeps expiring: the step takes longer than its lease (120 s server, 600 s gpu). Raise the lease or find the slow step.

### Hand-off to 1.18 and 1.19
- 1.18: the `workers` and pairing-code tables, device-token auth, and the `/worker/v1` pair, status, config, claim, heartbeat, complete and fail endpoints on top of `claimJob`, `heartbeatJob`, `completeJob` and `failJob`. For the real worker, `buildInputForOpportunity` makes the model's input at claim time and `saveGeneration` / `saveRevision` store the result at complete time (both already re-check it). Set `jobs.leased_by` and add its foreign key then. The worker's claim loop and local checkpoint also belong there.
- 1.19: job counts by kind and status, attempts, time in each step and the dead-job rate come from `smb.jobs` and `smb.opportunity_events`.

**Not in 1.17.** Worker endpoints and device auth (1.18). The XLChess screens for jobs and failures. Data mappings for templates other than `player-vs-player` (those candidates reach review without a graphic). A federation-to-flag table. A refresh path for image discovery that found candidates but chose none.

---

## Security, permissions and the worker protocol (module 1.18)

Code: `apps/api/src/workers/` (`tokens.ts`, `pairing.ts`, `auth.ts`, `protocol.ts`, `admin.ts`), `apps/api/src/http/{security,rate-limit,route-policy}.ts`, `apps/api/src/http/routes/{worker,admin}.ts`, `apps/api/src/publishing/mode.ts`, `apps/api/src/audit.ts`, `apps/worker/src/{jobs,checkpoint,execute,api-client,config,log}.ts`, migration `20261103002600_security_and_workers.sql`. Worker PC security assessment: `docs/security/worker-pc.md`.

### Decisions (D1 to D25)

| Decision | Summary |
|---|---|
| **D1–D2: Tokens & pairing codes** | Device tokens are `smbw_` + 32 base64url bytes; only `sha256` is stored in `smb.workers.token_hash`. Pairing codes are 8 chars (`XXXX-XXXX`, excluding `0O1IL`), single-use, 10-min TTL, normalised before hashing; errors `pairing_code_invalid` (400), `pairing_code_used` (409), `pairing_code_expired` (410). |
| **D3–D4: Pairing tx & worker auth** | Pairing atomically locks the code, creates `workers`, marks the code used, queues `worker_selftest`, and audits `worker.pair`. `authenticateWorker` accepts only `Bearer smbw_...`, rejects revoked tokens with `401 worker_revoked`, and throttles `last_seen_at` updates to 30 s. |
| **D5–D7: Lanes & claim preparation** | `SMB_AI_PROVIDER=worker` (required in production) leaves GPU jobs for paired workers. `claim` checks `paused` (204), `WORKER_PROTOCOL_VERSION === 1` and `promptVersions()` (`409 worker_outdated`), then claims via `claimJob(..., { forWorker })` and prepares inputs (`buildInputForOpportunity` / `buildRevisionSubject`) onto `jobs.payload.prepared`. |
| **D8–D10: Heartbeat, complete, fail** | Heartbeat returns `{ cancel: false, leaseExpiresAt }` or `{ cancel: true }` on lost/cancelled/reaped leases (`403 not_your_job` if leased by another worker). Complete validates wire schemas and prompt versions, calls `saveGeneration` / `saveRevision`, marks succeeded, and advances the opportunity. Fail prefixes `worker_`, caps messages at 2000 chars, applies post-type backoff (`workflow/retry.ts`), and advances. |
| **D11–D13: Status, online & admin** | Status every 30 s (`online` = `last_seen_at > now - 90s`). Admin routes list workers (`osSupported: false` for Windows 10, never `token_hash`), pause/resume, revoke (re-queues leased jobs or marks exhausted ones `dead`), and trigger self-tests. |
| **D14–D16: Publish mode, env, HTTPS** | Admin setting in `smb.publish_settings`, capped by `SMB_PUBLISH_MODE` ceiling; `live` needs ceiling `live`, `SMB_ALLOW_LIVE_PUBLISH=true`, `SMB_DEPLOYMENT=production`, and `confirm: "PUBLISH LIVE"`. Production enforces auth, `worker` AI provider, DB/Storage, and matching `X_CREDENTIALS_DEPLOYMENT`. Worker API enforces `SMB_REQUIRE_HTTPS`; worker client refuses non-HTTPS except `localhost`/`127.0.0.1`. |
| **D17–D20: Role, rate limits, headers, redaction** | `review_actions.actor_role` and audit `role` recorded on review actions. In-memory fixed-window rate limits per API instance (`pair`: 5/min/IP, 50/hr global; worker routes: 120/min/worker). Security headers + `no-store`. Extended `REDACT_PATHS`, `writeAudit()` scrubbing, and worker `log()` masking. |
| **D21–D25: Overrides, audit, policy, protocol** | Admin config override (`GET`/`PUT`/`DELETE`) and version history routes; cursor-paged `GET /v1/admin/audit`; `ROUTE_POLICY` enforced by `security.test.ts`; `WORKER_PROTOCOL_VERSION = 1`. |

### Two-step save-then-complete note (D9)

In `completeWorkerJob`, storing the generation or revision (`saveGeneration` / `saveRevision`) and marking the job succeeded (`completeJob`) are two separate transactions because the save functions open their own transactions (`for update` / advisory locks). If the API crashes between them, the job remains `leased`; the lease reaper re-queues it, the worker runs it again, and the idempotent save functions return the already-stored rows without duplicating data.

### Route matrix (`apps/api/src/http/route-policy.ts`)

| Method | Path | Access |
|---|---|---|
| `GET` | `/health` | `public` |
| `GET` | `/v1/openapi.json` | `public` |
| `GET` | `/v1/review/queue` | `reviewer` |
| `GET` | `/v1/opportunities/:id` | `reviewer` |
| `POST` | `/v1/candidates/:id/revisions` | `reviewer` |
| `POST` | `/v1/candidates/:id/revise` | `reviewer` |
| `POST` | `/v1/revisions/:id/approve` | `reviewer` |
| `POST` | `/v1/opportunities/:id/reject` | `reviewer` |
| `POST` | `/v1/opportunities/:id/defer` | `reviewer` |
| `POST` | `/v1/opportunities/:id/regenerate` | `reviewer` |
| `POST` | `/v1/opportunities/:id/request-research` | `reviewer` |
| `POST` | `/v1/opportunities/:id/reopen` | `reviewer` |
| `GET` | `/v1/feedback/tags` | `reviewer` |
| `GET` | `/v1/feedback/summary` | `reviewer` |
| `GET` | `/v1/feedback/corrections` | `reviewer` |
| `GET` | `/v1/publications` | `admin` |
| `GET` | `/v1/publications/:id` | `admin` |
| `POST` | `/v1/publications/:id/retry` | `admin` |
| `POST` | `/v1/publications/:id/reconcile` | `admin` |
| `POST` | `/v1/publications/:id/resolve` | `admin` |
| `GET` | `/v1/schedules` | `admin` |
| `POST` | `/v1/schedules/suspend` | `admin` |
| `POST` | `/v1/schedules/resume` | `admin` |
| `GET` | `/v1/scheduler/log` | `admin` |
| `POST` | `/v1/opportunities/manual` | `admin` |
| `POST` | `/v1/championships` | `admin` |
| `GET` | `/v1/championships` | `admin` |
| `GET` | `/v1/championships/:id` | `admin` |
| `PATCH` | `/v1/championships/:id` | `admin` |
| `POST` | `/v1/championships/:id/games` | `admin` |
| `PATCH` | `/v1/championships/:id/games/:kind/:number` | `admin` |
| `POST` | `/v1/championships/:id/games/:kind/:number/confirm` | `admin` |
| `POST` | `/v1/championships/:id/conclude` | `admin` |
| `POST` | `/v1/championships/:id/phase` | `admin` |
| `POST` | `/v1/championships/:id/unlock` | `admin` |
| `POST` | `/v1/championships/:id/flags/:flagId/resolve` | `admin` |
| `POST` | `/v1/championships/:id/sync` | `admin` |
| `GET` | `/v1/events` | `admin` |
| `GET` | `/v1/events/:id` | `admin` |
| `GET` | `/v1/event-pollers` | `admin` |
| `POST` | `/v1/event-pollers/:id/run` | `admin` |
| `PATCH` | `/v1/event-pollers/:id` | `admin` |
| `GET` | `/v1/admin/jobs` | `admin` |
| `POST` | `/v1/admin/jobs/:id/cancel` | `admin` |
| `POST` | `/v1/admin/jobs/:id/reprioritise` | `admin` |
| `GET` | `/v1/opportunities/:id/workflow` | `admin` |
| `POST` | `/v1/admin/opportunities/:id/retry` | `admin` |
| `POST` | `/v1/admin/workers/pairing-codes` | `admin` |
| `GET` | `/v1/admin/workers` | `admin` |
| `POST` | `/v1/admin/workers/:id/pause` | `admin` |
| `POST` | `/v1/admin/workers/:id/resume` | `admin` |
| `POST` | `/v1/admin/workers/:id/revoke` | `admin` |
| `POST` | `/v1/admin/workers/:id/selftest` | `admin` |
| `GET` | `/v1/admin/publish-mode` | `admin` |
| `PUT` | `/v1/admin/publish-mode` | `admin` |
| `GET` | `/v1/admin/post-types/:id/config` | `admin` |
| `PUT` | `/v1/admin/post-types/:id/overrides` | `admin` |
| `DELETE` | `/v1/admin/post-types/:id/overrides` | `admin` |
| `GET` | `/v1/admin/configs/versions` | `admin` |
| `GET` | `/v1/admin/audit` | `admin` |
| `POST` | `/worker/v1/pair` | `pairing` |
| `POST` | `/worker/v1/status` | `worker` |
| `GET` | `/worker/v1/config` | `worker` |
| `POST` | `/worker/v1/jobs/claim` | `worker` |
| `POST` | `/worker/v1/jobs/:id/heartbeat` | `worker` |
| `POST` | `/worker/v1/jobs/:id/complete` | `worker` |
| `POST` | `/worker/v1/jobs/:id/fail` | `worker` |

### Runbook

- **Pair a PC:** Create a 10-minute single-use code (`POST /v1/admin/workers/pairing-codes`), then run the worker installer on the PC (`setup-xlchess-worker.ps1`) and enter the code. The worker receives a DPAPI-encrypted `smbw_` token and automatically claims its initial `worker_selftest` job.
- **Revoke a PC:** Call `POST /v1/admin/workers/:id/revoke` with a reason. The token is invalidated immediately (`401 worker_revoked`), leased jobs return to the queue at once (or `dead` if attempts are exhausted), and re-pairing requires `repair-xlchess-worker.ps1 -NewPairing` with a new pairing code.
- **Raise publish mode (`dry_run` → `sandbox` → `live`):**
  1. Set the environment ceiling (`SMB_PUBLISH_MODE=sandbox`) and matching X credentials (`X_CREDENTIALS_DEPLOYMENT` matching `SMB_DEPLOYMENT`), then call `PUT /v1/admin/publish-mode` with `{ "mode": "sandbox", "reason": "..." }`.
  2. For live publishing: set `SMB_DEPLOYMENT=production`, `NODE_ENV=production`, `SMB_AI_PROVIDER=worker`, `SMB_PUBLISH_MODE=live`, `SMB_ALLOW_LIVE_PUBLISH=true`, and production X credentials (`X_CREDENTIALS_DEPLOYMENT=production`), then call `PUT /v1/admin/publish-mode` with `{ "mode": "live", "reason": "...", "confirm": "PUBLISH LIVE" }`.
- **When a worker shows `updateRequired`:** Deploy the updated worker bundle matching the server's `@smb/shared` prompt/protocol versions on the PC (e.g. `update-xlchess-worker.ps1`), then restart the service. Once its `claim` sends matching `protocolVersion` and `promptVersions`, `updateRequired` clears automatically.

**Not in 1.18.** XLChess proxy routes and admin screens (separate repo). `POST /worker/v1/logs`, prompt/model admin routes (`/v1/admin/prompts`, `PUT /v1/admin/workers/:id/models`), device-token rotation (revoke and re-pair instead), and re-checking an approver's XLChess role at publish time.

---

## Monitoring, cost and quality KPIs (module 1.19)

Code: `apps/api/src/metrics/` (`window`, `streak`, `quality`, `operations`, `cost`, `health`, `cli`), `apps/api/src/http/routes/metrics.ts`, `packages/shared/src/metrics` (the pure rules), migration `20261103002700_monitoring_kpis.sql`. Terminal view: `npm run metrics:report -- --days 30`.

Everything is **computed on read** from records that already exist, as in 1.12: there are no snapshot tables and nothing is written to `smb.post_metrics` in V1. A changed definition therefore never leaves stale figures behind.

### Decisions

| Decision | Summary |
|---|---|
| **Which day a post belongs to** | The day it first became ready for review, in `SMB_KPI_TIMEZONE` (default `UTC`). Day boundaries are worked out by the database, so daylight saving is handled by the zone rules. |
| **Clean post** | Approved exactly as the model first wrote it, with no regeneration, no rewrite request and no research request (`smb.review_outcome_metrics.clean`). The ten-day streak counts only clean posts. The looser "unedited" rate from 1.12 is shown beside it. |
| **Day status** | `clean`: enough posts, all decided, every one clean. `broken`: enough posts and at least one decided post was rejected, edited, regenerated, sent for research or failed. `incomplete`: nothing broken yet but some posts are undecided; it neither counts nor breaks. `below_volume`: fewer posts than `SMB_KPI_REQUIRED_DAILY_VOLUME`; not evaluated. Rejected posts count towards the volume and towards the day's result, so they can never be left out. A deferred post stays undecided, so its day stays `incomplete` until it is decided. |
| **Streak** | Consecutive `clean` days counted back from the latest evaluated day; `below_volume` and `incomplete` days are skipped. The goal is 10 (`goalReached`). The window is the last `days` days, so `windowLimited` says when the streak may be longer than shown. The same figures are given per post type. |
| **Review effort** | The XLChess review page sends `activeSeconds` (time the page was open and focused, 0 to 7200) with approve, reject, defer, regenerate, request-research, reopen and rewrite actions; it is stored in `review_actions.active_seconds`. Reports give the median and 90th percentile of active time per post, and, separately, of the elapsed time to the decision (which includes waiting and so overstates the effort). Nothing is invented for posts with no reported time. |
| **Image replacement** | A decided post counts when a reviewer used an image tag (`wrong_image`, `image_quality`, `image_crop`) on any action or edit, or when the approved revision's photographs differ from those of the first text of the same candidate. There is no "swap picture" action yet. |
| **Usage** | `CompleteRequest` and `FailRequest` carry an optional `usage` (`gpuMs`, and per job the model calls, durations and prompt and completion tokens, no prompt text) and the failed attempt's `durationMs`. The API adds each attempt's time to `jobs.duration_ms`, so failed and retried attempts are priced too, and keeps the last attempt's `usage`. Without a reported time (the server lane, an older worker) the time from claim to finish is used (`jobs.attempt_started_at`). |
| **Cost model** | `smb.cost_rates` is append-only: a change is a new price list effective from a day, never an edit, so an old period keeps the prices it was worked out with. Prices: GPU watts, electricity per kWh, hosting per month, X API per month, reviewer hourly rate, currency. A price list cannot start in the past. It is changed with `PUT /v1/admin/cost-rates` (admin, audited as `cost_rates.change`); unset prices carry over. The seeded list has 250 W and all other prices at zero. |
| **Cost per approved post** | `(GPU electricity + reviewer time + hosting + X API for every day in the window) / approved posts in the window`. All work in the window is included, whatever became of the post, so rejected and failed posts raise the cost of the approved ones. Prices that are still zero are listed in `unpriced`: that cost is not counted, it is not free. Hosting is a monthly price spread over the days of the month. `GET /v1/admin/metrics/opportunities/:id/cost` gives one post's GPU time, tokens, compute and review cost (hosting is shared and left out). |
| **Health alerts** | `evaluateHealth` is pure. `worker_offline`: GPU jobs have waited longer than `SMB_ALERT_WORKER_OFFLINE_MINUTES` and no active worker was seen in that time. `dead_jobs`: a job ran out of attempts in the last 24 hours. `publications_uncertain` (critical) and `publications_failed` (last 7 days). `source_failing`: an event poller failed `SMB_ALERT_POLLER_FAILURES` times in a row. `review_waiting`: a post has waited more than `SMB_ALERT_REVIEW_WAIT_HOURS`. |
| **Logs** | With `SMB_WORKFLOW_ENABLED`, a loop (`SMB_ALERT_INTERVAL_SECONDS`, default 60) logs `alert.opened` when a problem starts and `alert.cleared` when it ends, not on every pass. Each failed job attempt logs `job.failed` (`kind`, `code`, `attempt`, `final`, `opportunityId`), including failures reported by a worker and leases that expired for the last time; publications log `publication.failed` and `publication.uncertain`. None of these lines carries post text or secrets. |
| **Access** | All routes are administrator-only, because they show costs, worker state and failure details. They are in the route-policy matrix. |

### Routes (all `admin`)

| Method | Path | Returns |
|---|---|---|
| `GET` | `/v1/admin/metrics/dashboard?days=30&postType=` | Streak, quality, operations, cost and health in one document |
| `GET` | `/v1/admin/metrics/streak?days=30&postType=` | Day-by-day record, current and best streak, per post type |
| `GET` | `/v1/admin/metrics/operations?days=30` | Opportunities opened, scheduled, generated, in review, approved, rejected, published and failed; jobs by kind with failure rate, retries and median and 90th percentile time; failure codes; review and job queues; time to review; publication success by mode and channel (dry runs counted separately); duplicates and refusals from the trigger log |
| `GET` | `/v1/admin/metrics/cost?days=30` | Compute, review, hosting, X API, total, cost per approved post, unpriced prices |
| `GET` | `/v1/admin/metrics/health` | Active alerts, workers with their current job, event pollers |
| `GET` | `/v1/admin/metrics/opportunities/:id/cost` | Cost of one post |
| `GET`, `PUT` | `/v1/admin/cost-rates` | The price lists, and adding one |

### Reading the dashboard

- **Why did the streak break?** `brokenOn` is the day. Open that day in `streak.days` (`notClean` counts the posts) and list the corrections with `GET /v1/feedback/corrections?from=...&to=...` or `npm run feedback:report -- --corrections`.
- **A day shows `incomplete` for a long time:** a post on it is still waiting for a decision or was deferred. Decide it, or the day cannot count.
- **A day shows `below_volume`:** fewer than `SMB_KPI_REQUIRED_DAILY_VOLUME` posts reached review. Check the scheduler and `GET /v1/admin/metrics/operations` (`opened` against `reachedReview`) to see where posts were lost.
- **Cost looks too low:** check `cost.unpriced` and `reviewTimeMeasured`. Set the prices with `PUT /v1/admin/cost-rates`; review time stays unmeasured until the XLChess review page sends `activeSeconds`.
- **`worker_offline` is raised:** see `health.workers` for the last time each PC was seen, then the worker's own log and `docs/security/worker-pc.md`.

**Not in 1.19.** The XLChess proxy routes and the dashboard screen, and sending `activeSeconds` from the review page (separate repo). A reviewer action to swap a picture. Streak targets and volumes per post type. Stored daily snapshots. Alerts to email or Discord (the log is the only output). Measured GPU power draw: electricity uses the configured wattage times the time the GPU was held. Per-stage times (the opportunity events and `smb.jobs` still give them). Cost of failed attempts that expired without the worker reporting (their time is not added).

---

## Automated testing & quality gates (module 1.20)

Testing strategy, CI gates, offline test harness, and defect log live in [`docs/testing.md`](testing.md). Proposed V1 acceptance conditions (`AC-01`–`AC-15`) are tracked in [`docs/acceptance.md`](acceptance.md) and enforced automatically by `tests/unit/acceptance/traceability.test.ts`; manual release verification lives in [`docs/acceptance-manual.md`](acceptance-manual.md).

All automated suites (`npm test`, `npm run test:integration`, `npm run test:e2e`, `npm run test:coverage`) run offline using virtual clocks, `FakeXServer`, `FakeOllamaServer`, and localhost source/image servers guarded by `installNoNetworkGuard`.
