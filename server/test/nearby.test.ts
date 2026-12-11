import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseFinduWxNear, percentileNearby } from '../src/weather/findu.js';

/**
 * findu's list of CWOP stations near the repo's sample point (40.015, -105.2705), recorded
 * 2026-12-11 21:30Z by scripts/record-weather-fixtures.sh, with the nearest station's position
 * and weather page from the same run (they fix the units, see src/weather/findu.ts).
 */
const DIR = join(import.meta.dirname, 'fixtures/weather/20261211T2130Z');
const HTML = readFileSync(join(DIR, 'findu-wxnear.html'), 'utf8');
const FETCHED = new Date('2026-12-11T21:30:00Z');
const SEC = 1000;

describe('parseFinduWxNear', () => {
  const reports = parseFinduWxNear(HTML, FETCHED);

  it('reads every listed station, nearest first', () => {
    expect(reports).toHaveLength(18);
    expect(reports.map((r) => r.call).slice(0, 3)).toEqual(['EW8078', 'FW1714', 'FW9328']);
    expect(reports.at(-1)!.call).toBe('EW3173');
  });

  it('reads distance in miles, report age, and wind in mph', () => {
    // EW8078: 1.0 mi, age 00:00:00:14, speed 0, gust 8 (its weather page: "received 15 seconds
    // ago ... Gusts to 8.0 MPH"; its position 40.022,-105.286 is 0.95 mi from the point).
    expect(reports[0]).toEqual({
      call: 'EW8078',
      distanceMiles: 1,
      at: new Date(FETCHED.getTime() - 14 * SEC),
      sustainedMph: 0,
      gustMph: 8,
    });
    // GW0194: age 00:00:14:46.
    expect(reports[5]).toMatchObject({
      call: 'GW0194',
      distanceMiles: 3.1,
      at: new Date(FETCHED.getTime() - (14 * 60 + 46) * SEC),
      sustainedMph: 2,
      gustMph: 6,
    });
    expect(reports.find((r) => r.call === 'W0RMT-13')).toMatchObject({ distanceMiles: 7.7 });
  });

  it('reads the day and hour fields of the age', () => {
    const older = HTML.replace('00:00:00:14', '01:02:03:04');
    expect(parseFinduWxNear(older, FETCHED)[0]!.at).toEqual(
      new Date(FETCHED.getTime() - (((24 + 2) * 60 + 3) * 60 + 4) * SEC),
    );
  });

  it('reads a blank wind cell as not reported, not as calm', () => {
    const blank = HTML.replace('<td>59</td><td>0</td><td>8</td>', '<td>59</td><td></td><td></td>');
    expect(parseFinduWxNear(blank, FETCHED)[0]).toMatchObject({
      sustainedMph: null,
      gustMph: null,
    });
  });

  it('refuses a page whose columns are not the ones it knows', () => {
    expect(() =>
      parseFinduWxNear(HTML.replace('<td>speed</td>', '<td>km/h</td>'), FETCHED),
    ).toThrow(/columns/);
    expect(() => parseFinduWxNear('<html>busy</html>', FETCHED)).toThrow(/columns/);
  });
});

describe('percentileNearby', () => {
  const reports = parseFinduWxNear(HTML, FETCHED);
  const opts = { now: FETCHED, radiusMiles: 5, maxAgeMinutes: 20, minStations: 3, percentile: 75 };

  it('takes the 75th-percentile gust and sustained wind of the stations within the radius', () => {
    // Within 5 mi: 7 stations. Nearest rank: ceil(0.75 × 7) = 6th value.
    // Gusts 6 8 12 14 14 19 26 → 19; sustained 0 2 3 4 6 6 15 → 6.
    const m = percentileNearby(reports, opts)!;
    expect(m.gustMph).toBe(19);
    expect(m.sustainedMph).toBe(6);
    expect(m.stations.map((s) => s.call)).toEqual([
      'EW8078',
      'FW1714',
      'FW9328',
      'EW3608',
      'FW7730',
      'GW0194',
      'DW0417',
    ]);
    // Dated by its oldest report (GW0194, 14:46 old), so it never counts for longer than that one.
    expect(m.at).toEqual(new Date(FETCHED.getTime() - (14 * 60 + 46) * SEC));
  });

  it('takes the configured percentile', () => {
    // 50th: ceil(3.5) = 4th value, the median. 100th: the highest.
    expect(percentileNearby(reports, { ...opts, percentile: 50 })).toMatchObject({
      gustMph: 14,
      sustainedMph: 4,
    });
    expect(percentileNearby(reports, { ...opts, percentile: 100 })).toMatchObject({
      gustMph: 26,
      sustainedMph: 15,
    });
  });

  it('leaves out reports older than the age limit', () => {
    // GW0194 (14:46 old) drops out: gusts 8 12 14 14 19 26, sustained 0 3 4 6 6 15;
    // ceil(0.75 × 6) = 5th value.
    const m = percentileNearby(reports, { ...opts, maxAgeMinutes: 10 })!;
    expect(m.stations.map((s) => s.call)).not.toContain('GW0194');
    expect(m.gustMph).toBe(19);
    expect(m.sustainedMph).toBe(6);
  });

  it('needs at least the minimum number of stations', () => {
    // Within 2 mi: EW8078, FW1714, FW9328. Gusts 8 14 19 → 19; sustained 0 4 6 → 6.
    expect(percentileNearby(reports, { ...opts, radiusMiles: 2 })).toMatchObject({
      gustMph: 19,
      sustainedMph: 6,
    });
    expect(percentileNearby(reports, { ...opts, radiusMiles: 1.5 })).toBeNull();
  });

  it('takes each percentile over the stations that report that value', () => {
    const blank = parseFinduWxNear(
      HTML.replace('<td>59</td><td>0</td><td>8</td>', '<td>59</td><td>0</td><td></td>'),
      FETCHED,
    );
    // EW8078's gust missing: gusts 6 12 14 14 19 26 → 5th value, 19; sustained unchanged.
    const m = percentileNearby(blank, opts)!;
    expect(m.gustMph).toBe(19);
    expect(m.sustainedMph).toBe(6);
    // With too few gusts left, the gust is unknown while the sustained wind still counts.
    const fewGusts = parseFinduWxNear(
      HTML.replace(/(<td>\d+<\/td><td>\d+<\/td>)<td>\d+<\/td>/g, '$1<td></td>'),
      FETCHED,
    );
    expect(percentileNearby(fewGusts, opts)).toMatchObject({ gustMph: null, sustainedMph: 6 });
  });
});
