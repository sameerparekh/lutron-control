import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TestClock } from '../src/clock.js';
import { createWeatherClient, type Fetch } from '../src/weather/client.js';

const DIR = join(import.meta.dirname, 'fixtures/weather/20261209T0052Z');
const body = (name: string) => readFileSync(join(DIR, name), 'utf8');

const LOCATION = { latitude: 40.015, longitude: -105.2705 };
const UA = 'lutron-control test';

/** Fake network: serves the recorded responses by URL, and records every request. */
function fakeNetwork(fail: (url: string) => boolean = () => false) {
  const requests: { url: string; userAgent: string | null }[] = [];
  const routes: [RegExp, string][] = [
    [/\/points\/40\.015,-105\.2705$/, 'nws-points.json'],
    [/\/gridpoints\/BOU\/54,75$/, 'nws-gridpoints.json'],
    [/\/alerts\/active\?point=40\.015,-105\.2705$/, 'nws-alerts-active.json'],
    [/\/stations\/KBDU\/observations\/latest$/, 'nws-kbdu-latest.json'],
    [/api\.open-meteo\.com\/v1\/forecast\?/, 'open-meteo.json'],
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
      location: LOCATION,
      userAgent: UA,
    });
    const w = await client.fetch();
    expect(w.source).toBe('nws');
    expect(w.fetchedAt).toEqual(new Date('2026-12-09T00:52:00Z'));
    expect(w.gust).toHaveLength(127);
    expect(w.observation?.at).toEqual(new Date('2026-12-09T00:15:00Z'));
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
      location: LOCATION,
      userAgent: UA,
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
      location: LOCATION,
      userAgent: UA,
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
      location: LOCATION,
      userAgent: UA,
    });
    await client.fetch();
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
  });

  it('falls back when an NWS call never answers', async () => {
    const net = fakeNetwork();
    const client = createWeatherClient({
      fetch: (url, init) =>
        url.includes('/gridpoints/')
          ? new Promise((_, reject) =>
              init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
            )
          : net.fetch(url, init),
      clock: now,
      location: LOCATION,
      userAgent: UA,
      requestTimeoutMs: 20,
    });
    const w = await client.fetch();
    expect(w.source).toBe('open-meteo');
    expect(w.forecastIssuedAt).toBeNull();
  });

  it('falls back to Open-Meteo when the NWS forecast fails, keeping the KBDU measurement', async () => {
    const net = fakeNetwork((url) => url.includes('/gridpoints/'));
    const client = createWeatherClient({
      fetch: net.fetch,
      clock: now,
      location: LOCATION,
      userAgent: UA,
    });
    const w = await client.fetch();
    expect(w.source).toBe('open-meteo');
    // A measured station reading beats Open-Meteo's modelled "current" value.
    expect(w.observation?.at).toEqual(new Date('2026-12-09T00:15:00Z'));
    expect(w.gust.length).toBeGreaterThan(0);
    // Alerts still come from NWS when that endpoint works.
    expect(w.alerts).toEqual([]);
  });

  it('reports alerts as unknown (null), not as none, when the alerts call fails', async () => {
    const net = fakeNetwork((url) => url.includes('/alerts/'));
    const client = createWeatherClient({
      fetch: net.fetch,
      clock: now,
      location: LOCATION,
      userAgent: UA,
    });
    expect((await client.fetch()).alerts).toBeNull();
  });

  it('throws when every forecast source fails, so the caller can fail safe', async () => {
    const net = fakeNetwork((url) => url.includes('/gridpoints/') || url.includes('open-meteo'));
    const client = createWeatherClient({
      fetch: net.fetch,
      clock: now,
      location: LOCATION,
      userAgent: UA,
    });
    await expect(client.fetch()).rejects.toThrow(/forecast/);
  });

  it("uses Open-Meteo's current reading when NWS has neither forecast nor observation", async () => {
    const net = fakeNetwork((url) => url.includes('/gridpoints/') || url.includes('/stations/'));
    const client = createWeatherClient({
      fetch: net.fetch,
      clock: now,
      location: LOCATION,
      userAgent: UA,
    });
    const w = await client.fetch();
    expect(w.observation?.at).toEqual(new Date('2026-12-09T00:45:00Z'));
  });
});
