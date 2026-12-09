#!/usr/bin/env bash
# Sourced by deploy.sh and update.sh. wait_healthy polls /api/health on the published port and
# returns 0 once it answers, 1 if it never does within the given number of seconds.

export UNGUARDED_WARNING="The outlet is NOT being guarded. The Lutron program still turns it on before sunrise,
whatever the wind: if wind is coming, disable that program or unplug the inflatables."

health_url() {
  # e.g. 0.0.0.0:8080, or the HTTP_BIND address; 0.0.0.0 is reached through loopback.
  local published port addr
  published="$(docker compose port lutron-control 8080 2>/dev/null || true)"
  port="${published##*:}"
  addr="${published%:*}"
  [[ "$addr" == 0.0.0.0 || -z "$addr" ]] && addr=127.0.0.1
  [[ -n "$port" ]] && echo "http://${addr}:${port}/api/health"
}

wait_healthy() {
  local seconds="$1" url
  for _ in $(seq 1 $((seconds / 2))); do
    url="$(health_url || true)"
    if [[ -n "$url" ]] && curl -fsS --max-time 5 "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}
