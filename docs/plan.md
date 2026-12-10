# Plan: wind shutoff for the outdoor inflatables

The living version of this plan, with comments, is a Claude Doc; this file is the in-repo copy that code and reviews cite.

## Goal

Turn off the Caséta-switched outdoor outlet (Lutron app name: probably "Garage / Outdoor"; confirmed with the `zones` CLI after pairing) when Boulder wind is a risk to the inflatables, and back on when it is calm again, without fighting the existing Lutron schedule.

## Lutron

Sources: [pylutron-caseta](https://github.com/gurumitts/pylutron-caseta) (Home Assistant's LEAP client: `leap-scan`, `lap-pair`), [openHAB LEAP notes](https://www.openhab.org/addons/bindings/lutron/doc/leapnotes), [lutron-leap-js](https://github.com/thenewwazoo/lutron-leap-js). Framing (CRLF-delimited JSON, `ClientTag` pairing), the `GoToLevel` command and the chain-only certificate check follow pylutron-caseta `leap.py` / `smartbridge.py`; the `/device` test fixture is its recorded response (`server/test/fixtures/lutron/README.md`). Still to check on the real bridge: a recorded `/device` from this house.

- Caséta Smart Bridge 2 / Pro speak **LEAP**: JSON over TLS on port 8081.
- One-time **LAP pairing** on port 8083 while the bridge's button is pressed yields a client cert, its key and the bridge CA (`docs/process/secrets.md`).
- The outlet is a switched **zone**. Off/on is a `CreateRequest` to `/zone/{id}/commandprocessor` with `GoToLevel` 0 or 100. The server subscribes to zone status so it sees manual and scheduled changes.
- Library: [lutron-leap-js](https://github.com/thenewwazoo/lutron-leap-js) (TypeScript; has `PairingClient`, mDNS `BridgeFinder`; tested on Caséta Pro, RA3, QSX). We wrap its generic `request` for zone on/off.
- The schedule is read from the bridge (verified 2026-12-09, firmware 08.28.13f000): `/timeclock` → `/timeclock/{id}/timeclockevent` → each event's `/programmingmodel` → `/preset` → `/presetassignment` (AffectedZone, Level). Events carry days of the week and a fixed time or a sunrise/sunset offset, not instants, so the server computes them (suncalc). It re-reads every `SCHEDULE_REFRESH_MINUTES`; if it has never read the schedule, it never turns the outlet back on. Recorded responses: `server/test/fixtures/lutron/schedule/`.

## Wind

- **OpenSnow** (optional, first when `OPENSNOW_API_KEY` is set): `GET api.opensnow.com/forecast/{lng},{lat}?v=1&api_key&elev&units=imperial&current=true&hours=24` ([docs](https://opensnow.com/api/routes/forecast_:point__GET.html)); `forecast_current` plus `forecast_hourly` `wind_speed` / `wind_gust_speed` in mi/h. Added 2026-12-10 at the owner's request: the owner reported that OpenSnow showed no wind at the house, matching conditions outside. Partner key only ([access](https://opensnow.com/api/)); its terms require "Powered by OpenSnow" where the data is shown. NWS alerts and KBDU are still read, so a wind warning or a measured gust still turns the outlet off. The response carries no unit field, so the parser relies on the documented mi/h for `units=imperial`; a real response is to be recorded (#14) before the key goes live.
- **NWS API** (`api.weather.gov`): no key, `User-Agent` required, unpublished rate limits.
  - `/points/{lat},{lon}` → BOU grid (cache; re-check daily).
  - `forecastGridData` → `windGust` / `windSpeed` time series with a unit field (read it; don't assume km/h).
  - `/alerts/active?point=…` → Wind Advisory, High Wind Watch/Warning.
  - KBDU latest observation → measured wind.
- **Open-Meteo** last fallback: hourly `wind_gusts_10m`, `wind_speed_10m` in mph.

## Rule

One pure function: `decide(inputs, state, now) → action`.

| | default | source / reason |
|---|---|---|
| Off: forecast or measured gust ≥ | 20 mph | [Tennessee amusement-device safety bulletin on inflatables](https://www.tennessee.gov/content/dam/tn/workforce/documents/Amusement_Safety_Bulletin_Inflatables.pdf): "Do not use the product if wind speeds exceed 20 mph" (residential/consumer inflatables); above 25 mph including gusts is dangerous for any inflatable. [Fox Weather](https://foxweather.com/learn/holiday-christmas-lawn-decorations-how-weather-impacts): inflatables start moving at ~25 mph; tied-down ones fail at 35–40 mph. Gemmy's manual gives no number. The owner asked for conservative, and a 20 ft inflatable has a large sail area, so we use the bulletin's 20. |
| Off: sustained ≥ | 15 mph | conservative, below the bulletin's 20 mph |
| Off: any NWS wind alert active | yes | |
| Look-ahead | 3 h | deflating takes minutes; 12 h would keep the display dark most winter days |
| On: gust < / sustained < | 15 / 10 mph | hysteresis, so it doesn't flap |
| On: look-ahead for the restore | 1 h | owner's choice 2026-12-10: a forecast gust 2–3 h out between the restore and shutoff thresholds kept the outlet off on a calm afternoon. A gust at or above the shutoff threshold within the full 3 h still keeps it off. |
| On: minimum time off | 60 min | |
| On: only if the server turned it off, and inside the schedule window | — | never fight the Lutron schedule (confirmed by the owner 2026-12-09: on 1 hour before **sunrise**, off at 22:00 Mountain time) |
| Schedule turns it on during a wind hold | turn it off again | |
| The server's own turn-on (`SERVER_ON_AT`, e.g. `sunrise-60`) | on, unless wind is over a shutoff threshold; then hold, and on once calm | added 2026-12-09: the owner turned off the Lutron morning program so a windy morning doesn't switch the inflatables on. Counts as an "on" event in the schedule window; the Lutron 22:00 "off" still closes it. Acted on once per day (persisted), and not at all if missed by more than `SERVER_ON_GRACE_MINUTES` |
| Weather stale for | 180 min → off | fail safe; must not exceed the look-ahead, and polling must be faster (enforced in `server/src/config.ts`) |
| Measured reading older than | 90 min → ignored | an old calm reading must not mask wind |
| Forecast issued longer ago than | 720 min → off | fail safe if NWS answers with an old forecast |
| Forecast doesn't cover the whole look-ahead | off | a gap never reads as calm; the window is [now, now + look-ahead) for forecasts and alerts alike |
| Wind alerts unknown (alerts call failed) | don't restore | doesn't force off on its own |
| `DRY_RUN` | true until go-live | logged, shown on the status page |

## Milestones

1. Repo scaffold (this PR).
2. Weather client against recorded fixtures.
3. `decide`, test-first.
4. Lutron client, `pair` and `zones` CLI, fake LEAP bridge for tests.
5. Service loop, decision log, `/api/status`, and a web status page: outlet state and who set it, the current decision and its reasons, forecast vs thresholds, measured wind, alerts, data freshness and source, the schedule window, a dry-run banner, recent decisions. Dry-run.
   - The loop polls every `WEATHER_POLL_MINUTES` and also re-decides on every zone status push from the bridge, so a schedule turning the outlet on in wind is turned back off within seconds, on the wind already known.
   - The decision log keeps the last 200 entries that sent a command, changed the assessment, or record a change to the outlet the server didn't make (including one made while it was down or the bridge was unreachable). It is saved in `STATE_DIR/log.json`, so restarts and updates keep it.
   - The status page and API have no auth. They are read-only (no endpoint changes the outlet), so the exposure is the wind and outlet state to anyone on the LAN. Set `HOST=127.0.0.1` to keep them on the host.
6. Deploy to the LAN host in dry-run for a week.
7. Go live; notifications.
