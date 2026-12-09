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
    const nws = net.requests.filter((r) => r.url.includes('api.weather.gov'));
    expect(nws.length).toBeGreaterThan(0);
    expect(nws.every((r) => r.userAgent === UA)).toBe(true);
  });

  it('looks up the grid once and reuses it', async () => {
    const net = fakeNetwork();
    const client = createWeatherClient({
      fetch: net.fetch,
      clock: now,
      location: LOCATION,
      userAgent: UA,
    });
    await client.fetch();
    await client.fetch();
    expect(net.requests.filter((r) => r.url.includes('/points/'))).toHaveLength(1);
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
