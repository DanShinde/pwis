# Deployment

PWIS runs one profile per host. While Oracle has no A1 capacity in Mumbai, each profile gets its own Oracle **E2.1.Micro** VM (Always Free, 1 GB RAM), and the stateful parts live in managed free tiers:

| Piece | Where | Per profile |
| --- | --- | --- |
| Hermes + cloudflared | Oracle E2.1.Micro, Mumbai | VM `pwis-work` / `pwis-personal` |
| Postgres + pgvector | Neon, region `aws-ap-southeast-1` (Singapore) | project `pwis-work` / `pwis-personal` |
| Embeddings | Cloudflare Workers AI `@cf/baai/bge-base-en-v1.5` (768 dims) | shared account, no stored data |
| Files and backups | Cloudflare R2 | bucket `pwis-work` / `pwis-personal`, token scoped to that bucket |
| Ingress | Cloudflare Tunnel | one tunnel per host; no inbound ports |

No host ever holds the other profile's database URL, bucket token, bot token or vault files. `scripts/health.sh` checks this.

## 1. Accounts (once, in a browser)

1. **Neon** (neon.com, free plan, no card): create projects `pwis-work` and `pwis-personal` in AWS Asia Pacific (Singapore). In each, rename the default database to `pwis` (or create it) and copy the **pooled** connection string.
2. **Cloudflare** (free): R2 → create buckets `pwis-work` and `pwis-personal`, then one R2 API token per bucket with *Object Read & Write* on that bucket only. Zero Trust → Networks → Tunnels → create tunnels `pwis-work` and `pwis-personal` (Docker connector) and copy each token. Public hostnames are added in §4, for the web app.
3. **OCI API key** for the launch workflow: Console → Profile → API keys → *Add API key* → generate and download the private key. Copy the user OCID, tenancy OCID and fingerprint from the config preview.
4. **Telegram:** create two bots with @BotFather (`pwis_work`, `pwis_personal` or similar) and note each token. Get your numeric user id from @userinfobot.
5. **Model keys:** NVIDIA (build.nvidia.com → API key), plus optional OpenRouter, Gemini (AI Studio) and Groq keys. Each host's `.env` holds them.
6. **SSH key** for the VMs: `ssh-keygen -t ed25519 -f ~/.ssh/pwis` on your PC. The public half goes to GitHub, the private half stays on the PC.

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

**Minimum for a first deploy of one bot:** the OCI secrets (step 2), `NVIDIA_API_KEY`, `TELEGRAM_ALLOWED_USERS`, `PWIS_SSH_PRIVATE_KEY`, `VAULT_TOKEN`, and in the profile's environment `PWIS_HOST` and `TELEGRAM_BOT_TOKEN`. Neon, R2 and the tunnel can follow: without them, migrations and backups are skipped and `cloudflared` doesn't start (it runs only with `COMPOSE_PROFILES=tunnel`, which the deploy sets when a tunnel token exists).

All keys live in GitHub secrets; the **Deploy host** workflow writes each VM's `.env` from them, so no key is typed on a VM. Check model keys first with Actions → **Check keys** → *Run workflow* (one tiny request per key; prints pass/fail only).

Repository secrets (Settings → Secrets and variables → Actions), shared by both hosts:

| Secret | Value |
| --- | --- |
| `NVIDIA_API_KEY` | build.nvidia.com key (required) |
| `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY` | optional fallbacks and voice transcription |
| `TELEGRAM_ALLOWED_USERS` | your numeric Telegram user id |
| `PWIS_SSH_PRIVATE_KEY` | contents of `~/.ssh/pwis` (pair of `PWIS_SSH_PUBLIC_KEY`) |
| `VAULT_TOKEN` | fine-grained PAT, contents read/write on MyVault only |
| `R2_ACCOUNT_ID` | Cloudflare account id |

Then Settings → Environments → create `work` and `personal`, each with:

| Environment secret | Value |
| --- | --- |
| `PWIS_HOST` | that VM's public IP |
| `DATABASE_URL` | that profile's Neon pooled connection string |
| `TELEGRAM_BOT_TOKEN` | that profile's bot |
| `CLOUDFLARE_TUNNEL_TOKEN` | that profile's tunnel |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | token scoped to that profile's bucket |
| `BACKUP_PASSPHRASE` | `openssl rand -hex 32`; keep a copy offline |
| `HERMES_API_KEY` | optional: turns on Hermes' API for the web app (§4) |

Actions → **Deploy host** → *Run workflow* → `work`, then `personal`. It clones or updates the repo on the VM, writes `.env`, runs `setup-micro.sh`, starts the stack, applies migrations and posts `health.sh` output in the run summary. Run it again after any change to main or to a secret.

## 3b. Manual alternative: set up a VM by hand

```sh
ssh -i ~/.ssh/pwis ubuntu@<public-ip>
git clone https://github.com/DanShinde/pwis.git ~/pwis && cd ~/pwis
cp .env.example .env && nano .env      # PWIS_PROFILE, DATABASE_URL, tunnel token, R2, BACKUP_PASSPHRASE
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

Oracle's Ubuntu images only allow SSH inbound. With the tunnel, nothing else needs opening; you can remove the 443 rule from the security list.

## 4. Web app (PWA)

The web app in `web/` is deployed once per profile to Cloudflare Pages (free). Each copy reaches only its own Hermes, through that host's tunnel. Work through these steps once per profile, using `work` / `personal` in every name. Never reuse a key or token across the two.

1. **Hermes API key.** Run `openssl rand -hex 32` (Hermes needs at least 16 characters). Add it as `HERMES_API_KEY` in the profile's GitHub Environment, then run **Deploy host** again. Hermes then serves its API on `hermes:8642` inside the VM, on no public port.
2. **Tunnel hostname.** Zero Trust → Networks → Tunnels → `pwis-work` → *Public hostname* → `hermes-work.<domain>` → service `http://hermes:8642`.
3. **Lock that hostname to the web app.** Zero Trust → Access → *Service auth* → create service token `pwis-web-work` and copy its client id and secret. Then go to Access → Applications → *Self-hosted* `hermes-work.<domain>` and add one policy: action *Service Auth*, include that token.
4. **Sign-in for the site.** Access → Applications → *Self-hosted* `PWIS Work`, with hostnames `work.pwis.<domain>` and `pwis-work.pages.dev`. Add a policy that allows your email, with login by one-time PIN (email code). Copy the application's **AUD tag**. Your team domain is under Zero Trust → Settings → Custom pages (`https://<team>.cloudflareaccess.com`).
5. **GitHub secrets.**

   | Where | Secret | Value |
   | --- | --- | --- |
   | Repository | `CLOUDFLARE_API_TOKEN` | API token with *Account → Cloudflare Pages → Edit* |
   | Repository | `ACCESS_TEAM_DOMAIN` | `https://<team>.cloudflareaccess.com` |
   | Repository | `WEB_ALLOWED_EMAILS` | your email (comma-separated for more) |
   | Environment | `HERMES_URL` | `https://hermes-work.<domain>` |
   | Environment | `HERMES_ACCESS_CLIENT_ID`, `HERMES_ACCESS_CLIENT_SECRET` | the step 3 token |
   | Environment | `ACCESS_AUD` | the step 4 AUD tag |
   | Environment | `OTHER_PROFILE_URL` | the other profile's site, e.g. `https://personal.pwis.<domain>` |

   `R2_ACCOUNT_ID` (already set) is used as the Cloudflare account id. `GROQ_API_KEY` turns on voice notes.
6. **Deploy.** Actions → **Web app** → *Run workflow*. It also runs on every push to `main` that touches `web/`. It creates the Pages projects `pwis-work` and `pwis-personal` if they are missing, sets each one's settings from its own environment, and deploys. Then, in each Pages project → *Custom domains*, add `work.pwis.<domain>` (or `personal…`).
7. **Install.** Open the site on your phone, sign in with the emailed code, then *Add to Home screen* (Android Chrome: menu → *Install app*). Install both if you want both; they are separate apps.

The app fails closed. If any of `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` or `WEB_ALLOWED_EMAILS` is missing, it serves nothing. The status page shows whether Hermes answers.

## 5. Backups and restore

`scripts/backup-r2.sh` runs at 02:30 IST: `pg_dump` of the profile's Neon database plus every Docker volume of the profile's Compose project, encrypted with `BACKUP_PASSPHRASE` (AES-256, PBKDF2), uploaded to `backups/` in the profile's bucket, 14 days kept. Keep the passphrase somewhere offline.

Restore on a fresh VM: run steps 3 up to `docker compose up -d`, download the latest archive from R2, then:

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
