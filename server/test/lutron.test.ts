import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LeapConnection } from '../src/lutron/leap.js';
import { findZone, listZones, onZoneStatus, readZoneOn, setZoneOn } from '../src/lutron/bridge.js';
import { parseOffset, readZoneSchedule } from '../src/lutron/schedule.js';
import recordedEvents from './fixtures/lutron/schedule/timeclock_1_timeclockevent.json' with { type: 'json' };
import { makeTestCerts, type TestCerts } from './helpers/certs.js';
import { FakeBridge } from './helpers/fakeBridge.js';

let certs: TestCerts;
let bridge: FakeBridge;
let port: number;
let conn: LeapConnection | undefined;

const tls = () => ({ ca: certs.ca, cert: certs.clientCert, key: certs.clientKey });

/** Injected timeouts: tests abort them by hand instead of waiting on a real timer. */
function manualTimeouts() {
  const pending: { ms: number; controller: AbortController }[] = [];
  return {
    pending,
    timeoutSignal: (ms: number) => {
      const controller = new AbortController();
      pending.push({ ms, controller });
      return controller.signal;
    },
  };
}

beforeAll(() => {
  certs = makeTestCerts();
});

beforeEach(async () => {
  bridge = new FakeBridge(certs);
  port = await bridge.start();
});

afterEach(async () => {
  conn?.close();
  conn = undefined;
  await bridge.stop();
});

afterAll(() => undefined);

async function connect(timeouts = manualTimeouts()) {
  conn = await LeapConnection.connect('127.0.0.1', port, tls(), {
    requestTimeoutMs: 15_000,
    timeoutSignal: timeouts.timeoutSignal,
  });
  return conn;
}

describe('LEAP client against a fake Caséta bridge', () => {
  it('lists zones with their full names, skipping devices that have none', async () => {
    const zones = await listZones(await connect());
    expect(zones).toContainEqual({ id: '1', name: 'Hallway / Lights', deviceType: 'WallDimmer' });
    expect(zones).toContainEqual({
      id: '2',
      name: 'Hallway / Fan',
      deviceType: 'CasetaFanSpeedController',
    });
    expect(zones.map((z) => z.name)).not.toContain('Smart Bridge');
    expect(zones.map((z) => z.name)).not.toContain('Master Bedroom / Pico');
  });

  it('finds a zone by name, ignoring case and spacing around the slash', async () => {
    const zones = await listZones(await connect());
    expect(findZone(zones, 'hallway/LIGHTS').id).toBe('1');
    expect(findZone(zones, '  Hallway  /  Fan ').id).toBe('2');
  });

  it('names every available zone when the configured one does not exist', async () => {
    const zones = await listZones(await connect());
    expect(() => findZone(zones, 'Garage / Outdoor')).toThrow(
      /Garage \/ Outdoor.*Hallway \/ Lights.*Hallway \/ Fan/s,
    );
  });

  it('reads whether a zone is on', async () => {
    const c = await connect();
    expect(await readZoneOn(c, '1')).toBe(false);
    bridge.levels.set('1', 100);
    expect(await readZoneOn(c, '1')).toBe(true);
  });

  it('turns a zone off with GoToLevel 0 and on with GoToLevel 100', async () => {
    const c = await connect();
    bridge.levels.set('1', 100);
    await setZoneOn(c, '1', false);
    expect(bridge.levels.get('1')).toBe(0);
    const sent = bridge.requests.at(-1)!;
    expect(sent.CommuniqueType).toBe('CreateRequest');
    expect(sent.Header.Url).toBe('/zone/1/commandprocessor');
    expect(sent.Body).toEqual({
      Command: { CommandType: 'GoToLevel', Parameter: [{ Type: 'Level', Value: 0 }] },
    });
    await setZoneOn(c, '1', true);
    expect(bridge.levels.get('1')).toBe(100);
  });

  it('reports a change made outside the server, such as the Lutron schedule', async () => {
    const c = await connect();
    await readZoneOn(c, '1'); // make sure the session is up before the push
    const seen: [string, boolean][] = [];
    const got = new Promise<void>((resolve) =>
      onZoneStatus(c, (zone, on) => {
        seen.push([zone, on]);
        resolve();
      }),
    );
    bridge.setLevelExternally('1', 100);
    await got;
    expect(seen).toEqual([['1', true]]);
  });

  it('rejects a request the bridge answers with an exception', async () => {
    const c = await connect();
    await expect(readZoneOn(c, '99')).rejects.toThrow(/404/);
  });

  it('rejects a request the bridge never answers once the timeout fires', async () => {
    const timeouts = manualTimeouts();
    const c = await connect(timeouts);
    bridge.silent.add('/zone/1/status');
    const read = readZoneOn(c, '1');
    await expect.poll(() => timeouts.pending.length).toBeGreaterThan(0);
    const last = timeouts.pending.at(-1)!;
    expect(last.ms).toBe(15_000);
    last.controller.abort();
    await expect(read).rejects.toThrow(/timed out/);
  });

  it('refuses a bridge whose certificate was not signed by the paired CA', async () => {
    const strangerBridge = new FakeBridge({
      ...certs,
      serverCert: certs.strangerCert,
      serverKey: certs.strangerKey,
    });
    const strangerPort = await strangerBridge.start();
    try {
      await expect(
        LeapConnection.connect('127.0.0.1', strangerPort, tls(), {
          requestTimeoutMs: 15_000,
          timeoutSignal: manualTimeouts().timeoutSignal,
        }),
      ).rejects.toThrow();
    } finally {
      await strangerBridge.stop();
    }
  });

  it('is refused by the bridge with a client certificate it did not issue', async () => {
    const attempt = (async () => {
      const c = await LeapConnection.connect(
        '127.0.0.1',
        port,
        { ca: certs.ca, cert: certs.strangerCert, key: certs.strangerKey },
        { requestTimeoutMs: 15_000, timeoutSignal: manualTimeouts().timeoutSignal },
      );
      try {
        // TLS 1.3 reports a refused client certificate after the handshake, on first use.
        await readZoneOn(c, '1');
      } finally {
        c.close();
      }
    })();
    await expect(attempt).rejects.toThrow();
  });

  it('fails pending requests when the bridge drops the connection', async () => {
    const c = await connect();
    bridge.silent.add('/zone/1/status');
    const read = readZoneOn(c, '1');
    await expect.poll(() => bridge.requests.length).toBeGreaterThan(0);
    const closed = new Promise<void>((r) => c.once('close', () => r()));
    await bridge.stop();
    await expect(read).rejects.toThrow(/closed/);
    await closed;
    bridge = new FakeBridge(certs);
    port = await bridge.start();
  });

  it('gives up on a bridge that accepts TCP but never completes the TLS handshake', async () => {
    const mute = createTcpServer(() => undefined);
    await new Promise<void>((r) => mute.listen(0, '127.0.0.1', r));
    const mutePort = (mute.address() as AddressInfo).port;
    const timeouts = manualTimeouts();
    try {
      const attempt = LeapConnection.connect('127.0.0.1', mutePort, tls(), {
        requestTimeoutMs: 15_000,
        timeoutSignal: timeouts.timeoutSignal,
      });
      expect(timeouts.pending).toHaveLength(1);
      expect(timeouts.pending[0]!.ms).toBe(15_000);
      timeouts.pending[0]!.controller.abort();
      await expect(attempt).rejects.toThrow(/timed out/);
    } finally {
      mute.close();
    }
  });

  it('survives malformed pushes and a listener that throws, and keeps answering', async () => {
    const c = await connect();
    await readZoneOn(c, '1');
    const seen: string[] = [];
    onZoneStatus(c, () => {
      throw new Error('listener bug');
    });
    const got = new Promise<void>((resolve) =>
      onZoneStatus(c, (zone) => {
        seen.push(zone);
        resolve();
      }),
    );
    bridge.sendRaw('null');
    bridge.sendRaw('[]');
    bridge.sendRaw('not json');
    bridge.sendRaw('{"CommuniqueType":"ReadResponse"}');
    bridge.sendRaw(
      '{"CommuniqueType":"ReadResponse","Header":{"MessageBodyType":"OneZoneStatus"},"Body":{}}',
    );
    bridge.setLevelExternally('2', 100);
    await got;
    expect(seen).toEqual(['2']);
    expect(await readZoneOn(c, '2')).toBe(true);
  });

  it('drops the connection when a request times out, so the next use reconnects', async () => {
    const timeouts = manualTimeouts();
    const c = await connect(timeouts);
    let closed = false;
    c.on('close', () => (closed = true));
    bridge.silent.add('/zone/1/status');
    const read = readZoneOn(c, '1');
    await expect.poll(() => timeouts.pending.length).toBeGreaterThan(0);
    timeouts.pending.at(-1)!.controller.abort();
    await expect(read).rejects.toThrow(/timed out/);
    // Closed at once, not when the socket finishes tearing down, so the caller's very next
    // request goes to a new connection instead of the dead one.
    expect(closed).toBe(true);
    await expect(readZoneOn(c, '2')).rejects.toThrow(/closed/);
  });
});

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

describe('reading the Lutron schedule', () => {
  it("reads the timeclock events that switch the zone, as recorded from the owner's bridge", async () => {
    expect((await readZoneSchedule(await connect(), '1')).events).toEqual([
      {
        name: 'Inflaties Wake Up',
        days: EVERY_DAY,
        time: { kind: 'sunrise', offsetMinutes: -60 },
        on: true,
      },
      {
        name: 'Inflaties Sleep',
        days: EVERY_DAY,
        time: { kind: 'fixed', hour: 22, minute: 0 },
        on: false,
      },
    ]);
    // Reads only: the schedule is never changed.
    expect(bridge.requests.every((r) => r.CommuniqueType === 'ReadRequest')).toBe(true);
  });

  it('leaves out events that switch other zones', async () => {
    bridge.scheduleZone = '2';
    expect((await readZoneSchedule(await connect(), '1')).events).toEqual([]);
  });

  it('reads the days of the week an event runs on', async () => {
    const [wake, sleep] = recordedEvents.Body.TimeclockEvents;
    bridge.reads.set('/timeclock/1/timeclockevent', {
      bodyType: 'MultipleTimeclockEventDefinition',
      body: { TimeclockEvents: [{ ...wake, Saturday: false, Sunday: false }, sleep] },
    });
    const [first] = (await readZoneSchedule(await connect(), '1')).events;
    expect(first!.days).toEqual([1, 2, 3, 4, 5]);
  });

  it('refuses an event for the zone that it cannot place in time', async () => {
    const [wake, sleep] = recordedEvents.Body.TimeclockEvents;
    bridge.reads.set('/timeclock/1/timeclockevent', {
      bodyType: 'MultipleTimeclockEventDefinition',
      body: { TimeclockEvents: [{ ...wake, ScheduleType: 'DateRange' }, sleep] },
    });
    await expect(readZoneSchedule(await connect(), '1')).rejects.toThrow(/DateRange/);
  });

  it('ignores, and names, an event whose program has no preset, instead of failing', async () => {
    const [wake, sleep] = recordedEvents.Body.TimeclockEvents;
    const other = {
      ...sleep,
      href: '/timeclockevent/99',
      Name: 'Something else',
      ProgrammingModel: { href: '/programmingmodel/199' },
    };
    bridge.reads.set('/timeclock/1/timeclockevent', {
      bodyType: 'MultipleTimeclockEventDefinition',
      body: { TimeclockEvents: [wake, sleep, other] },
    });
    bridge.reads.set('/programmingmodel/199', {
      bodyType: 'OneProgrammingModelDefinition',
      body: {
        ProgrammingModel: {
          href: '/programmingmodel/199',
          ProgrammingModelType: 'AdvancedToggleProgrammingModel',
        },
      },
    });
    const read = await readZoneSchedule(await connect(), '1');
    expect(read.events).toHaveLength(2);
    expect(read.ignored).toEqual(['Something else (AdvancedToggleProgrammingModel, no preset)']);
  });

  it('fails when any step of the schedule cannot be read', async () => {
    bridge.reads.set('/preset/141', null);
    await expect(readZoneSchedule(await connect(), '1')).rejects.toThrow(/404/);
  });

  // Offsets recorded from the owner's bridge on 2026-12-09: event 16 "-1:00:00" (sunrise, the
  // app's "1 hour before"), 24 "-30:00" (sunset), 27 "30:00" (sunrise), 29 "-1:00:00" (sunset).
  // Two parts are minutes:seconds: the bridge writes the hour only when it is non-zero.
  it('parses astronomic offsets as the bridge writes them', () => {
    expect(parseOffset('-1:00:00')).toBe(-60);
    expect(parseOffset('-30:00')).toBe(-30);
    expect(parseOffset('30:00')).toBe(30);
    expect(() => parseOffset(undefined)).toThrow(/offset/);
    expect(() => parseOffset('soon')).toThrow(/soon/);
  });
});
