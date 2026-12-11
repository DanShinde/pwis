#!/usr/bin/env bash
# PWIS health check for one host (one profile). Run from anywhere: ./scripts/health.sh
# Exit code 0 means every check passed.
set -uo pipefail
cd "$(dirname "$0")/.."
if [ -f .env ]; then set -a; . ./.env; set +a; fi
profile="${PWIS_PROFILE:-}"
other=$([ "$profile" = work ] && echo personal || echo work)

fail=0
ok()  { printf '  OK   %s\n' "$1"; }
bad() { printf '  FAIL %s\n' "$1"; fail=1; }

echo "Profile"
case "$profile" in work|personal) ok "PWIS_PROFILE=$profile" ;; *) bad "PWIS_PROFILE is '$profile'" ;; esac

echo "Containers"
local_db=$(docker compose --profile local ps -q postgres 2>/dev/null)
services=""
[ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" ] && services="cloudflared"
[ -n "${PWIS_DOMAIN:-}" ] && [ -z "$local_db" ] && services="$services caddy"
[ -n "$local_db" ] && services="$services caddy postgres"
[ -z "$services" ] && echo "  skip cloudflared and caddy (no tunnel token or PWIS_DOMAIN yet)"
for svc in $services; do
  state=$(docker compose --profile local --profile tunnel --profile ingress ps --format '{{.Health}}' "$svc" 2>/dev/null)
  if [ "$state" = "healthy" ]; then ok "$svc healthy"; else bad "$svc: ${state:-not running}"; fi
done

hstate=$(docker compose ps --format '{{.State}}' hermes 2>/dev/null)
if [ "$hstate" = "running" ]; then ok "hermes running"; else bad "hermes: ${hstate:-not running}"; fi
if docker compose logs --since 10m hermes 2>/dev/null | grep -q 'No usable credentials found'; then
  bad "hermes reports missing model credentials (check NVIDIA_API_KEY in .env)"
fi

echo "Schedules and vault writes"
if [ "$hstate" = "running" ]; then
  uid="${HERMES_UID:-1000}"
  jobs=$(docker compose exec -T -u "$uid" hermes hermes cron list 2>/dev/null | grep -E '^  pwis-' | sed 's/^ *//' | tr '\n' ' ')
  if [ -n "$jobs" ]; then ok "cron: $jobs"; else bad "cron: no pwis-* jobs (docker compose logs hermes-cron-init)"; fi
  if [ -z "${TELEGRAM_HOME_CHANNEL:-}" ]; then bad "TELEGRAM_HOME_CHANNEL empty: scheduled results have nowhere to go"; fi
  if docker compose exec -T -u "$uid" hermes git -C /opt/data/vault push --dry-run -q >/dev/null 2>&1; then
    ok "hermes can push to the vault"
  else
    bad "hermes can't push to the vault (credentials or identity)"
  fi
else
  echo "  skip (hermes not running)"
fi

echo "Database"
if [ -n "${DATABASE_URL:-}" ]; then
  ext=$(docker run --rm -e DATABASE_URL postgres:18.7-alpine3.25 \
        sh -c 'psql "$DATABASE_URL" -tAc "select extversion from pg_extension where extname = '"'"'vector'"'"'"' 2>/dev/null)
  if [ -n "$ext" ]; then ok "DATABASE_URL reachable, pgvector $ext"; else bad "DATABASE_URL unreachable or pgvector missing (run scripts/db-migrate.sh)"; fi
else
  echo "  skip (DATABASE_URL not set yet)"
fi

echo "Vault search"
if [ -n "${DATABASE_URL:-}" ]; then
  sstate=$(docker compose --profile search ps --format '{{.State}} {{.Health}}' search 2>/dev/null)
  case "$sstate" in
    "running healthy"|"running starting")
      info=$(docker compose --profile search exec -T search node -e '
        fetch("http://127.0.0.1:8660/healthz").then((r) => r.json()).then((j) => {
          const i = j.index || {};
          const last = i.lastError ? "last pass FAILED: " + i.lastError
            : i.lastRun ? `last pass ${i.lastRun.embedded} embedded, ${i.lastRun.unchanged} unchanged in ${i.lastRun.seconds}s`
            : i.running ? "first index pass running" : "no pass yet";
          console.log(`${j.notes ?? "?"} notes, ${j.chunks ?? "?"} passages (${j.provider} ${j.model}); ${last}`);
        }).catch((e) => console.log("healthz unreachable: " + e.message));' 2>/dev/null)
      case "$info" in *FAILED*|*unreachable*) bad "search: $info" ;; *) ok "search ${sstate#running }: $info" ;; esac ;;
    *) bad "search: ${sstate:-not running} (docker compose logs search)" ;;
  esac
else
  echo "  skip (DATABASE_URL not set yet)"
fi

echo "Isolation"
if [ -n "$local_db" ]; then
  echo "  skip .env check (local profile holds both databases by design)"
elif [ -n "$profile" ] && grep -v '^[[:space:]]*#' .env 2>/dev/null | grep -qiE "pwis[-_]$other"; then
  bad ".env mentions pwis-$other / pwis_$other: this host must hold only $profile secrets"
else
  ok ".env holds no $other-profile names"
fi
if [ -z "${BACKUP_S3_ACCESS_KEY_ID:-}" ]; then echo "  skip backups (object storage not set up yet)"
elif [ -n "${BACKUP_PASSPHRASE:-}" ]; then ok "backups configured (prefix $profile/, own passphrase)"; else bad "BACKUP_PASSPHRASE missing"; fi
if [ -n "${VAULT_DIR:-}" ] && [ -d "$VAULT_DIR/.git" ]; then
  if [ "$profile" = work ] && [ -e "$VAULT_DIR/Personal" ]; then
    bad "work vault checkout contains Personal/"
  elif [ "$profile" = personal ] && [ -n "$(ls -A "$VAULT_DIR" | grep -vxE '\.git|Personal')" ]; then
    bad "personal vault checkout contains files outside Personal/"
  else
    ok "vault checkout holds only the $profile side"
  fi
else
  echo "  skip (no vault checkout yet)"
fi

echo "Exposure"
published=$(docker ps --format '{{.Names}} {{.Ports}}' | grep -E '0\.0\.0\.0:|\[::\]:' | grep -v -- '-caddy-' || true)
if [ -z "$published" ]; then ok "no container publishes a port (caddy excepted)"; else bad "published ports: $published"; fi

echo "Host"
disk=$(df -P / | awk 'NR==2 {gsub("%","",$5); print $5}')
if [ "$disk" -lt 85 ]; then ok "disk ${disk}% used"; else bad "disk ${disk}% used"; fi
mem=$(free -m | awk '/Mem:/ {print $7}')
swap=$(free -m | awk '/Swap:/ {print $2}')
if [ "$mem" -gt 150 ]; then ok "${mem} MB memory available"; else bad "only ${mem} MB memory available"; fi
if [ "${swap:-0}" -ge 1024 ]; then ok "${swap} MB swap"; else bad "swap is ${swap:-0} MB (setup-micro.sh adds 2 GB)"; fi

exit $fail
