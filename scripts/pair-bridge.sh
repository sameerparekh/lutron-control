#!/usr/bin/env bash
# Pair this server with the Caséta Smart Bridge over LAP (port 8083) and save the LEAP
# client certificate it issues. Run once, on a machine on the same LAN as the bridge.
#
# Uses pylutron-caseta's `lap-pair` (Apache-2.0) in a throwaway Python container, so nothing
# is installed on the host. Writes bridge-ca.crt, client.crt and client.key into CERT_DIR,
# the names server/src/lutron/certs.ts reads. These are secrets: keep CERT_DIR out of git
# (docs/process/secrets.md).
#
# Usage: scripts/pair-bridge.sh <bridge-ip> <cert-dir>
# When it says so, press the small black button on the back of the bridge.
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: $0 <bridge-ip> <cert-dir>" >&2
  exit 2
fi
bridge="$1"
cert_dir="$2"
# pylutron-caseta release pinned so pairing is reproducible.
version="0.30.1"

mkdir -p "$cert_dir"
chmod 700 "$cert_dir"
for f in bridge-ca.crt client.crt client.key; do
  if [[ -e "$cert_dir/$f" ]]; then
    echo "$cert_dir/$f already exists; move it aside to pair again." >&2
    exit 1
  fi
done

# Docker's default bridge network reaches the LAN through NAT, which is all LAP needs.
# The bridge address goes in as a positional argument ($1), never spliced into the script.
docker run --rm -it \
  --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -v "$(cd "$cert_dir" && pwd)":/out \
  python:3.12-slim \
  sh -c 'pip install --quiet --user --disable-pip-version-check --no-warn-script-location "pylutron-caseta[cli]==$2" \
    && /tmp/.local/bin/lap-pair --cacert /out/bridge-ca.crt --cert /out/client.crt --key /out/client.key "$1"' \
  pair "$bridge" "$version"

chmod 600 "$cert_dir"/client.key
echo "Paired. Now list the zones: LUTRON_CERT_DIR=$cert_dir LUTRON_BRIDGE_HOST=$bridge npm run zones"
