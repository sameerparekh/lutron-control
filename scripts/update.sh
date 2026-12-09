#!/usr/bin/env bash
# Auto-update, run by cron every 5 minutes on the LAN host (scripts/deploy.sh installs the entry);
# safe to run by hand. Stays silent unless something changes, so update.log only records events.
#
# 1. Fast-forwards the checkout, so compose.yaml and these scripts follow main too.
# 2. Pulls :latest. If it is a new image, starts it and waits for /api/health.
# 3. If the new image never becomes healthy (say, it needs a config key .env lacks), rolls back to
#    the image that was running, remembers the bad one in .update-rejected so it is not retried,
#    and logs a loud warning: while a broken container restarts, nothing guards the outlet.
set -euo pipefail
cd "$(dirname "$0")/.."
log() { echo "$(date -Is) $*"; }

IMAGE=ghcr.io/sameerparekh/lutron-control:latest
REJECTED=.update-rejected

if [[ "${1:-}" != --no-git ]]; then
  before_head="$(git rev-parse HEAD)"
  git pull --quiet --ff-only origin main || log "warning: could not fast-forward the checkout"
  if [[ "$(git rev-parse HEAD)" != "$before_head" ]]; then
    log "checkout updated $before_head -> $(git rev-parse HEAD)"
    exec "$0" --no-git # run the (possibly new) version of this script
  fi
fi

# shellcheck source=scripts/lib/compose-env.sh
source scripts/lib/compose-env.sh
# shellcheck source=scripts/lib/health.sh
source scripts/lib/health.sh

container="$(docker compose ps -aq lutron-control 2>/dev/null || true)"
running=""
[[ -n "$container" ]] && running="$(docker inspect -f '{{.Image}}' "$container")"

docker compose pull --quiet lutron-control
latest="$(docker image inspect -f '{{.Id}}' "$IMAGE")"

if [[ -f "$REJECTED" ]] && grep -qx "$latest" "$REJECTED"; then
  # Keep :latest pointing at what runs, so compose doesn't start the rejected image on its own.
  [[ -n "$running" ]] && docker tag "$running" "$IMAGE"
  exit 0
fi
if [[ "$latest" == "$running" ]]; then
  docker compose up -d --no-build lutron-control >/dev/null 2>&1 # restart it if someone stopped it
  exit 0
fi

log "new image $latest (was ${running:-none}); starting it"
docker compose up -d --no-build lutron-control
if wait_healthy 90; then
  log "updated to $latest"
  docker image prune -f --filter "label=org.opencontainers.image.source=https://github.com/sameerparekh/lutron-control" >/dev/null
  exit 0
fi

log "ERROR: $latest did not become healthy; recent logs:"
docker compose logs --tail 30 lutron-control || true
echo "$latest" >> "$REJECTED"
if [[ -n "$running" ]]; then
  log "rolling back to $running"
  docker tag "$running" "$IMAGE"
  docker compose up -d --no-build --force-recreate lutron-control
  if wait_healthy 90; then
    log "rolled back to $running; $latest is recorded in $REJECTED and will not be retried"
    exit 1
  fi
fi
log "ERROR: rollback failed. $UNGUARDED_WARNING"
exit 1
