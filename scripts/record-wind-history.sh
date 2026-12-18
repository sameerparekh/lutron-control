#!/usr/bin/env bash
# Records what the wind actually did over the last day in Boulder, for looking into a missed
# shutoff: KBDU observations (NWS and the IEM METAR archive), the HRRR hourly series Open-Meteo
# serves for the past day, NWS alerts issued in that time, and nearby CWOP stations now.
# Run where these hosts are reachable (CI: .github/workflows/record-weather-fixtures.yml with
# script=record-wind-history.sh). Writes into server/test/fixtures/weather/<stamp>-history/.
set -euo pipefail
LAT="${LAT:-40.015}"
LON="${LON:--105.2705}"
UA="${NWS_USER_AGENT:-lutron-control fixture recorder (github.com/sameerparekh/lutron-control)}"
OUT="${1:-server/test/fixtures/weather/$(date -u +%Y%m%dT%H%MZ)-history}"
SINCE="$(date -u -d '-30 hours' +%Y-%m-%dT%H:%M:%SZ)"
mkdir -p "${OUT}"

get() { curl -fsS --retry 3 --retry-delay 5 -A "${UA}" -H 'Accept: application/geo+json' "$1"; }

get "https://api.weather.gov/stations/KBDU/observations?start=${SINCE}" > "${OUT}/nws-kbdu-observations.json"
get "https://api.weather.gov/alerts?point=${LAT},${LON}&start=${SINCE}" > "${OUT}/nws-alerts-since.json"
# Every KBDU METAR and special report (including gusts) in the window, as IEM archives them.
y1="$(date -u -d '-30 hours' +%Y)"; m1="$(date -u -d '-30 hours' +%-m)"; d1="$(date -u -d '-30 hours' +%-d)"
y2="$(date -u -d '+1 day' +%Y)"; m2="$(date -u -d '+1 day' +%-m)"; d2="$(date -u -d '+1 day' +%-d)"
curl -fsS --retry 3 -A "${UA}" "https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py?station=BDU&data=sknt&data=gust&data=drct&data=metar&tz=Etc/UTC&format=onlycomma&latlon=no&missing=null&trace=null&year1=${y1}&month1=${m1}&day1=${d1}&year2=${y2}&month2=${m2}&day2=${d2}" > "${OUT}/iem-kbdu-asos.csv"
# The HRRR series for the past day and today, as the server's query asks for it (mph).
curl -fsS --retry 3 "https://api.open-meteo.com/v1/forecast?latitude=${LAT}&longitude=${LON}&hourly=wind_speed_10m,wind_gusts_10m&current=wind_speed_10m,wind_gusts_10m&wind_speed_unit=mph&past_days=1&forecast_days=1&timezone=UTC&models=ncep_hrrr_conus" > "${OUT}/open-meteo-past.json"
# What earlier runs forecast for the same hours: shows whether the forecast saw it coming.
curl -fsS --retry 3 "https://previous-runs-api.open-meteo.com/v1/forecast?latitude=${LAT}&longitude=${LON}&hourly=wind_gusts_10m,wind_gusts_10m_previous_day1,wind_speed_10m,wind_speed_10m_previous_day1&wind_speed_unit=mph&past_days=1&forecast_days=1&timezone=UTC&models=ncep_hrrr_conus" > "${OUT}/open-meteo-previous-runs.json" || echo "previous runs unavailable"
curl -fsS --retry 3 -A "${UA}" "http://www.findu.com/cgi-bin/wxnear.cgi?lat=${LAT}&lon=${LON}&noold=1" > "${OUT}/findu-wxnear.html"

echo "Recorded into ${OUT}:"
ls -l "${OUT}"
