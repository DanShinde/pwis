# Implementation log

Newest first. Each phase ends with its evidence, in the master prompt's section-21 format.

## 2026-12-09 — Phase 4: Hermes work + personal (written, locally validated)

PHASE: 4 Hermes deployment
STATUS: In Progress (local validation done; real keys, Telegram and ARM64 runtime wait on the VM)

ACTIONS PERFORMED
- Read Hermes v1.0.0's own config example, `.env.example` and compose file from inside the image, so no keys were guessed.
- `hermes-work` and `hermes-personal` use `nousresearch/hermes-agent:v1.0.0`, pinned by digest. Docker Hub lists linux/arm64 for it. Each has its own data dir, env file and egress network, and joins `net_work` or `net_personal` for the future API. Memory limit 1 GB each.
- `hermes/config.yaml`: Nemotron 3.5 Super VL on NVIDIA as primary; fallbacks Nemotron 3 Ultra free (OpenRouter), then Gemini; Groq `whisper-large-v3-turbo` for STT; Telegram without browser/image tools; terminal cwd = the profile's vault checkout.
- `hermes/{work,personal}/SOUL.md`: scope rules, vault conventions, no ratings in answers.
- `scripts/vault-sync.sh`: host-side sparse clones of MyVault (work = all but `Personal/`, personal = `Personal/` only). The token is passed per call, never stored in `.git/config` or the containers. Scoped commit, pull --rebase, push.
- `scripts/health.sh`: adds the Hermes containers and cross-container isolation checks.

VALIDATION (cloud dev container, amd64, dummy model keys, local bare repo as MyVault)
- Both containers healthy; `/health` → `{"status": "ok", "version": "1.0.0"}`. `/v1/models` gives 401 without the key and 200 with it.
- Config loaded as written (`model.provider: nvidia`, default Nemotron 3.5 Super VL).
- The work checkout had `02-Projects/` and `Home.md` but no `Personal/`; the personal checkout had only `Personal/`.
- Sync pushed an in-scope edit from each side. A work-side `Personal/leak.md` and a personal-side `Work-leak.md` were refused and logged, and sync exited 1.
- `hermes-work` could not reach `hermes-personal`, and neither could reach Postgres.
- Full `scripts/health.sh` exited 0 (15 OK). Idle memory: hermes about 340–380 MB each, Postgres 45 MB, Caddy 16 MB.
- Not yet tested: real Nemotron/Groq calls, Telegram bots, the Gemini plugin install (blocked by this sandbox's TLS proxy), and ARM64 runtime.

COST: none.
NEXT: deploy on the VM with real keys and bots; then Phase 5 (Django API).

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
