# PWIS — Personal Work Intelligence System

A personal and work AI assistant built on [Hermes Agent](https://hermes-agent.nousresearch.com/docs/), self-hosted with Docker Compose on Oracle Cloud Always Free, one small VM per profile, with managed free tiers for the database, files and ingress. It is portable to a local server later.

PWIS is a ground-up rebuild that carries over what the earlier Obsitant project learned (see `DECISIONS.md` → Lessons).

## Status

Phase 4: the per-host Compose stack (Hermes gateway, Neon migrations, backups, optional Caddy HTTPS) is written and locally validated. The web app (`web/`) runs locally against a mock Hermes and deploys to Cloudflare Pages once its keys exist. It needs the accounts and keys in `docs/DEPLOYMENT.md` to go live. Oracle has had no A1 capacity in Mumbai, so PWIS now targets one E2.1.Micro VM per profile, created by the `OCI launch` workflow, which also keeps retrying A1. Until a VM exists, the work bot can run on Railway's Free plan (`docs/RAILWAY.md`). See `IMPLEMENTATION_LOG.md` and `docs/DEPLOYMENT.md`.

## Architecture (target)

| Piece | Where | Per profile |
| --- | --- | --- |
| hermes | Oracle E2.1.Micro VM, Mumbai, 1 GB RAM + 2 GB swap | `pwis-work` / `pwis-personal` VM |
| caddy (optional) | same VM; HTTPS for the web app via Let's Encrypt on 443 | one hostname each |
| web app (PWA) | Cloudflare Pages; own sign-in (password + authenticator code); calls Hermes' API through Caddy | `pwis-work` / `pwis-personal` project |
| mcp (Claude connector) | same VM, behind Caddy at `/mcp`; OAuth sign-in (password + authenticator code); read tools + approval-gated captures; Windows connector endpoints at `/device/*` | one each; personal off by default |
| Windows connector | Dan's PC, outbound HTTPS only, per-device token; whisper.cpp locally | one link (token, allowlist) per profile |
| api (Phase 5) | same VM: Django REST, JWT auth, audit log, devices, files, transcripts | one each |
| Postgres + pgvector | Neon free plan, Singapore | separate project and credentials |
| search (vault by meaning) | same VM: indexes this side of the vault into Neon every 15 min; meaning + keyword search for Hermes and the connector | one each, own index |
| Embeddings | NVIDIA `nemotron-3.5-embed-1b` (1024 dims) on the free build.nvidia.com key; Cloudflare Workers AI `bge-m3` as a switch | shared key |
| Backups | OCI Object Storage (Always Free), nightly, encrypted | own prefix and passphrase |

A host holds only its own profile's secrets and only its side of the vault. When an A1 VM or a local server is available, `docker compose --profile local` brings Postgres and Caddy back onto the host.

The web app also has a Tasks board (tick, snooze) and Insights (mood, metrics, on-this-day, link suggestions, week recap), served from each host's connector (`/webapi/*`).

Each bot sends a morning briefing (06:30) and a Sunday weekly review to Dan on Telegram, captures text, tasks and photos (with the text in them read out) straight into the vault, and the web app can attach photos too (`docs/SCHEDULES.md`).

Hermes and the connector find notes by meaning as well as by keyword through each host's `search` service (`docs/SEARCH.md`).

Clients: one Telegram bot per profile, the PWA in `web/`, and Claude itself (Duet, claude.ai, Claude Code) through each host's connector in `mcp/` (see `docs/CONNECTOR.md`). The PWA is one build deployed twice on Cloudflare Pages (`pwis-work`, `pwis-personal`), each with its own sign-in (password + authenticator code) and reaching only its own Hermes through that host's Caddy HTTPS address. A Windows connector on Dan's PC (`connector/`) dials out to its host's connector: heartbeat, local whisper.cpp transcription, and allowlisted file ops in `E:\Vault` with writes approved on the approvals page (see `docs/WINDOWS-CONNECTOR.md`).

Knowledge source: **MyVault**, the Obsidian vault in Git. Work content lives at the vault root, and personal content lives in `Personal/`.

Models: Nemotron 3.5 Super VL on NVIDIA (build.nvidia.com), falling back to OpenRouter `:free` models and Gemini. Groq Whisper transcribes Telegram voice notes. No paid providers without approval.

## Repo layout

```
docker-compose.yml   per-host stack: cloudflared; `--profile local` adds Postgres + Caddy
.env.example         host env template (one profile); real .env never committed
.github/workflows/   oci-launch (create VMs, retry A1), check-keys (test model keys), deploy (write .env from secrets, start stack), railway (bridge host for one bot), web (test + deploy the PWA), mcp (test the connector and the Windows agent, also on Windows), search (test vault search), search-check (sample search on a host)
db/migrations/       SQL applied to each profile database (pgvector, vault_chunks)
caddy/               Caddyfile (local profile)
postgres/init/       local profile first start: pwis_work + pwis_personal, one role each
scripts/             setup-micro, db-migrate, backup, oci-launch, health, search-check
docs/DEPLOYMENT.md   accounts, VM creation, host setup, web app, backup and restore
docs/RAILWAY.md      run one bot on Railway Free while Oracle has no capacity
web/                 PWA: static app, Pages middleware (sign-in + Hermes proxy), mock Hermes, tests
mcp/                 Claude connector: remote MCP server + OAuth for one profile, approvals page, web app data API (/webapi), tests
docs/CONNECTOR.md    turning the connector on and adding it to Claude (Duet, claude.ai, Claude Code)
search/              vault search: indexer (vault -> Neon pgvector) + meaning/keyword search, MCP tool for Hermes, tests
docs/SEARCH.md       how vault search works, what is indexed, re-indexing and switching providers
docs/SCHEDULES.md    morning briefing, weekly review, Telegram push, capture and photo capture
api/                 Django REST API (Phase 5, planned)
hermes/              config.yaml (shared) + SOUL.work.md / SOUL.personal.md + cron/ (shipped scheduled jobs per profile); no secrets
connector/           Windows connector: agent (heartbeat, whisper.cpp, allowlisted vault file ops), installer, tests
docs/WINDOWS-CONNECTOR.md  how the PC agent is secured, installed and used
deploy/railway/      single-container image for the Railway bridge host
```

## Quick start

See `docs/DEPLOYMENT.md`. In short: add the keys as GitHub secrets, create the VMs with the `OCI launch` workflow, then run `Deploy host` for each profile. For the web app, see §4 there; to try it locally first: `cd web && npm run dev` (no install needed).

## Rules

- No secrets in Git. Real values go in `.env` on the server only.
- A host never holds the other profile's secrets or vault files.
- Work and personal isolation is enforced in the backend, not the UI.
