# Decisions

Living plan: https://claude.ai/artifact/1orcYU7Y7UUjisGPRCLckG

## Locked (from the master prompt)

Docker Compose · Oracle Cloud Always Free (Mumbai) · PostgreSQL · MyVault as knowledge source · separate work/personal · hybrid transcription · Windows connector · Android client · future local-server migration.

## Decided 2026-12-09

| # | Topic | Decision | By |
| --- | --- | --- | --- |
| 1 | Codebase | New repo `pwis`, rebuilt from scratch; the Obsitant repo is out of scope | Dan |
| 2 | Obsitant | Runs unchanged until PWIS covers chat and capture, then is retired | Dan |
| 3 | Work/personal | One vault: existing content = work, new `Personal/` folder = personal | Dan |
| 4 | Backend shape | Two separate Hermes containers (profiles in one container share the filesystem). Slim Django API for auth, audit, devices, files and transcripts. Hermes cron for scheduling. Redis + Celery deferred until needed | Claude |
| 5 | Android | Telegram bot per profile first (Hermes gateway, voice notes); PWA in this repo later | Claude |
| 6 | Models | Primary: Nemotron 3.5 Super VL on build.nvidia.com (Hermes provider `nvidia`, free key). Fallbacks: Nemotron 3 Ultra `:free` on OpenRouter, then Gemini Flash free tier. Nothing paid. Details: project file `pwis/free-models.md` | Dan |
| 7 | Domain | Dan's existing domain on free Cloudflare DNS. Ingress through Cloudflare Tunnel (no open ports); Caddy + Let's Encrypt only on the local profile. Superseded in part by 12 | Dan / Claude |
| 8 | Windows connector v1 | Heartbeat, local whisper.cpp transcription, allowlisted file ops in `E:\Vault` | Claude |
| 9 | Sparky / OneDesigner | Not carried into PWIS | Dan |
| 10 | Database | ~~PostgreSQL in Docker on the VM~~ Superseded by 12: Neon Postgres + pgvector, one project per profile. Postgres in Docker stays as the `local` Compose profile | Coordinator |
| 11 | Groq + transcription | Groq is used for speech-to-text only (Whisper v3 turbo, free tier). Its free 8K tokens/min is smaller than one Hermes request, so it can't run the agent. Groq doesn't train on API data. Local path: whisper.cpp on Windows. Nothing heavy on the 6 GB VM | Dan / Claude |
| 12 | Hosting while A1 is unavailable | One Oracle E2.1.Micro VM per profile (Always Free, 1 GB + swap). Neon (Singapore) for Postgres + pgvector, Cloudflare Workers AI for embeddings, R2 for files and encrypted backups, Cloudflare Tunnel for ingress. A1 is retried every 15 min by a GitHub Actions workflow; when it lands, both profiles can move there. Options compared: https://claude.ai/artifact/JPuAs1h3RAvB66w7mqaX7a | Dan |
| 13 | Web app | PWA in `web/`, no build step and no npm dependencies. One build deployed twice on Cloudflare Pages (`pwis-work`, `pwis-personal`; no card), so storage, cookies and service workers never mix. Sign-in is the app's own: password + authenticator code (TOTP), then a signed 30-day session cookie, checked in the Pages middleware for every request (fail-closed). Cloudflare Access was the first plan, dropped with 14. The middleware holds that profile's Hermes key and calls Hermes' API at the host's Caddy address. Look follows the architecture mockup. Mockup approved by Dan: https://claude.ai/artifact/8pQqPHXhVAxaZNf9CBDb6C | Dan / Claude |
| 14 | No-card services | Cloudflare R2 and Zero Trust (tunnels, Access) ask for a card, so they are dropped. Backups go to OCI Object Storage (Always Free 20 GB, S3 API, one bucket with a prefix and passphrase per profile). Web ingress is Caddy on the VM with Let's Encrypt over 443; DNS stays on free Cloudflare DNS (grey cloud). `cloudflared` stays as an optional `tunnel` profile | Dan / Claude |
| 15 | Bridge host while Oracle has no capacity | The work bot can run on Railway's Free plan (no card, $5/month credit, 0.5 GB RAM, one volume; stops, never bills, when the credit is used). One container from `deploy/railway/Dockerfile`, vault cloned at start, deployed by the `Deploy to Railway` workflow. Oracle stays the target; Railway is removed once a VM exists | Dan |
| 16 | Oracle account type | Upgrade the Oracle account to Pay As You Go (replaces the earlier "never PAYG" rule) so A1/E2.1.Micro launches get capacity priority. Only Always Free shapes and sizes are used, so the bill stays $0; guarded by a $1 budget alert and compartment quotas. The card is Dan's; Claude does not enter it | Dan |
| 17 | Host for now: Azure free account | Dan's Azure free account (12 months): pwis-work on B2ats v2 (amd64) and pwis-personal on B2pts v2 (Arm), both 1 GB, Ubuntu 24.04, Central India, 64 GB P6 disk + Standard public IP each, all inside the free list (750 h per size, 1,500 IP hours, 2 P6 disks). $1 budget alert. Same Deploy host workflow (user `ubuntu`). Must move to Pay As You Go before day 30 to keep the 12-month tier. Supersedes Railway (15) and the Oracle upgrade (16) for now | Dan |
| 18 | Claude access (Duet and other Claude apps) | Claude reaches PWIS through a remote MCP server per host (`mcp/`), added as a custom connector, never through raw database or Hermes keys. Sign-in is OAuth 2.1 (CIMD + DCR, PKCE) behind Dan's password + authenticator code. Tools read this profile's vault side only, with rating sections cut. Writes are proposals that Dan approves on the connector's own page before they're committed. Personal stays off until `MCP_PERSONAL_OPT_IN=yes`. Free: runs on the same VM, no new service | Claude |
| 19 | Vault search by meaning | A `search` service per host (`search/`) indexes that host's side of MyVault into its own Neon `vault_chunks` (pgvector, 1024 dims, migration 002) every 15 min, incrementally by content hash. Embeddings: NVIDIA `nemotron-3.5-embed-1b` on the same free build.nvidia.com key as the chat model (no card, no new account); Cloudflare Workers AI `bge-m3` stays a switch (`EMBED_PROVIDER`), since its token needs Dan. Search is hybrid: meaning + keyword merged by rank fusion, falling back to keyword when embeddings or Neon fail. Hermes gets it as an internal MCP tool, the Claude connector's `search_notes` uses it. Same guard as the connector (side split, Team Ratings, rating sections cut before embedding). Supersedes the embeddings part of 12 | Claude |
| 20 | Windows connector | Node.js agent on Dan's PC (`connector/`), no dependencies, started hidden at sign-in. Outbound HTTPS only to each profile's connector (`/device/*`), per-device token (hash on the host, profile in the token, revocable). Heartbeat every minute; long-poll for jobs. whisper.cpp transcribes audio on the PC; only text goes up, as a capture proposal. File ops in `E:\Vault\MyVault`: reads (list/read) answered live, writes (create/append/replace/move, no delete) only after approval on the approvals page. Paths checked on the host and again on the PC against its own read/write allowlist (default work: read and write the whole work side, see 22), no symlinks/junctions, ratings cut. Work and personal are separate links, tokens and allowlists. Replaces the WebSocket idea in the README. Details: `docs/WINDOWS-CONNECTOR.md` | Claude |
| 21 | Obsitant's briefing, weekly review, push and photo capture | Scheduled jobs are Hermes cron jobs shipped per profile in `hermes/cron/jobs.<profile>.json` and merged on start (Dan's own jobs and paused state kept). Push is the profile's Telegram bot (`deliver: telegram` to Dan's chat), not web push: free, no keys, every device. Results are saved under `08-AI/` so they never collide with Obsitant's own while both run. Photos (Telegram or web app) are read by the main vision model and logged with an `📖` text line, as in Obsitant. Hermes pushes its own commits with the host's vault credentials. See `docs/SCHEDULES.md` | Claude |
| 22 | Where approved writes go | Dan, 2026-12-11: `08-AI` is for AI ideas and information, and PWIS must read everything. So captures from the connector and PC voice notes go where the vault's CLAUDE.md says: the Work Log of that day's daily note (created from the template when missing), Dan's words near-verbatim, or an existing note given as `target` (project, meeting, idea). The PC agent may write anywhere on the work side. Still unchanged: every write needs approval; Team Ratings and rating sections, templates, dot folders and `Personal/` stay out of work; `08-AI` keeps only AI-generated content (briefings, reviews, research) | Dan |
| 23 | Rest of Obsitant: tasks board, insights, OKF, link suggestions, share, weather | The web app gets a **Tasks** board (tick with ✅, 🔁 next occurrence, snooze +1/+3/+7 days) and **Insights** (mood check-in, metrics, on-this-day, link suggestions with one-tap + link, week recap), all computed from the vault with no model call. Their data comes from a `/webapi/*` API on each host's connector (`mcp/lib/webapi.js`), which already has the checkout and push credentials: key-only (the profile's `HERMES_API_KEY`, server-to-server from Pages), browsers refused, each tap one commit touching only the line it names. The web app never creates the daily note (the vault's own template and carry-forward rules do). OKF upkeep is a nightly Hermes job plus a SOUL rule, not an approval card. Share target in the manifest. Weather from Open-Meteo (no key) when `BRIEFING_LOCATION` is set. The Remotion recap became a CSS/JS story (no extra library) | Claude |

## Caveats

- Micro hosts have 1 GB RAM, Hermes' stated minimum: browser tools stay off there. Oracle may reclaim Always Free VMs idle for 7 days; nightly backups make a rebuild quick. Neon data sits in Singapore.

- The NVIDIA free tier is officially for evaluation, not production, and NVIDIA may use submitted content. Keep the Gemini fallback, and keep people-rating sections out of every model context.
- One vault repo means one Git token can read both sides. The split is enforced by sparse checkouts and a pre-push path check. Move `Personal/` into its own repo for full separation.

## Lessons carried over from Obsitant

| Lesson | PWIS rule |
| --- | --- |
| A floating model alias moved to a 20 req/day model | Pin model IDs, use a fallback chain, fail fast on daily-quota errors |
| Confirm taps wrote the same task 3× | Idempotent writes, one confirm for chat-queued writes |
| Open endpoints were the first fix needed | Fail-closed auth from day one |
| Web Speech dictation duplicated text on Android | Record audio and transcribe server-side or locally |
| Switching embedding providers silently broke search | Store provider/model per vector, alert on drift |
| People-note ratings were embedded | Exclude rating sections from indexes and model context |
| 3,700-line `index.ts`, 2,000-line `App.jsx` | Small modules per domain |
| Vault conventions work (daily template, Tasks emoji, Git as truth) | Keep them; write through Git commits |
| Offline capture queue + confirm card worked well | Carry both into the PWA |
