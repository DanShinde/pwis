#!/usr/bin/env bash
# One-time (idempotent) setup for the two Hermes profiles.
# Creates data/hermes-<profile>/ with config.yaml + SOUL.md from the templates,
# and the vault workspace directory. Never overwrites an existing file.
set -euo pipefail
cd "$(dirname "$0")/.."

for profile in work personal; do
  home="data/hermes-$profile"
  mkdir -p "$home/workspace"
  [ -f "$home/config.yaml" ] || cp hermes/config.yaml "$home/config.yaml"
  [ -f "$home/SOUL.md" ]     || cp "hermes/$profile/SOUL.md" "$home/SOUL.md"

  env="secrets/hermes-$profile.env"
  if [ ! -f "$env" ]; then
    mkdir -p secrets
    cp hermes/profile.env.example "$env"
    chmod 600 "$env"
    echo "Created $env from the template: fill in its keys before starting."
  fi
done

chmod 700 secrets
echo "Hermes profile homes ready under data/. Next: scripts/vault-sync.sh init"
