#!/usr/bin/env bash
# Pull the newest published image and restart the container only if it changed. Run by cron
# every 5 minutes on the LAN host (scripts/deploy.sh installs the entry); safe to run by hand.
# Pulls only: no git, no build. Changes to compose.yaml itself arrive with scripts/deploy.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=scripts/lib/compose-env.sh
source scripts/lib/compose-env.sh

before="$(docker compose images -q lutron-control 2>/dev/null || true)"
docker compose pull --quiet lutron-control
# `up -d` recreates the container only when the image or config differs from what is running.
docker compose up -d --no-build lutron-control
after="$(docker compose images -q lutron-control 2>/dev/null || true)"
if [[ "$before" != "$after" ]]; then
  echo "$(date -Is) updated lutron-control: ${before:-none} -> $after"
  docker image prune -f --filter "label=org.opencontainers.image.source=https://github.com/sameerparekh/lutron-control" >/dev/null
fi
