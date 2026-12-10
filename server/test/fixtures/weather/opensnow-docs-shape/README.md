# OpenSnow response, built from the documented shape

Not a recording. The OpenSnow API needs a partner key, so this file follows the schema published at
<https://opensnow.com/api/routes/forecast_:point__GET.html> (`forecast_current`, `forecast_hourly`,
`display_at` in UTC, `forecast_duration` in hours, `wind_speed` / `wind_gust_speed` in mi/h for
`units=imperial`). The wind values are made up and calm. Replace it with a recording once a key is
available: TODO(#14).
