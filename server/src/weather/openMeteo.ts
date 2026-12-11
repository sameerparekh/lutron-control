import { z } from 'zod';
import { toMph, type WindPeriod, type WindReading } from './units.js';

const Response = z.object({
  utc_offset_seconds: z.number(),
  current_units: z.object({ wind_speed_10m: z.string(), wind_gusts_10m: z.string() }),
  current: z.object({ time: z.string(), wind_speed_10m: z.number(), wind_gusts_10m: z.number() }),
  hourly_units: z.object({ wind_speed_10m: z.string(), wind_gusts_10m: z.string() }),
  hourly: z.object({
    time: z.array(z.string()),
    wind_speed_10m: z.array(z.number().nullable()),
    wind_gusts_10m: z.array(z.number().nullable()),
  }),
});

export interface OpenMeteoWind {
  current: WindReading;
  sustained: WindPeriod[];
  gust: WindPeriod[];
}

const HOUR_MS = 3_600_000;

/** Open-Meteo times are local to `utc_offset_seconds` and carry no zone ("2026-12-09T00:00"). */
function instant(local: string, offsetSeconds: number): Date {
  const asUtc = new Date(`${local}:00Z`);
  if (Number.isNaN(asUtc.getTime())) throw new Error(`bad Open-Meteo time "${local}"`);
  return new Date(asUtc.getTime() - offsetSeconds * 1000);
}

/** Open-Meteo forecast response (wind_speed_unit=mph) → hourly periods and current reading. */
export function parseOpenMeteo(raw: unknown): OpenMeteoWind {
  const r = Response.parse(raw);
  const hourly = (key: 'wind_speed_10m' | 'wind_gusts_10m'): WindPeriod[] =>
    r.hourly.time.flatMap((t, i) => {
      const v = r.hourly[key][i];
      if (v === null || v === undefined) return [];
      const at = instant(t, r.utc_offset_seconds);
      // A gust is the maximum over the hour before its time; a speed is the value at its time
      // (https://open-meteo.com/en/docs/gfs-api), held for the hour after it.
      const start = key === 'wind_gusts_10m' ? new Date(at.getTime() - HOUR_MS) : at;
      return [
        { start, end: new Date(start.getTime() + HOUR_MS), mph: toMph(v, r.hourly_units[key]) },
      ];
    });
  return {
    current: {
      at: instant(r.current.time, r.utc_offset_seconds),
      sustainedMph: toMph(r.current.wind_speed_10m, r.current_units.wind_speed_10m),
      gustMph: toMph(r.current.wind_gusts_10m, r.current_units.wind_gusts_10m),
    },
    sustained: hourly('wind_speed_10m'),
    gust: hourly('wind_gusts_10m'),
  };
}
