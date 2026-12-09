#!/usr/bin/env bash
# PWIS health check. Run on the server from anywhere: ./scripts/health.sh
# Exit code 0 means every check passed.
set -uo pipefail
cd "$(dirname "$0")/.."
if [ -f .env ]; then set -a; . ./.env; set +a; fi

fail=0
ok()  { printf '  OK   %s\n' "$1"; }
bad() { printf '  FAIL %s\n' "$1"; fail=1; }

echo "Containers"
for svc in caddy postgres hermes-work hermes-personal; do
  state=$(docker compose ps --format '{{.Health}}' "$svc" 2>/dev/null)
  if [ "$state" = "healthy" ]; then ok "$svc healthy"; else bad "$svc: ${state:-not running}"; fi
done

echo "Databases"
for db in pwis_work pwis_personal; do
  if docker compose exec -T postgres pg_isready -U "${POSTGRES_SUPERUSER:-pwis_admin}" -d "$db" >/dev/null 2>&1; then
    ok "$db accepting connections"
  else
    bad "$db not reachable"
  fi
done

echo "Isolation"
check_denied() { # role password target_db
  if docker compose exec -T -e PGPASSWORD="$2" postgres \
       psql -h 127.0.0.1 -U "$1" -d "$3" -c 'select 1' >/dev/null 2>&1; then
    bad "$1 can connect to $3"
  else
    ok "$1 cannot connect to $3"
  fi
}
check_allowed() { # role password own_db
  if docker compose exec -T -e PGPASSWORD="$2" postgres \
       psql -h 127.0.0.1 -U "$1" -d "$3" -c 'select 1' >/dev/null 2>&1; then
    ok "$1 can connect to $3"
  else
    bad "$1 cannot connect to its own database $3"
  fi
}
check_allowed pwis_work     "${PWIS_WORK_DB_PASSWORD:-}"     pwis_work
check_allowed pwis_personal "${PWIS_PERSONAL_DB_PASSWORD:-}" pwis_personal
check_denied  pwis_work     "${PWIS_WORK_DB_PASSWORD:-}"     pwis_personal
check_denied  pwis_personal "${PWIS_PERSONAL_DB_PASSWORD:-}" pwis_work

echo "Hermes isolation"
if docker compose exec -T hermes-work sh -c 'curl -s -m 5 http://hermes-personal:8642/health' >/dev/null 2>&1; then
  bad "hermes-work can reach hermes-personal"
else
  ok "hermes-work cannot reach hermes-personal"
fi
if [ -n "$(docker compose exec -T hermes-work sh -c 'find /opt/data/workspace/vault/Personal -type f 2>/dev/null | head -1')" ]; then
  bad "files under Personal/ exist in the work vault checkout"
else
  ok "work vault checkout has no Personal/ files"
fi

echo "Exposure"
pg_container=$(docker compose ps -q postgres 2>/dev/null)
if [ -n "$pg_container" ] && [ -n "$(docker port "$pg_container" 2>/dev/null)" ]; then
  bad "Postgres port is published"
else
  ok "Postgres has no published port"
fi

echo "HTTPS"
if [ -n "${PWIS_DOMAIN:-}" ] && [ "$PWIS_DOMAIN" != "localhost" ]; then
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "https://${PWIS_DOMAIN}/health")
  if [ "$code" = "200" ]; then ok "https://${PWIS_DOMAIN}/health returned 200 with a valid certificate"; else bad "https://${PWIS_DOMAIN}/health returned ${code}"; fi
else
  echo "  skip (PWIS_DOMAIN is not a public name)"
fi

echo "Host"
disk=$(df -P / | awk 'NR==2 {gsub("%","",$5); print $5}')
if [ "$disk" -lt 85 ]; then ok "disk ${disk}% used"; else bad "disk ${disk}% used"; fi
mem=$(free -m | awk '/Mem:/ {print $7}')
if [ "$mem" -gt 300 ]; then ok "${mem} MB memory available"; else bad "only ${mem} MB memory available"; fi

exit $fail
