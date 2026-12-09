# PWIS — Personal Work Intelligence System

A personal and work AI assistant built on [Hermes Agent](https://hermes-agent.nousresearch.com/docs/), self-hosted with Docker Compose on an Oracle Cloud Always Free ARM VM. It is portable to a local server later.

PWIS is a ground-up rebuild that carries over what the earlier Obsitant project learned (see `DECISIONS.md` → Lessons).

## Status

Phase 2: the repository and plan. Nothing is deployed yet. See `IMPLEMENTATION_LOG.md`.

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
compose/        docker-compose.yml, per-environment overrides
caddy/          Caddyfile
api/            Django REST API
hermes/         Hermes configs per profile (no secrets)
connector/      Windows connector
scripts/        install, health, backup, restore
docs/           ARCHITECTURE, DEPLOYMENT, SECURITY, BACKUP_RESTORE, OPERATIONS, MIGRATION
```

## Rules

- No secrets in Git. Real values go in `.env` on the server only.
- Always Free resources only. Never upgrade the Oracle account.
- Never expose Postgres, Redis, Docker or Hermes ports publicly.
- Work and personal isolation is enforced in the backend, not the UI.
