#!/usr/bin/env bash
# MyVault sync for the two Hermes profiles. Runs on the HOST (not in a container),
# so the GitHub token never enters an agent container.
#
#   scripts/vault-sync.sh init   # first-time sparse clones
#   scripts/vault-sync.sh        # pull + commit agent edits + push (cron: every 5 min)
#
# Work checkout:     everything except Personal/
# Personal checkout: Personal/ only
# A commit that touches a path outside the profile's scope is refused.
#
# Needs secrets/vault.env with VAULT_REPO_URL, VAULT_PAT, and optionally
# VAULT_BRANCH (default main), GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck disable=SC1091
set -a; . secrets/vault.env; set +a
: "${VAULT_REPO_URL:?}" "${VAULT_PAT:?}"
BRANCH="${VAULT_BRANCH:-main}"
export GIT_AUTHOR_NAME="${GIT_AUTHOR_NAME:-PWIS}"
export GIT_AUTHOR_EMAIL="${GIT_AUTHOR_EMAIL:-pwis@localhost}"
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
LOG=data/vault-sync.log
AUTH="Authorization: Basic $(printf 'x-access-token:%s' "$VAULT_PAT" | base64 -w0)"

g() { git -c http.extraHeader="$AUTH" "$@"; }   # token passed per call, never written to .git/config
log() { echo "$(date -Is) $*" | tee -a "$LOG"; }

dir_for()      { echo "data/hermes-$1/workspace/vault"; }
patterns_for() { if [ "$1" = work ]; then printf '%s\n' '/*' '!/Personal/'; else printf '%s\n' '/Personal/'; fi; }
in_scope()     { # profile path -> 0 if allowed
  case "$1:$2" in
    work:Personal/*) return 1 ;;
    work:*)          return 0 ;;
    personal:Personal/*) return 0 ;;
    *)               return 1 ;;
  esac
}

init_one() {
  local p=$1 d; d=$(dir_for "$p")
  if [ -d "$d/.git" ]; then log "$p: already cloned"; return; fi
  mkdir -p "$(dirname "$d")"
  g clone --filter=blob:none --no-checkout --branch "$BRANCH" "$VAULT_REPO_URL" "$d"
  patterns_for "$p" | git -C "$d" sparse-checkout set --no-cone --stdin
  git -C "$d" checkout -q "$BRANCH"
  log "$p: cloned $(git -C "$d" rev-parse --short HEAD)"
}

sync_one() {
  local p=$1 d bad=0; d=$(dir_for "$p")
  [ -d "$d/.git" ] || { log "$p: not initialised, run: $0 init"; return 1; }

  # Sparse checkout already refuses to stage paths outside the profile's
  # patterns; capture those so they show up in the log.
  local addlog; addlog=$(git -C "$d" -c advice.updateSparsePath=false add -A 2>&1) || true
  if [ -n "$addlog" ]; then
    while IFS= read -r line; do
      case "$line" in *"/"*|*.md) log "$p: REFUSED out-of-scope file (not staged): $line"; bad=1 ;; esac
    done <<< "$(echo "$addlog" | grep -v -E '^(The following|outside of|updated in|hint:)')"
  fi
  while IFS= read -r path; do
    [ -z "$path" ] && continue
    if ! in_scope "$p" "$path"; then
      git -C "$d" restore --staged -- "$path"
      log "$p: REFUSED out-of-scope change: $path"
      bad=1
    fi
  done < <(git -C "$d" diff --cached --name-only)

  if ! git -C "$d" diff --cached --quiet; then
    git -C "$d" commit -q -m "pwis($p): agent edits $(date +%F\ %H:%M)"
    log "$p: committed $(git -C "$d" rev-parse --short HEAD)"
  fi

  if ! g -C "$d" pull -q --rebase --autostash origin "$BRANCH"; then
    git -C "$d" rebase --abort 2>/dev/null || true
    log "$p: PULL CONFLICT, left local commits unpushed; resolve by hand"
    return 1
  fi
  if [ "$(git -C "$d" rev-list --count "origin/$BRANCH..HEAD")" -gt 0 ]; then
    g -C "$d" push -q origin "HEAD:$BRANCH" && log "$p: pushed"
  fi
  return $bad
}

mkdir -p data
case "${1:-sync}" in
  init) init_one work; init_one personal ;;
  sync) rc=0; sync_one work || rc=1; sync_one personal || rc=1; exit $rc ;;
  *) echo "usage: $0 [init|sync]"; exit 2 ;;
esac
