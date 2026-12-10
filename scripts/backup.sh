#!/usr/bin/env bash
# Encrypted backup of this host's profile to an S3-compatible bucket. Run nightly by cron.
# Default store: OCI Object Storage (Always Free, 20 GB) through its S3 endpoint,
#   https://<namespace>.compat.objectstorage.ap-mumbai-1.oraclecloud.com
# with a Customer Secret Key. Any S3-compatible store works (Backblaze B2, R2, MinIO).
# Contents: pg_dump of $DATABASE_URL + every Docker volume of this Compose project.
# Keeps 14 days. Restore: download, `openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000`,
# then `tar -x`, `pg_restore`.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
: "${PWIS_PROFILE:?}"
if [ -z "${BACKUP_S3_ENDPOINT:-}" ] || [ -z "${BACKUP_S3_ACCESS_KEY_ID:-}" ] || [ -z "${BACKUP_S3_SECRET_ACCESS_KEY:-}" ] || [ -z "${BACKUP_PASSPHRASE:-}" ]; then
  echo "$(date) backup skipped: BACKUP_S3_* keys or BACKUP_PASSPHRASE not set yet"; exit 0
fi
bucket="${BACKUP_BUCKET:-pwis-backups}"
# One bucket can serve both profiles: each writes under its own prefix, and each
# archive is encrypted with that profile's own passphrase.
prefix="${PWIS_PROFILE}/backups"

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
    -e RCLONE_CONFIG_STORE_TYPE=s3 -e RCLONE_CONFIG_STORE_PROVIDER=Other \
    -e RCLONE_CONFIG_STORE_ACCESS_KEY_ID="$BACKUP_S3_ACCESS_KEY_ID" \
    -e RCLONE_CONFIG_STORE_SECRET_ACCESS_KEY="$BACKUP_S3_SECRET_ACCESS_KEY" \
    -e RCLONE_CONFIG_STORE_ENDPOINT="$BACKUP_S3_ENDPOINT" \
    -e RCLONE_CONFIG_STORE_REGION="${BACKUP_S3_REGION:-ap-mumbai-1}" \
    -e RCLONE_CONFIG_STORE_FORCE_PATH_STYLE=true \
    -e RCLONE_CONFIG_STORE_NO_CHECK_BUCKET=true \
    -v "$work:/data:ro" rclone/rclone:1.76.0 "$@"
}
rclone copy "/data/$(basename "$archive")" "store:${bucket}/${prefix}/"
rclone delete --min-age 14d "store:${bucket}/${prefix}/"
echo "backup ok: $(basename "$archive")"
