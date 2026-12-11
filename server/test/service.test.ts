import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TestClock } from '../src/clock.js';
import { loadConfig, type Config } from '../src/config.js';
import { createLeapOutlet, UnknownZoneError, type Outlet } from '../src/lutron/outlet.js';
import {
  createController,
  type Controller,
  type Logger,
  type Status,
} from '../src/service/controller.js';
import { createWeatherClient } from '../src/weather/client.js';
import { createFileStateStore } from '../src/service/stateStore.js';
import { makeTestCerts, type TestCerts } from './helpers/certs.js';
import { FakeBridge } from './helpers/fakeBridge.js';
import recordedEvents from './fixtures/lutron/schedule/timeclock_1_timeclockevent.json' with { type: 'json' };
import { WeatherNetwork } from './helpers/weatherNetwork.js';

// 2026-12-09T00:52Z is 17:52 in Boulder: inside the 06:12-22:00 schedule window, and the
// moment the weather fixtures were recorded. Unscaled, gusts peak at 18 mph: between thresholds.
const RECORDED_AT = '2026-12-09T00:52:00Z';
const MINUTE = 60_000;
const ZONE = '1'; // "Hallway / Lights" in the recorded /device response

let certs: TestCerts;
let bridge: FakeBridge;
let net: WeatherNetwork;
let clock: TestClock;
let logs: { level: string; msg: string }[];
let controller: Controller;
let closeOutlet: () => void;
let stateDir: string;
let lastOutlet: Outlet;

function env(port: number, extra: Record<string, string> = {}) {
  return {
    LUTRON_BRIDGE_HOST: '127.0.0.1',
    LUTRON_BRIDGE_PORT: String(port),
    LUTRON_CERT_DIR: '/unused',
    LUTRON_ZONE_NAME: 'hallway / lights',
    LATITUDE: '40.015',
    LONGITUDE: '-105.2705',
    NWS_OBSERVATION_STATION: 'KBDU',
    NWS_USER_AGENT: 'lutron-control test',
    DRY_RUN: 'false',
    STATE_DIR: stateDir,
    SERVER_ON_AT: 'none',
    ...extra,
  };
}

const logger: Logger = {
  info: (_o, msg) => logs.push({ level: 'info', msg }),
  warn: (_o, msg) => logs.push({ level: 'warn', msg }),
  error: (_o, msg) => logs.push({ level: 'error', msg }),
};

async function start(extra: Record<string, string> = {}, port?: number) {
  const config: Config = loadConfig(env(port ?? (await bridge.start()), extra));
  const outlet = createLeapOutlet({
    ...config.lutron,
    tls: { ca: certs.ca, cert: certs.clientCert, key: certs.clientKey },
    logger,
    onChange: (on) => controller.outletChanged(on),
    onConnect: () => controller.outletReconnected(),
  });
  closeOutlet = () => outlet.close();
  lastOutlet = outlet;
  const weather = createWeatherClient({
    fetch: net.fetch,
    clock,
    location: config.location,
    userAgent: config.nwsUserAgent,
    station: config.observationStation,
    requestTimeoutMs: config.weatherRequestTimeoutMs,
    nearby: config.nearby,
  });
  controller = createController({
    config,
    clock,
    weather,
    outlet,
    logger,
    store: createFileStateStore(config.stateDir, logger),
  });
  const app = buildApp({ config, clock, status: () => controller.status() });
  return { app, config };
}

/** Like start(), but also hands back the outlet, for tests that drive reconnection directly. */
async function startWithOutlet(extra: Record<string, string> = {}, port?: number) {
  const started = await start(extra, port);
  return { ...started, outlet: lastOutlet };
}

async function status(app: Awaited<ReturnType<typeof start>>['app']): Promise<Status> {
  const res = await app.inject({ method: 'GET', url: '/api/status' });
  expect(res.statusCode).toBe(200);
  return res.json<Status>();
}

const commands = () => bridge.requests.filter((r) => r.CommuniqueType === 'CreateRequest');

beforeAll(() => {
  certs = makeTestCerts();
});

beforeEach(() => {
  bridge = new FakeBridge(certs);
  bridge.levels.set(ZONE, 100); // the schedule has the outlet on
  net = new WeatherNetwork();
  clock = new TestClock(RECORDED_AT);
  logs = [];
  stateDir = mkdtempSync(join(tmpdir(), 'lutron-state-'));
});

afterEach(async () => {
  closeOutlet?.();
  await bridge.stop();
});

describe('service loop', () => {
  it('turns the outlet off when the wind is over the threshold, and says why', async () => {
    const { app } = await start();
    net.windScale = 4;
    net.nearbyScale = 0.25; // nearby stays at its unscaled gust 19, so the forecast's 26 is the max
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0);
    const s = await status(app);
    expect(s.outlet).toMatchObject({
      on: false,
      zone: { id: ZONE, name: 'Hallway / Lights' },
      error: null,
    });
    expect(s.decision).toMatchObject({ assessment: 'windy', command: 'off' });
    expect(s.decision!.reasons.join(' ')).toMatch(/gusts 26 mph ≥ 20/);
    expect(s.decision!.hold).toEqual({ since: RECORDED_AT.replace('Z', '.000Z') });
    expect(s.log[0]).toMatchObject({ command: 'off', sent: true, trigger: 'poll' });
  });

  it('leaves the outlet alone between thresholds', async () => {
    const { app } = await start();
    // The recorded NWS grid sits between the restore and shutoff thresholds.
    net.openMeteoDown = true;
    await controller.tick();
    expect(commands()).toHaveLength(0);
    expect((await status(app)).decision).toMatchObject({ assessment: 'between', command: null });
  });

  it('turns it back on once calm for the minimum time, inside the schedule window', async () => {
    const { app } = await start();
    net.windScale = 4;
    await controller.tick();
    net.windScale = 0.5;
    clock.advanceMs(30 * MINUTE);
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0); // calm, but only 30 of 60 minutes
    clock.advanceMs(30 * MINUTE);
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(100);
    const s = await status(app);
    // The latest evaluation may be the one the bridge's confirming push triggered (no command).
    expect(s.decision).toMatchObject({ assessment: 'calm', hold: null });
    expect(s.log.map((e) => e.command)).toEqual(['on', null, 'off']);
  });

  it('never turns back on while the schedule cannot be read from the bridge', async () => {
    bridge.reads.set('/timeclock', null);
    const { app } = await start();
    net.windScale = 4;
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0);
    net.windScale = 0.5;
    clock.advanceMs(90 * MINUTE);
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0);
    const s = await status(app);
    expect(s.schedule.open).toBe(false);
    expect(s.schedule.error).toMatch(/404/);
    expect(logs.some((l) => l.level === 'warn' && /schedule/.test(l.msg))).toBe(true);
  });

  it('keeps a resumed hold while the schedule cannot be read yet, and restores once it can', async () => {
    const first = await start();
    net.windScale = 4;
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0);
    closeOutlet();
    // Restart while the bridge's schedule can't be read.
    bridge.reads.set('/timeclock', null);
    net.windScale = 0.5;
    clock.advanceMs(90 * MINUTE);
    const { app } = await start({}, first.config.lutron.bridgePort);
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0);
    expect((await status(app)).decision?.hold).not.toBeNull();
    bridge.reads.delete('/timeclock');
    clock.advanceMs(5 * MINUTE);
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(100);
  });

  it('retries a failed first schedule read on the next poll, not an hour later', async () => {
    bridge.reads.set('/timeclock', null);
    const { app } = await start();
    await controller.tick();
    expect((await status(app)).schedule.error).toMatch(/404/);
    bridge.reads.delete('/timeclock');
    clock.advanceMs(5 * MINUTE);
    await controller.tick();
    expect((await status(app)).schedule).toMatchObject({ open: true, error: null });
  });

  it('shows the schedule events it read on the status page', async () => {
    const { app } = await start();
    await controller.tick();
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.body).toContain('s.schedule.events');
  });

  it('shows the restore-window maxima next to the restore thresholds', async () => {
    const { app } = await start();
    await controller.tick();
    const s = await status(app);
    expect(s.decision?.restoreGustMph).toEqual(expect.any(Number));
    expect(s.decision?.restoreSustainedMph).toEqual(expect.any(Number));
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.body).toContain('d.restoreGustMph');
  });

  it("shows the nearby stations' 75th percentile and the stations behind it", async () => {
    const { app } = await start();
    await controller.tick();
    const s = await status(app);
    // findu-wxnear.html (2026-12-11T21:30Z): 7 stations within the default 5 mi.
    expect(s.weather.nearby).toMatchObject({
      gustMph: 19,
      sustainedMph: 6,
      radiusMiles: 5,
      percentile: 75,
    });
    expect(s.weather.nearby!.stations).toHaveLength(7);
    expect(s.weather.nearby!.stations[0]).toEqual({
      call: 'EW8078',
      distanceMiles: 1,
      at: expect.any(String),
      sustainedMph: 0,
      gustMph: 8,
    });
    expect(s.weather.nearbyNote).toBeNull();
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.body).toContain('s.weather.nearby');
  });

  it("turns the outlet off on the nearby stations' 75th percentile when the forecast is below the threshold", async () => {
    await start();
    net.nearbyScale = 2; // p75 gust 38, sustained 12; the unscaled forecast peaks at 18
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0);
    expect(controller.status().decision?.reasons.join('; ')).toMatch(/gusts 38 mph ≥ 20/);
  });

  it('carries on without nearby stations, and says why, when findu is down', async () => {
    const { app } = await start();
    net.nearbyDown = true;
    await controller.tick();
    const s = await status(app);
    expect(s.weather.source).toBe('open-meteo');
    expect(s.weather.nearby).toBeNull();
    expect(s.weather.nearbyNote).toMatch(/findu/);
  });

  it('reports which forecast sources were skipped, and why', async () => {
    const { app } = await start();
    await controller.tick();
    expect((await status(app)).weather.skipped).toEqual([]);
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.body).toContain('s.weather.skipped');

    net.openMeteoDown = true;
    clock.advanceMs(15 * MINUTE);
    await controller.tick();
    const s = await status(app);
    expect(s.weather.source).toBe('nws');
    expect(s.weather.skipped).toHaveLength(1);
    expect(s.weather.skipped[0]).toMatch(/open-meteo.* answered 503/);
    const warned = () => logs.filter((l) => l.level === 'warn' && /skipped/.test(l.msg)).length;
    expect(warned()).toBe(1);
    // Logged when the reason changes, not on every poll.
    clock.advanceMs(15 * MINUTE);
    await controller.tick();
    expect(warned()).toBe(1);
  });

  it('keeps the last schedule it read when a later read fails, and re-reads it hourly', async () => {
    const { app } = await start();
    await controller.tick();
    const reads = () => bridge.requests.filter((r) => r.Header.Url === '/timeclock').length;
    expect(reads()).toBe(1);
    bridge.reads.set('/timeclock', null);
    clock.advanceMs(61 * MINUTE);
    await controller.tick();
    expect(reads()).toBe(2);
    const s = await status(app);
    expect(s.schedule).toMatchObject({ open: true });
    expect(s.schedule.error).toMatch(/404/);
    expect(s.schedule.events).toHaveLength(2);
  });

  it('turns the outlet straight back off when the schedule turns it on in wind', async () => {
    const { app } = await start();
    net.windScale = 4;
    await controller.tick();
    const fetches = net.requests.length;
    bridge.setLevelExternally(ZONE, 100);
    await expect.poll(() => bridge.levels.get(ZONE)).toBe(0);
    expect(net.requests.length).toBe(fetches); // judged on the wind already known
    const s = await status(app);
    expect(s.log[0]).toMatchObject({ command: 'off', trigger: 'outlet-change', sent: true });
  });

  it('in dry run, decides and logs but never sends a command', async () => {
    const { app } = await start({ DRY_RUN: 'true' });
    net.windScale = 4;
    await controller.tick();
    expect(commands()).toHaveLength(0);
    expect(bridge.levels.get(ZONE)).toBe(100);
    const s = await status(app);
    expect(s.dryRun).toBe(true);
    expect(s.log[0]).toMatchObject({ command: 'off', sent: false });
    expect(logs.some((l) => /dry run: would turn the outlet off/.test(l.msg))).toBe(true);
  });

  it('turns the outlet off when no weather source has ever answered (fail safe)', async () => {
    const { app } = await start();
    net.down = true;
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0);
    const s = await status(app);
    expect(s.weather.error).toMatch(/no forecast source answered/);
    expect(s.decision!.reasons.join(' ')).toMatch(/no weather data yet/);
  });

  it('keeps the last forecast through a failed poll, then fails safe once it is stale', async () => {
    const { app } = await start();
    await controller.tick();
    net.down = true;
    clock.advanceMs(15 * MINUTE);
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(100);
    clock.advanceMs(170 * MINUTE);
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0);
    expect((await status(app)).decision!.reasons.join(' ')).toMatch(/stale/);
  });

  it('reports a bridge it cannot reach instead of crashing, and recovers when it is back', async () => {
    const port = await bridge.start();
    await bridge.stop();
    const { app } = await start({}, port);
    await controller.tick();
    let s = await status(app);
    expect(s.outlet.on).toBeNull();
    expect(s.outlet.error).toBeTruthy();
    bridge = new FakeBridge(certs);
    bridge.levels.set(ZONE, 100);
    // Same port, so the outlet's configured address reaches the restarted bridge.
    await bridge.startOn(port);
    await controller.tick();
    s = await status(app);
    expect(s.outlet).toMatchObject({ on: true, error: null });
  });

  it('logs an outside change made while the bridge was unreachable', async () => {
    const { app } = await start();
    await controller.tick();
    const port = bridge.port();
    await bridge.stop();
    clock.advanceMs(5 * MINUTE);
    await controller.tick();
    expect((await status(app)).outlet.on).toBeNull();
    bridge = new FakeBridge(certs);
    bridge.levels.set(ZONE, 0); // turned off while the server couldn't see it
    await bridge.startOn(port);
    clock.advanceMs(5 * MINUTE);
    await controller.tick();
    const entry = (await status(app)).log.find((e) => e.outlet);
    expect(entry).toMatchObject({ outlet: { on: false, by: 'other' } });
  });

  it('reconnects after the bridge drops a live connection, and hears pushes again', async () => {
    const { app } = await start();
    await controller.tick();
    const port = bridge.port();
    await bridge.stop();
    await expect.poll(() => logs.some((l) => /reconnecting on next use/.test(l.msg))).toBe(true);
    bridge = new FakeBridge(certs);
    bridge.levels.set(ZONE, 100);
    await bridge.startOn(port);
    net.windScale = 4;
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0);
    // The new connection carries pushes: the schedule turning it on is answered again.
    bridge.setLevelExternally(ZONE, 100);
    await expect.poll(() => bridge.levels.get(ZONE)).toBe(0);
    expect((await status(app)).outlet.error).toBeNull();
  });

  it('re-reads and re-decides as soon as it reconnects, without waiting for the next poll', async () => {
    const { app, outlet } = await startWithOutlet();
    net.windScale = 4;
    await controller.tick();
    const port = bridge.port();
    await bridge.stop();
    await expect.poll(() => logs.some((l) => /reconnecting on next use/.test(l.msg))).toBe(true);
    // While we were disconnected, the schedule turned the outlet on.
    bridge = new FakeBridge(certs);
    bridge.levels.set(ZONE, 100);
    await bridge.startOn(port);
    await outlet.connect(); // what main's reconnect check does
    await expect.poll(() => bridge.levels.get(ZONE)).toBe(0);
    expect((await status(app)).log[0]).toMatchObject({ trigger: 'reconnect', command: 'off' });
  });

  it('re-reads and re-decides when the bridge first comes up after the server started', async () => {
    const port = await bridge.start();
    await bridge.stop();
    const { outlet } = await startWithOutlet({}, port);
    net.windScale = 4;
    await controller.tick(); // bridge down: the outlet's state is unknown
    bridge = new FakeBridge(certs);
    bridge.levels.set(ZONE, 100);
    await bridge.startOn(port);
    await outlet.connect(); // main's reconnect check, before the next poll
    await expect.poll(() => bridge.levels.get(ZONE)).toBe(0);
  });

  it('reports a command the bridge refuses, and tries again on the next poll', async () => {
    const { app } = await start();
    net.windScale = 4;
    bridge.rejectCommands = true;
    await controller.tick();
    let s = await status(app);
    expect(s.outlet.error).toMatch(/500/);
    expect(s.log[0]).toMatchObject({
      command: 'off',
      sent: false,
      error: expect.stringMatching(/500/),
    });
    expect(
      logs.some((l) => l.level === 'error' && /failed to turn the outlet off/.test(l.msg)),
    ).toBe(true);
    bridge.rejectCommands = false;
    clock.advanceMs(15 * MINUTE);
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0);
    s = await status(app);
    expect(s.outlet.error).toBeNull();
  });

  it('does not credit the first reading after boot to anyone', async () => {
    const { app } = await start();
    await controller.tick();
    expect((await status(app)).outlet.lastChange).toBeNull();
  });

  it('flags forecast hours and the current wind that reach the shutoff thresholds', async () => {
    const { app } = await start();
    net.windScale = 4;
    await controller.tick();
    const s = await status(app);
    expect(s.decision).toMatchObject({ gustOver: true, sustainedOver: true });
    expect(s.forecast.some((f) => f.gustOver)).toBe(true);
    for (const f of s.forecast) {
      if (f.gustMph !== null) expect(f.gustOver).toBe(f.gustMph >= s.thresholds.offGustMph);
    }
  });

  it('warns, and says so on the status API, when KBDU gives no wind value', async () => {
    const { app } = await start();
    net.observationWithoutWind = true;
    await controller.tick();
    const s = await status(app);
    expect(s.weather.measured).toMatchObject({ sustainedMph: null });
    expect(s.weather.measuredNote).toMatch(/no wind value/);
    expect(s.weather.measuredNote).toMatch(/deciding on the forecast/);
    expect(logs.some((l) => l.level === 'warn' && /KBDU.*no wind value/.test(l.msg))).toBe(true);
  });

  it('notes when the newest measured wind is too old to count', async () => {
    const { app } = await start();
    await controller.tick(); // KBDU reported at 00:15Z in this recording
    clock.advanceMs(80 * MINUTE); // 02:12Z: 117 min old, over the 90-min limit
    await controller.tick();
    expect((await status(app)).weather.measuredNote).toMatch(/117 min old.*limit 90/);
  });

  it('notes a measured wind just past the age limit, exactly when decide ignores it', async () => {
    const { app } = await start();
    await controller.tick(); // KBDU reported at 00:15Z in this recording
    clock.advanceMs((90 - 37 + 0.4) * MINUTE); // 01:45:24Z: 90.4 min after 00:15Z
    expect((await status(app)).weather.measuredNote).toMatch(/limit 90/);
  });

  it('remembers across a restart that it turned the outlet off, and still restores it', async () => {
    await start();
    net.windScale = 4;
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0);
    closeOutlet();
    await bridge.stop();
    // Restart (an auto-update): a new process, same state directory.
    bridge = new FakeBridge(certs);
    bridge.levels.set(ZONE, 0);
    const { app } = await start();
    net.windScale = 0.5;
    clock.advanceMs(61 * MINUTE);
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(100);
    const s = await status(app);
    expect(s.log[0]).toMatchObject({ command: 'on', sent: true });
  });

  it('keeps the decision log across a restart', async () => {
    await start();
    net.windScale = 4;
    await controller.tick();
    closeOutlet();
    await bridge.stop();
    bridge = new FakeBridge(certs);
    bridge.levels.set(ZONE, 0);
    const { app } = await start();
    // Before the new process has decided anything, the old process's entries are there.
    expect((await status(app)).log[0]).toMatchObject({
      command: 'off',
      sent: true,
      trigger: 'poll',
    });
    clock.advanceMs(5 * MINUTE);
    await controller.tick();
    expect((await status(app)).log.some((e) => e.command === 'off' && e.sent)).toBe(true);
  });

  it('logs an outside change to the outlet even when it does nothing about it', async () => {
    const { app } = await start();
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(100);
    bridge.setLevelExternally(ZONE, 0);
    await expect
      .poll(async () => (await status(app)).log[0]?.outlet)
      .toEqual({ on: false, by: 'other' });
    const s = await status(app);
    expect(s.log[0]).toMatchObject({ trigger: 'outlet-change', command: null });
    expect(s.log[0]!.reasons.join(' ')).toMatch(/turned off by something other than this server/);
    expect(logs.some((l) => /turned off by something other than this server/.test(l.msg))).toBe(
      true,
    );
  });

  it('notices a change made while it was not running', async () => {
    await start();
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(100);
    closeOutlet();
    await bridge.stop();
    // Someone turns it off during the restart.
    bridge = new FakeBridge(certs);
    bridge.levels.set(ZONE, 0);
    const { app } = await start();
    clock.advanceMs(5 * MINUTE);
    await controller.tick();
    const entry = (await status(app)).log.find((e) => e.trigger === 'boot');
    expect(entry?.outlet).toEqual({ on: false, by: 'other' });
    expect(entry?.reasons.join(' ')).toMatch(/while this server was not running/);
  });

  it('keeps the hold in a file in the state directory', async () => {
    await start();
    net.windScale = 4;
    await controller.tick();
    const saved = JSON.parse(readFileSync(join(stateDir, 'state.json'), 'utf8')) as {
      hold: { since: string } | null;
    };
    expect(saved.hold).toEqual({ since: '2026-12-09T00:52:00.000Z' });
  });

  it('resumes a hold from a state file written before serverOnDone existed', async () => {
    writeFileSync(
      join(stateDir, 'state.json'),
      JSON.stringify({ hold: { since: '2026-12-08T23:30:00.000Z' } }),
    );
    bridge.levels.set(ZONE, 0);
    const { app } = await start();
    expect(logs.some((l) => /unreadable/i.test(l.msg))).toBe(false);
    net.windScale = 0.5;
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(100);
    expect((await status(app)).log[0]).toMatchObject({ command: 'on', sent: true });
  });

  it('starts without a hold, and says so, when the state file is unreadable', async () => {
    writeFileSync(join(stateDir, 'state.json'), '{not json');
    bridge.levels.set(ZONE, 0);
    await start();
    expect(logs.some((l) => l.level === 'warn' && /state.*unreadable/i.test(l.msg))).toBe(true);
    net.windScale = 0.5;
    await controller.tick();
    // No remembered hold: the server never turns on an outlet it did not turn off.
    expect(bridge.levels.get(ZONE)).toBe(0);
  });

  it('starts a new decision log, and still turns the outlet off, when the saved one is unreadable', async () => {
    writeFileSync(join(stateDir, 'log.json'), '{not json');
    const { app } = await start();
    expect(logs.some((l) => l.level === 'warn' && /decision log.*unreadable/i.test(l.msg))).toBe(
      true,
    );
    net.windScale = 4;
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0);
    const s = await status(app);
    expect(s.log[0]).toMatchObject({ command: 'off', sent: true });
    // An entry in a shape this version does not know is treated the same way.
    writeFileSync(join(stateDir, 'log.json'), JSON.stringify([{ at: 'yesterday', trigger: 1 }]));
    closeOutlet();
    await start({}, bridge.port());
    expect((await status(app)).log).toEqual([]);
    expect(logs.filter((l) => /decision log.*unreadable/i.test(l.msg))).toHaveLength(2);
  });

  it('keeps decision-log write errors apart from hold errors', async () => {
    const { app } = await start();
    // A directory where the log file should be: log writes fail, state writes still work.
    mkdirSync(join(stateDir, 'log.json'));
    net.windScale = 4;
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0);
    const s = await status(app);
    expect(s.stateError).toMatch(/decision log.*a restart loses the log/);
    expect(s.stateError).not.toMatch(/turned the outlet off/);
    // The page shows the store's own consequence, not one fixed text for every save error.
    const page = await app.inject({ method: 'GET', url: '/' });
    expect(page.body).not.toContain('a restart forgets that the server turned the outlet off');
    expect(logs.some((l) => /forgets that the server/.test(l.msg))).toBe(false);
  });

  it('still turns the outlet off when the state directory cannot be written, and says so', async () => {
    const file = join(stateDir, 'not-a-dir');
    writeFileSync(file, '');
    const { app } = await start({ STATE_DIR: join(file, 'state') }); // ENOTDIR
    expect(logs.some((l) => l.level === 'error' && /state/i.test(l.msg))).toBe(true);
    net.windScale = 4;
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0);
    expect((await status(app)).stateError).toMatch(
      /not-a-dir.*a restart forgets that the server turned the outlet off/,
    );
  });

  it('serves the status page with the dry-run banner', async () => {
    const { app } = await start({ DRY_RUN: 'true' });
    await controller.tick();
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.body).toContain('/api/status');
    expect(res.body).toMatch(/dry run/i);
  });

  it('shows the schedule window, thresholds and the hourly forecast on the status API', async () => {
    const { app } = await start();
    await controller.tick();
    const s = await status(app);
    // Read from the (fake) bridge's recorded program: on 1 h before sunrise, off 22:00.
    expect(s.schedule).toMatchObject({ open: true, error: null });
    expect(s.schedule.closesAt).toBe('2026-12-09T05:00:00.000Z'); // 22:00 MST
    expect(s.schedule.events.map((e) => e.name)).toEqual(['Inflaties Wake Up', 'Inflaties Sleep']);
    expect(s.thresholds).toMatchObject({ offGustMph: 20, onGustMph: 15 });
    expect(s.forecast.length).toBe(12);
    expect(s.forecast[0]).toMatchObject({ start: '2026-12-09T00:00:00.000Z' });
    expect(s.weather).toMatchObject({
      source: 'open-meteo',
      error: null,
      fetchedAt: '2026-12-09T00:52:00.000Z',
    });
  });
});

describe("service loop: the server's own turn-on (SERVER_ON_AT)", () => {
  // The owner turned the bridge's morning program off: only "Inflaties Sleep" (22:00) is left.
  // 18:00 MST is 01:00Z, eight minutes after the recorded weather.
  const ON_AT = { SERVER_ON_AT: '18:00' };
  const FIRES = '2026-12-09T01:00:00.000Z';
  beforeEach(() => {
    const [, sleep] = recordedEvents.Body.TimeclockEvents;
    bridge.reads.set('/timeclock/1/timeclockevent', {
      bodyType: 'MultipleTimeclockEventDefinition',
      body: { TimeclockEvents: [sleep] },
    });
    bridge.levels.set(ZONE, 0);
  });

  it('turns the outlet on at its time when the wind allows, and says so', async () => {
    const { app } = await start(ON_AT);
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0); // 17:52: not yet
    expect(controller.nextWake()?.toISOString()).toBe(FIRES);
    clock.advanceMs(9 * MINUTE);
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(100);
    const s = await status(app);
    expect(s.schedule.serverOn).toMatchObject({ at: '18:00', lastDone: FIRES });
    expect(s.log[0]).toMatchObject({ command: 'on', sent: true });
  });

  it('keeps it off in wind, then turns it on once calm for the minimum time', async () => {
    await start(ON_AT);
    net.windScale = 4;
    clock.advanceMs(9 * MINUTE);
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0);
    net.windScale = 0.5;
    clock.advanceMs(30 * MINUTE);
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0); // calm, but only 31 of 60 minutes since 18:00
    clock.advanceMs(30 * MINUTE);
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(100);
  });

  it('does not turn it on again after a restart once someone has turned it off', async () => {
    const first = await start(ON_AT);
    clock.advanceMs(9 * MINUTE);
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(100);
    bridge.setLevelExternally(ZONE, 0);
    await expect.poll(() => controller.status().outlet.on).toBe(false);
    closeOutlet();
    await start(ON_AT, first.config.lutron.bridgePort);
    clock.advanceMs(5 * MINUTE);
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0);
    const saved = JSON.parse(readFileSync(join(stateDir, 'state.json'), 'utf8')) as {
      serverOnDone: string | null;
    };
    expect(saved.serverOnDone).toBe(FIRES);
  });

  it('never fires with SERVER_ON_AT=none', async () => {
    await start();
    expect(controller.nextWake()).toBeNull();
    clock.advanceMs(9 * MINUTE);
    await controller.tick();
    expect(bridge.levels.get(ZONE)).toBe(0);
  });
});

describe('Lutron outlet', () => {
  it('fails with the list of zones when the configured name is not on the bridge', async () => {
    const port = await bridge.start();
    const outlet = createLeapOutlet({
      ...loadConfig(env(port, { LUTRON_ZONE_NAME: 'Garage / Outdoor' })).lutron,
      tls: { ca: certs.ca, cert: certs.clientCert, key: certs.clientKey },
      logger,
      onChange: () => undefined,
    });
    closeOutlet = () => outlet.close();
    const err = await outlet.connect().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnknownZoneError);
    expect(String(err)).toMatch(/Hallway \/ Lights/);
  });

  it('logs an error thrown by its change listener instead of dropping it', async () => {
    const port = await bridge.start();
    const outlet = createLeapOutlet({
      ...loadConfig(env(port)).lutron,
      tls: { ca: certs.ca, cert: certs.clientCert, key: certs.clientKey },
      logger,
      onChange: () => {
        throw new Error('listener bug');
      },
    });
    closeOutlet = () => outlet.close();
    await outlet.read();
    bridge.setLevelExternally(ZONE, 0);
    await expect
      .poll(() => logs.some((l) => l.level === 'error' && /listener/.test(l.msg)))
      .toBe(true);
  });

  it('ignores status pushes for other zones', async () => {
    const port = await bridge.start();
    const seen: boolean[] = [];
    const outlet = createLeapOutlet({
      ...loadConfig(env(port)).lutron,
      tls: { ca: certs.ca, cert: certs.clientCert, key: certs.clientKey },
      logger,
      onChange: (on) => seen.push(on),
    });
    closeOutlet = () => outlet.close();
    await outlet.read();
    bridge.setLevelExternally('2', 100);
    bridge.setLevelExternally(ZONE, 0);
    await expect.poll(() => seen).toEqual([false]);
  });
});
