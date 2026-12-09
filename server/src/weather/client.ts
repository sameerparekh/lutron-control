import { z } from 'zod';
import type { Clock } from '../clock.js';
import {
  parseNwsAlerts,
  parseNwsGrid,
  parseNwsObservation,
  parseNwsRecentObservations,
  hasWind,
  type WindAlert,
} from './nws.js';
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
  /** Latest measured wind at the NWS station, or null if it couldn't be read. */
  measured: WindReading | null;
  /**
   * Open-Meteo's modelled current wind, present only when NWS fell back to it. Kept apart from
   * `measured` so a measured gust is never dropped for a newer modelled one; `decide` judges each.
   */
  modelledCurrent: WindReading | null;
  /** Active wind alerts for the point; null means unknown (the alerts call failed), not "none". */
  alerts: WindAlert[] | null;
}

export interface WeatherClientDeps {
  fetch: Fetch;
  clock: Clock;
  location: { latitude: number; longitude: number };
  userAgent: string;
  /** NWS observation station id (config: NWS_OBSERVATION_STATION). */
  station: string;
  /** Per-request timeout (config: WEATHER_REQUEST_TIMEOUT_SECONDS). */
  requestTimeoutMs: number;
  /** Makes the abort signal for a request's timeout; injected so tests fire it explicitly. */
  timeoutSignal?: (ms: number) => AbortSignal;
}

const NWS = 'https://api.weather.gov';
/**
 * Reports to look back through when the latest has no wind value. KBDU reports every 20 min, so
 * 12 cover about 4 h (fixtures/weather/20261209T0214Z/nws-kbdu-recent.json): comfortably more
 * than WIND_MEASURED_MAX_AGE_MINUTES (90), past which decide() ignores a reading anyway.
 */
const RECENT_OBSERVATIONS = 12;

/**
 * How long the /points lookup is reused. NWS: "the office and gridX/gridY values can
 * occasionally change", so re-check periodically
 * (https://www.weather.gov/documentation/services-web-api). Daily is our choice.
 */
const GRID_LOOKUP_TTL_MS = 24 * 3_600_000;

const Points = z.object({ properties: z.object({ forecastGridData: z.string().url() }) });

export function createWeatherClient({
  fetch,
  clock,
  location,
  userAgent,
  station,
  requestTimeoutMs,
  timeoutSignal = (ms) => AbortSignal.timeout(ms),
}: WeatherClientDeps) {
  const point = `${location.latitude},${location.longitude}`;
  let grid: { url: string; lookedUpAt: number } | undefined;

  async function getJson(url: string, nws: boolean): Promise<unknown> {
    const headers: Record<string, string> = nws
      ? { 'User-Agent': userAgent, Accept: 'application/geo+json' }
      : {};
    const res = await fetch(url, { headers, signal: timeoutSignal(requestTimeoutMs) });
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

  /** Latest report; if its wind has not passed QC yet, the newest recent one that has a value. */
  async function measuredWind(): Promise<WindReading> {
    const latest = parseNwsObservation(
      await getJson(`${NWS}/stations/${station}/observations/latest`, true),
    );
    if (hasWind(latest)) return latest;
    const recent = await orNull(
      getJson(`${NWS}/stations/${station}/observations?limit=${RECENT_OBSERVATIONS}`, true).then(
        parseNwsRecentObservations,
      ),
    );
    return recent ?? latest;
  }

  return {
    /** Fetches a fresh snapshot. Throws only when no forecast source answered. */
    async fetch(): Promise<WindSnapshot> {
      const fetchedAt = clock.now();
      const [forecast, measured, alerts] = await Promise.all([
        nwsForecast().catch((e: unknown) => ({ failed: e })),
        orNull(measuredWind()),
        orNull(getJson(`${NWS}/alerts/active?point=${point}`, true).then(parseNwsAlerts)),
      ]);
      if (!('failed' in forecast)) {
        return {
          source: 'nws',
          fetchedAt,
          forecastIssuedAt: forecast.updatedAt,
          ...pick(forecast),
          measured,
          modelledCurrent: null,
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
        measured,
        modelledCurrent: fallback.current,
        alerts,
      };
    },
  };
}

const pick = (f: { sustained: WindPeriod[]; gust: WindPeriod[] }) => ({
  sustained: f.sustained,
  gust: f.gust,
});
