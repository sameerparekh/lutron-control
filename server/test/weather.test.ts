import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { maxInWindow, toMph } from '../src/weather/units.js';
import { parseNwsAlerts, parseNwsGrid, parseNwsObservation } from '../src/weather/nws.js';
import { parseOpenMeteo } from '../src/weather/openMeteo.js';

/** Real responses recorded by scripts/record-weather-fixtures.sh on 2026-12-09 00:52Z. */
const DIR = join(import.meta.dirname, 'fixtures/weather/20261209T0052Z');
const fixture = (name: string): unknown => JSON.parse(readFileSync(join(DIR, name), 'utf8'));
/** KBDU reports recorded 2026-12-11 21:14Z: several have wind in the METAR but not decoded yet. */
const RECENT = JSON.parse(
  readFileSync(
    join(import.meta.dirname, 'fixtures/weather/20261211T2114Z/nws-kbdu-recent.json'),
    'utf8',
  ),
) as { features: { properties: { timestamp: string } }[] };
const report = (timestamp: string) =>
  RECENT.features.find((f) => f.properties.timestamp === timestamp)!;
const KT = 1852 / 1609.344;

describe('toMph', () => {
  it('converts the units NWS and Open-Meteo report', () => {
    expect(toMph(1.609344, 'wmoUnit:km_h-1')).toBeCloseTo(1, 6);
    expect(toMph(1, 'wmoUnit:m_s-1')).toBeCloseTo(2.236936, 5);
    expect(toMph(1, 'wmoUnit:kn')).toBeCloseTo(1.150779, 5);
    expect(toMph(7, 'mp/h')).toBe(7);
  });

  it('refuses a unit it does not know rather than guessing', () => {
    expect(() => toMph(1, 'wmoUnit:furlong_fortnight-1')).toThrow(/unit/);
  });
});

describe('parseNwsGrid', () => {
  const grid = parseNwsGrid(fixture('nws-gridpoints.json'));

  it('reads windSpeed and windGust as mph periods with ISO-8601 durations', () => {
    // nws-gridpoints.json: windGust[0] = 14.816 km/h over 2026-12-08T12:00Z/PT2H
    expect(grid.gust[0]).toEqual({
      start: new Date('2026-12-08T12:00:00Z'),
      end: new Date('2026-12-08T14:00:00Z'),
      mph: expect.closeTo(9.206, 3),
    });
    // windSpeed[0] = 5.556 km/h over the same 2 hours
    expect(grid.sustained[0]!.mph).toBeCloseTo(3.452, 3);
    expect(grid.sustained).toHaveLength(97);
    expect(grid.gust).toHaveLength(127);
    expect(grid.updatedAt).toEqual(new Date('2026-12-08T18:45:56Z'));
  });

  it('handles day-and-hour durations', () => {
    const g = parseNwsGrid({
      properties: {
        updateTime: '2026-12-08T18:45:56+00:00',
        windSpeed: {
          uom: 'wmoUnit:km_h-1',
          values: [{ validTime: '2026-12-08T12:00:00+00:00/P1DT3H', value: 10 }],
        },
        windGust: { uom: 'wmoUnit:km_h-1', values: [] },
      },
    });
    expect(g.sustained[0]!.end).toEqual(new Date('2026-12-09T15:00:00Z'));
  });

  it('rejects a zero-length duration', () => {
    const g = (validTime: string) => ({
      properties: {
        updateTime: '2026-12-08T18:45:56+00:00',
        windSpeed: { uom: 'wmoUnit:km_h-1', values: [{ validTime, value: 10 }] },
        windGust: { uom: 'wmoUnit:km_h-1', values: [] },
      },
    });
    expect(() => parseNwsGrid(g('2026-12-08T12:00:00+00:00/PT'))).toThrow(/validTime/);
    expect(() => parseNwsGrid(g('2026-12-08T12:00:00+00:00/P'))).toThrow(/validTime/);
    // A start time without an offset is ambiguous.
    expect(() => parseNwsGrid(g('2026-12-08T12:00:00/PT1H'))).toThrow(/validTime/);
  });

  it('rejects a malformed updateTime', () => {
    expect(() =>
      parseNwsGrid({
        properties: {
          updateTime: 'yesterday',
          windSpeed: { uom: 'wmoUnit:km_h-1', values: [] },
          windGust: { uom: 'wmoUnit:km_h-1', values: [] },
        },
      }),
    ).toThrow();
  });

  it('rejects a response without wind series', () => {
    expect(() => parseNwsGrid({ properties: {} })).toThrow();
  });
});

describe('maxInWindow', () => {
  const grid = parseNwsGrid(fixture('nws-gridpoints.json'));

  it('takes the max over every period that overlaps the window', () => {
    // 14:00-16:00Z overlaps gust periods 14:00/PT1H (18.52 km/h) and 15:00/PT1H (20.372 km/h).
    const max = maxInWindow(
      grid.gust,
      new Date('2026-12-08T14:30:00Z'),
      new Date('2026-12-08T15:30:00Z'),
    );
    expect(max).toBeCloseTo(20.372 / 1.609344, 3);
  });

  it('returns null when the periods leave part of the window uncovered', () => {
    // The gust series is recorded only through 2026-12-16; a gap must not read as calm.
    const last = grid.gust[grid.gust.length - 1]!;
    expect(
      maxInWindow(
        grid.gust,
        new Date(last.end.getTime() - 3_600_000),
        new Date(last.end.getTime() + 3_600_000),
      ),
    ).toBeNull();
    const hole = [
      { start: new Date('2026-12-09T00:00Z'), end: new Date('2026-12-09T01:00Z'), mph: 5 },
      { start: new Date('2026-12-09T02:00Z'), end: new Date('2026-12-09T03:00Z'), mph: 5 },
    ];
    expect(
      maxInWindow(hole, new Date('2026-12-09T00:00Z'), new Date('2026-12-09T03:00Z')),
    ).toBeNull();
  });

  it('returns null when nothing covers the window', () => {
    expect(maxInWindow(grid.gust, new Date('2030-01-01Z'), new Date('2030-01-02Z'))).toBeNull();
  });
});

describe('parseNwsObservation', () => {
  it('reads KBDU wind in mph and keeps a missing gust as null', () => {
    // nws-kbdu-latest.json: windSpeed 11.16 km/h, windGust null, at 2026-12-09T00:15Z
    expect(parseNwsObservation(fixture('nws-kbdu-latest.json'))).toEqual({
      at: new Date('2026-12-09T00:15:00Z'),
      sustainedMph: expect.closeTo(11.16 / 1.609344, 6),
      gustMph: null,
    });
  });

  it('reads the wind from the METAR when NWS has not decoded it yet', () => {
    // 20:15Z: windSpeed and windGust null; rawMessage "... 27016G21KT ...".
    expect(parseNwsObservation(report('2026-12-11T20:15:00+00:00'))).toEqual({
      at: new Date('2026-12-11T20:15:00Z'),
      sustainedMph: expect.closeTo(16 * KT, 6),
      gustMph: expect.closeTo(21 * KT, 6),
    });
  });

  it('keeps a decoded value and fills only what is missing from the METAR', () => {
    // 17:55Z: windGust 33.48 km/h decoded, windSpeed null; rawMessage "... 22015G18KT ...".
    expect(parseNwsObservation(report('2026-12-11T17:55:00+00:00'))).toEqual({
      at: new Date('2026-12-11T17:55:00Z'),
      sustainedMph: expect.closeTo(15 * KT, 6),
      gustMph: expect.closeTo(33.48 / 1.609344, 6),
    });
  });

  it('keeps nothing when neither the decoded values nor the METAR have wind', () => {
    // 19:55Z: no decoded wind and an empty rawMessage.
    expect(parseNwsObservation(report('2026-12-11T19:55:00+00:00'))).toMatchObject({
      sustainedMph: null,
      gustMph: null,
    });
  });

  it('reads a calm METAR as zero and a report without a gust group as no gust', () => {
    // 16:55Z: "19006KT", windSpeed 11.16 km/h decoded.
    expect(parseNwsObservation(report('2026-12-11T16:55:00+00:00')).gustMph).toBeNull();
    const calm = structuredClone(report('2026-12-11T20:15:00+00:00')) as unknown as {
      properties: { rawMessage: string };
    };
    calm.properties.rawMessage = 'KBDU 112015Z AUTO 00000KT 10SM CLR 16/M11 A2956';
    expect(parseNwsObservation(calm)).toMatchObject({ sustainedMph: 0, gustMph: null });
  });
});

describe('parseNwsAlerts', () => {
  it('returns no alerts for an empty response', () => {
    expect(parseNwsAlerts(fixture('nws-alerts-active.json'))).toEqual([]);
  });

  it('reads every wind alert with its event and time span', () => {
    // A nationwide sample recorded a minute later (Boulder had no alert that day).
    const raw = JSON.parse(
      readFileSync(
        join(import.meta.dirname, 'fixtures/weather/20261209T0053Z/nws-alerts-wind-sample.json'),
        'utf8',
      ),
    ) as unknown;
    const alerts = parseNwsAlerts(raw);
    expect(alerts).toHaveLength(35);
    expect(alerts[0]).toEqual({
      event: 'Wind Advisory',
      onset: new Date('2026-12-09T12:00:00Z'),
      ends: new Date('2026-12-10T00:00:00Z'),
    });
    expect(new Set(alerts.map((a) => a.event))).toEqual(
      new Set(['Wind Advisory', 'High Wind Warning', 'High Wind Watch']),
    );
  });

  it('ignores alerts that are not about wind, tests, and cancellations', () => {
    const base = { onset: '2026-12-09T03:00:00-07:00', ends: '2026-12-09T15:00:00-07:00' };
    const alerts = parseNwsAlerts({
      features: [
        {
          properties: {
            ...base,
            event: 'Winter Storm Warning',
            status: 'Actual',
            messageType: 'Alert',
          },
        },
        {
          properties: { ...base, event: 'High Wind Warning', status: 'Test', messageType: 'Alert' },
        },
        {
          properties: {
            ...base,
            event: 'High Wind Warning',
            status: 'Actual',
            messageType: 'Cancel',
          },
        },
        {
          properties: {
            ...base,
            event: 'High Wind Warning',
            status: 'Actual',
            messageType: 'Update',
          },
        },
      ],
    });
    expect(alerts.map((a) => a.event)).toEqual(['High Wind Warning']);
  });

  it('uses effective and expires when onset and ends are missing', () => {
    const [a] = parseNwsAlerts({
      features: [
        {
          properties: {
            event: 'High Wind Warning',
            status: 'Actual',
            messageType: 'Alert',
            onset: null,
            effective: '2026-12-09T03:00:00-07:00',
            ends: null,
            expires: '2026-12-09T15:00:00-07:00',
          },
        },
      ],
    });
    expect(a).toEqual({
      event: 'High Wind Warning',
      onset: new Date('2026-12-09T10:00:00Z'),
      ends: new Date('2026-12-09T22:00:00Z'),
    });
  });

  it('rejects a wind alert with no time span or a malformed time', () => {
    const alert = (props: Record<string, unknown>) => ({
      features: [
        {
          properties: {
            event: 'High Wind Warning',
            status: 'Actual',
            messageType: 'Alert',
            ...props,
          },
        },
      ],
    });
    expect(() => parseNwsAlerts(alert({ onset: '2026-12-09T03:00:00-07:00' }))).toThrow(
      /time span/,
    );
    expect(() =>
      parseNwsAlerts(alert({ onset: '2026-12-09T03:00:00-07:00', ends: 'tomorrow' })),
    ).toThrow();
  });
});

describe('parseOpenMeteo', () => {
  it('reads hourly wind and the current reading in mph', () => {
    const m = parseOpenMeteo(fixture('open-meteo.json'));
    expect(m.current).toEqual({
      at: new Date('2026-12-09T00:45:00Z'),
      sustainedMph: 1.1,
      gustMph: 1.1,
    });
    expect(m.sustained[0]!.start).toEqual(new Date('2026-12-09T00:00:00Z'));
    expect(m.sustained[0]!.end).toEqual(new Date('2026-12-09T01:00:00Z'));
    expect(m.gust).toHaveLength(m.sustained.length);
  });

  it('refuses a response that is not in mph', () => {
    const raw = fixture('open-meteo.json') as { hourly_units: Record<string, string> };
    expect(() =>
      parseOpenMeteo({ ...raw, hourly_units: { ...raw.hourly_units, wind_gusts_10m: 'km/h' } }),
    ).toThrow(/mph|unit/);
  });
});
