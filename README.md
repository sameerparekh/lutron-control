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
