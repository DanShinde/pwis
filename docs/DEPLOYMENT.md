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
