import { toMph, type WindReading } from './units.js';

/**
 * findu's list of Citizen Weather Observer Program (CWOP) stations near a point:
 * http://www.findu.com/cgi-bin/wxnear.cgi?lat=&lon=&noold=1 (HTML only, no key). These are home
 * weather stations, so single readings are noisy (fixtures/weather/20261211T2130Z: gusts from 1 to
 * 33 mph within 8 mi); percentileNearby combines them (owner's choice, 2026-12-11: the 75th
 * percentile, NEARBY_STATIONS_PERCENTILE, after first choosing the median).
 *
 * Units, checked against fixtures/weather/20261211T2130Z:
 * - distance is in miles: EW8078 is listed at 1.0, and findu-posit-first.html puts it at
 *   40.022,-105.286, 0.95 mi from the recorded point 40.015,-105.2705.
 * - wind is in mph: EW8078's gust is listed as 8, and findu-wxpage-first.html says "Gusts to
 *   8.0 MPH". APRS weather reports carry wind in mph (APRS Protocol Reference 1.0.1, ch. 12).
 * - age is days:hours:minutes:seconds before the page was made: EW8078 is listed 00:00:00:14 old,
 *   and its weather page says "received 15 seconds ago".
 */
export interface StationReport {
  call: string;
  distanceMiles: number;
  at: Date;
  sustainedMph: number | null;
  gustMph: number | null;
}

/** The nearby stations' percentile wind, with the stations it was taken over. */
export interface NearbyWind extends WindReading {
  stations: StationReport[];
}

/** The table's header row as findu-wxnear.html has it; a different layout is refused. */
const COLUMNS = [
  'Call',
  'distance',
  'direction',
  'age',
  'temp',
  'speed',
  'gust',
  'direction',
  'rain*',
  'rain 24h',
  'rain midnight',
  'humidity',
  'barometer',
];
const SPEED = COLUMNS.indexOf('speed');
const GUST = COLUMNS.indexOf('gust');
const AGE = /^(\d+):(\d+):(\d+):(\d+)$/;
/** findu lists APRS values, which are mph (see above). */
const UNIT = 'aprs:mph';

const cells = (row: string): string[] =>
  [...row.matchAll(/<td>(.*?)<\/td>/g)].map((m) => m[1]!.replace(/<[^>]*>/g, '').trim());

/** Reads every station row. Throws if the table isn't laid out as recorded. */
export function parseFinduWxNear(html: string, fetchedAt: Date): StationReport[] {
  const rows = [...html.matchAll(/<tr>(.*?)<\/tr>/g)].map((m) => cells(m[1]!));
  const header = rows.findIndex((r) => r[0] === 'Call');
  if (header < 0 || rows[header]!.join('|') !== COLUMNS.join('|')) {
    throw new Error('findu wxnear: table columns are not the recorded ones');
  }
  const wind = (cell: string | undefined): number | null => {
    if (cell === undefined || cell === '') return null;
    const n = Number(cell);
    return Number.isFinite(n) && n >= 0 ? toMph(n, UNIT) : null;
  };
  return rows.slice(header + 1).map((r) => {
    const age = AGE.exec(r[3] ?? '');
    const distanceMiles = Number(r[1]);
    if (r.length !== COLUMNS.length || !age || !Number.isFinite(distanceMiles)) {
      throw new Error(`findu wxnear: unreadable row "${r.join(' ')}"`);
    }
    const [d, h, m, s] = age.slice(1).map(Number) as [number, number, number, number];
    const ageMs = (((d * 24 + h) * 60 + m) * 60 + s) * 1000;
    return {
      call: r[0]!,
      distanceMiles,
      at: new Date(fetchedAt.getTime() - ageMs),
      sustainedMph: wind(r[SPEED]),
      gustMph: wind(r[GUST]),
    };
  });
}

export interface NearbyOptions {
  now: Date;
  radiusMiles: number;
  maxAgeMinutes: number;
  minStations: number;
  /** 1-100; 50 is the median, 100 the highest. */
  percentile: number;
}

/**
 * The given percentile of the gusts, and of the sustained winds, of the stations within the radius
 * that reported within the age limit, each over the stations that report it, and only with at
 * least minStations values (else that value is null; both null gives null). Nearest rank: the
 * ceil(p/100 × n)-th smallest value, always a reported reading and never interpolated down, so
 * it leans towards wind (fail safe). Dated by the oldest report used.
 */
export function percentileNearby(
  reports: readonly StationReport[],
  { now, radiusMiles, maxAgeMinutes, minStations, percentile }: NearbyOptions,
): NearbyWind | null {
  const stations = reports.filter(
    (r) =>
      r.distanceMiles <= radiusMiles && now.getTime() - r.at.getTime() <= maxAgeMinutes * 60_000,
  );
  const pick = (xs: (number | null)[]): number | null => {
    const v = xs.filter((x): x is number => x !== null).sort((a, b) => a - b);
    if (v.length < minStations || v.length === 0) return null;
    return v[Math.max(0, Math.ceil((percentile / 100) * v.length) - 1)]!;
  };
  const gustMph = pick(stations.map((s) => s.gustMph));
  const sustainedMph = pick(stations.map((s) => s.sustainedMph));
  if (gustMph === null && sustainedMph === null) return null;
  const at = new Date(Math.min(...stations.map((s) => s.at.getTime())));
  return { at, gustMph, sustainedMph, stations };
}
