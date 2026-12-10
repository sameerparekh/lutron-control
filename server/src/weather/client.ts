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
import { parseOpenSnow } from './openSnow.js';
import type { WindPeriod, WindReading } from './units.js';

/** The subset of the global fetch the client uses; injected so tests fake the network. */
export type Fetch = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<Response>;

/** Everything the rule needs to know about the wind, from whichever source answered. */
export interface WindSnapshot {
  source: 'opensnow' | 'nws' | 'open-meteo';
  fetchedAt: Date;
  /** When the source issued this forecast; null when the source doesn't say (OpenSnow, Open-Meteo). */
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
  /**
   * Why each forecast source tried before `source` was skipped, in order (error messages, with
   * any API key redacted). Empty when the first source answered.
   */
  skipped: string[];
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
  /**
   * OpenSnow point forecast, tried before NWS; null leaves it off (config: OPENSNOW_API_KEY,
   * OPENSNOW_ELEVATION_FT). NWS still supplies alerts and the measured wind either way.
   */
  openSnow?: { apiKey: string; elevationFt: number } | null;
  /** Makes the abort signal for a request's timeout; injected so tests fire it explicitly. */
  timeoutSignal?: (ms: number) => AbortSignal;
}

const NWS = 'https://api.weather.gov';
const OPENSNOW = 'https://api.opensnow.com';
/** The API's maximum (0-24); with the current hour it covers any WIND_LOOKAHEAD_MINUTES (≤ 24 h). */
const OPENSNOW_HOURS = 24;

/** Keeps an API key out of error messages, which are logged and shown on the status page. */
const redact = (url: string) => url.replace(/([?&]api_key=)[^&]*/, '$1REDACTED');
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
  openSnow = null,
  timeoutSignal = (ms) => AbortSignal.timeout(ms),
}: WeatherClientDeps) {
  const point = `${location.latitude},${location.longitude}`;
  let grid: { url: string; lookedUpAt: number } | undefined;

  async function getJson(url: string, nws: boolean): Promise<unknown> {
    const headers: Record<string, string> = nws
      ? { 'User-Agent': userAgent, Accept: 'application/geo+json' }
      : {};
    const res = await fetch(url, { headers, signal: timeoutSignal(requestTimeoutMs) });
    if (!res.ok) throw new Error(`${redact(url)} answered ${res.status}`);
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

  async function openSnowForecast() {
    if (!openSnow) throw new Error('OpenSnow is off');
    // The API takes lng,lat rounded to 4 decimals and requires the elevation.
    const q = new URLSearchParams({
      v: '1',
      api_key: openSnow.apiKey,
      elev: String(openSnow.elevationFt),
      units: 'imperial',
      current: 'true',
      hours: String(OPENSNOW_HOURS),
    });
    const at = `${location.longitude.toFixed(4)},${location.latitude.toFixed(4)}`;
    return parseOpenSnow(await getJson(`${OPENSNOW}/forecast/${at}?${q}`, false));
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
      // NWS alerts and the measured wind are read whichever source forecasts, so a wind warning
      // or a measured gust still counts when OpenSnow reads calm.
      const [forecast, measured, alerts] = await Promise.all([
        forecastInOrder(),
        orNull(measuredWind()),
        orNull(getJson(`${NWS}/alerts/active?point=${point}`, true).then(parseNwsAlerts)),
      ]);
      return { fetchedAt, ...forecast, measured, alerts };
    },
  };

  type Forecast = Pick<
    WindSnapshot,
    'source' | 'forecastIssuedAt' | 'sustained' | 'gust' | 'modelledCurrent' | 'skipped'
  >;

  /** OpenSnow (when configured), then NWS, then Open-Meteo; throws only when all fail. */
  async function forecastInOrder(): Promise<Forecast> {
    const failures: unknown[] = [];
    const skipped = () => failures.map((e) => (e instanceof Error ? e.message : String(e)));
    if (openSnow) {
      try {
        const f = await openSnowForecast();
        return {
          source: 'opensnow',
          forecastIssuedAt: null,
          ...pick(f),
          modelledCurrent: null,
          skipped: [],
        };
      } catch (e) {
        failures.push(e);
      }
    }
    try {
      const f = await nwsForecast();
      return {
        source: 'nws',
        forecastIssuedAt: f.updatedAt,
        ...pick(f),
        modelledCurrent: null,
        skipped: skipped(),
      };
    } catch (e) {
      failures.push(e);
    }
    try {
      const f = await openMeteo();
      return {
        source: 'open-meteo',
        forecastIssuedAt: null,
        ...pick(f),
        modelledCurrent: f.current,
        skipped: skipped(),
      };
    } catch (e) {
      failures.push(e);
    }
    throw new Error('no forecast source answered', { cause: failures });
  }
}

const pick = (f: { sustained: WindPeriod[]; gust: WindPeriod[] }) => ({
  sustained: f.sustained,
  gust: f.gust,
});
