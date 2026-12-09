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

`deploy.sh` pulls `main`, rebuilds the image, restarts the container (`restart: unless-stopped`) and waits for `/api/health`. The status page is at `http://plex.lan:8080/`. It starts in dry run (`DRY_RUN=true`): it decides and logs but sends nothing. Set `DRY_RUN=false` in `.env` and run `deploy.sh` again to go live.

While the container is down or crash-looping, nothing guards the outlet: it keeps its last state until the Lutron app's own program turns it off at 22:00. `deploy.sh` says so when the server doesn't come up healthy; if it is windy, turn the outlet off in the Lutron app.
