import { z } from 'zod';
import type { ScheduleConfig } from './rules/schedule.js';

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
  /** A forecast issued longer ago than this counts as stale data, even if the fetch succeeded. */
  WEATHER_FORECAST_MAX_AGE_MINUTES: minutes(720),
  /**
   * The owner's Lutron app program, mirrored so the server never turns the outlet on outside it
   * (docs/plan.md). Defaults are the program confirmed on 2026-12-09.
   */
  SCHEDULE_TIME_ZONE: z
    .string()
    .refine(validTimeZone, 'must be an IANA time zone like America/Denver')
    .default('America/Denver'),
  /** When the program turns the outlet on, in minutes relative to sunrise (within ±12 h). */
  SCHEDULE_ON_SUNRISE_OFFSET_MINUTES: z.coerce.number().int().min(-720).max(720).default(-60),
  /** When the program turns the outlet off, local 24-hour time. */
  SCHEDULE_OFF_LOCAL_TIME: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM, 24-hour')
    .default('22:00'),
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
  weatherRequestTimeoutMs: number;
  dryRun: boolean;
  wind: WindConfig;
  schedule: ScheduleConfig;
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
  const stale = field('WEATHER_STALE_FAILSAFE_MINUTES');
  const lookahead = field('WIND_LOOKAHEAD_MINUTES');
  if (stale !== undefined && lookahead !== undefined && stale > lookahead) {
    problems.push('WEATHER_STALE_FAILSAFE_MINUTES: must not exceed WIND_LOOKAHEAD_MINUTES');
  }
  const timeout = field('WEATHER_REQUEST_TIMEOUT_SECONDS');
  const poll = field('WEATHER_POLL_MINUTES');
  if (timeout !== undefined && poll !== undefined && 3 * timeout >= poll * 60) {
    problems.push(
      'WEATHER_REQUEST_TIMEOUT_SECONDS: three timeouts (points, grid, fallback) must fit in WEATHER_POLL_MINUTES',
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
    weatherRequestTimeoutMs: e.WEATHER_REQUEST_TIMEOUT_SECONDS * 1000,
    dryRun: e.DRY_RUN === 'true',
    wind: {
      offGustMph: e.WIND_OFF_GUST_MPH,
      offSustainedMph: e.WIND_OFF_SUSTAINED_MPH,
      onGustMph: e.WIND_ON_GUST_MPH,
      onSustainedMph: e.WIND_ON_SUSTAINED_MPH,
      lookaheadMinutes: e.WIND_LOOKAHEAD_MINUTES,
      minOffMinutes: e.WIND_MIN_OFF_MINUTES,
      staleFailsafeMinutes: e.WEATHER_STALE_FAILSAFE_MINUTES,
      pollMinutes: e.WEATHER_POLL_MINUTES,
      measuredMaxAgeMinutes: e.WIND_MEASURED_MAX_AGE_MINUTES,
      forecastMaxAgeMinutes: e.WEATHER_FORECAST_MAX_AGE_MINUTES,
    },
    schedule: {
      timeZone: e.SCHEDULE_TIME_ZONE,
      onSunriseOffsetMinutes: e.SCHEDULE_ON_SUNRISE_OFFSET_MINUTES,
      offLocalTime: {
        hour: Number(e.SCHEDULE_OFF_LOCAL_TIME.slice(0, 2)),
        minute: Number(e.SCHEDULE_OFF_LOCAL_TIME.slice(3)),
      },
      latitude: e.LATITUDE,
      longitude: e.LONGITUDE,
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
