/** One stretch of time with a single wind value, already in mph. */
export interface WindPeriod {
  start: Date;
  end: Date;
  mph: number;
}

/** A point-in-time measured wind reading, in mph. */
export interface WindReading {
  at: Date;
  sustainedMph: number | null;
  gustMph: number | null;
}

const MPH_PER: Record<string, number> = {
  // NWS (WMO unit codes), as seen in server/test/fixtures/weather/*/nws-gridpoints.json
  'wmoUnit:km_h-1': 1 / 1.609344,
  'wmoUnit:m_s-1': 3600 / 1609.344,
  'wmoUnit:kn': 1852 / 1609.344,
  // Open-Meteo with wind_speed_unit=mph, as seen in server/test/fixtures/weather/*/open-meteo.json
  'mp/h': 1,
};

/**
 * The only place wind units are converted (docs/process/single-source-of-truth.md).
 * An unknown unit throws: guessing could leave the outlet on in high wind.
 */
export function toMph(value: number, unit: string): number {
  const factor = MPH_PER[unit];
  if (factor === undefined) throw new Error(`unknown wind unit "${unit}"`);
  return value * factor;
}

/** Highest value among the periods that overlap [from, to), or null if none do. */
export function maxInWindow(periods: readonly WindPeriod[], from: Date, to: Date): number | null {
  let max: number | null = null;
  for (const p of periods) {
    if (p.start < to && p.end > from && (max === null || p.mph > max)) max = p.mph;
  }
  return max;
}
