import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, loadLutronConfig } from '../src/config.js';

const REQUIRED = {
  LUTRON_BRIDGE_HOST: '192.168.1.20',
  LUTRON_CERT_DIR: '/run/lutron-certs',
  LUTRON_ZONE_NAME: 'Garage Outdoor',
  LATITUDE: '40.015',
  LONGITUDE: '-105.2705',
  NWS_OBSERVATION_STATION: 'KBDU',
  NWS_USER_AGENT: 'lutron-control (github.com/sameerparekh/lutron-control)',
  STATE_DIR: '/var/lib/lutron-control',
};

function problemsOf(env: Record<string, string | undefined>): string {
  try {
    loadConfig(env);
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return (e as ConfigError).problems.join('\n');
  }
  return expect.fail('expected a ConfigError');
}

describe('loadConfig', () => {
  it('reports every missing required value at once', () => {
    const problems = problemsOf({});
    for (const key of Object.keys(REQUIRED)) expect(problems).toContain(key);
  });

  it('applies the conservative wind defaults from docs/plan.md', () => {
    const c = loadConfig(REQUIRED);
    expect(c.wind).toEqual({
      offGustMph: 20,
      offSustainedMph: 15,
      onGustMph: 15,
      onSustainedMph: 10,
      lookaheadMinutes: 180,
      minOffMinutes: 60,
      staleFailsafeMinutes: 180,
      pollMinutes: 15,
      measuredMaxAgeMinutes: 90,
      forecastMaxAgeMinutes: 720,
    });
  });

  it('reads the weather request timeout, defaulting to 15 seconds', () => {
    expect(loadConfig(REQUIRED).weatherRequestTimeoutMs).toBe(15_000);
    expect(
      loadConfig({ ...REQUIRED, WEATHER_REQUEST_TIMEOUT_SECONDS: '5' }).weatherRequestTimeoutMs,
    ).toBe(5_000);
    expect(loadConfig(REQUIRED).observationStation).toBe('KBDU');
  });

  it('requires three request timeouts (points, grid, then the fallback) to fit in one poll', () => {
    const problems = problemsOf({
      ...REQUIRED,
      WEATHER_POLL_MINUTES: '1',
      WEATHER_REQUEST_TIMEOUT_SECONDS: '20',
    });
    expect(problems).toContain('WEATHER_REQUEST_TIMEOUT_SECONDS');
  });

  it("mirrors the owner's Lutron schedule by default: on 1 h before sunrise, off 22:00 Denver", () => {
    expect(loadConfig(REQUIRED).schedule).toEqual({
      timeZone: 'America/Denver',
      onSunriseOffsetMinutes: -60,
      offLocalTime: { hour: 22, minute: 0 },
      latitude: 40.015,
      longitude: -105.2705,
    });
  });

  it('rejects an unknown time zone and a malformed off time', () => {
    const problems = problemsOf({
      ...REQUIRED,
      SCHEDULE_TIME_ZONE: 'Mars/Olympus',
      SCHEDULE_OFF_LOCAL_TIME: '25:00',
    });
    expect(problems).toContain('SCHEDULE_TIME_ZONE');
    expect(problems).toContain('SCHEDULE_OFF_LOCAL_TIME');
  });

  it('rejects a station id that is not an ICAO-style 4-character id', () => {
    expect(problemsOf({ ...REQUIRED, NWS_OBSERVATION_STATION: 'Boulder' })).toContain(
      'NWS_OBSERVATION_STATION',
    );
  });

  it('defaults to dry-run, and only an explicit DRY_RUN=false turns it off', () => {
    expect(loadConfig(REQUIRED).dryRun).toBe(true);
    expect(loadConfig({ ...REQUIRED, DRY_RUN: 'false' }).dryRun).toBe(false);
    expect(problemsOf({ ...REQUIRED, DRY_RUN: 'no' })).toContain('DRY_RUN');
  });

  it('rejects restore thresholds that are not below the shutoff thresholds', () => {
    const problems = problemsOf({
      ...REQUIRED,
      WIND_ON_GUST_MPH: '20',
      WIND_ON_SUSTAINED_MPH: '16',
    });
    expect(problems).toContain('WIND_ON_GUST_MPH');
    expect(problems).toContain('WIND_ON_SUSTAINED_MPH');
  });

  it('rejects coordinates out of range', () => {
    const problems = problemsOf({ ...REQUIRED, LATITUDE: '91', LONGITUDE: 'east' });
    expect(problems).toContain('LATITUDE');
    expect(problems).toContain('LONGITUDE');
  });

  it('binds all interfaces on 8080 by default', () => {
    const c = loadConfig(REQUIRED);
    expect(c.host).toBe('0.0.0.0');
    expect(c.port).toBe(8080);
  });

  it('rejects blank coordinates instead of reading them as 0', () => {
    const problems = problemsOf({ ...REQUIRED, LATITUDE: '', LONGITUDE: ' ' });
    expect(problems).toContain('LATITUDE');
    expect(problems).toContain('LONGITUDE');
  });

  it('reports threshold-order problems together with other invalid values', () => {
    const problems = problemsOf({ ...REQUIRED, PORT: 'abc', WIND_ON_GUST_MPH: '30' });
    expect(problems).toContain('PORT');
    expect(problems).toContain('WIND_ON_GUST_MPH');
  });

  it('requires poll < stale failsafe <= look-ahead, so the forecast always covers a stale gap', () => {
    const tooStale = problemsOf({
      ...REQUIRED,
      WEATHER_STALE_FAILSAFE_MINUTES: '1440',
      WIND_LOOKAHEAD_MINUTES: '60',
    });
    expect(tooStale).toContain('WEATHER_STALE_FAILSAFE_MINUTES');
    const slowPoll = problemsOf({ ...REQUIRED, WEATHER_POLL_MINUTES: '180' });
    expect(slowPoll).toContain('WEATHER_POLL_MINUTES');
  });
});

describe('Lutron connection config', () => {
  it('defaults to the LEAP port 8081 and a 10 s request timeout', () => {
    expect(loadConfig(REQUIRED).lutron).toEqual({
      bridgeHost: '192.168.1.20',
      bridgePort: 8081,
      certDir: '/run/lutron-certs',
      zoneName: 'Garage Outdoor',
      requestTimeoutMs: 10_000,
      reconnectCheckMs: 60_000,
    });
  });

  it('lets the zones CLI start with only the bridge address and certificates', () => {
    expect(
      loadLutronConfig({
        LUTRON_BRIDGE_HOST: '192.168.1.20',
        LUTRON_CERT_DIR: '/c',
        LUTRON_BRIDGE_PORT: '9000',
      }),
    ).toEqual({
      bridgeHost: '192.168.1.20',
      bridgePort: 9000,
      certDir: '/c',
      requestTimeoutMs: 10_000,
      reconnectCheckMs: 60_000,
    });
  });

  it('lists every missing connection value at once for the zones CLI', () => {
    expect(() => loadLutronConfig({})).toThrow(/LUTRON_BRIDGE_HOST[\s\S]*LUTRON_CERT_DIR/);
  });

  it('rejects a request timeout outside 1 to 60 seconds', () => {
    expect(problemsOf({ ...REQUIRED, LUTRON_REQUEST_TIMEOUT_SECONDS: '0' })).toContain(
      'LUTRON_REQUEST_TIMEOUT_SECONDS',
    );
    expect(problemsOf({ ...REQUIRED, LUTRON_REQUEST_TIMEOUT_SECONDS: '61' })).toContain(
      'LUTRON_REQUEST_TIMEOUT_SECONDS',
    );
  });
});

describe('state directory', () => {
  it('is required and passed through', () => {
    expect(loadConfig(REQUIRED).stateDir).toBe('/var/lib/lutron-control');
    const { STATE_DIR: _omit, ...without } = REQUIRED;
    expect(problemsOf(without)).toContain('STATE_DIR');
  });
});
