#!/usr/bin/env bash
# Deploy or update lutron-control on the LAN host (plex.lan), from the repo checkout there.
#
#   ssh plex.lan
#   cd ~/lutron-control && scripts/deploy.sh
#
# Pulls main, rebuilds the image, restarts the container, and waits for /api/health. Needs
# Docker with the compose plugin, ./.env filled in (.env.example) and the pairing certificates
# (scripts/pair-bridge.sh). DRY_RUN in .env decides whether commands are actually sent.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ ! -f .env ]]; then
  echo ".env is missing: copy .env.example and fill it in." >&2
  exit 1
fi

git pull --ff-only
# Run as the owner of the certificate files (compose.yaml: user).
LUTRON_UID="$(id -u)" LUTRON_GID="$(id -g)" docker compose up -d --build

port="$(grep -E '^HTTP_PORT=' .env | cut -d= -f2 || true)"
port="${port:-8080}"
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${port}/api/health" >/dev/null 2>&1; then
    echo "lutron-control is up: http://$(hostname):${port}/"
    curl -fsS "http://127.0.0.1:${port}/api/health"
    echo
    exit 0
  fi
  sleep 2
done
echo "lutron-control did not become healthy; recent logs:" >&2
docker compose logs --tail 50 lutron-control >&2
exit 1
