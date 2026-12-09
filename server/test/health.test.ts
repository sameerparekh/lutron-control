import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TestClock } from '../src/clock.js';
import { loadConfig } from '../src/config.js';

const config = loadConfig({
  LUTRON_BRIDGE_HOST: '192.168.1.20',
  LUTRON_CERT_DIR: '/run/lutron-certs',
  LUTRON_ZONE_NAME: 'Garage Outdoor',
  LATITUDE: '40.015',
  LONGITUDE: '-105.2705',
  NWS_OBSERVATION_STATION: 'KBDU',
  NWS_USER_AGENT: 'lutron-control test',
  STATE_DIR: '/unused',
  SERVER_ON_AT: 'none',
});

describe('GET /api/health', () => {
  it('reports ok, the injected time and the dry-run flag', async () => {
    const app = buildApp({ config, clock: new TestClock('2026-12-09T01:00:00.000Z') });
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, now: '2026-12-09T01:00:00.000Z', dryRun: true });
    await app.close();
  });
});
