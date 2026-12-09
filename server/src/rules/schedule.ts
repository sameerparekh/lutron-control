import SunCalc from 'suncalc';

/**
 * Mirrors the owner's Lutron app program (values: SCHEDULE_* in server/src/config.ts). The Lutron
 * app is the real source; this copy exists only until the bridge's own schedule can be read over
 * LEAP (milestone 4 checks whether Caséta exposes it). A misconfigured window that never opens
 * keeps the outlet off, which is the safe direction.
 */
export interface ScheduleConfig {
  timeZone: string;
  /** Minutes relative to sunrise when the schedule turns the outlet on (negative = before). */
  onSunriseOffsetMinutes: number;
  offLocalTime: { hour: number; minute: number };
  latitude: number;
  longitude: number;
}

export interface ScheduleWindow {
  open: boolean;
  /** The current window's opening, or the next one once today's has closed. */
  opensAt: Date;
  closesAt: Date;
}

const MINUTE = 60_000;

/** Calendar date of `at` in `timeZone`. */
function localDate(at: Date, timeZone: string): { y: number; m: number; d: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(at);
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { y: n('year'), m: n('month'), d: n('day') };
}

/** Offset of `timeZone` from UTC at `at`, in ms (e.g. -7 h for MST). */
function offsetMs(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(at);
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second'));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** The instant of a local wall-clock time in `timeZone` (DST-aware). */
function zoned(
  date: { y: number; m: number; d: number },
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const guess = Date.UTC(date.y, date.m - 1, date.d, hour, minute);
  const first = guess - offsetMs(new Date(guess), timeZone);
  return new Date(guess - offsetMs(new Date(first), timeZone));
}

function windowFor(date: { y: number; m: number; d: number }, c: ScheduleConfig) {
  const noon = zoned(date, 12, 0, c.timeZone);
  const sunrise = SunCalc.getTimes(noon, c.latitude, c.longitude).sunrise;
  return {
    opensAt: new Date(sunrise.getTime() + c.onSunriseOffsetMinutes * MINUTE),
    closesAt: zoned(date, c.offLocalTime.hour, c.offLocalTime.minute, c.timeZone),
  };
}

/** Whether the Lutron schedule has the outlet on at `now`, and the window's bounds. */
export function scheduleWindow(now: Date, c: ScheduleConfig): ScheduleWindow {
  const today = windowFor(localDate(now, c.timeZone), c);
  if (now < today.closesAt) {
    return { open: now >= today.opensAt, ...today };
  }
  // Next calendar day, not now + 24 h: on a DST night those differ.
  const d = localDate(now, c.timeZone);
  const next = new Date(Date.UTC(d.y, d.m - 1, d.d + 1));
  const tomorrow = windowFor(
    { y: next.getUTCFullYear(), m: next.getUTCMonth() + 1, d: next.getUTCDate() },
    c,
  );
  return { open: false, ...tomorrow };
}
