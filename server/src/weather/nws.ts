import { z } from 'zod';
import { toMph, type WindPeriod, type WindReading } from './units.js';

/** An ISO-8601 instant with an offset, as NWS sends them; anything else is rejected. */
const Instant = z.string().datetime({ offset: true });

const Series = z.object({
  uom: z.string(),
  values: z.array(z.object({ validTime: z.string(), value: z.number().nullable() })),
});

const Grid = z.object({
  properties: z.object({ updateTime: Instant, windSpeed: Series, windGust: Series }),
});

export interface NwsGrid {
  updatedAt: Date;
  sustained: WindPeriod[];
  gust: WindPeriod[];
}

const DURATION = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/;

/** Parses NWS `validTime` ("2026-12-08T12:00:00+00:00/PT2H") into a start and end. */
function parseValidTime(validTime: string): { start: Date; end: Date } {
  const [startText, duration] = validTime.split('/');
  const m = duration ? DURATION.exec(duration) : null;
  const start = Instant.safeParse(startText).success ? new Date(startText!) : new Date(NaN);
  const minutes = m ? Number(m[1] ?? 0) * 1440 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : 0;
  if (!m || minutes === 0 || Number.isNaN(start.getTime()))
    throw new Error(`bad NWS validTime "${validTime}"`);
  return { start, end: new Date(start.getTime() + minutes * 60_000) };
}

function periods(series: z.infer<typeof Series>): WindPeriod[] {
  return series.values
    .filter((v): v is { validTime: string; value: number } => v.value !== null)
    .map((v) => ({ ...parseValidTime(v.validTime), mph: toMph(v.value, series.uom) }));
}

/** `forecastGridData` response → sustained and gust forecasts in mph. */
export function parseNwsGrid(raw: unknown): NwsGrid {
  const p = Grid.parse(raw).properties;
  return {
    updatedAt: new Date(p.updateTime),
    sustained: periods(p.windSpeed),
    gust: periods(p.windGust),
  };
}

const Quantity = z.object({ unitCode: z.string(), value: z.number().nullable() });
const Observation = z.object({
  properties: z.object({
    timestamp: Instant,
    windSpeed: Quantity,
    windGust: Quantity,
    rawMessage: z.string().nullable().optional(),
  }),
});

/**
 * The METAR wind group: direction (or VRB), speed, optional gust, unit, e.g. "22015G18KT"
 * (KBDU reports in fixtures/weather/20261211T2114Z/nws-kbdu-recent.json). The METAR is in the
 * report as soon as it is published; NWS's decoded windSpeed/windGust can lag it by half an hour.
 */
const METAR_WIND = /\s(?:\d{3}|VRB)(\d{2,3})(?:G(\d{2,3}))?(KT|MPS)\s/;
/** METAR units as the WMO codes toMph knows. */
const METAR_UNIT = { KT: 'wmoUnit:kn', MPS: 'wmoUnit:m_s-1' } as const;

function metarWind(raw: string | null | undefined): Omit<WindReading, 'at'> | null {
  const m = METAR_WIND.exec(` ${raw ?? ''} `);
  if (!m) return null;
  const unit = METAR_UNIT[m[3] as keyof typeof METAR_UNIT];
  return {
    sustainedMph: toMph(Number(m[1]), unit),
    gustMph: m[2] === undefined ? null : toMph(Number(m[2]), unit),
  };
}

const mphOf = (q: z.infer<typeof Quantity>) =>
  q.value === null ? null : toMph(q.value, q.unitCode);

const Observations = z.object({ features: z.array(z.unknown()) });

/**
 * `stations/{id}/observations?limit=N` response → the newest report that has a wind value, or
 * null. NWS publishes a report before its wind passes QC, so the newest can have windSpeed null
 * (KBDU at 2026-12-09T02:08Z; recorded list in fixtures/weather/20261209T0214Z).
 */
export function parseNwsRecentObservations(raw: unknown): WindReading | null {
  // One malformed report is skipped, not allowed to discard the rest.
  const readings = Observations.parse(raw).features.flatMap((f) => {
    try {
      return [parseNwsObservation(f)];
    } catch {
      return [];
    }
  });
  const withWind = readings.filter(hasWind);
  withWind.sort((a, b) => b.at.getTime() - a.at.getTime());
  return withWind[0] ?? null;
}

/** A report counts as measured wind if either value is present, so a gust is never dropped. */
export const hasWind = (r: WindReading): boolean => r.sustainedMph !== null || r.gustMph !== null;

/**
 * `stations/{id}/observations/latest` response → measured wind. Decoded values win; a value NWS
 * has not decoded yet comes from the report's METAR.
 */
export function parseNwsObservation(raw: unknown): WindReading {
  const p = Observation.parse(raw).properties;
  const metar = metarWind(p.rawMessage);
  return {
    at: new Date(p.timestamp),
    sustainedMph: mphOf(p.windSpeed) ?? metar?.sustainedMph ?? null,
    gustMph: mphOf(p.windGust) ?? metar?.gustMph ?? null,
  };
}

/**
 * NWS event names that count as a wind alert, as they appear in the recorded nationwide sample
 * (server/test/fixtures/weather/20261209T0053Z/nws-alerts-wind-sample.json).
 */
export const WIND_ALERT_EVENTS = ['Wind Advisory', 'High Wind Watch', 'High Wind Warning'] as const;

export interface WindAlert {
  event: string;
  onset: Date;
  ends: Date;
}

const Alerts = z.object({
  features: z.array(
    z.object({
      properties: z.object({
        event: z.string(),
        status: z.string(),
        messageType: z.string(),
        onset: Instant.nullable().optional(),
        effective: Instant.nullable().optional(),
        ends: Instant.nullable().optional(),
        expires: Instant.nullable().optional(),
      }),
    }),
  ),
});

/** `alerts/active` response → live wind alerts (not tests, not cancellations). */
export function parseNwsAlerts(raw: unknown): WindAlert[] {
  const wind = new Set<string>(WIND_ALERT_EVENTS);
  return Alerts.parse(raw)
    .features.map((f) => f.properties)
    .filter((p) => wind.has(p.event) && p.status === 'Actual' && p.messageType !== 'Cancel')
    .map((p) => {
      const onset = p.onset ?? p.effective;
      const ends = p.ends ?? p.expires;
      if (!onset || !ends) throw new Error(`wind alert "${p.event}" has no time span`);
      return { event: p.event, onset: new Date(onset), ends: new Date(ends) };
    });
}
