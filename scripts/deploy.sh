#!/usr/bin/env bash
# Deploy or update lutron-control on the LAN host (plex.lan), from the repo checkout there.
#
#   ssh plex.lan
#   cd ~/lutron-control && scripts/deploy.sh
#
# Updates main, rebuilds the image, restarts the container, and waits for /api/health. Needs
# Docker with the compose plugin, ./.env filled in (.env.example) and the pairing certificates
# (scripts/pair-bridge.sh). DRY_RUN in .env decides whether commands are actually sent.
#
# While the container is down or crash-looping, nothing guards the outlet. The Lutron app's own
# program keeps running: off at 22:00, and on an hour before sunrise whatever the wind. On
# failure this script says so: disable that program or unplug the inflatables if wind is coming.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ ! -f .env ]]; then
  echo ".env is missing: copy .env.example and fill it in." >&2
  exit 1
fi
if [[ "$(git rev-parse --abbrev-ref HEAD)" != main ]]; then
  echo "Not on main; check out main first (git checkout main)." >&2
  exit 1
fi
git pull --ff-only origin main

# Run as the owner of the certificate files (compose.yaml: user). .env is read with grep, not
# sourced: values such as LUTRON_ZONE_NAME contain spaces.
cert_dir="$(grep -E '^LUTRON_CERT_DIR=' .env | tail -1 | cut -d= -f2- || true)"
cert_dir="${cert_dir%\"}"
cert_dir="${cert_dir#\"}"
cert_dir="${cert_dir/#\~/$HOME}"
cert_dir="${cert_dir:-./certs}"
if [[ ! -d "$cert_dir" ]]; then
  echo "Certificate directory $cert_dir not found; pair first: scripts/pair-bridge.sh" >&2
  exit 1
fi
LUTRON_UID="$(stat -c %u "$cert_dir")" LUTRON_GID="$(stat -c %g "$cert_dir")" \
  docker compose up -d --build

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
