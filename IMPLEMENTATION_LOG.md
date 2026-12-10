# Implementation log

Newest first. Each phase ends with its evidence, in the master prompt's section-21 format.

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
