# Plan: wind shutoff for the outdoor inflatables

The living version of this plan, with comments, is a Claude Doc; this file is the in-repo copy that code and reviews cite.

## Goal

Turn off the Caséta-switched outdoor outlet (Lutron app name: probably "Garage / Outdoor"; confirmed with the `zones` CLI after pairing) when Boulder wind is a risk to the inflatables, and back on when it is calm again, without fighting the existing Lutron schedule.

## Lutron

- Caséta Smart Bridge 2 / Pro speak **LEAP**: JSON over TLS on port 8081.
- One-time **LAP pairing** on port 8083 while the bridge's button is pressed yields a client cert, its key and the bridge CA (`docs/process/secrets.md`).
- The outlet is a switched **zone**. Off/on is a `CreateRequest` to `/zone/{id}/commandprocessor` with `GoToLevel` 0 or 100. The server subscribes to zone status so it sees manual and scheduled changes.
- Library: [lutron-leap-js](https://github.com/thenewwazoo/lutron-leap-js) (TypeScript; has `PairingClient`, mDNS `BridgeFinder`; tested on Caséta Pro, RA3, QSX). We wrap its generic `request` for zone on/off.
- Unverified until pairing: whether LEAP on Caséta exposes the app's schedule (timeclock events). If it does, the schedule window is read from the bridge; otherwise it is config.

## Wind

- **NWS API** (`api.weather.gov`): no key, `User-Agent` required, unpublished rate limits.
  - `/points/{lat},{lon}` → BOU grid (cache; re-check daily).
  - `forecastGridData` → `windGust` / `windSpeed` time series with a unit field (read it; don't assume km/h).
  - `/alerts/active?point=…` → Wind Advisory, High Wind Watch/Warning.
  - KBDU latest observation → measured wind.
- **Open-Meteo** fallback: hourly `wind_gusts_10m`, `wind_speed_10m` in mph.

## Rule

One pure function: `decide(inputs, state, now) → action`.

| | default | source / reason |
|---|---|---|
| Off: forecast or measured gust ≥ | 25 mph | TN amusement-inflatable bulletin: don't run consumer inflatables above 20 mph; >25 mph incl. gusts is dangerous. Fox Weather: inflatables move at ~25 mph, tied-down ones fail at 35–40. |
| Off: sustained ≥ | 15 mph | conservative, below the bulletin's 20 mph |
| Off: any NWS wind alert active | yes | |
| Look-ahead | 3 h | deflating takes minutes; 12 h would keep the display dark most winter days |
| On: gust < / sustained < | 20 / 12 mph | hysteresis, so it doesn't flap |
| On: minimum time off | 60 min | |
| On: only if the server turned it off, and inside the schedule window | — | never fight the Lutron schedule (on ~1 h before sunset, off 22:00; to confirm) |
| Schedule turns it on during a wind hold | turn it off again | |
| Weather stale for | 180 min → off | fail safe |
| `DRY_RUN` | true until go-live | logged, shown on the status page |

## Milestones

1. Repo scaffold (this PR).
2. Weather client against recorded fixtures.
3. `decide`, test-first.
4. Lutron client, `pair` and `zones` CLI, fake LEAP bridge for tests.
5. Service loop, decision log, `/api/status`, status page; dry-run.
6. Deploy to the LAN host in dry-run for a week.
7. Go live; notifications.
