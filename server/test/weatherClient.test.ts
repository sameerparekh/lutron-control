import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TestClock } from '../src/clock.js';
import { createWeatherClient, OPEN_METEO_MODEL, type Fetch } from '../src/weather/client.js';

const DIR = join(import.meta.dirname, 'fixtures/weather/20261209T0052Z');
const body = (name: string) => readFileSync(join(DIR, name), 'utf8');
/** Recorded 2026-12-11T21:14Z with the HRRR query the client sends, and the model's run metadata. */
const HRRR = join(import.meta.dirname, 'fixtures/weather/20261211T2114Z');

const LOCATION = { latitude: 40.015, longitude: -105.2705 };
const UA = 'lutron-control test';
const BASE = {
  location: LOCATION,
  userAgent: UA,
  station: 'KBDU',
  requestTimeoutMs: 15_000,
  nearby: { radiusMiles: 5, maxAgeMinutes: 20, minStations: 3, percentile: 75 },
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
    [
      /api\.open-meteo\.com\/data\/ncep_hrrr_conus\/static\/meta\.json$/,
      '../20261211T2114Z/open-meteo-hrrr-meta.json',
    ],
    [
      /^http:\/\/www\.findu\.com\/cgi-bin\/wxnear\.cgi\?lat=40\.0[12]&lon=-105\.27&noold=1$/,
      '../20261211T2130Z/findu-wxnear.html',
    ],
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
/** Open-Meteo down, so the client falls back to NWS. */
const openMeteoDown = (url: string) => url.includes('open-meteo');

describe('weather client', () => {
  it("uses Open-Meteo's HRRR model first, with NWS alerts and the KBDU observation", async () => {
    const net = fakeNetwork();
    const w = await createWeatherClient({ fetch: net.fetch, clock: now, ...BASE }).fetch();
    expect(w.source).toBe('open-meteo');
    expect(OPEN_METEO_MODEL).toBe('ncep_hrrr_conus');
    const om = new URL(net.requests.find((r) => r.url.includes('open-meteo'))!.url);
    expect(om.searchParams.get('models')).toBe('ncep_hrrr_conus');
    expect(om.searchParams.get('wind_speed_unit')).toBe('mph');
    // The NWS grid isn't needed while Open-Meteo answers.
    expect(net.requests.some((r) => r.url.includes('/gridpoints/'))).toBe(false);
    expect(w.alerts).toEqual([]);
    expect(w.measured?.at).toEqual(new Date('2026-12-09T00:15:00Z'));
    expect(w.modelledCurrent?.at).toEqual(new Date('2026-12-09T00:45:00Z'));
    expect(w.skipped).toEqual([]);
  });

  it('dates the forecast by the HRRR run it came from, so a stale run fails safe', async () => {
    const net = fakeNetwork();
    const w = await createWeatherClient({ fetch: net.fetch, clock: now, ...BASE }).fetch();
    // last_run_initialisation_time 1797015600 in open-meteo-hrrr-meta.json.
    expect(w.forecastIssuedAt).toEqual(new Date('2026-12-11T19:00:00Z'));
  });

  it('falls back to NWS when the HRRR run time cannot be read, and says why', async () => {
    // Without the run time a stalled run would go unnoticed, so the forecast isn't used.
    const net = fakeNetwork((url) => url.includes('/static/meta.json'));
    const w = await createWeatherClient({ fetch: net.fetch, clock: now, ...BASE }).fetch();
    expect(w.source).toBe('nws');
    expect(w.skipped[0]).toMatch(/meta\.json answered 503/);
  });

  it('reads the recorded HRRR response', async () => {
    const fetch: Fetch = async (url) =>
      url.includes('open-meteo.com/v1/forecast')
        ? new Response(readFileSync(join(HRRR, 'open-meteo.json'), 'utf8'))
        : url.includes('/static/meta.json')
          ? new Response(readFileSync(join(HRRR, 'open-meteo-hrrr-meta.json'), 'utf8'))
          : new Response('unavailable', { status: 503 });
    const clock = new TestClock('2026-12-11T21:14:00Z');
    const w = await createWeatherClient({ fetch, clock, ...BASE }).fetch();
    expect(w.source).toBe('open-meteo');
    expect(w.modelledCurrent).toEqual({
      at: new Date('2026-12-11T21:00:00Z'),
      sustainedMph: 8.1,
      gustMph: 22.1,
    });
    expect(w.gust.length).toBeGreaterThan(24);
  });

  it('reads an hourly gust as the maximum over the hour before its time', async () => {
    // Open-Meteo: hourly wind_gusts_10m is the maximum over the preceding hour
    // (https://open-meteo.com/en/docs/gfs-api); wind_speed_10m is the value at that time.
    const w = await createWeatherClient({
      fetch: fakeNetwork().fetch,
      clock: now,
      ...BASE,
    }).fetch();
    // "2026-12-09T01:00" in the recording: gust 4.5, speed 4.3.
    expect(w.gust).toContainEqual({
      start: new Date('2026-12-09T00:00:00Z'),
      end: new Date('2026-12-09T01:00:00Z'),
      mph: 4.5,
    });
    expect(w.sustained).toContainEqual({
      start: new Date('2026-12-09T01:00:00Z'),
      end: new Date('2026-12-09T02:00:00Z'),
      mph: 4.3,
    });
  });

  it('falls back to NWS (grid, KBDU, alerts, our User-Agent) when Open-Meteo fails, and says why', async () => {
    const net = fakeNetwork(openMeteoDown);
    const client = createWeatherClient({
      fetch: net.fetch,
      clock: now,
      ...BASE,
    });
    const w = await client.fetch();
    expect(w.source).toBe('nws');
    expect(w.skipped).toHaveLength(1);
    expect(w.skipped[0]).toMatch(/open-meteo.* answered 503/);
    expect(w.fetchedAt).toEqual(new Date('2026-12-09T00:52:00Z'));
    expect(w.gust).toHaveLength(127);
    expect(w.measured?.at).toEqual(new Date('2026-12-09T00:15:00Z'));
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
    const net = fakeNetwork(openMeteoDown);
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
    const net = fakeNetwork(
      (url) => openMeteoDown(url) || (gridDown && url.includes('/gridpoints/')),
    );
    const client = createWeatherClient({
      fetch: net.fetch,
      clock: now,
      ...BASE,
    });
    await expect(client.fetch()).rejects.toThrow(/forecast/);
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

  it('falls back when an Open-Meteo call never answers and its timeout fires', async () => {
    // The timeout is injected, so the test fires it explicitly instead of waiting on a timer.
    const timeouts: { ms: number; controller: AbortController }[] = [];
    const net = fakeNetwork();
    const client = createWeatherClient({
      fetch: (url, init) => {
        if (!url.includes('open-meteo')) return net.fetch(url, init);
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
    expect(w.source).toBe('nws');
    expect(timeouts.every((t) => t.ms === 15_000)).toBe(true);
  });

  it('reads the configured observation station', async () => {
    const net = fakeNetwork();
    const client = createWeatherClient({ fetch: net.fetch, clock: now, ...BASE, station: 'KXYZ' });
    await client.fetch();
    expect(net.requests.some((r) => r.url.endsWith('/stations/KXYZ/observations/latest'))).toBe(
      true,
    );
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

describe('nearby citizen weather stations (findu)', () => {
  it('reads the 75th percentile of the stations near the location, whichever source forecasts', async () => {
    const net = fakeNetwork();
    const w = await createWeatherClient({ fetch: net.fetch, clock: now, ...BASE }).fetch();
    // Plain http: findu's https server sends an incomplete certificate chain.
    expect(
      net.requests.some((r) => r.url.startsWith('http://www.findu.com/cgi-bin/wxnear.cgi')),
    ).toBe(true);
    // The 7 stations within 5 mi in findu-wxnear.html (see nearby.test.ts).
    expect(w.nearby).toMatchObject({ gustMph: 19, sustainedMph: 6 });
    expect(w.nearby!.stations).toHaveLength(7);
    // Dated from the fetch: GW0194's report was 14:46 old.
    expect(w.nearby!.at).toEqual(new Date(now.now().getTime() - (14 * 60 + 46) * 1000));
    const nws = await createWeatherClient({
      fetch: fakeNetwork(openMeteoDown).fetch,
      clock: now,
      ...BASE,
    }).fetch();
    expect(nws.source).toBe('nws');
    expect(nws.nearby).toMatchObject({ gustMph: 19 });
  });

  it('tells findu only a rounded location and a generic User-Agent, since it is plain http', async () => {
    const net = fakeNetwork();
    await createWeatherClient({ fetch: net.fetch, clock: now, ...BASE }).fetch();
    const req = net.requests.find((r) => r.url.includes('findu.com'))!;
    // Two decimals: within about 0.4 mi, small against the 5 mi radius.
    expect(new URL(req.url).searchParams.get('lon')).toBe('-105.27');
    expect(req.userAgent).toBe('lutron-control');
  });

  it('uses the configured radius and minimum station count', async () => {
    const net = fakeNetwork();
    const nearby = { radiusMiles: 1.5, maxAgeMinutes: 20, minStations: 3, percentile: 75 };
    const w = await createWeatherClient({ fetch: net.fetch, clock: now, ...BASE, nearby }).fetch();
    expect(w.nearby).toBeNull();
    expect(w.nearbyNote).toMatch(
      /within 1\.5 mi.*2 reported a gust and 2 sustained wind.*at least 3/,
    );
  });

  it('counts gusts and sustained winds apart in the note, as the percentiles do', async () => {
    // Within 2 mi: EW8078, FW1714, FW9328. Blank FW1714's speed and FW9328's gust: every station
    // reports something, but only 2 gusts and 2 sustained winds, so neither percentile is taken.
    const html = readFileSync(
      join(import.meta.dirname, 'fixtures/weather/20261211T2130Z/findu-wxnear.html'),
      'utf8',
    )
      .replace('<td>59</td><td>4</td><td>14</td>', '<td>59</td><td></td><td>14</td>')
      .replace('<td>60</td><td>6</td><td>19</td>', '<td>60</td><td>6</td><td></td>');
    const net = fakeNetwork();
    const fetch: Fetch = async (url, init) =>
      url.includes('findu.com') ? new Response(html) : net.fetch(url, init);
    const nearby = { radiusMiles: 2, maxAgeMinutes: 20, minStations: 3, percentile: 75 };
    const w = await createWeatherClient({ fetch, clock: now, ...BASE, nearby }).fetch();
    expect(w.nearby).toBeNull();
    expect(w.nearbyNote).toMatch(/2 reported a gust and 2 sustained wind; need at least 3/);
  });

  it('carries on without them, and says why, when findu fails', async () => {
    const net = fakeNetwork((url) => url.includes('findu.com'));
    const w = await createWeatherClient({ fetch: net.fetch, clock: now, ...BASE }).fetch();
    expect(w.source).toBe('open-meteo');
    expect(w.nearby).toBeNull();
    expect(w.nearbyNote).toMatch(/findu.*503/);
  });

  it('has no note when the percentile was read', async () => {
    const w = await createWeatherClient({
      fetch: fakeNetwork().fetch,
      clock: now,
      ...BASE,
    }).fetch();
    expect(w.nearbyNote).toBeNull();
  });
});

describe('measured wind when the latest KBDU report has no wind value', () => {
  // Recorded 2026-12-09T02:14Z. NWS publishes a KBDU report before its wind passes QC, so
  // /observations/latest can carry windSpeed null (seen live at 02:08Z for the 01:35Z report).
  // The 23:55Z report in this recording is such a record; it stands in for /latest here, with
  // its METAR removed, as in the recorded 2026-12-11T19:55Z report (empty rawMessage).
  const REC = join(import.meta.dirname, 'fixtures/weather/20261209T0214Z');
  const rec = (name: string) => readFileSync(join(REC, name), 'utf8');
  const recent = JSON.parse(rec('nws-kbdu-recent.json')) as {
    features: {
      properties: { timestamp: string; windSpeed: { value: number | null }; rawMessage: string };
    }[];
  };
  const noWind = structuredClone(
    recent.features.find((f) => f.properties.windSpeed.value === null)!,
  );
  noWind.properties.rawMessage = '';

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
      properties: {
        windSpeed: { value: number | null };
        windGust: { value: number | null };
        rawMessage: string;
      };
    };
    const gustOnly = structuredClone(r);
    gustOnly.properties.rawMessage = '';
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
