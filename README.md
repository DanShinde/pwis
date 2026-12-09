# PWIS — Personal Work Intelligence System

A personal and work AI assistant built on [Hermes Agent](https://hermes-agent.nousresearch.com/docs/), self-hosted with Docker Compose on an Oracle Cloud Always Free ARM VM. It is portable to a local server later.

PWIS is a ground-up rebuild that carries over what the earlier Obsitant project learned (see `DECISIONS.md` → Lessons).

## Status

Phase 3: the core Compose stack (Caddy + PostgreSQL) is written and tested locally. It isn't deployed yet because the Oracle VM is still being provisioned. See `IMPLEMENTATION_LOG.md` and `docs/DEPLOYMENT.md`.

## Architecture (target)

| Service | Role | Exposed |
| --- | --- | --- |
| caddy | HTTPS (Let's Encrypt) + reverse proxy | 80, 443 |
| api | Django REST: JWT auth, profile authorization, audit log, devices, files, transcripts | internal |
| postgres | `pwis_work` and `pwis_personal`, separate roles | internal |
| hermes-work | Hermes Agent, own volume, MyVault checkout excluding `Personal/` | internal |
| hermes-personal | Hermes Agent, own volume, MyVault checkout of `Personal/` only | internal |
| backup | Nightly encrypted dumps to OCI Object Storage | internal |

Clients: one Telegram bot per profile first, then a PWA in this repo. A Windows connector dials out to the API over a WebSocket.

Knowledge source: **MyVault**, the Obsidian vault in Git. Work content lives at the vault root, and personal content lives in `Personal/`.

Models: free NVIDIA Nemotron (build.nvidia.com), with the free Gemini tier as fallback. No paid providers without approval.

## Repo layout (planned)

```
docker-compose.yml   core stack (Caddy, Postgres; more services per phase)
.env.example         server env template; real .env never committed
caddy/               Caddyfile
postgres/init/       first-start script: pwis_work + pwis_personal, one role each
scripts/health.sh    health, isolation and exposure checks
docs/DEPLOYMENT.md   how to bring the stack up
api/                 Django REST API (Phase 5, planned)
hermes/              Hermes configs per profile, no secrets (Phase 4, planned)
connector/           Windows connector (Phase 8, planned)
```

## Quick start

See `docs/DEPLOYMENT.md`. In short: `cp .env.example .env`, fill it in, `docker compose up -d`, `./scripts/health.sh`.

## Rules

- No secrets in Git. Real values go in `.env` on the server only.
- Always Free resources only. Never upgrade the Oracle account.
- Never expose Postgres, Redis, Docker or Hermes ports publicly.
- Work and personal isolation is enforced in the backend, not the UI.
