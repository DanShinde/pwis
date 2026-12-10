#!/usr/bin/env bash
# Apply db/migrations/*.sql to this host's profile database ($DATABASE_URL).
# Uses the postgres client image, so nothing needs installing on the host.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
if [ -z "${DATABASE_URL:-}" ]; then echo "DATABASE_URL not set yet; skipping migrations"; exit 0; fi

for f in db/migrations/*.sql; do
  echo "applying $f"
  docker run --rm -i -e DATABASE_URL postgres:18.7-alpine3.25 \
    sh -c 'psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q' < "$f"
done
echo "done"
