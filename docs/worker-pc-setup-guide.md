# Worker PC setup guide (step by step)

For: the developer setting up the manager's Home PC over Remote Desktop. Installer version 0.1.0.

You will do three things: (A) make the API ready, (B) run the installer on the PC, (C) check that the PC works end to end. Do part A **today**; parts B and C on the day.

What you need in your hands before connecting:

| Item | Where it comes from |
|---|---|
| `xlchess-worker-0.1.0.zip` and its `.sha256` file | `dist/installer/` on your machine (built today, see A5) |
| The **public https address** of the SMB API, for example `https://smb.example.com` | Your hosting |
| A way to print a **pairing code** (it lasts 10 minutes, single use) | `npm run workers:pairing-code` on a machine that has the production `DATABASE_URL` (see A3) |
| Remote Desktop login with **administrator** rights on the PC | The manager |

---

## Part A: before the day (on your own machine and the API host)

### A1. The API must be reachable from the PC over https

The worker refuses `http://` addresses (except localhost). The address must work from the internet, not just from your network.

Required environment on the API host (production). Anything missing makes the API refuse to start or leaves the worker with nothing to do:

```text
NODE_ENV=production
SMB_DEPLOYMENT=production
SMB_AI_PROVIDER=worker            # required in production: GPU jobs wait for the PC
DATABASE_URL=...                  # Supabase pooler URL for the smb project (schema=smb)
DIRECT_URL=...
SUPABASE_URL=...
SUPABASE_SERVICE_ROLE_KEY=...
XLCHESS_JWT_ALG=HS256             # or RS256 + XLCHESS_JWKS_URL
XLCHESS_JWT_SECRET=...            # at least 32 characters, same value XLChess uses (SMB_TOKEN_SECRET)
XLCHESS_JWT_ISSUER=...
XLCHESS_JWT_AUDIENCE=...
SMB_TRUST_PROXY=1                 # IMPORTANT when the host puts a TLS proxy in front of the API, see below
SMB_WORKFLOW_ENABLED=true         # without this nothing moves: no jobs advance and lost leases are never reclaimed
SMB_PUBLISH_MODE=dry_run          # keep dry_run for now
```

Turn these on when you want the matching behaviour (all default to `false`): `SMB_SCHEDULER_ENABLED`, `SMB_EVENTS_ENABLED`, `SMB_PUBLISHER_ENABLED`.

`SMB_TRUST_PROXY`: most hosts (Railway, Render, Fly, nginx) end TLS in front of Node. With the default `0` the API thinks every request is plain http and answers every worker call with `403 https_required`. Set it to the number of proxies in front of the API (normally `1`).

### A2. Check the API from your own machine (30 seconds)

```powershell
curl.exe https://YOUR-API/health
# expect: {"status":"ok","service":"smb-api",...}

curl.exe -X POST https://YOUR-API/worker/v1/pair -H "content-type: application/json" `
  -d '{\"pairingCode\":\"AAAA-AAAA\",\"workerVersion\":\"0.1.0\",\"hostname\":\"t\",\"os\":\"t\",\"gpu\":null}'
# expect an error JSON with code "pairing_code_invalid"
```

Why the second call matters: `/health` answers even when the database settings are missing (the API then starts without any worker routes). `pairing_code_invalid` proves the worker endpoints are mounted and the database is reachable. `404` means the database/Supabase settings are missing. `403 https_required` means `SMB_TRUST_PROXY` is wrong.

### A3. Be able to create a pairing code on the day

The code can only be created with the production database. Pick **one** way and test it today:

**Option 1 (simplest): from your dev machine, pointing at the production database**

```powershell
cd C:\Users\Harsh\Documents\GitHub\XLChess-SMB
$env:DATABASE_URL = "<the production DATABASE_URL, ending ?schema=smb>"
npm run workers:pairing-code -- --label "Manager PC"
```

Prints `Pairing code: XXXX-XXXX` and its expiry. Test today and expect one code; an unused code simply expires after 10 minutes.

**Option 2: on the API host** (`npm run ops -- workers:pairing-code` after `npm run build`).

`npm run workers:list` shows paired PCs, whether they were seen recently, and `REVOKED`/`UPDATE REQUIRED` flags.

### A4. Make sure XLChess and SMB share the same secret (only if you want to review posts tomorrow)

The XLChess backend needs `SMB_API_URL` (the same https address) and `SMB_TOKEN_SECRET` (equal to `XLCHESS_JWT_SECRET`). Not needed for pairing.

### A5. Build the installer package and keep its checksum

```powershell
cd C:\Users\Harsh\Documents\GitHub\XLChess-SMB
npm ci
npm run installer:package
```

Output: `dist\installer\xlchess-worker-0.1.0.zip` plus `.zip.sha256`. Note the SHA-256 printed at the end. (A package built on 2026-12-01 already exists there; rebuild if you change anything.)

Today's tests, so nothing surprises you tomorrow: `npm run installer:test` (Pester, 125 tests pass), and `installer\install.cmd -CheckOnly` on any PC to see the preflight screen.

### A6. Know what will be downloaded (about 31 GB)

Node 22 (36 MB), 7-Zip, WinSW, Ollama (1.6 GB), the text model `qwen3.5:9b` (6.5 GB), ComfyUI (2.0 GB) and the image model `z-image-turbo` (20.7 GB). The PC needs about **44 GB free** and access to github.com, huggingface.co, registry.ollama.ai and nodejs.org (and the servers those redirect to). Plan 30 to 120 minutes depending on the line.

PC requirements (checked by the installer): Windows 10 22H2 or Windows 11 (64-bit), NVIDIA GPU with about 12 GB VRAM (RTX 4070 expected), driver 560.76 or newer, 16 GB RAM or more (64 GB recommended).

---

## Part B: on the day, on the PC

### B1. Connect and prepare

1. Connect with Remote Desktop and sign in as an administrator.
2. Copy `xlchess-worker-0.1.0.zip` and the `.sha256` file to the PC (drag and drop, clipboard, or a shared drive in the RDP settings). Put them somewhere simple, for example `C:\Temp`.
3. Open **PowerShell** and verify the file was not damaged:
   ```powershell
   cd C:\Temp
   (Get-FileHash .\xlchess-worker-0.1.0.zip -Algorithm SHA256).Hash.ToLower()
   Get-Content .\xlchess-worker-0.1.0.zip.sha256
   ```
   The two hashes must match.
4. Unzip it: `Expand-Archive .\xlchess-worker-0.1.0.zip -DestinationPath C:\Temp\xlw`

### B2. Check the PC without changing anything

```powershell
cd C:\Temp\xlw
.\install.cmd -CheckOnly -ApiUrl https://YOUR-API
```

Read the list. You need every line to be OK or a warning:

| Line | If it fails |
|---|---|
| Operating system | Windows 10 older than 22H2: update Windows first. Windows 10 itself is allowed but out of support (see `docs/security/worker-pc.md`) |
| GPU / GPU driver | No NVIDIA GPU or `nvidia-smi` missing: install the NVIDIA driver (560.76 or newer) and reboot. Under 12 GB VRAM: stop and tell me, the models are sized for 12 GB |
| Memory | Warning only below 64 GB (slower image generation) |
| Disk space | Free space on the drive named in the message |
| Network | Allow HTTPS to the listed hosts (or ask the manager's network admin) |
| SMB API | Must be `https://` and answer `/health`. If it says it cannot reach the API, test the address from a browser on the PC |
| Local ports | Close any separately installed Ollama or ComfyUI |

Note: Remote Desktop does not hide the GPU from `nvidia-smi` or from the service that is installed, so a normal RDP session is fine.

### B3. Run the installer

Run it from the elevated PowerShell so the output stays on screen:

```powershell
cd C:\Temp\xlw
.\install.cmd -ApiUrl https://YOUR-API
```

(`install.cmd` asks for administrator rights if you are not elevated; allow the prompt.)

What happens, in order, and what to do:

| Step on screen | What it does | Your action |
|---|---|---|
| Preflight | Same checks as B2 | Fix anything marked FAIL |
| What will be installed | Shows the 31 GB list | Answer `y` |
| Creating folders and settings | Creates `C:\Program Files\XLChessWorker` and `C:\ProgramData\XLChessWorker`, writes `config.json` | none |
| Stopping the worker if an earlier install is running | Only does something when you re-run an install | none |
| 7-Zip, Node.js, the worker | Small downloads, checksum-verified | none |
| **Pairing this PC with XLChess** | Asks for the code | **Now** run `npm run workers:pairing-code` (A3) and type the code. You have 10 minutes; three attempts are allowed |
| Ollama, text model, ComfyUI, image model | The big downloads (resumable) | Wait. If the connection drops, run the same command again: finished parts are skipped |
| Testing the GPU: text model, then image model | Runs both models once, one after the other, and checks GPU memory is given back | See "Self-test failed" below if it fails |
| Blocking inbound access to the model servers | Firewall rules for ports 11434 and 8188 | none |
| Keeping the PC awake while plugged in | Turns sleep/hibernate off on AC power | Answer `y` (otherwise the worker stops when the PC sleeps) |
| Installing and starting the worker service | Windows service + 5-minute watchdog task + Start menu shortcuts. Checks the service can see the GPU **and read the device token**; falls back to the LocalSystem account automatically if not. Finally asks your API for this PC's config with the stored token | Look for `The SMB API accepted this PC` |

Success looks like: `Setup finished`, `This PC is paired with XLChess`, and a green `The SMB API accepted this PC`.

If you used the pairing step but the code expired, the installer asks again (three tries). If it still fails, create a new code and run `.\install.cmd -ApiUrl https://YOUR-API` again; everything already done is skipped.

### B4. One BIOS item (optional but recommended)

Ask the manager to set "Restore on AC power loss" to **Power On** in the BIOS so the PC starts again after a power cut. The installer only prints this reminder.

---

## Part C: verify end to end

### C1. On the PC (a minute)

```powershell
Get-Service XLChessWorker                       # Running
Get-Content C:\ProgramData\XLChessWorker\state\health.json
Get-ScheduledTask XLChess* | Select TaskName,State
Get-ChildItem C:\ProgramData\XLChessWorker\logs
```

`health.json` should show the GPU, `ollamaUp: true` and a recent `at` time. The Start menu has an **XLChess Worker** folder with *Restart* and *Status* shortcuts (both ask for admin rights).

### C2. On your side

```powershell
npm run workers:list
```

Expect one worker, `active`, `last seen` within a minute, version `0.1.0`, no `UPDATE REQUIRED`. Then, within a few minutes, its first job (`worker_selftest`) is claimed and finishes; with a console on the production database:

```sql
select kind, status, error_code, last_error from smb.jobs where kind = 'worker_selftest' order by created_at desc limit 3;
```

Expect `succeeded`.

### C3. Optional: one real generation job

Only if you have time and an admin token. A real candidate needs research data, so use a post type that does not depend on a live tournament.

1. Mint a one-hour admin token on your machine (uses the repo's `jose`; use the same issuer, audience and secret as production):
   ```powershell
   node -e "import('jose').then(async j=>{const k=new TextEncoder().encode(process.env.XLCHESS_JWT_SECRET);console.log(await new j.SignJWT({smb_role:'admin'}).setProtectedHeader({alg:'HS256'}).setSubject('dev-admin').setIssuer(process.env.XLCHESS_JWT_ISSUER).setAudience(process.env.XLCHESS_JWT_AUDIENCE).setIssuedAt().setExpirationTime('1h').sign(k))})"
   ```
2. Add an XLChess update entry: `npm run entries:add -- --title "Test update" --summary "A short test summary." --url https://xlchess.example/updates/1 --version v0.0.1` (post type `18.1` reads it).
3. Create the opportunity: `POST /v1/opportunities/manual` with `{"postTypeId":"18.1","reason":"first worker test"}` and header `Authorization: Bearer <token>`.
4. Watch it: `npm run workflow:status` (and `-- --opportunity <id>`). The `candidates_generate` job should be claimed by the PC, take a minute or two, and the opportunity should reach `awaiting_review` with three candidates.

If `candidates_generate` keeps failing or takes very long, see "The text model is slow or answers badly" below. Do **not** raise the publish mode: leave `dry_run`.

---

## What to do when something goes wrong

| Symptom | Cause and fix |
|---|---|
| Installer stops with a red message | Read it. Fix the cause and run the same command again: finished steps are skipped, downloads resume |
| "The worker gave no pairing result" | The API address is not https, or the worker could not start. Check `C:\ProgramData\XLChessWorker\logs\install-*.txt` |
| `pairing_code_invalid / expired / used` | Create a new code (`npm run workers:pairing-code`) and enter it. Codes last 10 minutes and work once |
| `network` during pairing | The PC cannot reach the API. Open the API address in a browser on the PC; check the proxy/firewall |
| **Self-test failed**: text model on CPU or "no GPU memory in use" | The NVIDIA driver is not working for Ollama. Update the driver, reboot, run the installer again. Models are kept |
| **Self-test failed** on the image model | Out of GPU memory or driver problem. Note the exact message and the numbers on the line `[GPU memory ... ]`, check nothing else uses the GPU (`nvidia-smi`), run again. Only if you decide to go on without the image stage, use `-SkipSelfTest` and tell me, the image model is not used by a production job today |
| Service starts but `SMB API check ... failed: 401` | The token is rejected. Create a new code and run `C:\Program Files\XLChessWorker\scripts\repair-xlchess-worker.ps1 -NewPairing` |
| `... failed: 403` | `SMB_TRUST_PROXY` not set on the API (A1) |
| `... failed: 404` | The API runs without database/Supabase settings (A2) |
| Worker shows offline in `workers:list` | Check C1 (service running, `health.json` fresh). Use the Start menu *Restart XLChess Worker* shortcut |
| "worker_outdated" / `UPDATE REQUIRED` | Server prompts or protocol changed: rebuild the package (`npm run installer:package`), copy it to the PC and run its `install.cmd -ApiUrl ...` again (this is the update path; it stops the service first) |
| The text model is slow or answers badly | Qwen3.5 may spend time "thinking" before answering. Note the time a job takes (`duration_ms` in `smb.jobs`) and the error code, then tell me. This is the one thing that could not be tested without the model on a 12 GB GPU |
| You need to start over | `C:\Program Files\XLChessWorker\scripts\uninstall-xlchess-worker.ps1` removes everything and asks before deleting the models |

Useful files on the PC:

| File | Purpose |
|---|---|
| `C:\ProgramData\XLChessWorker\logs\install-*.txt` | Installer log |
| `C:\ProgramData\XLChessWorker\logs\XLChessWorker.out.log` | Worker log (one JSON object per line; secrets are masked) |
| `C:\ProgramData\XLChessWorker\logs\ollama.log`, `comfyui.log` | Model server logs |
| `C:\ProgramData\XLChessWorker\state\health.json` | Last health report (the watchdog reads this) |
| `C:\Program Files\XLChessWorker\scripts\` | `repair`, `diagnose`, `uninstall`, `watchdog` scripts and the Start menu targets |

Maintenance commands (elevated PowerShell on the PC, from `C:\Program Files\XLChessWorker\scripts`):

```powershell
.\repair-xlchess-worker.ps1 -Restart                   # stop and start the worker, wait until healthy
.\repair-xlchess-worker.ps1 -Verify                    # run setup again with no questions, re-check every file
.\repair-xlchess-worker.ps1 -NewPairing -ApiUrl https://YOUR-API   # pair again with a new code
.\diagnose-xlchess-worker.ps1                          # health report and a support zip (secrets masked)
```

---

## Known limits you should be aware of (from the completion audit)

- **No admin screen yet**: pairing codes, worker revoke, publish mode and job retry have no XLChess UI. Use `npm run workers:pairing-code`, `workers:list` and the admin API.
- **The image model is installed but not used by any production job** (audit G-03). It is needed for the self-test only today.
- **The Windows service account** is tried first (least privilege); if it cannot see the GPU or read the token the installer switches to LocalSystem and says so. Both are valid.
- **Revoking a worker** (lost PC): `POST /v1/admin/workers/:id/revoke` with an admin token. A revoked worker stops claiming but still reports healthy locally; re-pair it with `-NewPairing`.
- **World Championship posts** need an operator-confirmed official record before they can be generated (audit G-05); schedule-driven post types do not.
