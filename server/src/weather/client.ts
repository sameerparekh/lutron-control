import { z } from 'zod';
import type { Clock } from '../clock.js';
import { parseNwsAlerts, parseNwsGrid, parseNwsObservation, type WindAlert } from './nws.js';
import { parseOpenMeteo } from './openMeteo.js';
import type { WindPeriod, WindReading } from './units.js';

/** The subset of the global fetch the client uses; injected so tests fake the network. */
export type Fetch = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<Response>;

/** Everything the rule needs to know about the wind, from whichever source answered. */
export interface WindSnapshot {
  source: 'nws' | 'open-meteo';
  fetchedAt: Date;
  /** When the source issued this forecast; null when the source doesn't say (Open-Meteo). */
  forecastIssuedAt: Date | null;
  sustained: WindPeriod[];
  gust: WindPeriod[];
  /** Latest measured wind, or null if no observation could be read. */
  observation: WindReading | null;
  /** Active wind alerts for the point; null means unknown (the alerts call failed), not "none". */
  alerts: WindAlert[] | null;
}

export interface WeatherClientDeps {
  fetch: Fetch;
  clock: Clock;
  location: { latitude: number; longitude: number };
  userAgent: string;
  /** Per-request timeout, so a hung call falls back instead of holding up the poll. */
  requestTimeoutMs?: number;
}

const NWS = 'https://api.weather.gov';
/** Boulder Municipal Airport, the observation station closest to the house. */
const OBSERVATION_STATION = 'KBDU';

/** Default per-request timeout. NWS usually answers in about a second. */
const REQUEST_TIMEOUT_MS = 15_000;
/** NWS says a point's grid can change, so the /points lookup is refreshed daily. */
const GRID_LOOKUP_TTL_MS = 24 * 3_600_000;

const Points = z.object({ properties: z.object({ forecastGridData: z.string().url() }) });

export function createWeatherClient({
  fetch,
  clock,
  location,
  userAgent,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
}: WeatherClientDeps) {
  const point = `${location.latitude},${location.longitude}`;
  let grid: { url: string; lookedUpAt: number } | undefined;

  async function getJson(url: string, nws: boolean): Promise<unknown> {
    const headers: Record<string, string> = nws
      ? { 'User-Agent': userAgent, Accept: 'application/geo+json' }
      : {};
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(requestTimeoutMs) });
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    return res.json();
  }

  async function nwsForecast() {
    const now = clock.now().getTime();
    if (!grid || now - grid.lookedUpAt >= GRID_LOOKUP_TTL_MS) {
      const points = Points.parse(await getJson(`${NWS}/points/${point}`, true));
      grid = { url: points.properties.forecastGridData, lookedUpAt: now };
    }
    try {
      return parseNwsGrid(await getJson(grid.url, true));
    } catch (e) {
      grid = undefined; // the grid may have moved; look it up again next time
      throw e;
    }
  }

  async function openMeteo() {
    const q = new URLSearchParams({
      latitude: String(location.latitude),
      longitude: String(location.longitude),
      hourly: 'wind_speed_10m,wind_gusts_10m',
      current: 'wind_speed_10m,wind_gusts_10m',
      wind_speed_unit: 'mph',
      forecast_days: '2',
      timezone: 'UTC',
    });
    return parseOpenMeteo(await getJson(`https://api.open-meteo.com/v1/forecast?${q}`, false));
  }

  const orNull = <T>(p: Promise<T>): Promise<T | null> => p.catch(() => null);

  return {
    /** Fetches a fresh snapshot. Throws only when no forecast source answered. */
    async fetch(): Promise<WindSnapshot> {
      const fetchedAt = clock.now();
      const [forecast, observation, alerts] = await Promise.all([
        nwsForecast().catch((e: unknown) => ({ failed: e })),
        orNull(
          getJson(`${NWS}/stations/${OBSERVATION_STATION}/observations/latest`, true).then(
            parseNwsObservation,
          ),
        ),
        orNull(getJson(`${NWS}/alerts/active?point=${point}`, true).then(parseNwsAlerts)),
      ]);
      if (!('failed' in forecast)) {
        return {
          source: 'nws',
          fetchedAt,
          forecastIssuedAt: forecast.updatedAt,
          ...pick(forecast),
          observation,
          alerts,
        };
      }
      let fallback;
      try {
        fallback = await openMeteo();
      } catch (e) {
        throw new Error('no forecast source answered', { cause: [forecast.failed, e] });
      }
      return {
        source: 'open-meteo',
        fetchedAt,
        forecastIssuedAt: null,
        ...pick(fallback),
        observation: observation ?? fallback.current,
        alerts,
      };
    },
  };
}

const pick = (f: { sustained: WindPeriod[]; gust: WindPeriod[] }) => ({
  sustained: f.sustained,
  gust: f.gust,
});
