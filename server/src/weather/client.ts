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
  source: 'open-meteo' | 'nws';
  fetchedAt: Date;
  /**
   * When the source issued this forecast: the NWS grid's updateTime, or the initialisation time of
   * the HRRR run Open-Meteo serves (if that can't be read, Open-Meteo isn't used).
   */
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
  /** Makes the abort signal for a request's timeout; injected so tests fire it explicitly. */
  timeoutSignal?: (ms: number) => AbortSignal;
}

const NWS = 'https://api.weather.gov';
/**
 * Open-Meteo model for the primary forecast: NOAA's HRRR, 3 km, a new run every hour
 * (https://open-meteo.com/en/docs/gfs-api). Chosen 2026-12-11: the NWS grid forecast is issued
 * about every 12 h and under-called that morning's gusts (11 mph forecast vs 21 measured at KBDU,
 * which HRRR matched). HRRR is to be replaced by RRFS; if this id stops answering, NWS takes over
 * and the status page lists why.
 */
export const OPEN_METEO_MODEL = 'ncep_hrrr_conus';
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

/** Open-Meteo's metadata for the model (fixtures/weather/20261211T2114Z/open-meteo-hrrr-meta.json). */
const ModelMeta = z.object({ last_run_initialisation_time: z.number().int().positive() });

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

  const orNull = <T>(p: Promise<T>): Promise<T | null> => p.catch(() => null);

  async function openMeteo() {
    const q = new URLSearchParams({
      latitude: String(location.latitude),
      longitude: String(location.longitude),
      hourly: 'wind_speed_10m,wind_gusts_10m',
      current: 'wind_speed_10m,wind_gusts_10m',
      wind_speed_unit: 'mph',
      forecast_days: '2',
      timezone: 'UTC',
      models: OPEN_METEO_MODEL,
    });
    // Both must answer: without the run time a stalled run would go unnoticed, so NWS takes over.
    const [forecast, meta] = await Promise.all([
      getJson(`https://api.open-meteo.com/v1/forecast?${q}`, false).then(parseOpenMeteo),
      getJson(`https://api.open-meteo.com/data/${OPEN_METEO_MODEL}/static/meta.json`, false).then(
        (m) => ModelMeta.parse(m),
      ),
    ]);
    return { ...forecast, issuedAt: new Date(meta.last_run_initialisation_time * 1000) };
  }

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
      // or a measured gust still counts when the model reads calm.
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

  /** Open-Meteo (HRRR), then NWS; throws only when both fail. */
  async function forecastInOrder(): Promise<Forecast> {
    const failures: unknown[] = [];
    const skipped = () => failures.map((e) => (e instanceof Error ? e.message : String(e)));
    try {
      const f = await openMeteo();
      return {
        source: 'open-meteo',
        forecastIssuedAt: f.issuedAt,
        ...pick(f),
        modelledCurrent: f.current,
        skipped: [],
      };
    } catch (e) {
      failures.push(e);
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
    throw new Error('no forecast source answered', { cause: failures });
  }
}

const pick = (f: { sustained: WindPeriod[]; gust: WindPeriod[] }) => ({
  sustained: f.sustained,
  gust: f.gust,
});
