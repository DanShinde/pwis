# Implementation log

Newest first. Each phase ends with its evidence, in the master prompt's section-21 format.

## 2026-12-11 — Rest of Obsitant: tasks board, insights, OKF, links, share, weather

PHASE: Retire Obsitant (parity, part 2)
STATUS: In Progress until checked on the work host

ACTIONS PERFORMED
- `mcp/lib/webapi.js`: `/webapi/tasks` (open tasks, bucketed), `tasks/done` (✅ today, 🔁 next occurrence above, Obsitant's rule set), `tasks/snooze` (1/3/7 days from the later of today and the due date), `metrics` (tiles, closed per ISO week, 12-week habit heatmap, 30-day mood, 14-day Work Log cadence, project activity, this week for the recap), `mood` (into today's note's `## 🎭 Mood`, never creates the note), `onthisday` (prior years, a month ago, one older note close in meaning to this week's logs), `links` GET/POST (notes worked on this week, unlinked mentions + meaning neighbours, `- [[x]]` under `## 🔗 Related`). Bearer = `WEB_API_KEY` (= the profile's `HERMES_API_KEY`), browsers refused, writes serialised, each verified against the line shown and committed on its own. Daily notes found flat or in `YYYY-MM/` month folders (MyVault CLAUDE.md).
- Caddy routes `/webapi/*` to the connector; Compose passes `WEB_API_KEY`.
- Web app: Tasks and Insights views (`js/tasks.js`, `js/insights.js`), week recap story, `/api/vault/*` allowlisted proxy, manifest `share_target` + shortcuts. Inline styles avoided (the CSP has no `unsafe-inline`); custom properties set through the CSSOM.
- Hermes: SOUL files point at MyVault's `CLAUDE.md` and `.claude/skills/`, task default due date per the vault rule, OKF upkeep rule. New job `pwis-work-okf-sync` (21:30). Briefing weather from Open-Meteo when `BRIEFING_LOCATION` is set (substituted by `seed.py`).

VALIDATION (cloud dev container)
- `npm test` in `mcp/`: 36 passing (8 new for the web API, incl. git commit + push, 409 on a stale line, refused side/ratings, recurring, month-folder dailies). `npm test` in `web/`: 38 passing (vault proxy allowlist, error mapping, share target).
- `seed.py` in the Hermes image: three work jobs, OKF job next run 2026-12-11 21:30 +05:30, weather text substituted.
- Browser check against the mock (phone + desktop): tick, snooze menu, toast, insights charts, mood, recap slides, + link; no console errors.
## 2026-12-11 — Captures follow the vault's rules; PC writes across the work side

- Dan: `08-AI` is for AI ideas and information; PWIS needs to read everything (DECISIONS 22). Connector captures and PC voice notes now go to the Work Log of that day's daily note (`mcp/lib/daily.js`: template rendering for Periodic Notes/Templater date tokens, month-subfolder lookup, Work Log insert that keeps line endings), or to an existing note given as `target`. Personal keeps `Personal/PWIS Inbox.md`; `MCP_INBOX_PATH` still overrides.
- PC agent default work write allowlist: whole work side (`*`); reads were already the whole work side. Guards unchanged (approval for every write, ratings, templates, dot folders, `Personal/`).
- Tests: `mcp` 29 passing (daily note insert/template/ISO week, target append and refusals, inbox override), `connector` 8 passing.

## 2026-12-11 — Obsitant parity: briefing, weekly review, Telegram push, photo capture

PHASE: Retire Obsitant (parity)
STATUS: In Progress until the first scheduled run is seen on the work host

ACTIONS PERFORMED
- Compared Obsitant's features with PWIS. Built the gaps worth keeping, on free tiers only (DECISIONS 21, `docs/SCHEDULES.md`).
- Hermes cron: `hermes/cron/jobs.{work,personal}.json` (morning briefing 06:30 daily, weekly review Sunday 18:00, Asia/Kolkata, `deliver: telegram`, saved under `08-AI/`). `hermes/cron/seed.py` merges them into Hermes' store with Hermes' own `merge_job_definition` in a new one-shot `hermes-cron-init` container (Hermes image, no network, uid 1000).
- Push: `TELEGRAM_HOME_CHANNEL` = first `TELEGRAM_ALLOWED_USERS` id, written by Deploy host.
- Vault writes: Hermes gets the host's vault credentials at the checkout's credential-helper path; `setup-micro.sh` sets a commit identity. Before this, Hermes had no push credentials in its container.
- SOUL files: capture conventions from Obsitant (daily note from template, Work Log, Tasks with 📅/✅, ideas, meetings, project log, bookmarks) and photo capture with the text read out (`📖`).
- Web app: camera button; photo shrunk in the browser (1600 px JPEG) and sent as an `image_url` part; thumbnail kept with the chat. `/api/chat` accepts one `data:image/(jpeg|png|webp)` up to 4 MB.
- `health.sh`: lists `pwis-*` cron jobs, checks `TELEGRAM_HOME_CHANNEL` and that Hermes can push.

VALIDATION (cloud dev container, Docker, nousresearch/hermes-agent:v1.0.0)
- `seed.py` against an empty store: both jobs added, enabled, next runs 2026-12-12 06:30 and 2026-12-13 18:00 +05:30; `hermes cron list` reads them. Re-run keeps a paused job paused and leaves a non-`pwis-` job alone; switching profile removes the other profile's jobs.
- Checked in the Hermes source: `[SILENT]` suppresses delivery; Telegram photos are cached under `cache/images/`, web API images as `api_<sha>` in the same cache; the cron platform gets the core tools (terminal, files).
- `npm test` in `web/`: 37 passing (new: photo turn as image part; bad or oversized photos refused). Browser check against the mock: photo chip, send, thumbnail in the bubble, no console errors.
## 2026-12-11 — Windows connector (Dan's PC)

PHASE: Clients (Windows)
STATUS: In Progress until installed on Dan's PC and seen online on the work host

ACTIONS PERFORMED
- Plan item "Windows connector first: heartbeat, local whisper.cpp, allowlisted E:\Vault file ops" (DECISIONS 8, now 20). Built on the existing per-host connector instead of a new service: `mcp/lib/devices.js` adds `/device/heartbeat`, `/device/jobs` (25 s long-poll), `/device/jobs/<id>` (results) and `/device/transcripts`, with per-device tokens (hash only, profile in the token, add/remove on the approvals page). Caddy routes `/device/*` to the connector.
- Connector tools `pc_status`, `pc_list_files`, `pc_read_file` (answered live by the PC, redacted twice, never stored) and `propose_pc_file_change` (create/append/replace/move, held for approval, then queued for the PC; text dropped once done). Approvals page: PC changes next to captures, device list with online state, whisper state and allowlists. `MCP_DEVICES=off` hides it all.
- `connector/`: dependency-free Node 22 agent. Guard (side split, read/write allowlists, no `..`/drive/`:`/reserved names/symlinks/junctions, real path under the root, .md/.txt only, ratings cut, backups on replace, keeps CRLF). whisper.cpp runner (WAV/MP3/FLAC direct, ffmpeg for the rest) and a voice inbox that transcribes once, retries sends from a sidecar, and moves audio to Done/Failed. One link per profile with heartbeat, long-poll and backoff. `install.ps1`: no admin, downloads whisper.cpp + model, stores the token for the user only, writes `agent.json`, checks the link, starts hidden at sign-in. `docs/WINDOWS-CONNECTOR.md`.
- CI (`mcp.yml`): agent tests on Linux and on `windows-latest` (junctions, case folding), installer parse check.

VALIDATION (cloud dev container, Node 22)
- `npm test` in `connector/`: 8 passing. `npm test` in `mcp/`: 27 passing, incl. 4 end-to-end tests of the real agent code against the real server (token lifecycle, profile binding, browser refusal, live redacted reads, approval-gated writes, PC-side allowlist refusal, idempotent voice transcripts, writes-off).

## 2026-12-11 — Vault search by meaning

PHASE: Knowledge (search)
STATUS: In Progress until verified on the work host

ACTIONS PERFORMED
- Embedding provider check: Cloudflare is signed in but Workers AI needs a new API token from Dan, so the default is NVIDIA `nemotron-3.5-embed-1b` on the existing free `NVIDIA_API_KEY` (no card, no new account). `llama-nemotron-embed-1b-v2` reached end of life on 2026-08-25 (HTTP 410). `Check keys` now tests embeddings (OK, 1024 dims). Cloudflare `bge-m3` (also 1024) kept as `EMBED_PROVIDER=cloudflare` (DECISIONS 19).
- `db/migrations/002_vault_search.sql`: `vault_chunks.embedding` to `vector(1024)` (idempotent; empties the derived table once).
- `search/`: Node 22 service, one dependency (`postgres` 3.4.11). Indexer (heading-aware chunks with note + heading trail, incremental by provider+model+text hash, removes gone/excluded notes, `git pull --ff-only` before each pass, every 15 min). Hybrid search (pgvector cosine + the connector's keyword search, reciprocal rank fusion; keyword fallback with a note). Internal HTTP on :8660 with a bearer key: `/search` (connector), `/mcp` with tool `search_vault` (Hermes), `/healthz`, `/reindex`. Reuses the connector's vault guard, so the side split, Team Ratings and rating-section cuts apply before anything is embedded.
- Compose `search` service (profile `search`, uid 1000, read-only, no caps, 160 MB). Hermes `mcp_servers.vault`; SOUL files say to search first. Connector `search_notes` calls the service (new `mode` arg) and falls back to keyword search. Deploy host: migrations before `up`, `SEARCH_API_KEY` made on the host, `search` profile on with `DATABASE_URL`. `health.sh` reports index state. New workflow `search.yml` (tests incl. real pgvector 0.8.7 + image build). `docs/SEARCH.md`.

VALIDATION (cloud dev container, Node 22)
- `npm test` in `search/`: 11 passing (chunking, work/personal isolation, no ratings/templates, incremental re-index, provider switch, meaning + exact-code search, bad-row defence, outage fallback, HTTP + MCP + key, config fail-closed, NVIDIA request shape + 429 retry). The pgvector test runs in CI.
- `npm test` in `mcp/`: 23 passing (new: search service used, then keyword fallback when it is down).

## 2026-12-11 — Claude connector (remote MCP) for Duet and other Claude apps

PHASE: Clients (Claude)
STATUS: In Progress (built and tested locally and through Caddy; waits on a host with PWIS_DOMAIN and the three MCP_* secrets)

ACTIONS PERFORMED
- Dan asked to keep development going with future Claude Duet access in mind. Duet uses the connectors of the Claude account, so PWIS gets a remote MCP server per host instead of exposing the database or Hermes' key (DECISIONS 18).
- `mcp/`: dependency-free Node 22 server. Streamable HTTP MCP (stateless JSON, protocol 2025-11-25/06-18/03-26). OAuth 2.1 with RFC 9728 + 8414 metadata, CIMD (claude.ai only) and DCR, PKCE S256, redirect allowlist (claude.ai callback + loopback), 1 h access tokens bound to profile and URL, rotating 30-day refresh tokens with replay detection. Sign-in reuses the web app's password + TOTP code (`web/lib/auth.js`), with lockout and one-use codes.
- Tools: `search_notes`, `read_note`, `list_notes`, `list_tasks` (Tasks-plugin emoji), `list_proposals`, `propose_capture`. Reads follow MyVault's layout (01-Daily … 08-AI) and cut Team Ratings and rating/feedback sections. Captures go to `08-AI/PWIS Inbox.md` only after approval on `/mcp/approvals` (separate sign-in), then are committed and pushed. The checkout is fast-forwarded every 10 min.
- Compose `mcp` service (profile `mcp`, non-root, read-only, no caps, 128 MB), Caddy routes `/mcp`, `/oauth/*`, `/.well-known/oauth-*`. Deploy host writes the MCP_* settings and turns the profile on when `MCP_TOKEN_SECRET` + `PWIS_DOMAIN` are set (personal also needs `MCP_PERSONAL_OPT_IN=yes`); it now builds local images (`pull --ignore-buildable`, `up --build`). New workflow `mcp.yml` runs the tests and builds the image.
- `docs/CONNECTOR.md`: turning it on and adding it to Claude (custom connector, Claude Code).

VALIDATION (cloud dev container, Node 22, Docker 29.9.3)
- `npm test` in `mcp/`: 22 passing (config fail-closed, redirect allowlist, discovery 401, DCR refusals, full OAuth flow, code reuse, PKCE, refresh rotation + replay, forged/cross-profile/disconnected tokens, lockout, CIMD, path traversal/symlink/side/rating guards, personal isolation, tasks, scopes, propose → approve → commit + push to a bare remote, idempotency, cross-site approve refused, pull).
- Official MCP TypeScript SDK 1.32.2 client did discovery, DCR, PKCE sign-in, initialize, tools/list and tool calls, directly and through Caddy over HTTPS (`docker compose up mcp caddy`). Approvals page used in Chromium: sign-in, approve, file written. The real claude.ai Claude Code CIMD document was fetched and accepted. Idle container: 18 MB.
- The image's `apk add git` couldn't run in the sandbox (no DNS for the Alpine CDN); the rest of the image was built and run without it. CI builds the full image.
- Not yet tested: a real claude.ai / Duet connection (needs a public HTTPS host), git push with the real vault token.

COST: none.

## 2026-12-11 — Work bot live on Azure

PHASE: Hosting
STATUS: Done for work (personal waits on its Telegram bot token)

ACTIONS PERFORMED
- Azure free account: resource group pwis-rg (Central India) with pwis-work (B2ats v2) and pwis-personal (B2pts v2), 64 GB P6 disks, Standard public IPs, one NSG (SSH only), $1 monthly budget alert.
- PWIS_HOST saved per GitHub environment; SSH key and VAULT_TOKEN added by Dan.
- Fixed Deploy host: .env values are now single-quoted, because the Neon URL's "&" broke `. ./.env` and hid DATABASE_URL.

EVIDENCE
- Deploy host (work) run 48744885124: migration 001 applied; health: hermes running, DATABASE_URL reachable (pgvector 0.8.7), backups configured, vault holds only the work side, no published ports, 481 MB free + 2 GB swap.

COST: $0 inside the Azure free allowances.
NEXT: personal TELEGRAM_BOT_TOKEN, then Deploy host (personal). Upgrade Azure to Pay As You Go before day 30.

## 2026-12-10 — Railway bridge for the work bot

PHASE: Hosting
STATUS: In Progress (built and tested locally; waits on a Railway account, the `pwis-work` service + volume and the RAILWAY_TOKEN secret)

ACTIONS PERFORMED
- Oracle Mumbai out of capacity for A1 and E2.1.Micro (2026-12-10). Researched no-card hosts again; Railway Free is the only always-on option that fits one bot (DECISIONS 15).
- `deploy/railway/`: single-container image (Hermes v1.0.0 + `hermes/`) and a start-up script that seeds config/SOUL and sparse-clones the profile's side of MyVault into the volume.
- `.github/workflows/railway.yml`: copies secrets into the service variables through Railway's API (project token), then `railway up`.
- `docs/RAILWAY.md`: setup and limits.

EVIDENCE
- Image built; container started with a test vault: config + SOUL seeded (owned by the Hermes user), work clone has `Work/` and no `Personal/`, personal clone has only `Personal/`; restart fast-forwards instead of re-cloning; idle memory 252 MiB.
- actionlint clean.

COST: none (Railway Free credit only; no card).
NEXT: Dan creates the Railway service + token; run `Deploy to Railway` for work.

## 2026-12-10 — Web app (PWA), first version

PHASE: Clients (web)
STATUS: In Progress (built and tested against a mock Hermes; waits on HERMES_API_KEY + PWIS_DOMAIN on a live VM, the sign-in secrets and a Pages token)

ACTIONS PERFORMED
- Mockup reviewed and approved by Dan (DECISIONS 13).
- `web/`: static PWA (chat per profile with live streaming, tool chips, approval card, offline outbox with idempotency keys, voice notes through Groq, status page, phone and desktop layouts, manifest per profile, service worker).
- `web/lib/app.js` + `functions/_middleware.js`: every request signed in first, fail-closed. Sign-in is the app's own because Cloudflare Access needs a card (DECISIONS 14): password + authenticator code, one-use codes, 15-minute lockout after five misses, signed 30-day `__Host-` session cookie per profile. `/setup` makes the three secrets in the browser. `/api/*` routes only to this profile's Hermes at its Caddy address, with the key server-side, a strict CSP and same-origin-only writes.
- `web/dev/`: mock Hermes with the real wire format (taken from hermes-agent's `api_server` source: `hermes.tool.progress` fields, `approval.request`, client-chosen `X-Hermes-Session-Id`), and a local runner for both profiles.
- Compose: Hermes API server on `hermes:8642` when `HERMES_API_KEY` is set (not published; Caddy proxies to it). Deploy host writes `HERMES_API_KEY`. New workflow `web.yml` tests and deploys both Pages projects, and skips the deploy until `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` exist.

VALIDATION (cloud dev container, Node 22, Playwright Chromium)
- `npm test`: 29 passing (TOTP RFC 6238 vectors, drift, one-use codes, lockout; password hash; session cookie forgery, expiry and cross-profile use; redirects and public paths; proxy forwards no cookies; input limits; cross-site writes refused; error mapping; health summary; markdown XSS; SSE parsing).
- Browser run against both mocks: streamed answer with tool chips; approval card → allow → reply; offline message queued, then sent when back online; reload keeps history; personal origin shows none of the work chats; service worker registered; phone chat, history and status layouts. No console errors.
- `docker compose config` with and without `HERMES_API_KEY`.
- Not yet tested: real Hermes API behind Caddy on the VM, Pages deploy, install on Android.

COST: none.

## 2026-12-10 — Phase 4: Hermes per profile

PHASE: 4 Hermes
STATUS: In Progress (written and locally validated; needs keys and a VM)

ACTIONS PERFORMED
- `hermes` service: `nousresearch/hermes-agent:v1.0.0` (stable, amd64 + arm64), `gateway run`, data in the `hermes_data` volume (covered by `backup-r2.sh`), the profile's vault checkout mounted at `/opt/data/vault`, 800 MB RAM cap + swap, outbound only.
- `hermes-init` one-shot copies `hermes/config.yaml` and `hermes/SOUL.<profile>.md` into the volume on every start.
- `hermes/config.yaml`: NVIDIA Nemotron 3.5 Super VL primary; fallbacks OpenRouter Nemotron 3 Ultra `:free`, Gemini 3.8 Flash, Gemma 4 31B `:free`; Lightning `:free` for compression and titles; browser and image tools off; Groq Whisper STT.
- SOUL files carry the work/personal scope and the no-ratings rule.

VALIDATION (cloud dev container, amd64)
- Gateway started under s6 and idled at 329 MB. With `HERMES_UID=1000` the in-container user was remapped to 1000 and could write to the vault mount.
- `hermes config check`: schema 57 OK, no unknown keys. `hermes fallback check`: OpenRouter entries are config-OK (auth fails without keys); Gemini needs the `google` plugin, which Hermes installs from GitHub on start (blocked in this sandbox).
- Not yet tested: real model calls, Telegram, Groq STT, the Micro VM. These need the keys.

## 2026-12-09 — Hosting switch: Micro pair + managed services

PHASE: 3 Infrastructure foundation (re-targeted)
STATUS: In Progress (written and locally validated; waits on accounts and VMs)

ACTIONS PERFORMED
- Oracle A1 in Mumbai was out of capacity on every attempt. Dan chose one E2.1.Micro VM per profile with Neon, R2, Workers AI and Cloudflare Tunnel (DECISIONS 12).
- `docker-compose.yml`: one profile per host (`PWIS_PROFILE`), `cloudflared` by default; Postgres (now `pgvector/pgvector:1.0.0-pg18`) and Caddy moved behind the `local` profile.
- `db/migrations/001_init.sql` + `scripts/db-migrate.sh`: pgvector, `schema_migrations`, `vault_chunks` with provider/model per row and an HNSW index.
- `scripts/setup-micro.sh` (swap, Docker, sparse vault checkout per profile, backup cron), `scripts/backup-r2.sh` (encrypted pg_dump + volumes to R2, 14 days).
- `.github/workflows/oci-launch.yml` + `scripts/oci-launch.sh`: create Micro VMs on demand; retry A1 every 15 min and open an issue when it lands.
- `scripts/health.sh` rewritten for per-host checks (tunnel, pgvector, isolation, exposure, swap).

VALIDATION (cloud dev container, amd64, Docker 29.9.3)
- `docker compose config -q` passed with and without `--profile local`.
- Local profile: Postgres came up healthy with pgvector 1.0.0 in both databases. The migration applied as the `pwis_work` role and again idempotently; `pwis_work` was still refused by `pwis_personal`. `pg_dump --format=custom` through the client image worked.
- `oci-launch.sh` against a stubbed `oci`: out-of-capacity → exit 0 `no-capacity`; success → `created`; auth error → exit 1 with code/message only; existing VM → skip.
- Not yet tested: real Neon, R2, tunnel and OCI calls, Micro VM runtime, restore drill. These need the accounts.

COST: none.
NEXT: Dan creates the Neon, Cloudflare and OCI API keys (docs/DEPLOYMENT.md §1–2); then host setup; then Phase 4 (Hermes).

## 2026-12-09 — Phase 3: core stack (written, locally validated)

PHASE: 3 Infrastructure foundation
STATUS: In Progress (local validation done; server deployment waits on the Oracle VM)

ACTIONS PERFORMED
- `docker-compose.yml`: Caddy `2.11.9-alpine` and Postgres `18.7-alpine3.25`. Both tags were checked on Docker Hub for linux/arm64 on 2026-12-09. The stack adds memory limits, log rotation (10 MB × 3), health checks and `restart: unless-stopped`.
- Networks: `edge` (Caddy), plus internal `db`, `net_work` and `net_personal`. Postgres publishes no port.
- `postgres/init/01-create-profile-dbs.sh`: creates `pwis_work` and `pwis_personal`, each owned by its own role, with CONNECT revoked from PUBLIC.
- `caddy/Caddyfile`: automatic HTTPS, HSTS and security headers, and a static `/health`.
- `scripts/health.sh` and `docs/DEPLOYMENT.md`.

VALIDATION (cloud dev container, amd64, Docker 29.9.3, `PWIS_DOMAIN=localhost`)
- `docker compose config -q` passed.
- `scripts/health.sh` exited 0 with 11 OK. Both containers were healthy and both databases accepted connections. Each role could connect to its own database and was refused by the other. Postgres had no published port.
- `curl -k https://localhost/health` returned `ok` with the HSTS header.
- After `docker compose down` + `up -d`, the health check exited 0 again and the databases persisted in the volume.
- Not yet tested: ARM64 runtime, a real Let's Encrypt certificate, host reboot, external nmap. These need the VM.

COST: none (no cloud resources).
NEXT: deploy on the VM after Phase 1 hardening; then Phase 4 (Hermes).

## 2026-12-09 — Phase 2: repository + plan

- Reviewed the Obsitant repo against the PWIS master prompt; recorded decisions in `DECISIONS.md`.
- Created this repo with README, DECISIONS and this log.
- Phase 0 (Oracle VM provisioning) runs in parallel and is logged separately until the VM exists.
