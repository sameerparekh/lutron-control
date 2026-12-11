import { z } from 'zod';
import type { EventTime } from './rules/schedule.js';

/** Sanity ceiling for any wind threshold; anything above is a typo, not a setting. */
const MAX_MPH = 200;
/** Sanity ceiling for any timing setting: one day. */
const MAX_MINUTES = 24 * 60;

const mph = (fallback: number) => z.coerce.number().positive().max(MAX_MPH).default(fallback);
const minutes = (fallback: number) =>
  z.coerce.number().int().positive().max(MAX_MINUTES).default(fallback);
/** z.coerce.number() reads '' and ' ' as 0; a blank coordinate must be an error instead. */
const coordinate = (limit: number) =>
  z.string().trim().min(1, 'is required').pipe(z.coerce.number().min(-limit).max(limit));

const SERVER_ON = /^(?:(none)|(sunrise|sunset)(?:([+-])(\d{1,3}))?|([01]\d|2[0-3]):([0-5]\d))$/;
/** "none", "sunrise-60" / "sunset+30" (offset in minutes, up to 999), or a local "HH:MM". */
const serverOnAt = z
  .string()
  .regex(SERVER_ON, 'must be none, sunrise or sunset with an optional ±minutes, or HH:MM')
  .transform((v): EventTime | null => {
    const m = SERVER_ON.exec(v)!;
    if (m[1]) return null;
    if (m[2]) {
      const minutes = Number(m[4] ?? 0);
      return {
        kind: m[2] as 'sunrise' | 'sunset',
        offsetMinutes: m[3] === '-' ? -minutes : minutes,
      };
    }
    return { kind: 'fixed', hour: Number(m[5]), minute: Number(m[6]) };
  });

/**
 * Environment config, validated once at boot. Missing or invalid values crash startup with
 * every problem listed at once (docs/process/no-dark-by-default.md). Every threshold and
 * timing lives here and nowhere else (docs/process/single-source-of-truth.md); the reasons
 * for the defaults are in docs/plan.md.
 */
const EnvSchema = z.object({
  /** Caséta Smart Bridge address on the LAN. */
  LUTRON_BRIDGE_HOST: z.string().min(1),
  /** LEAP port on the bridge; 8081 on every Caséta Smart Bridge. Overridden only by tests. */
  LUTRON_BRIDGE_PORT: z.coerce.number().int().min(1).max(65535).default(8081),
  /** How long the TLS connect, and then each LEAP request, may wait for the bridge. */
  LUTRON_REQUEST_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(60).default(10),
  /** How often to retry a dropped bridge connection. */
  LUTRON_RECONNECT_CHECK_SECONDS: z.coerce.number().int().min(5).max(3600).default(60),
  /** Directory with the LEAP pairing output (client.crt, client.key, bridge-ca.crt). */
  LUTRON_CERT_DIR: z.string().min(1),
  /** Zone name of the outlet that powers the inflatables. Unknown to the bridge = boot failure. */
  LUTRON_ZONE_NAME: z.string().min(1),
  LATITUDE: coordinate(90),
  LONGITUDE: coordinate(180),
  /**
   * NWS station whose measured wind is checked, e.g. KBDU (Boulder Municipal Airport). The
   * 4-character pattern is our own sanity check, matching ids like KBDU.
   */
  NWS_OBSERVATION_STATION: z
    .string()
    .regex(/^[A-Z0-9]{4}$/, 'must be a 4-character station id like KBDU'),
  /**
   * Per-request timeout for weather calls, so a hung call falls back instead of holding up the
   * poll. Three in a row (points lookup, grid, then the fallback) must fit in one poll
   * interval; checked below. The 120 s cap is a sanity ceiling: no weather API needs longer.
   */
  WEATHER_REQUEST_TIMEOUT_SECONDS: z.coerce.number().int().positive().max(120).default(15),
  /** api.weather.gov rejects requests without an identifying User-Agent. */
  NWS_USER_AGENT: z.string().min(1),
  /** Explicit flag, logged at startup: log decisions without sending commands. */
  DRY_RUN: z.enum(['true', 'false']).default('true'),
  /** Turn off at or above this gust speed, forecast or measured. */
  WIND_OFF_GUST_MPH: mph(20),
  /** Turn off at or above this sustained speed, forecast or measured. */
  WIND_OFF_SUSTAINED_MPH: mph(15),
  /** Restore only below this gust speed (hysteresis; must be below WIND_OFF_GUST_MPH). */
  WIND_ON_GUST_MPH: mph(15),
  /** Restore only below this sustained speed (must be below WIND_OFF_SUSTAINED_MPH). */
  WIND_ON_SUSTAINED_MPH: mph(10),
  /** How far ahead the forecast is checked. */
  WIND_LOOKAHEAD_MINUTES: minutes(180),
  /**
   * How far ahead the forecast must be below the restore thresholds to turn back on. Shorter
   * than WIND_LOOKAHEAD_MINUTES on purpose (owner, 2026-12-10): a forecast gust two hours out
   * that is above the restore but below the shutoff threshold shouldn't keep the outlet off now.
   * Shutoff still looks the full WIND_LOOKAHEAD_MINUTES ahead. Must not exceed it (checked below).
   */
  WIND_RESTORE_LOOKAHEAD_MINUTES: minutes(60),
  /** Minimum time off before restoring, so the outlet doesn't flap. */
  WIND_MIN_OFF_MINUTES: minutes(60),
  /**
   * With no fresh weather data for this long, fail safe: turn the outlet off. Must be no longer
   * than the look-ahead, so the last forecast always covered the gap.
   */
  WEATHER_STALE_FAILSAFE_MINUTES: minutes(180),
  /** How often weather is fetched and the rule evaluated. Must be shorter than the failsafe. */
  WEATHER_POLL_MINUTES: minutes(15),
  /** A measured reading older than this is ignored, so an old calm reading never masks wind. */
  WIND_MEASURED_MAX_AGE_MINUTES: minutes(90),
  /**
   * Nearby CWOP home weather stations (server/src/weather/findu.ts) count within this distance of
   * LATITUDE/LONGITUDE. 5 mi is our choice: from downtown Boulder it took in 7 stations on
   * 2026-12-11 (fixtures/weather/20261211T2130Z), without reaching far into the foothills.
   */
  NEARBY_STATIONS_RADIUS_MILES: z.coerce.number().positive().max(25).default(5),
  /**
   * A station's report older than this is left out. Ours: the stations in the
   * 2026-12-11 recording had all reported within 15 min.
   */
  NEARBY_STATIONS_MAX_AGE_MINUTES: minutes(20),
  /** The percentile counts only over at least this many stations; fewer, and it's ignored. */
  NEARBY_STATIONS_MIN_COUNT: z.coerce.number().int().min(1).max(50).default(3),
  /**
   * Which percentile of the nearby stations' readings counts (nearest rank; 50 is the median).
   * 75 is the owner's choice (2026-12-11): single home stations are noisy, but the median
   * ignored the windier ones.
   */
  NEARBY_STATIONS_PERCENTILE: z.coerce.number().int().min(1).max(100).default(75),
  /** A forecast issued longer ago than this counts as stale data, even if the fetch succeeded. */
  WEATHER_FORECAST_MAX_AGE_MINUTES: minutes(720),
  /**
   * The schedule itself is read from the bridge (server/src/lutron/schedule.ts). Its astronomic
   * events are placed in time here, in this zone at LATITUDE/LONGITUDE.
   */
  SCHEDULE_TIME_ZONE: z
    .string()
    .refine(validTimeZone, 'must be an IANA time zone like America/Denver')
    .default('America/Denver'),
  /** How often to re-read the schedule from the bridge, so an edit in the Lutron app is seen. */
  SCHEDULE_REFRESH_MINUTES: minutes(60),
  /**
   * The server's own daily turn-on, alongside the Lutron schedule: it opens the schedule window
   * like a Lutron "on" event, and the server turns the outlet on then unless the wind is over a
   * shutoff threshold; if it is, the outlet comes on once calm, as after any wind shutoff.
   * Required, so "none" is a stated choice: sunrise-60, sunset+30, 06:30 (SCHEDULE_TIME_ZONE) or none.
   */
  SERVER_ON_AT: serverOnAt,
  /**
   * How long after its time the server still acts on its turn-on, e.g. after a restart. Past it,
   * the turn-on is skipped: the server can't tell whether someone turned the outlet off on purpose.
   */
  SERVER_ON_GRACE_MINUTES: minutes(60),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  /**
   * Where the server keeps what must survive a restart: that it turned the outlet off (the hold),
   * so it can still turn it back on after an auto-update. The Docker image sets /data.
   */
  STATE_DIR: z.string().min(1),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
});

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export interface WindConfig {
  offGustMph: number;
  offSustainedMph: number;
  onGustMph: number;
  onSustainedMph: number;
  lookaheadMinutes: number;
  restoreLookaheadMinutes: number;
  minOffMinutes: number;
  staleFailsafeMinutes: number;
  pollMinutes: number;
  measuredMaxAgeMinutes: number;
  forecastMaxAgeMinutes: number;
}

export interface Config {
  lutron: LutronConnectionConfig & { zoneName: string };
  location: { latitude: number; longitude: number };
  nwsUserAgent: string;
  observationStation: string;
  nearby: { radiusMiles: number; maxAgeMinutes: number; minStations: number; percentile: number };
  weatherRequestTimeoutMs: number;
  dryRun: boolean;
  wind: WindConfig;
  schedule: { timeZone: string; latitude: number; longitude: number; refreshMinutes: number };
  /** `text` is SERVER_ON_AT as configured, for the status page. */
  serverOn: { at: EventTime | null; text: string; graceMinutes: number };
  host: string;
  port: number;
  logLevel: z.infer<typeof EnvSchema>['LOG_LEVEL'];
  stateDir: string;
}

export interface LutronConnectionConfig {
  bridgeHost: string;
  bridgePort: number;
  certDir: string;
  requestTimeoutMs: number;
  /** How often main reopens a dropped bridge connection, so pushes resume between polls. */
  reconnectCheckMs: number;
}

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const parsed = EnvSchema.safeParse(env);
  const problems: string[] = parsed.success
    ? []
    : parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
  // Cross-field rules run on whatever parsed, so boot lists every problem at once.
  const field = (key: keyof z.infer<typeof EnvSchema>): number | undefined => {
    const r = EnvSchema.shape[key].safeParse(env[key]);
    return r.success && typeof r.data === 'number' ? r.data : undefined;
  };
  const below = (
    lower: keyof z.infer<typeof EnvSchema>,
    upper: keyof z.infer<typeof EnvSchema>,
  ) => {
    const a = field(lower);
    const b = field(upper);
    if (a !== undefined && b !== undefined && a >= b)
      problems.push(`${lower}: must be below ${upper}`);
  };
  below('WIND_ON_GUST_MPH', 'WIND_OFF_GUST_MPH');
  below('WIND_ON_SUSTAINED_MPH', 'WIND_OFF_SUSTAINED_MPH');
  below('WEATHER_POLL_MINUTES', 'WEATHER_STALE_FAILSAFE_MINUTES');
  const restoreLookahead = field('WIND_RESTORE_LOOKAHEAD_MINUTES');
  const lookahead = field('WIND_LOOKAHEAD_MINUTES');
  if (restoreLookahead !== undefined && lookahead !== undefined && restoreLookahead > lookahead) {
    problems.push('WIND_RESTORE_LOOKAHEAD_MINUTES: must not exceed WIND_LOOKAHEAD_MINUTES');
  }
  const stale = field('WEATHER_STALE_FAILSAFE_MINUTES');
  if (stale !== undefined && lookahead !== undefined && stale > lookahead) {
    problems.push('WEATHER_STALE_FAILSAFE_MINUTES: must not exceed WIND_LOOKAHEAD_MINUTES');
  }
  const timeout = field('WEATHER_REQUEST_TIMEOUT_SECONDS');
  const poll = field('WEATHER_POLL_MINUTES');
  // Sequential calls in the worst case: Open-Meteo, then the NWS points lookup and grid.
  if (timeout !== undefined && poll !== undefined && 3 * timeout >= poll * 60) {
    problems.push(
      'WEATHER_REQUEST_TIMEOUT_SECONDS: three timeouts (Open-Meteo, NWS points, NWS grid) must fit in WEATHER_POLL_MINUTES',
    );
  }
  if (!parsed.success || problems.length > 0) throw new ConfigError(problems);
  const e = parsed.data;

  return {
    lutron: {
      ...lutronConnection(e),
      zoneName: e.LUTRON_ZONE_NAME,
    },
    location: { latitude: e.LATITUDE, longitude: e.LONGITUDE },
    nwsUserAgent: e.NWS_USER_AGENT,
    observationStation: e.NWS_OBSERVATION_STATION,
    nearby: {
      radiusMiles: e.NEARBY_STATIONS_RADIUS_MILES,
      maxAgeMinutes: e.NEARBY_STATIONS_MAX_AGE_MINUTES,
      minStations: e.NEARBY_STATIONS_MIN_COUNT,
      percentile: e.NEARBY_STATIONS_PERCENTILE,
    },
    weatherRequestTimeoutMs: e.WEATHER_REQUEST_TIMEOUT_SECONDS * 1000,
    dryRun: e.DRY_RUN === 'true',
    wind: {
      offGustMph: e.WIND_OFF_GUST_MPH,
      offSustainedMph: e.WIND_OFF_SUSTAINED_MPH,
      onGustMph: e.WIND_ON_GUST_MPH,
      onSustainedMph: e.WIND_ON_SUSTAINED_MPH,
      lookaheadMinutes: e.WIND_LOOKAHEAD_MINUTES,
      restoreLookaheadMinutes: e.WIND_RESTORE_LOOKAHEAD_MINUTES,
      minOffMinutes: e.WIND_MIN_OFF_MINUTES,
      staleFailsafeMinutes: e.WEATHER_STALE_FAILSAFE_MINUTES,
      pollMinutes: e.WEATHER_POLL_MINUTES,
      measuredMaxAgeMinutes: e.WIND_MEASURED_MAX_AGE_MINUTES,
      forecastMaxAgeMinutes: e.WEATHER_FORECAST_MAX_AGE_MINUTES,
    },
    schedule: {
      timeZone: e.SCHEDULE_TIME_ZONE,
      latitude: e.LATITUDE,
      longitude: e.LONGITUDE,
      refreshMinutes: e.SCHEDULE_REFRESH_MINUTES,
    },
    serverOn: {
      at: e.SERVER_ON_AT,
      text: env.SERVER_ON_AT ?? '',
      graceMinutes: e.SERVER_ON_GRACE_MINUTES,
    },
    host: e.HOST,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    stateDir: e.STATE_DIR,
  };
}

function lutronConnection(e: z.infer<typeof LutronSchema>): LutronConnectionConfig {
  return {
    bridgeHost: e.LUTRON_BRIDGE_HOST,
    bridgePort: e.LUTRON_BRIDGE_PORT,
    certDir: e.LUTRON_CERT_DIR,
    requestTimeoutMs: e.LUTRON_REQUEST_TIMEOUT_SECONDS * 1000,
    reconnectCheckMs: e.LUTRON_RECONNECT_CHECK_SECONDS * 1000,
  };
}

const LutronSchema = EnvSchema.pick({
  LUTRON_BRIDGE_HOST: true,
  LUTRON_BRIDGE_PORT: true,
  LUTRON_CERT_DIR: true,
  LUTRON_REQUEST_TIMEOUT_SECONDS: true,
  LUTRON_RECONNECT_CHECK_SECONDS: true,
});

/**
 * Just what it takes to reach the bridge, for the zones CLI, which runs before the outlet's
 * zone name is known. Same fields and defaults as loadConfig: they come from one schema.
 */
export function loadLutronConfig(env: Record<string, string | undefined>): LutronConnectionConfig {
  const parsed = LutronSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
  }
  return lutronConnection(parsed.data);
}
