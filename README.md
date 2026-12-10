# lutron-control

A LAN server that controls a Lutron Caséta system locally. First feature: switch off the outdoor inflatable decorations when Boulder gets windy, and back on when it calms down.

See [`docs/plan.md`](docs/plan.md) for the design and [`CLAUDE.md`](CLAUDE.md) for how to work in this repo.

## Pairing with the bridge

Once, on a machine on the same LAN as the Caséta Smart Bridge (Docker required):

```
scripts/pair-bridge.sh <bridge-ip> ./certs     # press the bridge's black button when asked
LUTRON_BRIDGE_HOST=<bridge-ip> LUTRON_CERT_DIR=./certs npm run zones
```

`pair-bridge.sh` runs pylutron-caseta's `lap-pair` in a throwaway container and writes `bridge-ca.crt`, `client.crt` and `client.key`. They are secrets, and `.gitignore` keeps `certs/` out of the repo. `zones` lists every zone on the bridge; put the outlet's name in `LUTRON_ZONE_NAME`.

## Running it on the LAN host

On the machine next to the bridge (plex.lan), with Docker and the compose plugin:

```
cd ~/lutron-control
# .env: LUTRON_BRIDGE_HOST, LUTRON_CERT_DIR, LUTRON_ZONE_NAME from pairing, plus
#   LATITUDE=40.015  LONGITUDE=-105.2705
#   NWS_USER_AGENT=lutron-control (github.com/sameerparekh/lutron-control)
scripts/deploy.sh
```

CI publishes the server as a Docker image, `ghcr.io/sameerparekh/lutron-control:latest` (plus `:sha-<commit>`), on every merge to `main` once all checks pass. `deploy.sh` updates the checkout (for `compose.yaml` and the scripts), pulls that image, starts it (`restart: unless-stopped`), installs a cron entry that runs `scripts/update.sh` every 5 minutes, and waits for `/api/health`. `update.sh` pulls `:latest` and restarts the container only when the image changed, logging to `update.log`. So a merged PR is running on the host within about 5 minutes of CI finishing, with nobody deploying. `update.sh` never changes the checkout: when `main` changes `compose.yaml` or the scripts, it logs once that `deploy.sh` should be run, so config changes always go through a deliberate, health-checked deploy. If a new image never becomes healthy (for example, it needs a setting `.env` lacks), `update.sh` rolls back to the image that was running, records the bad one in `.update-rejected` so it isn't retried, and logs the error in `update.log`; running `deploy.sh` after fixing `.env` clears that record. Because cron restarts a stopped container, stop the guard with `crontab -e` (remove the `lutron-control auto-update` line) and then `docker compose stop`. Run `deploy.sh` again when `.env` changes or `update.log` asks for it. The status page is at `http://plex.lan:<HTTP_PORT>/`. It starts in dry run (`DRY_RUN=true`): it decides and logs but sends nothing. Set `DRY_RUN=false` in `.env` and run `deploy.sh` again to go live.

While the container is down or crash-looping, nothing guards the outlet. The Lutron app's own program keeps running: it turns the outlet off at 22:00 and **on again an hour before sunrise, whatever the wind**, so turning it off in the app only lasts until the next sunrise. `deploy.sh` says so when the server doesn't come up healthy. If wind is coming, disable the outlet's program in the Lutron app or unplug the inflatables until the server is healthy again.

## Reaching it from outside the LAN

The status page is published through a dedicated Cloudflare Tunnel, behind Cloudflare Access with an email allow-list. Terraform and setup steps are in [`infra/cloudflare/`](infra/cloudflare/README.md).
