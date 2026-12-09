# Deployment

How to bring up the PWIS core stack on the Oracle VM (or any Linux host with Docker).

## Prerequisites (Phase 1)

- Ubuntu 24.04 ARM64, non-root admin user in the `docker` group.
- Docker Engine + Compose plugin installed from Docker's apt repository.
- UFW allows only 22 (from your IP), 80 and 443. The OCI security list allows the same.
- A DNS A record for your PWIS subdomain pointing at the VM's public IP. On Cloudflare, keep it **DNS only (grey cloud)** until the certificate is issued.

## Phase 3: core stack

```sh
git clone https://github.com/DanShinde/pwis.git ~/pwis
cd ~/pwis
cp .env.example .env
chmod 600 .env
# Edit .env: set PWIS_DOMAIN, ACME_EMAIL and replace every change-me with `openssl rand -hex 24`
docker compose up -d
./scripts/health.sh
```

Caddy gets a Let's Encrypt certificate on first start, which needs ports 80 and 443 reachable from the internet. `docker compose logs caddy` shows progress.

The Postgres init script runs **only on the first start** with an empty volume. To change a database password later, use `ALTER ROLE` inside Postgres and update `.env`. Editing `.env` alone changes nothing.

## What runs

| Service | Image | Memory limit | Ports |
| --- | --- | --- | --- |
| caddy | `caddy:2.11.9-alpine` | 64 MB | 80, 443 (tcp + udp) |
| postgres | `postgres:18.7-alpine3.25` | 768 MB | none; internal `db` network only |

Postgres holds two databases, `pwis_work` and `pwis_personal`. Each is owned by its own role, and neither role can connect to the other's database. `scripts/health.sh` checks this.

Logs rotate at 10 MB × 3 files per container.

## Validation (Phase 3 gate)

- `./scripts/health.sh` exits 0.
- `https://<PWIS_DOMAIN>/health` returns `ok` with a valid certificate.
- After `sudo reboot`, both containers come back healthy and the databases still exist.
- From another machine, `nmap -Pn <public-ip>` shows only 22, 80 and 443 open.

## Local test

Set `PWIS_DOMAIN=localhost` in `.env`. Caddy then uses its own internal CA, and the HTTPS check in `health.sh` is skipped. Test with `curl -k https://localhost/health`.

## Phase 4: Hermes (work + personal)

Two Hermes Agent containers (`nousresearch/hermes-agent:v1.0.0`, pinned by digest, amd64 + arm64). Each has its own data directory, env file, Telegram bot and networks. Neither can reach the other or Postgres.

### What you prepare

- An NVIDIA key from [build.nvidia.com](https://build.nvidia.com) (free), and a Groq key from [console.groq.com](https://console.groq.com) (free) for voice notes. OpenRouter and Gemini keys are optional fallbacks.
- Two Telegram bots from @BotFather (for example `pwis_work_bot` and `pwis_personal_bot`), plus your numeric Telegram user id from @userinfobot.
- A fine-grained GitHub token with **Contents: read and write** on `MyVault` only. It stays on the host and never enters a Hermes container.
- A `Personal/` folder in MyVault (a `README.md` inside is enough).

### Steps

```sh
cd ~/pwis
echo "HOST_UID=$(id -u)" >> .env && echo "HOST_GID=$(id -g)" >> .env
./scripts/hermes-init.sh                 # creates data/hermes-*/ and secrets/hermes-*.env
nano secrets/hermes-work.env             # keys, work bot token, your user id, a random API_SERVER_KEY
nano secrets/hermes-personal.env         # same, with the personal bot and a different API_SERVER_KEY
cat > secrets/vault.env <<'V'
VAULT_REPO_URL=https://github.com/DanShinde/MyVault.git
VAULT_PAT=github_pat_...
GIT_AUTHOR_NAME=PWIS
GIT_AUTHOR_EMAIL=pwis@users.noreply.github.com
V
chmod 600 secrets/*.env
./scripts/vault-sync.sh init             # sparse clones: work = all but Personal/, personal = Personal/ only
docker compose up -d
./scripts/health.sh
```

If Gemini is in the fallback chain, install its plugin once per profile:
`docker compose exec hermes-work hermes plugins install google` (and the same for `hermes-personal`). Then check the chain with `docker compose exec hermes-work hermes fallback check`.

Schedule the vault sync on the host (`crontab -e`):

```
*/5 * * * * cd ~/pwis && ./scripts/vault-sync.sh >/dev/null 2>&1
```

The sync commits what the agent changed, pulls with rebase, and pushes. A change outside the profile's scope is refused and logged in `data/vault-sync.log`. On a pull conflict it stops and leaves the local commits for you.

### Notes

- Each container is limited to 1 GB of memory. Idle use measured about 340 MB each.
- The headless browser and image tools are off for Telegram, because the browser needs about 2 GB of RAM.
- Each container's Hermes API server listens on port 8642 inside its private network only. It requires `API_SERVER_KEY`, and the Django API (Phase 5) is its only planned caller. Hermes logs a warning because its terminal tool isn't sandboxed. Here the sandbox is the container itself, which holds only that profile's data.
