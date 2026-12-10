import { z } from 'zod';
import { toMph, type WindPeriod } from './units.js';

/**
 * One forecast period, per https://opensnow.com/api/routes/forecast_:point__GET.html:
 * `display_at` is the period's start in UTC, `forecast_duration` its length in hours.
 */
const Period = z.object({
  display_at: z.string().datetime({ offset: true }),
  forecast_duration: z.number().positive(),
  wind_speed: z.number().nullable(),
  wind_gust_speed: z.number().nullable(),
});

const Response = z.object({
  forecast_current: Period.nullable().optional(),
  forecast_hourly: z.array(Period),
});

/** Requested with units=imperial (weather/client.ts); OpenSnow then reports wind in mi/h. */
export const OPENSNOW_WIND_UNIT = 'mi/h';

const HOUR_MS = 3_600_000;

/**
 * OpenSnow point forecast → periods. The current hour (`forecast_current`) is included: the docs
 * don't say whether `forecast_hourly` starts with it, and an uncovered hour would count as a gap.
 */
export function parseOpenSnow(raw: unknown): { sustained: WindPeriod[]; gust: WindPeriod[] } {
  const r = Response.parse(raw);
  const periods = [...(r.forecast_current ? [r.forecast_current] : []), ...r.forecast_hourly];
  const series = (key: 'wind_speed' | 'wind_gust_speed'): WindPeriod[] =>
    periods.flatMap((p) => {
      const v = p[key];
      if (v === null) return [];
      const start = new Date(p.display_at);
      return [
        {
          start,
          end: new Date(start.getTime() + p.forecast_duration * HOUR_MS),
          mph: toMph(v, OPENSNOW_WIND_UNIT),
        },
      ];
    });
  return { sustained: series('wind_speed'), gust: series('wind_gust_speed') };
}
