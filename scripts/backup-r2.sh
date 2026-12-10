#!/usr/bin/env bash
# Encrypted backup of this host's profile to its own R2 bucket. Run nightly by cron.
# Contents: pg_dump of $DATABASE_URL + every Docker volume of this Compose project.
# Keeps 14 days. Restore: download, `openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000`,
# then `tar -x`, `pg_restore`.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
: "${PWIS_PROFILE:?}"
if [ -z "${R2_ACCOUNT_ID:-}" ] || [ -z "${R2_ACCESS_KEY_ID:-}" ] || [ -z "${R2_SECRET_ACCESS_KEY:-}" ] || [ -z "${BACKUP_PASSPHRASE:-}" ]; then
  echo "$(date) backup skipped: R2 keys or BACKUP_PASSPHRASE not set yet"; exit 0
fi
: "${R2_BUCKET:?}"

stamp=$(date +%Y%m%d-%H%M)
work=$(mktemp -d)
trap 'rm -r -- "$work"' EXIT
mkdir "$work/volumes"

if [ -n "${DATABASE_URL:-}" ]; then
  echo "dump database"
  docker run --rm -e DATABASE_URL postgres:18.7-alpine3.25 \
    sh -c 'pg_dump "$DATABASE_URL" --format=custom --no-owner' > "$work/db.dump"
else
  echo "no DATABASE_URL yet; volumes only"
  : > "$work/db.dump"
fi

echo "archive volumes"
project="pwis-${PWIS_PROFILE}"
for vol in $(docker volume ls -q --filter "label=com.docker.compose.project=${project}"); do
  docker run --rm -v "${vol}:/v:ro" -v "$work/volumes:/out" alpine:3.23.8 \
    tar -C /v -czf "/out/${vol}.tgz" .
done

echo "encrypt"
archive="$work/pwis-${PWIS_PROFILE}-${stamp}.tar.enc"
tar -C "$work" -cf - db.dump volumes \
  | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:BACKUP_PASSPHRASE -out "$archive"

echo "upload"
rclone() {
  docker run --rm \
    -e RCLONE_CONFIG_R2_TYPE=s3 -e RCLONE_CONFIG_R2_PROVIDER=Cloudflare \
    -e RCLONE_CONFIG_R2_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" \
    -e RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" \
    -e RCLONE_CONFIG_R2_ENDPOINT="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com" \
    -e RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true \
    -v "$work:/data:ro" rclone/rclone:1.76.0 "$@"
}
rclone copy "/data/$(basename "$archive")" "r2:${R2_BUCKET}/backups/"
rclone delete --min-age 14d "r2:${R2_BUCKET}/backups/"
echo "backup ok: $(basename "$archive")"
