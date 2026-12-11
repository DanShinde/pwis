#!/usr/bin/env bash
# One-time setup of a PWIS host (Oracle E2.1.Micro, 1 GB RAM, Ubuntu 24.04).
# Run as the default `ubuntu` user from the repo checkout, after filling in .env:
#   VAULT_TOKEN=<fine-grained PAT for MyVault> ./scripts/setup-micro.sh
# Safe to run again; each step checks whether it is already done.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] || { echo "create .env from .env.example first"; exit 1; }
chmod 600 .env
set -a; . ./.env; set +a
: "${PWIS_PROFILE:?}"; : "${VAULT_REPO:?}"; : "${VAULT_DIR:?}"
case "$PWIS_PROFILE" in work|personal) ;; *) echo "PWIS_PROFILE must be work or personal"; exit 1 ;; esac

step() { printf '\n== %s\n' "$1"; }

step "Time zone"
sudo timedatectl set-timezone Asia/Kolkata

step "Swap (2 GB; Hermes' 1 GB minimum leaves no headroom on a 1 GB VM)"
if ! swapon --show | grep -q /swapfile; then
  sudo fallocate -l 2G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
fi
echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-pwis.conf >/dev/null
sudo sysctl -q --system

step "Docker Engine + Compose plugin (Docker's apt repository)"
if ! command -v docker >/dev/null; then
  sudo apt-get update -q
  sudo apt-get install -yq ca-certificates curl git
  sudo install -m 0755 -d /etc/apt/keyrings
  sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
    | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
  sudo apt-get update -q
  sudo apt-get install -yq docker-ce docker-ce-cli containerd.io docker-compose-plugin
  sudo usermod -aG docker "$USER"
  echo "Docker installed. Log out and back in once so the docker group applies."
fi

step "MyVault sparse checkout ($PWIS_PROFILE side only)"
if [ ! -d "$VAULT_DIR/.git" ]; then
  : "${VAULT_TOKEN:?set VAULT_TOKEN for the first run}"
  sudo install -d -o "$USER" -g "$USER" -m 700 "$VAULT_DIR"
  git -C "$VAULT_DIR" init -q
  git -C "$VAULT_DIR" remote add origin "$VAULT_REPO"
  git -C "$VAULT_DIR" config credential.helper "store --file=$HOME/.pwis-vault-credentials"
  host=$(printf '%s' "$VAULT_REPO" | sed -E 's#https://([^/]+)/.*#\1#')
  ( umask 077; printf 'https://x-access-token:%s@%s\n' "$VAULT_TOKEN" "$host" > "$HOME/.pwis-vault-credentials" )
  git -C "$VAULT_DIR" config core.sparseCheckout true
  git -C "$VAULT_DIR" sparse-checkout init --no-cone
  if [ "$PWIS_PROFILE" = work ]; then
    git -C "$VAULT_DIR" sparse-checkout set --no-cone '/*' '!/Personal/'
  else
    git -C "$VAULT_DIR" sparse-checkout set --no-cone '/Personal/'
  fi
  git -C "$VAULT_DIR" fetch -q --filter=blob:none origin
  branch=$(git -C "$VAULT_DIR" remote show origin | sed -n 's/.*HEAD branch: //p')
  git -C "$VAULT_DIR" checkout -q -b "$branch" "origin/$branch"
fi
# Commit identity for Hermes' own vault writes (captures, briefings). The connector
# and the search service pass their own with -c.
git -C "$VAULT_DIR" config user.name >/dev/null || git -C "$VAULT_DIR" config user.name "PWIS Hermes ($PWIS_PROFILE)"
git -C "$VAULT_DIR" config user.email >/dev/null || git -C "$VAULT_DIR" config user.email "pwis-$PWIS_PROFILE@users.noreply.github.com"
if [ "$PWIS_PROFILE" = work ] && [ -e "$VAULT_DIR/Personal" ]; then
  echo "ERROR: Personal/ is present in the work checkout"; exit 1
fi

step "Host firewall (Oracle Ubuntu images allow only SSH inbound; Azure's have no host rules)"
if [ -n "${PWIS_DOMAIN:-}" ] && ! sudo iptables -S INPUT | grep -q -- '-j REJECT'; then
  echo "no REJECT rule in INPUT: 443 already reachable at the host (cloud firewall decides)"
elif [ -n "${PWIS_DOMAIN:-}" ]; then
  if ! sudo iptables -C INPUT -p tcp --dport 443 -m state --state NEW -j ACCEPT 2>/dev/null; then
    sudo iptables -I INPUT 5 -p tcp --dport 443 -m state --state NEW -j ACCEPT
    sudo netfilter-persistent save >/dev/null 2>&1 || true
  fi
  echo "443/tcp open for Caddy ($PWIS_DOMAIN)"
else
  echo "no PWIS_DOMAIN: nothing opened"
fi

step "Nightly encrypted backup to object storage (02:30 IST)"
line="30 2 * * * cd $PWD && ./scripts/backup.sh >> $HOME/pwis-backup.log 2>&1"
( crontab -l 2>/dev/null | grep -v 'scripts/backup.sh' || true; echo "$line" ) | crontab -

step "Done"
echo "Next: docker compose up -d && ./scripts/db-migrate.sh && ./scripts/health.sh"
