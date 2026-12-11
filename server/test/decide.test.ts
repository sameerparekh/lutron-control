import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { decide, type DecideInput } from '../src/rules/decide.js';
import type { WindSnapshot } from '../src/weather/client.js';
import type { WindAlert } from '../src/weather/nws.js';
import type { WindPeriod, WindReading } from '../src/weather/units.js';

const wind = loadConfig({
  LUTRON_BRIDGE_HOST: '192.168.1.20',
  LUTRON_CERT_DIR: '/run/lutron-certs',
  LUTRON_ZONE_NAME: 'Garage Outdoor',
  LATITUDE: '40.015',
  LONGITUDE: '-105.2705',
  NWS_OBSERVATION_STATION: 'KBDU',
  NWS_USER_AGENT: 'test',
  STATE_DIR: '/unused',
  SERVER_ON_AT: 'none',
}).wind;

const NOW = new Date('2026-12-09T17:00:00Z');
const at = (minutesFromNow: number) => new Date(NOW.getTime() + minutesFromNow * 60_000);

/** Hourly periods covering [-2 h, +12 h) at a constant speed, with optional overrides. */
function series(mph: number, overrides: Record<number, number> = {}): WindPeriod[] {
  return Array.from({ length: 14 }, (_, i) => {
    const h = i - 2;
    return { start: at(h * 60), end: at((h + 1) * 60), mph: overrides[h] ?? mph };
  });
}

function snapshot(o: {
  gust?: WindPeriod[];
  sustained?: WindPeriod[];
  measured?: WindReading | null;
  modelledCurrent?: WindReading | null;
  nearby?: WindSnapshot['nearby'];
  alerts?: WindAlert[] | null;
  fetchedAt?: Date;
  forecastIssuedAt?: Date | null;
}): WindSnapshot {
  return {
    source: 'nws',
    fetchedAt: o.fetchedAt ?? at(-5),
    forecastIssuedAt: o.forecastIssuedAt === undefined ? at(-60) : o.forecastIssuedAt,
    gust: o.gust ?? series(8),
    sustained: o.sustained ?? series(4),
    measured: o.measured === undefined ? { at: at(-20), sustainedMph: 3, gustMph: 6 } : o.measured,
    modelledCurrent: o.modelledCurrent ?? null,
    nearby: o.nearby ?? null,
    nearbyNote: null,
    skipped: [],
    alerts: o.alerts === undefined ? [] : o.alerts,
  };
}

function input(o: Partial<DecideInput> = {}): DecideInput {
  return {
    now: NOW,
    snapshot: snapshot({}),
    outletOn: true,
    hold: null,
    windowOpen: true,
    windowOpenedAt: at(-600),
    serverOn: { at: null, doneAt: null, graceMinutes: 60 },
    wind,
    ...o,
  };
}

const alert = (onsetMin: number, endsMin: number): WindAlert => ({
  event: 'High Wind Warning',
  onset: at(onsetMin),
  ends: at(endsMin),
});

describe('decide: turning off', () => {
  it('does nothing on a calm day', () => {
    const d = decide(input());
    expect(d.command).toBeNull();
    expect(d.hold).toBeNull();
    expect(d.assessment).toBe('calm');
  });

  it('turns off when forecast gusts reach the threshold within the look-ahead', () => {
    // Defaults (server/src/config.ts): off at 20 mph gusts, 3 h look-ahead.
    const d = decide(input({ snapshot: snapshot({ gust: series(8, { 2: 20 }) }) }));
    expect(d.command).toBe('off');
    expect(d.hold).toEqual({ since: NOW });
    expect(d.assessment).toBe('windy');
    expect(d.reasons.join(' ')).toMatch(/gust/i);
  });

  it('ignores gusts beyond the look-ahead', () => {
    const d = decide(input({ snapshot: snapshot({ gust: series(8, { 3: 40 }) }) }));
    expect(d.command).toBeNull();
  });

  it('turns off when forecast sustained wind reaches its threshold', () => {
    const d = decide(input({ snapshot: snapshot({ sustained: series(4, { 0: 15 }) }) }));
    expect(d.command).toBe('off');
  });

  it('turns off on a fresh measured gust even when the forecast is calm', () => {
    const measured = { at: at(-20), sustainedMph: 8, gustMph: 22 };
    expect(decide(input({ snapshot: snapshot({ measured }) })).command).toBe('off');
  });

  it('ignores a measurement older than the measured-wind age limit', () => {
    // Default 90 min.
    const measured = { at: at(-91), sustainedMph: 8, gustMph: 22 };
    expect(decide(input({ snapshot: snapshot({ measured }) })).command).toBeNull();
  });

  it('turns off on a modelled current gust too', () => {
    const modelledCurrent = { at: at(-10), sustainedMph: 5, gustMph: 21 };
    expect(decide(input({ snapshot: snapshot({ modelledCurrent }) })).command).toBe('off');
  });

  it("turns off on the nearby stations' percentile gust or sustained wind", () => {
    const nearby = (gustMph: number, sustainedMph: number, ageMin = 5) => ({
      at: at(-ageMin),
      gustMph,
      sustainedMph,
      stations: [],
    });
    expect(decide(input({ snapshot: snapshot({ nearby: nearby(20, 5) }) })).command).toBe('off');
    expect(decide(input({ snapshot: snapshot({ nearby: nearby(10, 15) }) })).command).toBe('off');
    expect(decide(input({ snapshot: snapshot({ nearby: nearby(19, 14) }) })).command).toBeNull();
    // Like any reading, an old percentile stops counting after WIND_MEASURED_MAX_AGE_MINUTES (90).
    expect(
      decide(input({ snapshot: snapshot({ nearby: nearby(30, 20, 91) }) })).command,
    ).toBeNull();
  });

  it('keeps the outlet off while the nearby percentile is above the restore thresholds', () => {
    const hold = { since: at(-120) };
    const nearby = { at: at(-5), gustMph: 16, sustainedMph: 5, stations: [] };
    const d = decide(input({ outletOn: false, hold, snapshot: snapshot({ nearby }) }));
    expect(d.assessment).toBe('between');
    expect(d.command).toBeNull();
    expect(d.restoreGustMph).toBe(16);
  });

  it('turns off for a wind alert in effect now or starting within the look-ahead', () => {
    expect(decide(input({ snapshot: snapshot({ alerts: [alert(-60, 60)] }) })).command).toBe('off');
    expect(decide(input({ snapshot: snapshot({ alerts: [alert(120, 600)] }) })).command).toBe(
      'off',
    );
  });

  it('ignores an alert that has ended or starts after the look-ahead', () => {
    expect(decide(input({ snapshot: snapshot({ alerts: [alert(-300, -1)] }) })).command).toBeNull();
    // The window is [now, now + look-ahead), the same half-open window as the forecast.
    expect(decide(input({ snapshot: snapshot({ alerts: [alert(180, 600)] }) })).command).toBeNull();
  });

  it('fails safe with no weather data at all', () => {
    const d = decide(input({ snapshot: null }));
    expect(d.command).toBe('off');
    expect(d.reasons.join(' ')).toMatch(/no weather data/i);
  });

  it('fails safe when the last fetch is older than the stale limit', () => {
    // Default 180 min.
    const d = decide(input({ snapshot: snapshot({ fetchedAt: at(-181) }) }));
    expect(d.command).toBe('off');
    expect(d.reasons.join(' ')).toMatch(/stale/i);
    expect(decide(input({ snapshot: snapshot({ fetchedAt: at(-180) }) })).command).toBeNull();
  });

  it('fails safe when the forecast itself was issued too long ago', () => {
    // Default 720 min.
    const d = decide(input({ snapshot: snapshot({ forecastIssuedAt: at(-721) }) }));
    expect(d.command).toBe('off');
  });

  it('fails safe when the forecast does not cover the whole look-ahead', () => {
    const gust = series(8).filter((p) => p.start.getTime() !== at(60).getTime());
    const d = decide(input({ snapshot: snapshot({ gust }) }));
    expect(d.command).toBe('off');
    expect(d.reasons.join(' ')).toMatch(/gap|cover/i);
  });

  it('turns off when the outlet state is unknown', () => {
    const d = decide(input({ outletOn: null, snapshot: snapshot({ gust: series(25) }) }));
    expect(d.command).toBe('off');
  });

  it('leaves an outlet the schedule already turned off alone, and takes no hold', () => {
    const d = decide(input({ outletOn: false, snapshot: snapshot({ gust: series(25) }) }));
    expect(d.command).toBeNull();
    expect(d.hold).toBeNull();
  });

  it('keeps its hold while the outlet stays off in wind, so it can restore later', () => {
    const hold = { since: at(-120) };
    const d = decide(input({ outletOn: false, hold, snapshot: snapshot({ gust: series(25) }) }));
    expect(d.command).toBeNull();
    expect(d.hold).toEqual(hold);
  });

  it('turns it off again, keeping the original hold, when something turns it on in wind', () => {
    const hold = { since: at(-120) };
    const d = decide(input({ outletOn: true, hold, snapshot: snapshot({ gust: series(25) }) }));
    expect(d.command).toBe('off');
    expect(d.hold).toEqual(hold);
  });
});

describe('decide: turning back on', () => {
  const held = (minutesAgo: number) => ({
    outletOn: false,
    hold: { since: at(-minutesAgo) },
  });

  it('turns back on when calm, inside the window, after the minimum time off', () => {
    // Defaults: restore below 15 mph gusts and 10 mph sustained, after 60 min off.
    const d = decide(input(held(60)));
    expect(d.command).toBe('on');
    expect(d.hold).toBeNull();
  });

  it('waits out the minimum time off', () => {
    const d = decide(input(held(59)));
    expect(d.command).toBeNull();
    expect(d.hold).toEqual({ since: at(-59) });
  });

  it('keeps holding between the restore and shutoff thresholds (hysteresis)', () => {
    const d = decide(input({ ...held(120), snapshot: snapshot({ gust: series(17) }) }));
    expect(d.command).toBeNull();
    expect(d.assessment).toBe('between');
    expect(d.hold).toEqual({ since: at(-120) });
  });

  it('judges the restore on the next hour only (WIND_RESTORE_LOOKAHEAD_MINUTES, default 60)', () => {
    // Calm for the next hour, then gusts above the restore threshold but below the shutoff one.
    const d = decide(
      input({ ...held(120), snapshot: snapshot({ gust: series(8, { 1: 17, 2: 17 }) }) }),
    );
    expect(d.command).toBe('on');
    expect(d.assessment).toBe('calm');
    // Both maxima are reported, so the status page can show what each judgement used.
    expect(d.gustMph).toBe(17);
    expect(d.restoreGustMph).toBe(8);
    expect(d.restoreSustainedMph).toBe(4);
  });

  it('still holds when the next hour is above the restore threshold', () => {
    const d = decide(input({ ...held(120), snapshot: snapshot({ gust: series(8, { 0: 17 }) }) }));
    expect(d.command).toBeNull();
    expect(d.assessment).toBe('between');
  });

  it('stays off when the shutoff threshold is reached within the full look-ahead', () => {
    const d = decide(input({ ...held(120), snapshot: snapshot({ gust: series(8, { 2: 20 }) }) }));
    expect(d.command).toBeNull();
    expect(d.assessment).toBe('windy');
    expect(d.hold).toEqual({ since: at(-120) });
  });

  it('counts a fresh measured gust in the restore check', () => {
    const measured = { at: at(-20), sustainedMph: 5, gustMph: 17 };
    const d = decide(input({ ...held(120), snapshot: snapshot({ measured }) }));
    expect(d.command).toBeNull();
  });

  it('never turns on outside the schedule window, and releases the hold there', () => {
    const d = decide(input({ ...held(120), windowOpen: false }));
    expect(d.command).toBeNull();
    expect(d.hold).toBeNull();
  });

  it('keeps the hold, without restoring, while the schedule is unknown', () => {
    const d = decide(input({ ...held(120), windowOpen: null, windowOpenedAt: null }));
    expect(d.command).toBeNull();
    expect(d.hold).toEqual({ since: at(-120) });
    expect(d.reasons.join(' ')).toMatch(/schedule unknown/);
  });

  it('releases a hold from before the current schedule window opened, instead of restoring', () => {
    // Held during an earlier window (e.g. the server was down across the 22:00 close).
    const d = decide(input({ ...held(700), windowOpenedAt: at(-600) }));
    expect(d.command).toBeNull();
    expect(d.hold).toBeNull();
    expect(d.reasons.join(' ')).toMatch(/earlier schedule window/);
  });

  it('restores after wind that spans the schedule close, once it is calm', () => {
    // Held since yesterday evening; windy all night. The schedule turned the outlet on when the
    // window opened 5 min ago, and it is still windy, so the server turns it off again.
    const windy = snapshot({ gust: series(25) });
    const d1 = decide(
      input({ outletOn: true, hold: { since: at(-700) }, windowOpenedAt: at(-5), snapshot: windy }),
    );
    expect(d1.command).toBe('off');
    expect(d1.hold).toEqual({ since: NOW });
    // 70 min later it is calm: the server restores what it turned off this window.
    const d2 = decide(
      input({
        now: at(70),
        outletOn: false,
        hold: d1.hold,
        windowOpenedAt: at(-5),
        snapshot: snapshot({
          fetchedAt: at(65),
          measured: { at: at(60), sustainedMph: 3, gustMph: 6 },
        }),
      }),
    );
    expect(d2.command).toBe('on');
  });

  it('does not restore while alerts are unknown', () => {
    const d = decide(input({ ...held(120), snapshot: snapshot({ alerts: null }) }));
    expect(d.command).toBeNull();
    expect(d.hold).toEqual({ since: at(-120) });
  });

  it('never turns on an outlet the server did not turn off', () => {
    const d = decide(input({ outletOn: false, hold: null }));
    expect(d.command).toBeNull();
  });

  it('drops the hold once the outlet is seen on and it is not windy', () => {
    const d = decide(input({ outletOn: true, hold: { since: at(-10) } }));
    expect(d.command).toBeNull();
    expect(d.hold).toBeNull();
  });
});

describe('measuredFresh', () => {
  it('counts a reading exactly at the age limit and not one a moment past it', async () => {
    const { measuredFresh } = await import('../src/rules/decide.js');
    const now = new Date('2026-12-09T02:00:00Z');
    const at = (minAgo: number) => ({
      at: new Date(now.getTime() - minAgo * 60_000),
      sustainedMph: 5,
      gustMph: null,
    });
    const c = { measuredMaxAgeMinutes: 90 };
    expect(measuredFresh(at(90), now, c)).toBe(true);
    expect(measuredFresh(at(90.4), now, c)).toBe(false);
  });
});

describe("decide: the server's own turn-on (SERVER_ON_AT)", () => {
  // The turn-on fired 5 minutes ago and opened the window; the outlet is off.
  const FIRED = at(-5);
  const due = (o: Partial<DecideInput> = {}) =>
    input({
      outletOn: false,
      windowOpen: true,
      windowOpenedAt: FIRED,
      serverOn: { at: FIRED, doneAt: null, graceMinutes: 60 },
      ...o,
    });
  const windy = snapshot({ gust: series(8, { 1: 25 }) });
  const between = snapshot({ gust: series(17) });

  it('turns the outlet on when calm, and records that it has', () => {
    const d = decide(due());
    expect(d.command).toBe('on');
    expect(d.hold).toBeNull();
    expect(d.serverOnDone).toEqual(FIRED);
    expect(d.reasons.join(' ')).toMatch(/scheduled turn-on/);
  });

  it('turns it on between thresholds too: only wind over the shutoff thresholds stops it', () => {
    const d = decide(due({ snapshot: between }));
    expect(d.assessment).toBe('between');
    expect(d.command).toBe('on');
  });

  it('skips it in wind, and holds so the outlet comes on once it is calm', () => {
    const d = decide(due({ snapshot: windy }));
    expect(d.command).toBeNull();
    expect(d.hold).toEqual({ since: FIRED });
    expect(d.serverOnDone).toEqual(FIRED);
    expect(d.reasons.join(' ')).toMatch(/skipped.*wind/i);
    // Later that morning, calm and past the minimum time off: the hold turns it on.
    const later = decide(
      input({
        now: at(-5 + 61),
        outletOn: false,
        hold: d.hold,
        windowOpenedAt: FIRED,
        serverOn: { at: FIRED, doneAt: FIRED, graceMinutes: 60 },
      }),
    );
    expect(later.command).toBe('on');
  });

  it('acts on each turn-on only once: an outlet someone turns off afterwards stays off', () => {
    const d = decide(due({ serverOn: { at: FIRED, doneAt: FIRED, graceMinutes: 60 } }));
    expect(d.command).toBeNull();
    expect(d.serverOnDone).toEqual(FIRED);
  });

  it('marks it done without a command when the outlet is already on', () => {
    const d = decide(due({ outletOn: true }));
    expect(d.command).toBeNull();
    expect(d.serverOnDone).toEqual(FIRED);
  });

  it('still turns the outlet off in wind when it is already on at the turn-on', () => {
    const d = decide(due({ outletOn: true, snapshot: windy }));
    expect(d.command).toBe('off');
    expect(d.serverOnDone).toEqual(FIRED);
  });

  it('waits while the outlet state is unknown', () => {
    const d = decide(due({ outletOn: null }));
    expect(d.command).not.toBe('on');
    expect(d.serverOnDone).toBeNull();
  });

  it('does not act on a turn-on it missed by more than the grace period (e.g. it was down)', () => {
    const d = decide(due({ now: at(-5 + 61) }));
    expect(d.command).toBeNull();
    expect(d.hold).toBeNull();
    expect(d.serverOnDone).toEqual(FIRED);
    expect(d.reasons.join(' ')).toMatch(/missed/);
  });

  it('acts on a turn-on newer than the last one it handled', () => {
    const d = decide(due({ serverOn: { at: FIRED, doneAt: at(-24 * 60), graceMinutes: 60 } }));
    expect(d.command).toBe('on');
  });

  it('carries the last handled turn-on forward when none is due', () => {
    const d = decide(input({ serverOn: { at: null, doneAt: at(-600), graceMinutes: 60 } }));
    expect(d.serverOnDone).toEqual(at(-600));
  });

  it('does not cut short a wind hold already running in the window, even between thresholds', () => {
    const d = decide(due({ snapshot: between, hold: { since: at(-10) } }));
    expect(d.command).toBeNull();
    // The minimum time off now counts from the turn-on; the restore needs calm, as always.
    expect(d.hold).toEqual({ since: FIRED });
    expect(d.serverOnDone).toEqual(FIRED);
  });
});
