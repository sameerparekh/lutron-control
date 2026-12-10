import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TestClock } from '../src/clock.js';
import { createWeatherClient, type Fetch } from '../src/weather/client.js';

const DIR = join(import.meta.dirname, 'fixtures/weather/20261209T0052Z');
const body = (name: string) => readFileSync(join(DIR, name), 'utf8');

const LOCATION = { latitude: 40.015, longitude: -105.2705 };
const UA = 'lutron-control test';
const BASE = {
  location: LOCATION,
  userAgent: UA,
  station: 'KBDU',
  requestTimeoutMs: 15_000,
};

/** Fake network: serves the recorded responses by URL, and records every request. */
function fakeNetwork(fail: (url: string) => boolean = () => false) {
  const requests: { url: string; userAgent: string | null }[] = [];
  const routes: [RegExp, string][] = [
    [/\/points\/40\.015,-105\.2705$/, 'nws-points.json'],
    [/\/gridpoints\/BOU\/54,75$/, 'nws-gridpoints.json'],
    [/\/alerts\/active\?point=40\.015,-105\.2705$/, 'nws-alerts-active.json'],
    [/\/stations\/KBDU\/observations\/latest$/, 'nws-kbdu-latest.json'],
    [/api\.open-meteo\.com\/v1\/forecast\?/, 'open-meteo.json'],
    [/api\.opensnow\.com\/forecast\//, '../opensnow-docs-shape/opensnow.json'],
  ];
  const fetch: Fetch = async (url, init) => {
    requests.push({ url, userAgent: new Headers(init?.headers).get('user-agent') });
    const route = routes.find(([re]) => re.test(url));
    if (!route || fail(url)) return new Response('unavailable', { status: 503 });
    return new Response(body(route[1]), { status: 200 });
  };
  return { fetch, requests };
}

const now = new TestClock('2026-12-09T00:52:00Z');

describe('weather client', () => {
  it('uses NWS: grid forecast, KBDU observation and point alerts, with our User-Agent', async () => {
    const net = fakeNetwork();
    const client = createWeatherClient({
      fetch: net.fetch,
      clock: now,
      ...BASE,
    });
    const w = await client.fetch();
    expect(w.source).toBe('nws');
    expect(w.fetchedAt).toEqual(new Date('2026-12-09T00:52:00Z'));
    expect(w.gust).toHaveLength(127);
    expect(w.measured?.at).toEqual(new Date('2026-12-09T00:15:00Z'));
    // Open-Meteo is not called while NWS answers.
    expect(w.modelledCurrent).toBeNull();
    expect(w.alerts).toEqual([]);
    // When NWS last issued the forecast, so a stale-but-answering source can be told apart.
    expect(w.forecastIssuedAt).toEqual(new Date('2026-12-08T18:45:56Z'));
    const nws = net.requests.filter((r) => r.url.includes('api.weather.gov'));
    expect(nws.length).toBeGreaterThan(0);
    expect(nws.every((r) => r.userAgent === UA)).toBe(true);
  });

  it('reuses the grid lookup for a day, then looks it up again', async () => {
    const clock = new TestClock('2026-12-09T00:52:00Z');
    const net = fakeNetwork();
    const client = createWeatherClient({
      fetch: net.fetch,
      clock,
      ...BASE,
    });
    const points = () => net.requests.filter((r) => r.url.includes('/points/')).length;
    await client.fetch();
    clock.advanceMs(23 * 3_600_000);
    await client.fetch();
    expect(points()).toBe(1);
    clock.advanceMs(2 * 3_600_000);
    await client.fetch();
    expect(points()).toBe(2);
  });

  it('looks the grid up again after the grid fetch fails', async () => {
    let gridDown = true;
    const net = fakeNetwork((url) => gridDown && url.includes('/gridpoints/'));
    const client = createWeatherClient({
      fetch: net.fetch,
      clock: now,
      ...BASE,
    });
    await client.fetch();
    gridDown = false;
    expect((await client.fetch()).source).toBe('nws');
    expect(net.requests.filter((r) => r.url.includes('/points/'))).toHaveLength(2);
  });

  it('gives every request a timeout, so a hung call falls back instead of hanging', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const net = fakeNetwork();
    const client = createWeatherClient({
      fetch: (url, init) => {
        signals.push(init?.signal);
        return net.fetch(url, init);
      },
      clock: now,
      ...BASE,
    });
    await client.fetch();
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
  });

  it('falls back when an NWS call never answers and its timeout fires', async () => {
    // The timeout is injected, so the test fires it explicitly instead of waiting on a timer.
    const timeouts: { ms: number; controller: AbortController }[] = [];
    const net = fakeNetwork();
    const client = createWeatherClient({
      fetch: (url, init) => {
        if (!url.includes('/gridpoints/')) return net.fetch(url, init);
        return new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          // Fire every pending timeout once the hung request is in flight.
          queueMicrotask(() => timeouts.forEach((t) => t.controller.abort()));
        });
      },
      clock: now,
      ...BASE,
      timeoutSignal: (ms) => {
        const controller = new AbortController();
        timeouts.push({ ms, controller });
        return controller.signal;
      },
    });
    const w = await client.fetch();
    expect(w.source).toBe('open-meteo');
    expect(w.forecastIssuedAt).toBeNull();
    expect(timeouts.every((t) => t.ms === 15_000)).toBe(true);
  });

  it('keeps both the KBDU measurement and the modelled reading when NWS falls back', async () => {
    // A measured gust in a downslope storm is what models miss, so it is never discarded
    // just because the modelled reading is newer (KBDU 00:15Z, Open-Meteo 00:45Z).
    const net = fakeNetwork((url) => url.includes('/gridpoints/'));
    const client = createWeatherClient({ fetch: net.fetch, clock: now, ...BASE });
    const w = await client.fetch();
    expect(w.measured?.at).toEqual(new Date('2026-12-09T00:15:00Z'));
    expect(w.modelledCurrent?.at).toEqual(new Date('2026-12-09T00:45:00Z'));
  });

  it('reads the configured observation station', async () => {
    const net = fakeNetwork();
    const client = createWeatherClient({ fetch: net.fetch, clock: now, ...BASE, station: 'KXYZ' });
    await client.fetch();
    expect(net.requests.some((r) => r.url.endsWith('/stations/KXYZ/observations/latest'))).toBe(
      true,
    );
  });

  it('falls back to Open-Meteo when the NWS forecast fails', async () => {
    const net = fakeNetwork((url) => url.includes('/gridpoints/'));
    const client = createWeatherClient({
      fetch: net.fetch,
      clock: now,
      ...BASE,
    });
    const w = await client.fetch();
    expect(w.source).toBe('open-meteo');
    expect(w.gust.length).toBeGreaterThan(0);
    // Alerts still come from NWS when that endpoint works.
    expect(w.alerts).toEqual([]);
  });

  it('reports alerts as unknown (null), not as none, when the alerts call fails', async () => {
    const net = fakeNetwork((url) => url.includes('/alerts/'));
    const client = createWeatherClient({
      fetch: net.fetch,
      clock: now,
      ...BASE,
    });
    expect((await client.fetch()).alerts).toBeNull();
  });

  it('throws when every forecast source fails, so the caller can fail safe', async () => {
    const net = fakeNetwork((url) => url.includes('/gridpoints/') || url.includes('open-meteo'));
    const client = createWeatherClient({
      fetch: net.fetch,
      clock: now,
      ...BASE,
    });
    await expect(client.fetch()).rejects.toThrow(/forecast/);
  });

  it("still has Open-Meteo's current reading when NWS has neither forecast nor observation", async () => {
    const net = fakeNetwork((url) => url.includes('/gridpoints/') || url.includes('/stations/'));
    const client = createWeatherClient({
      fetch: net.fetch,
      clock: now,
      ...BASE,
    });
    const w = await client.fetch();
    expect(w.measured).toBeNull();
    expect(w.modelledCurrent?.at).toEqual(new Date('2026-12-09T00:45:00Z'));
  });
});

describe('OpenSnow, when a key is configured', () => {
  const OPENSNOW = { apiKey: 'secret-key-123', elevationFt: 5400 };

  it('is used first, at the configured point and elevation, in mph for 24 hours', async () => {
    const net = fakeNetwork();
    const client = createWeatherClient({
      fetch: net.fetch,
      clock: now,
      ...BASE,
      openSnow: OPENSNOW,
    });
    const w = await client.fetch();
    expect(w.source).toBe('opensnow');
    const req = net.requests.find((r) => r.url.includes('api.opensnow.com'))!;
    const url = new URL(req.url);
    // The API takes lng,lat rounded to 4 decimals.
    expect(url.pathname).toBe('/forecast/-105.2705,40.0150');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      v: '1',
      api_key: 'secret-key-123',
      elev: '5400',
      units: 'imperial',
      current: 'true',
      hours: '24',
    });
    // The NWS grid isn't needed while OpenSnow answers; its alerts and KBDU still are.
    expect(net.requests.some((r) => r.url.includes('/gridpoints/'))).toBe(false);
    expect(w.alerts).toEqual([]);
    expect(w.measured?.at).toEqual(new Date('2026-12-09T00:15:00Z'));
    expect(w.forecastIssuedAt).toBeNull();
    expect(w.modelledCurrent).toBeNull();
    expect(w.skipped).toEqual([]);
  });

  it('turns the current hour and the hourly periods into mph periods with no gap', async () => {
    const client = createWeatherClient({
      fetch: fakeNetwork().fetch,
      clock: now,
      ...BASE,
      openSnow: OPENSNOW,
    });
    const w = await client.fetch();
    expect(w.gust).toHaveLength(25);
    expect(w.gust[0]).toEqual({
      start: new Date('2026-12-09T00:00:00Z'),
      end: new Date('2026-12-09T01:00:00Z'),
      mph: 6,
    });
    expect(w.sustained[1]).toEqual({
      start: new Date('2026-12-09T01:00:00Z'),
      end: new Date('2026-12-09T02:00:00Z'),
      mph: 4,
    });
  });

  it('falls back to NWS when OpenSnow fails, and says why without the key', async () => {
    const net = fakeNetwork((url) => url.includes('opensnow'));
    const client = createWeatherClient({
      fetch: net.fetch,
      clock: now,
      ...BASE,
      openSnow: OPENSNOW,
    });
    const w = await client.fetch();
    expect(w.source).toBe('nws');
    expect(w.skipped).toHaveLength(1);
    expect(w.skipped[0]).toMatch(/api\.opensnow\.com.* answered 503/);
    expect(w.skipped[0]).not.toContain('secret-key-123');
  });

  it('keeps the key out of the error when every source fails', async () => {
    const net = fakeNetwork(
      (url) =>
        url.includes('opensnow') || url.includes('/gridpoints/') || url.includes('open-meteo'),
    );
    const client = createWeatherClient({
      fetch: net.fetch,
      clock: now,
      ...BASE,
      openSnow: OPENSNOW,
    });
    const err = await client.fetch().then(
      () => expect.fail('expected a failure'),
      (e: unknown) => e as Error & { cause: Error[] },
    );
    const text = [err.message, ...err.cause.map((c) => c.message)].join('\n');
    expect(text).toContain('api.opensnow.com');
    expect(text).not.toContain('secret-key-123');
  });

  it('is never called without a key', async () => {
    const net = fakeNetwork();
    await createWeatherClient({ fetch: net.fetch, clock: now, ...BASE }).fetch();
    expect(net.requests.some((r) => r.url.includes('opensnow'))).toBe(false);
  });
});

describe('measured wind when the latest KBDU report has no wind value', () => {
  // Recorded 2026-12-09T02:14Z. NWS publishes a KBDU report before its wind passes QC, so
  // /observations/latest can carry windSpeed null (seen live at 02:08Z for the 01:35Z report).
  // The 23:55Z report in this recording is such a record; it stands in for /latest here.
  const REC = join(import.meta.dirname, 'fixtures/weather/20261209T0214Z');
  const rec = (name: string) => readFileSync(join(REC, name), 'utf8');
  const recent = JSON.parse(rec('nws-kbdu-recent.json')) as {
    features: { properties: { timestamp: string; windSpeed: { value: number | null } } }[];
  };
  const noWind = recent.features.find((f) => f.properties.windSpeed.value === null)!;

  function network(listUp: boolean) {
    const requests: string[] = [];
    const fetch: Fetch = async (url) => {
      requests.push(url);
      const routes: [RegExp, () => string][] = [
        [/\/points\//, () => rec('nws-points.json')],
        [/\/gridpoints\//, () => rec('nws-gridpoints.json')],
        [/\/alerts\/active\?point=/, () => rec('nws-alerts-active.json')],
        [/\/observations\/latest$/, () => JSON.stringify(noWind)],
        [/\/observations\?limit=/, () => rec('nws-kbdu-recent.json')],
      ];
      const route = routes.find(([re]) => re.test(url));
      if (!route || (!listUp && /observations\?limit=/.test(url))) {
        return new Response('unavailable', { status: 503 });
      }
      return new Response(route[1](), { status: 200 });
    };
    return { fetch, requests };
  }

  it('uses the newest recent report that has a wind value', async () => {
    const net = network(true);
    const client = createWeatherClient({
      fetch: net.fetch,
      clock: new TestClock('2026-12-09T02:14:00Z'),
      ...BASE,
    });
    const w = await client.fetch();
    expect(noWind.properties.timestamp).toBe('2026-12-08T23:55:00+00:00');
    expect(w.measured?.at).toEqual(new Date('2026-12-09T01:35:00Z'));
    expect(w.measured?.sustainedMph).toBeCloseTo(14.76 / 1.609344, 2);
    // KBDU leaves gusts empty in every report of the recording.
    expect(w.measured?.gustMph).toBeNull();
    expect(net.requests.some((u) => u.includes('/stations/KBDU/observations?limit='))).toBe(true);
  });

  it('keeps the no-wind report when the recent list is unavailable', async () => {
    const net = network(false);
    const client = createWeatherClient({
      fetch: net.fetch,
      clock: new TestClock('2026-12-09T02:14:00Z'),
      ...BASE,
    });
    const w = await client.fetch();
    expect(w.measured).toMatchObject({ sustainedMph: null, gustMph: null });
  });

  it('keeps a latest report that has a gust but no sustained wind, and asks for nothing more', async () => {
    // From the recorded 01:35Z report, with its wind moved to the gust field: some stations
    // report a gust while the sustained value is still pending QC.
    const r = recent.features[0]! as unknown as {
      properties: { windSpeed: { value: number | null }; windGust: { value: number | null } };
    };
    const gustOnly = structuredClone(r);
    gustOnly.properties.windGust.value = 40;
    gustOnly.properties.windSpeed.value = null;
    const requests: string[] = [];
    const fetch: Fetch = async (url) => {
      requests.push(url);
      if (/\/observations\/latest$/.test(url)) return new Response(JSON.stringify(gustOnly));
      const name = /\/points\//.test(url)
        ? 'nws-points.json'
        : /\/gridpoints\//.test(url)
          ? 'nws-gridpoints.json'
          : /\/alerts\/active\?point=/.test(url)
            ? 'nws-alerts-active.json'
            : null;
      return name ? new Response(rec(name)) : new Response('unavailable', { status: 503 });
    };
    const client = createWeatherClient({
      fetch,
      clock: new TestClock('2026-12-09T02:14:00Z'),
      ...BASE,
    });
    const w = await client.fetch();
    expect(w.measured?.gustMph).toBeCloseTo(40 / 1.609344, 2);
    expect(w.measured?.sustainedMph).toBeNull();
    expect(requests.some((u) => u.includes('observations?limit='))).toBe(false);
  });
});
