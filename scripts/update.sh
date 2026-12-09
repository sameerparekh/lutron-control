#!/usr/bin/env bash
# Auto-update, run by cron every 5 minutes on the LAN host (scripts/deploy.sh installs the entry);
# safe to run by hand. Stays silent unless something changes, so update.log only records events.
#
# 1. Pulls the image compose.yaml names (CI publishes :latest on every merge to main). If it is a
#    new image, starts it and waits for /api/health.
# 2. If the new image never becomes healthy (say, it needs a config key .env lacks), rolls back to
#    the image that was running, remembers the bad one in .update-rejected so it is not retried,
#    and logs a loud warning if even the rollback fails: nothing guards the outlet then.
# 3. Never changes the checkout. When main has changed compose.yaml or the scripts, it logs once
#    that scripts/deploy.sh should be run, so config changes always go through a deliberate,
#    health-checked deploy.
set -euo pipefail
cd "$(dirname "$0")/.."
log() { echo "$(date -Is) $*"; }

# One run at a time: a slow pull must not overlap the next cron run.
exec 9>.update.lock
flock -n 9 || exit 0

# shellcheck source=scripts/lib/compose-env.sh
source scripts/lib/compose-env.sh
# shellcheck source=scripts/lib/health.sh
source scripts/lib/health.sh

REJECTED=.update-rejected
image="$(docker compose config --images lutron-control)"

if git fetch --quiet origin main 2>/dev/null; then
  remote="$(git rev-parse origin/main)"
  if ! git diff --quiet HEAD origin/main -- compose.yaml scripts/ \
    && [[ "$(cat .update-behind 2>/dev/null || true)" != "$remote" ]]; then
    log "main changed compose.yaml or scripts (now $remote); run scripts/deploy.sh to apply"
    echo "$remote" > .update-behind
  fi
fi

container="$(docker compose ps -aq lutron-control 2>/dev/null || true)"
running=""
[[ -n "$container" ]] && running="$(docker inspect -f '{{.Image}}' "$container")"

docker compose pull --quiet lutron-control
latest="$(docker image inspect -f '{{.Id}}' "$image")"

if [[ -f "$REJECTED" ]] && grep -qx "$latest" "$REJECTED"; then
  if [[ -n "$running" ]]; then
    # Keep the tag on what runs, so compose never starts the rejected image on its own.
    docker tag "$running" "$image"
    docker compose start lutron-control >/dev/null 2>&1 || true
  else
    log "ERROR: no container, and $image is rejected. $UNGUARDED_WARNING"
  fi
  exit 0
fi
if [[ "$latest" == "$running" ]]; then
  # Unchanged: just make sure it runs. `start` never recreates, so nothing changes untested.
  docker compose start lutron-control >/dev/null 2>&1 || true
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
  docker tag "$running" "$image"
  docker compose up -d --no-build --force-recreate lutron-control
  if wait_healthy 90; then
    log "rolled back to $running; $latest is recorded in $REJECTED and will not be retried"
    exit 1
  fi
fi
log "ERROR: rollback failed. $UNGUARDED_WARNING"
exit 1
