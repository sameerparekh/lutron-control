import { z } from 'zod';

const mph = (fallback: number) => z.coerce.number().positive().max(200).default(fallback);
const minutes = (fallback: number) =>
  z.coerce
    .number()
    .int()
    .positive()
    .max(24 * 60)
    .default(fallback);

/**
 * Environment config, validated once at boot. Missing or invalid values crash startup with
 * every problem listed at once (docs/process/no-dark-by-default.md). Every threshold and
 * timing lives here and nowhere else (docs/process/single-source-of-truth.md); the reasons
 * for the defaults are in docs/plan.md.
 */
const EnvSchema = z.object({
  /** Caséta Smart Bridge address on the LAN. */
  LUTRON_BRIDGE_HOST: z.string().min(1),
  /** Directory with the LEAP pairing output (client.crt, client.key, bridge-ca.crt). */
  LUTRON_CERT_DIR: z.string().min(1),
  /** Zone name of the outlet that powers the inflatables. Unknown to the bridge = boot failure. */
  LUTRON_ZONE_NAME: z.string().min(1),
  LATITUDE: z.coerce.number().min(-90).max(90),
  LONGITUDE: z.coerce.number().min(-180).max(180),
  /** api.weather.gov rejects requests without an identifying User-Agent. */
  NWS_USER_AGENT: z.string().min(1),
  /** Explicit flag, logged at startup: log decisions without sending commands. */
  DRY_RUN: z.enum(['true', 'false']).default('true'),
  /** Turn off at or above this gust speed, forecast or measured. */
  WIND_OFF_GUST_MPH: mph(25),
  /** Turn off at or above this sustained speed, forecast or measured. */
  WIND_OFF_SUSTAINED_MPH: mph(15),
  /** Restore only below this gust speed (hysteresis; must be below WIND_OFF_GUST_MPH). */
  WIND_ON_GUST_MPH: mph(20),
  /** Restore only below this sustained speed (must be below WIND_OFF_SUSTAINED_MPH). */
  WIND_ON_SUSTAINED_MPH: mph(12),
  /** How far ahead the forecast is checked. */
  WIND_LOOKAHEAD_MINUTES: minutes(180),
  /** Minimum time off before restoring, so the outlet doesn't flap. */
  WIND_MIN_OFF_MINUTES: minutes(60),
  /** With no fresh weather data for this long, fail safe: turn the outlet off. */
  WEATHER_STALE_FAILSAFE_MINUTES: minutes(180),
  /** How often weather is fetched and the rule evaluated. */
  WEATHER_POLL_MINUTES: minutes(15),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
});

export interface WindConfig {
  offGustMph: number;
  offSustainedMph: number;
  onGustMph: number;
  onSustainedMph: number;
  lookaheadMinutes: number;
  minOffMinutes: number;
  staleFailsafeMinutes: number;
  pollMinutes: number;
}

export interface Config {
  lutron: { bridgeHost: string; certDir: string; zoneName: string };
  location: { latitude: number; longitude: number };
  nwsUserAgent: string;
  dryRun: boolean;
  wind: WindConfig;
  host: string;
  port: number;
  logLevel: z.infer<typeof EnvSchema>['LOG_LEVEL'];
}

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
  }
  const e = parsed.data;
  const problems: string[] = [];
  if (e.WIND_ON_GUST_MPH >= e.WIND_OFF_GUST_MPH) {
    problems.push('WIND_ON_GUST_MPH: must be below WIND_OFF_GUST_MPH');
  }
  if (e.WIND_ON_SUSTAINED_MPH >= e.WIND_OFF_SUSTAINED_MPH) {
    problems.push('WIND_ON_SUSTAINED_MPH: must be below WIND_OFF_SUSTAINED_MPH');
  }
  if (problems.length > 0) throw new ConfigError(problems);

  return {
    lutron: {
      bridgeHost: e.LUTRON_BRIDGE_HOST,
      certDir: e.LUTRON_CERT_DIR,
      zoneName: e.LUTRON_ZONE_NAME,
    },
    location: { latitude: e.LATITUDE, longitude: e.LONGITUDE },
    nwsUserAgent: e.NWS_USER_AGENT,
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
    },
    host: e.HOST,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
  };
}
