#!/usr/bin/env bash
# Deploy or update lutron-control on the LAN host (plex.lan), from the repo checkout there.
#
#   ssh plex.lan
#   cd ~/lutron-control && scripts/deploy.sh
#
# Updates the checkout, pulls the image CI published from main, restarts the container, installs
# the auto-update cron entry (scripts/update.sh, every 5 min) and waits for /api/health. Needs
# Docker with the compose plugin, ./.env filled in (.env.example) and the pairing certificates
# (scripts/pair-bridge.sh). DRY_RUN in .env decides whether commands are actually sent.
#
# While the container is down or crash-looping, nothing guards the outlet. The Lutron app's own
# program keeps running: off at 22:00, and on an hour before sunrise whatever the wind. On
# failure this script says so: disable that program or unplug the inflatables if wind is coming.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ "$(git rev-parse --abbrev-ref HEAD)" != main ]]; then
  echo "Not on main; check out main first (git checkout main)." >&2
  exit 1
fi
# The checkout supplies compose.yaml and these scripts; the server itself comes as an image.
git pull --ff-only origin main
# shellcheck source=scripts/lib/compose-env.sh
source scripts/lib/compose-env.sh

if ! docker compose pull lutron-control; then
  echo "Could not pull the image. If the GHCR package is private, make it public" >&2
  echo "(github.com/sameerparekh?tab=packages > lutron-control > Package settings)" >&2
  echo "or run: docker login ghcr.io" >&2
  exit 1
fi
docker compose up -d --no-build lutron-control

# Auto-update: every 5 minutes, pull :latest and restart if CI published a new image.
# Idempotent: replaces this script's own crontab line and leaves every other entry alone.
update_line="*/5 * * * * $(pwd)/scripts/update.sh >> $(pwd)/update.log 2>&1 # lutron-control auto-update"
{ crontab -l 2>/dev/null | grep -v '# lutron-control auto-update' || true; echo "$update_line"; } | crontab -
echo "Auto-update installed: $update_line"

for _ in $(seq 1 30); do
  # e.g. 0.0.0.0:8080, or the HTTP_BIND address; 0.0.0.0 is reached through loopback.
  published="$(docker compose port lutron-control 8080 2>/dev/null || true)"
  port="${published##*:}"
  addr="${published%:*}"
  [[ "$addr" == 0.0.0.0 || -z "$addr" ]] && addr=127.0.0.1
  if [[ -n "$port" ]] && curl -fsS "http://${addr}:${port}/api/health" >/dev/null 2>&1; then
    echo "lutron-control is up: http://$(hostname):${port}/"
    curl -fsS "http://${addr}:${port}/api/health"
    echo
    exit 0
  fi
  sleep 2
done
echo "lutron-control did not become healthy; recent logs:" >&2
docker compose logs --tail 50 lutron-control >&2
echo "The outlet is NOT being guarded. The Lutron program still turns it on before sunrise," >&2
echo "whatever the wind: if wind is coming, disable that program or unplug the inflatables." >&2
exit 1
