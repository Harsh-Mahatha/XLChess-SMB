# Manual Release & Pre-Live Acceptance Checklist

Every automated test runs offline with synthetic fixtures and localhost fakes (`FakeXServer`, `FakeOllamaServer`, fake Lichess & Wikimedia servers). Before flipping `SMB_PUBLISH_MODE=live`, an operator must complete these manual checks once in the target staging/production environment.

## 1. Environment & Mode Safety
- [ ] Verify `NODE_ENV=production`, `SMB_DEPLOYMENT=production`, and `SMB_AI_PROVIDER=worker`.
- [ ] Verify `X_CREDENTIALS_DEPLOYMENT` matches `SMB_DEPLOYMENT` (`production` creds never loaded into staging/dev).
- [ ] Verify `SMB_PUBLISH_MODE=dry_run` at initial deployment and confirm `/v1/admin/publish-mode` shows `effective: "dry_run"`.
- [ ] Verify logs capture zero `X_API_KEY`, `X_API_SECRET`, `X_ACCESS_TOKEN`, `X_ACCESS_TOKEN_SECRET`, `XLCHESS_JWT_SECRET`, or `SUPABASE_SERVICE_ROLE_KEY`.

## 2. Home-PC Worker & Real GPU Smoke
- [ ] Install and pair the Windows worker PC using a one-time pairing code generated via `POST /v1/admin/workers/pairing-codes`.
- [ ] Verify `/v1/admin/workers` reports the worker online with expected `promptVersions` and `protocolVersion`.
- [ ] Run a worker self-test (`POST /v1/admin/workers/:id/selftest`) and verify both Ollama LLM and ComfyUI unload cleanly with zero leftover VRAM.
- [ ] Generate candidates for a real test opportunity end-to-end and verify three candidates + 16:9 rendered graphic reach `awaiting_review`.

## 3. X Sandbox End-to-End Smoke
- [ ] Set publish mode to `sandbox` (`PUT /v1/admin/publish-mode`) targeting sandbox X credentials.
- [ ] Approve a candidate in the XLChess reviewer UI using real reviewer auth, wait for `publishDue`, and verify:
  - [ ] Media uploads cleanly with alt text.
  - [ ] Tweet appears in the sandbox X account with exact text and rendered image.
  - [ ] `smb.publications.external_id` and `url` match the posted tweet; audit log contains `review.approve` and `publication.published`.

## 4. Reference Photo Integrity (Real Rights-Cleared Assets)
- [ ] If testing against external rights-cleared portraits outside the repo, run:
  ```bash
  SMB_REFERENCE_ASSETS_DIR=/path/to/reference-photos npx vitest run tests/unit/assets/reference-assets.real.test.ts
  ```
- [ ] Visually inspect rendered 16:9 PNG graphics on desktop & mobile views for text clipping, portrait framing, and legible attribution.

## 5. Going Live Gate
- [ ] Manager confirms the proposed acceptance conditions in [`docs/acceptance.md`](acceptance.md) (resolving open point 3 in `docs/README.md`).
- [ ] Set `SMB_ALLOW_LIVE_PUBLISH=true`, confirm `PUT /v1/admin/publish-mode` with `mode: "live"` and `"confirm": "PUBLISH LIVE"`.
- [ ] Observe the first live publication end-to-end (review -> publish -> KPI dashboard update) and verify `/v1/admin/metrics/health` reports `ok: true` with zero alerts.
