#!/usr/bin/env bash
# Sourced by deploy.sh and update.sh: run from the repo root, exports what compose.yaml needs
# beyond .env. LUTRON_UID/GID are the certificate directory's owner (compose.yaml: user), so the
# mode-600 key stays readable only to them. .env is read with grep, not sourced: values such as
# LUTRON_ZONE_NAME contain spaces.

if [[ ! -f .env ]]; then
  echo ".env is missing: copy .env.example and fill it in." >&2
  exit 1
fi
cert_dir="$(grep -E '^LUTRON_CERT_DIR=' .env | tail -1 | cut -d= -f2- || true)"
cert_dir="${cert_dir%\"}"
cert_dir="${cert_dir#\"}"
cert_dir="${cert_dir/#\~/$HOME}"
cert_dir="${cert_dir:-./certs}"
if [[ ! -d "$cert_dir" ]]; then
  echo "Certificate directory $cert_dir not found; pair first: scripts/pair-bridge.sh" >&2
  exit 1
fi
LUTRON_UID="$(stat -c %u "$cert_dir")"
LUTRON_GID="$(stat -c %g "$cert_dir")"
export LUTRON_UID LUTRON_GID
