# Deployment

PWIS runs one profile per host. While Oracle has no A1 capacity in Mumbai, each profile gets its own Oracle **E2.1.Micro** VM (Always Free, 1 GB RAM), and the stateful parts live in managed free tiers:

| Piece | Where | Per profile |
| --- | --- | --- |
| Hermes (+ optional Caddy) | Oracle E2.1.Micro, Mumbai | VM `pwis-work` / `pwis-personal` |
| Postgres + pgvector | Neon, region `aws-ap-southeast-1` (Singapore) | project `pwis-work` / `pwis-personal` |
| Embeddings | Cloudflare Workers AI `@cf/baai/bge-base-en-v1.5` (768 dims) | shared account, no stored data |
| Backups | OCI Object Storage (Always Free 20 GB, S3-compatible, no card) | bucket `pwis-backups`, prefix `work/` or `personal/`, own passphrase |
| Ingress (web app, optional) | Caddy on the VM, Let's Encrypt over 443 | one hostname per host, e.g. `work-api.<domain>` |

No host ever holds the other profile's database URL, bucket token, bot token or vault files. `scripts/health.sh` checks this.

## 1. Accounts (once, in a browser)

1. **Neon** (neon.com, free plan, no card): create projects `pwis-work` and `pwis-personal` in AWS Asia Pacific (Singapore). In each, rename the default database to `pwis` (or create it) and copy the **pooled** connection string.
2. **Backups on OCI Object Storage** (no new account, no card): Console → Storage → Buckets → create `pwis-backups` (Standard, private). Profile → *Customer secret keys* → generate; copy the access key and secret. The endpoint is `https://<namespace>.compat.objectstorage.ap-mumbai-1.oraclecloud.com` (namespace is on the Tenancy details page). Cloudflare R2 and Tunnel need a card, so they are not used; any S3-compatible store (Backblaze B2, R2) works with the same variables if that changes.
3. **Web app hostname** (only when the web app goes live): on Cloudflare DNS (free, no card) add an A record `work-api` → the VM's IP, **DNS only** (grey cloud), so Caddy can get a Let's Encrypt certificate.
4. **OCI API key** for the launch workflow: Console → Profile → API keys → *Add API key* → generate and download the private key. Copy the user OCID, tenancy OCID and fingerprint from the config preview.
5. **Telegram:** create two bots with @BotFather (`pwis_work`, `pwis_personal` or similar) and note each token. Get your numeric user id from @userinfobot.
6. **Model keys:** NVIDIA (build.nvidia.com → API key), plus optional OpenRouter, Gemini (AI Studio) and Groq keys. Each host's `.env` holds them.
7. **SSH key** for the VMs: `ssh-keygen -t ed25519 -f ~/.ssh/pwis` on your PC. The public half goes to GitHub, the private half stays on the PC.

## 2. Create the VMs (GitHub Actions, no Console form)

Repo → Settings → Secrets and variables → Actions → add secrets:

| Secret | Value |
| --- | --- |
| `OCI_CLI_USER` | user OCID |
| `OCI_CLI_TENANCY` | tenancy OCID (also used as the compartment) |
| `OCI_CLI_FINGERPRINT` | API key fingerprint |
| `OCI_CLI_KEY_CONTENT` | full contents of the downloaded private key `.pem` |
| `OCI_CLI_REGION` | `ap-mumbai-1` |
| `PWIS_SSH_PUBLIC_KEY` | contents of `~/.ssh/pwis.pub` |

Then Actions → **OCI launch** → *Run workflow* with `micro-work`, and again with `micro-personal`. Each VM lands in the existing `pwis-public-subnet` with a public IP and Ubuntu 24.04. The run summary says *Created*, *already exists* or *out of capacity*.

The same workflow runs every 15 minutes with target `a1` until `pwis-server` exists, and opens an issue when it succeeds (you get the GitHub email). Optional repo variables: `A1_OCPUS` / `A1_MEMORY_GB` (default 1 / 6), and `OCI_RETRY_ENABLED=false` to stop retrying. GitHub pauses scheduled workflows in a public repo after 60 days without commits; re-enable it from the Actions tab if that happens.

The workflow logs are public, so the script prints no OCIDs or IPs.

## 3. Keys in GitHub, then deploy (recommended)

**Minimum for a first deploy of one bot:** the OCI secrets (step 2), `NVIDIA_API_KEY`, `TELEGRAM_ALLOWED_USERS`, `PWIS_SSH_PRIVATE_KEY`, `VAULT_TOKEN`, and in the profile's environment `PWIS_HOST` and `TELEGRAM_BOT_TOKEN`. Neon, backups and the web hostname can follow: without them, migrations and backups are skipped and Caddy doesn't start (the deploy sets `COMPOSE_PROFILES=ingress` only when `PWIS_DOMAIN` is set).

All keys live in GitHub secrets; the **Deploy host** workflow writes each VM's `.env` from them, so no key is typed on a VM. Check model keys first with Actions → **Check keys** → *Run workflow* (one tiny request per key; prints pass/fail only).

Repository secrets (Settings → Secrets and variables → Actions), shared by both hosts:

| Secret | Value |
| --- | --- |
| `NVIDIA_API_KEY` | build.nvidia.com key (required) |
| `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY` | optional fallbacks and voice transcription |
| `TELEGRAM_ALLOWED_USERS` | your numeric Telegram user id |
| `PWIS_SSH_PRIVATE_KEY` | contents of `~/.ssh/pwis` (pair of `PWIS_SSH_PUBLIC_KEY`) |
| `VAULT_TOKEN` | fine-grained PAT, contents read/write on MyVault only |
| `BACKUP_S3_ENDPOINT`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` | OCI Object Storage S3 endpoint and customer secret key |

Then Settings → Environments → create `work` and `personal`, each with:

| Environment secret | Value |
| --- | --- |
| `PWIS_HOST` | that VM's public IP |
| `DATABASE_URL` | that profile's Neon pooled connection string |
| `TELEGRAM_BOT_TOKEN` | that profile's bot |
| `PWIS_DOMAIN` | optional: that host's web hostname, e.g. `work-api.<domain>` |
| `BACKUP_PASSPHRASE` | `openssl rand -hex 32`; keep a copy offline |
| `HERMES_API_KEY` | optional: turns on Hermes' API for the web app (§4) |

Actions → **Deploy host** → *Run workflow* → `work`, then `personal`. It clones or updates the repo on the VM, writes `.env`, runs `setup-micro.sh`, starts the stack, applies migrations and posts `health.sh` output in the run summary. Run it again after any change to main or to a secret.

## 3b. Manual alternative: set up a VM by hand

```sh
ssh -i ~/.ssh/pwis ubuntu@<public-ip>
git clone https://github.com/DanShinde/pwis.git ~/pwis && cd ~/pwis
cp .env.example .env && nano .env      # PWIS_PROFILE, keys, DATABASE_URL, BACKUP_S3_*, BACKUP_PASSPHRASE
VAULT_TOKEN=<MyVault fine-grained PAT> ./scripts/setup-micro.sh
exit                                    # log in again once so the docker group applies
ssh -i ~/.ssh/pwis ubuntu@<public-ip>
cd ~/pwis
docker compose up -d
./scripts/db-migrate.sh
./scripts/health.sh
```

`docker compose up -d` starts `hermes-init` (copies `hermes/config.yaml` and `hermes/SOUL.<profile>.md` into the data volume), `hermes` (gateway with Telegram long-polling) and `cloudflared`. Send your bot a message to check it answers. On first start Hermes installs its `google` plugin from GitHub for the Gemini fallback; if that fails, run `docker compose exec hermes hermes plugins install google`.

`setup-micro.sh` sets the time zone, adds 2 GB swap, installs Docker from Docker's apt repository, makes a sparse MyVault checkout (work: everything except `Personal/`; personal: `Personal/` only) and schedules the nightly backup. It is safe to run again.

Oracle's Ubuntu images only allow SSH inbound. When `PWIS_DOMAIN` is set, `setup-micro.sh` opens 443 in the host firewall for Caddy (the OCI security list already allows 443). Port 80 stays closed: Caddy proves the domain over 443 (TLS-ALPN).

## 4. Web app (PWA)

The web app in `web/` is deployed once per profile to Cloudflare Pages (free, no card). Each copy has its own sign-in and reaches only its own Hermes, through that host's Caddy address. Do these steps once per profile, using `work` / `personal` in every name. Never reuse a password, key or secret across the two.

1. **Turn on Hermes' API.** Run `openssl rand -hex 32` (Hermes needs 16+ characters) and add the result as `HERMES_API_KEY` in the profile's GitHub Environment. Check that `PWIS_DOMAIN` is set there too (e.g. `work-api.<domain>`, see §1 step 3), then run **Deploy host** again. Caddy then serves `https://work-api.<domain>`, and Hermes checks its key on every call. (Hermes writes its own key into `/opt/data/.env` when it first starts without one, and that file would win; `hermes-init` removes that line whenever `HERMES_API_KEY` is set, so the GitHub key is the one checked.)
2. **Make the sign-in secrets.** Open `https://pwis-work.pages.dev/setup` (or run `cd web && npm run dev` and open `http://localhost:8787/setup` before the first deploy). Pick the profile, type a password, and add the code to your authenticator app (Google Authenticator, Microsoft Authenticator or similar). The page works everything out in your browser and shows three values.
3. **GitHub secrets.**

   | Where | Secret | Value |
   | --- | --- | --- |
   | Repository | `CLOUDFLARE_API_TOKEN` | Cloudflare → My Profile → API Tokens → *Create* → custom token with *Account → Cloudflare Pages → Edit* |
   | Repository | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare dashboard → *Account home* → account id |
   | Environment | `WEB_PASSWORD_HASH`, `WEB_TOTP_SECRET`, `WEB_SESSION_SECRET` | from step 2 |
   | Environment | `HERMES_API_KEY`, `PWIS_DOMAIN` | from step 1 (already there) |
   | Environment | `OTHER_PROFILE_URL` | optional: the other profile's site, for the Work / Personal switch |

   `GROQ_API_KEY` (already a repository secret) turns on voice notes.
4. **Deploy.** Actions → **Web app** → *Run workflow*. It also runs on every push to `main` that touches `web/`. It creates the Pages projects `pwis-work` and `pwis-personal` if they are missing, sets each project's settings from its own environment, and deploys. The sites are `https://pwis-work.pages.dev` and `https://pwis-personal.pages.dev`. You can add your own hostname under the Pages project → *Custom domains*.
5. **Install.** Open the site on your phone, sign in with the password and the current code, then *Add to Home screen* (Android Chrome: menu → *Install app*). The two profiles are separate apps; install both if you want both.

The app fails closed: if any of the three `WEB_*` secrets is missing, it serves nothing but the sign-in and setup pages. Five wrong tries lock sign-in for 15 minutes. Changing `WEB_SESSION_SECRET` signs out every device. Changing the password or authenticator means running step 2 again.

## 4b. Claude connector (optional)

To let Claude Duet, claude.ai or Claude Code use this profile's vault, add `MCP_PASSWORD_HASH`, `MCP_TOTP_SECRET` and `MCP_TOKEN_SECRET` to the profile's GitHub Environment and run **Deploy host** again. It needs `PWIS_DOMAIN`. Then add `https://<PWIS_DOMAIN>/mcp` as a custom connector in Claude. Full steps: `docs/CONNECTOR.md`.

## 5. Backups and restore

`scripts/backup.sh` runs at 02:30 IST: `pg_dump` of the profile's Neon database plus every Docker volume of the profile's Compose project, encrypted with `BACKUP_PASSPHRASE` (AES-256, PBKDF2), uploaded to `backups/` in the profile's bucket, 14 days kept. Keep the passphrase somewhere offline.

Restore on a fresh VM: run steps 3 up to `docker compose up -d`, download the latest archive from `pwis-backups/<profile>/backups/`, then:

```sh
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_PASSPHRASE -in pwis-*.tar.enc | tar -x
docker run --rm -i -e DATABASE_URL postgres:18.7-alpine3.25 sh -c 'pg_restore --clean --if-exists --no-owner -d "$DATABASE_URL"' < db.dump
```

Volume archives in `volumes/` are restored with `tar -xzf` into the matching Docker volume.

## Risks to know

- **1 GB RAM** is Hermes' minimum. Browser tools stay off on Micro hosts; swap absorbs spikes.
- **Idle reclaim:** Oracle may reclaim Always Free VMs whose CPU and network both stay under 20% (95th percentile) for 7 days. The nightly backup plus steps 2–3 rebuild a host in minutes.
- **Neon** suspends compute after 5 idle minutes; the first query after that waits about a second. Data is in Singapore.

## Local profile (local server or A1)

`docker compose --profile local up -d` adds Postgres (with pgvector, both `pwis_work` and `pwis_personal`, one role each) and Caddy with Let's Encrypt. Set the commented local variables in `.env` first. The Postgres init script runs only on the first start with an empty volume.

| Service | Image | Memory limit | Ports |
| --- | --- | --- | --- |
| hermes | `nousresearch/hermes-agent:v1.0.0` | 800 MB + swap (idles at ~330 MB) | none |
| cloudflared | `cloudflare/cloudflared:2026.12.0` | 64 MB | none |
| postgres (local) | `pgvector/pgvector:1.0.0-pg18` | 768 MB | none; internal `db` network |
| caddy (local) | `caddy:2.11.9-alpine` | 64 MB | 80, 443 |
