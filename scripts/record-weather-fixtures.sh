#!/usr/bin/env bash
# Records real NWS and Open-Meteo responses for Boulder into server/test/fixtures/weather/<stamp>/.
# Run where api.weather.gov is reachable (CI: .github/workflows/record-weather-fixtures.yml).
# Fixtures are recorded, never hand-written (docs/process/testing.md).
set -euo pipefail
LAT="${LAT:-40.015}"
LON="${LON:--105.2705}"
UA="${NWS_USER_AGENT:-lutron-control fixture recorder (github.com/sameerparekh/lutron-control)}"
OUT="${1:-server/test/fixtures/weather/$(date -u +%Y%m%dT%H%MZ)}"
mkdir -p "${OUT}"

get() { curl -fsS --retry 3 --retry-delay 5 -A "${UA}" -H 'Accept: application/geo+json' "$1"; }

get "https://api.weather.gov/points/${LAT},${LON}" > "${OUT}/nws-points.json"
grid_url="$(jq -r .properties.forecastGridData "${OUT}/nws-points.json")"
get "${grid_url}" > "${OUT}/nws-gridpoints.json"
get "https://api.weather.gov/alerts/active?point=${LAT},${LON}" > "${OUT}/nws-alerts-active.json"
get "https://api.weather.gov/stations/KBDU/observations/latest" > "${OUT}/nws-kbdu-latest.json"
# Recent observations: the latest one often has no wind value yet (see server/src/weather/nws.ts).
# limit matches RECENT_OBSERVATIONS in server/src/weather/client.ts.
get "https://api.weather.gov/stations/KBDU/observations?limit=12" > "${OUT}/nws-kbdu-recent.json"
# The query server/src/weather/client.ts sends: HRRR (OPEN_METEO_MODEL) in mph.
curl -fsS --retry 3 "https://api.open-meteo.com/v1/forecast?latitude=${LAT}&longitude=${LON}&hourly=wind_speed_10m,wind_gusts_10m&current=wind_speed_10m,wind_gusts_10m&wind_speed_unit=mph&forecast_days=2&timezone=UTC&models=ncep_hrrr_conus" > "${OUT}/open-meteo.json"
# The model's run metadata (when the served run was initialised), for the forecast-age check.
curl -fsS --retry 3 "https://api.open-meteo.com/data/ncep_hrrr_conus/static/meta.json" > "${OUT}/open-meteo-hrrr-meta.json"
# Observation stations near the point, nearest first, to choose more than KBDU.
get "$(jq -r .properties.observationStations "${OUT}/nws-points.json")" > "${OUT}/nws-stations-near.json"
# Citizen (CWOP) weather stations near the point, as findu lists them (HTML; noold=1 drops
# stations that haven't reported recently). Candidate source for nearby measured wind.
# Plain http: findu's https server sends an incomplete certificate chain (curl error 60 in CI).
curl -fsS --retry 3 -A "${UA}" "http://www.findu.com/cgi-bin/wxnear.cgi?lat=${LAT}&lon=${LON}&noold=1" > "${OUT}/findu-wxnear.html"
# The nearest listed station's position and weather page, to check the units of wxnear's
# distance and wind columns against a known position.
first_call="$(grep -o 'wxpage.cgi?call=[A-Za-z0-9-]*' "${OUT}/findu-wxnear.html" | head -1 | cut -d= -f2)"
curl -fsS --retry 3 -A "${UA}" "http://www.findu.com/cgi-bin/posit.cgi?call=${first_call}&comma=1&start=2" > "${OUT}/findu-posit-first.html"
curl -fsS --retry 3 -A "${UA}" "http://www.findu.com/cgi-bin/wxpage.cgi?call=${first_call}" > "${OUT}/findu-wxpage-first.html"
# Boulder rarely has a wind alert on the day we record, so also keep the nationwide active wind
# alerts as a shape sample of a non-empty response.
get "https://api.weather.gov/alerts/active?event=Wind%20Advisory,High%20Wind%20Warning,High%20Wind%20Watch" > "${OUT}/nws-alerts-wind-sample.json"

echo "Recorded into ${OUT}:"
ls -l "${OUT}"
