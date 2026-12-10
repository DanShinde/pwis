#!/usr/bin/env bash
# Launch a PWIS VM on Oracle Cloud Always Free, idempotently.
#   scripts/oci-launch.sh a1              A1.Flex "pwis-server" (A1_OCPUS / A1_MEMORY_GB, default 1 / 6)
#   scripts/oci-launch.sh micro-work      E2.1.Micro "pwis-work"
#   scripts/oci-launch.sh micro-personal  E2.1.Micro "pwis-personal"
# Auth comes from OCI_CLI_USER / OCI_CLI_TENANCY / OCI_CLI_FINGERPRINT / OCI_CLI_KEY_CONTENT /
# OCI_CLI_REGION, plus SSH_PUBLIC_KEY. Everything else is looked up by name.
# Exit codes: 0 = created, already exists, or no capacity yet (try again later); 1 = real error.
# Logs are public on a public repo, so this prints no OCIDs or IPs.
set -euo pipefail

target="${1:-a1}"
compartment="${OCI_CLI_TENANCY:?OCI_CLI_TENANCY not set}"
: "${SSH_PUBLIC_KEY:?SSH_PUBLIC_KEY not set}"
subnet_name="${PWIS_SUBNET_NAME:-pwis-public-subnet}"

case "$target" in
  a1)             shape=VM.Standard.A1.Flex;   name=pwis-server
                  shape_config="{\"ocpus\": ${A1_OCPUS:-1}, \"memoryInGBs\": ${A1_MEMORY_GB:-6}}" ;;
  micro-work)     shape=VM.Standard.E2.1.Micro; name=pwis-work;     shape_config="" ;;
  micro-personal) shape=VM.Standard.E2.1.Micro; name=pwis-personal; shape_config="" ;;
  *) echo "unknown target: $target (a1 | micro-work | micro-personal)"; exit 1 ;;
esac

summary() { echo "$1"; [ -n "${GITHUB_STEP_SUMMARY:-}" ] && echo "$1" >> "$GITHUB_STEP_SUMMARY" || true; }

existing=$(oci compute instance list -c "$compartment" --display-name "$name" --all \
  --query "length(data[?\"lifecycle-state\" != 'TERMINATED' && \"lifecycle-state\" != 'TERMINATING'])" \
  --raw-output 2>/dev/null || echo 0)
if [ "${existing:-0}" != "0" ] && [ -n "$existing" ]; then
  summary "$name already exists; nothing to do."
  echo "result=exists" >> "${GITHUB_OUTPUT:-/dev/null}"
  exit 0
fi

ad=$(oci iam availability-domain list -c "$compartment" --query 'data[0].name' --raw-output)
subnet=$(oci network subnet list -c "$compartment" --display-name "$subnet_name" \
  --query 'data[0].id' --raw-output)
[ -n "$subnet" ] && [ "$subnet" != "null" ] || { echo "subnet '$subnet_name' not found"; exit 1; }
image=$(oci compute image list -c "$compartment" --operating-system "Canonical Ubuntu" \
  --operating-system-version "24.04" --shape "$shape" --sort-by TIMECREATED --sort-order DESC \
  --limit 1 --query 'data[0].id' --raw-output)
[ -n "$image" ] && [ "$image" != "null" ] || { echo "no Ubuntu 24.04 image for $shape"; exit 1; }

keyfile=$(mktemp); out=$(mktemp)
trap 'shred -u "$keyfile" "$out" 2>/dev/null || true' EXIT
printf '%s\n' "$SSH_PUBLIC_KEY" > "$keyfile"

args=(compute instance launch
  --availability-domain "$ad" --compartment-id "$compartment"
  --shape "$shape" --subnet-id "$subnet" --image-id "$image"
  --display-name "$name" --hostname-label "$name" --assign-public-ip true
  --ssh-authorized-keys-file "$keyfile")
[ -n "$shape_config" ] && args+=(--shape-config "$shape_config")

if oci "${args[@]}" > "$out" 2>&1; then
  summary "Created $name ($shape). Find its public IP in the OCI Console under Compute > Instances."
  echo "result=created" >> "${GITHUB_OUTPUT:-/dev/null}"
  exit 0
fi

if grep -qiE 'out of (host )?capacity' "$out"; then
  summary "$(date -u +%FT%TZ) $name: out of capacity for $shape. Will try again."
  echo "result=no-capacity" >> "${GITHUB_OUTPUT:-/dev/null}"
  exit 0
fi
if grep -qiE 'TooManyRequests|429' "$out"; then
  summary "$name: rate limited by OCI. Will try again."
  echo "result=rate-limited" >> "${GITHUB_OUTPUT:-/dev/null}"
  exit 0
fi

echo "launch failed:"
grep -oE '"(code|message)": "[^"]*"' "$out" || tail -n 5 "$out"
exit 1
