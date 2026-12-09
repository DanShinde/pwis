# Implementation log

Newest first. Each phase ends with its evidence, in the master prompt's section-21 format.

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
