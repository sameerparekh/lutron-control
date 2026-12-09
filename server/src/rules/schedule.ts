import SunCalc from 'suncalc';

/**
 * The Lutron schedule for the outlet's zone, as read from the bridge's timeclock events
 * (server/src/lutron/schedule.ts). The bridge reports when each event fires, not the instants, so
 * astronomic times are computed here. An empty or unreadable schedule never opens the window, so
 * the server never restores: the safe direction.
 */
export type EventTime =
  | { kind: 'fixed'; hour: number; minute: number }
  | { kind: 'sunrise' | 'sunset'; offsetMinutes: number };

export interface ZoneEvent {
  name: string;
  /** Local days of the week it fires on; 0 = Sunday. */
  days: number[];
  time: EventTime;
  /** Whether it turns the zone on (any level above 0) or off. */
  on: boolean;
}

export interface ZoneSchedule {
  timeZone: string;
  latitude: number;
  longitude: number;
  events: ZoneEvent[];
}

export interface ScheduleWindow {
  /** Whether the last event to fire turned the zone on. */
  open: boolean;
  /** When the current window opened, or the next opening once closed; null if none is scheduled. */
  opensAt: Date | null;
  /** The first "off" event after opensAt; null if none is scheduled. */
  closesAt: Date | null;
}

const MINUTE = 60_000;
/** How far either side of now to look for event occurrences: a full week covers any weekly program. */
const SEARCH_DAYS = 8;

type LocalDate = { y: number; m: number; d: number };

/** Calendar date of `at` in `timeZone`. */
function localDate(at: Date, timeZone: string): LocalDate {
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
function zoned(date: LocalDate, hour: number, minute: number, timeZone: string): Date {
  const guess = Date.UTC(date.y, date.m - 1, date.d, hour, minute);
  const first = guess - offsetMs(new Date(guess), timeZone);
  return new Date(guess - offsetMs(new Date(first), timeZone));
}

function addDays(date: LocalDate, n: number): LocalDate {
  const t = new Date(Date.UTC(date.y, date.m - 1, date.d + n));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

function occurrence(date: LocalDate, e: ZoneEvent, s: ZoneSchedule): Date {
  if (e.time.kind === 'fixed') return zoned(date, e.time.hour, e.time.minute, s.timeZone);
  const times = SunCalc.getTimes(zoned(date, 12, 0, s.timeZone), s.latitude, s.longitude);
  const base = e.time.kind === 'sunrise' ? times.sunrise : times.sunset;
  return new Date(base.getTime() + e.time.offsetMinutes * MINUTE);
}

/** Whether the Lutron schedule has the zone on at `now`, and the window's bounds. */
export function scheduleWindow(now: Date, s: ZoneSchedule): ScheduleWindow {
  const today = localDate(now, s.timeZone);
  const all: { at: Date; on: boolean }[] = [];
  for (let n = -SEARCH_DAYS; n <= SEARCH_DAYS; n++) {
    // Calendar days, not 24 h steps: on a DST night those differ.
    const date = addDays(today, n);
    const weekday = new Date(Date.UTC(date.y, date.m - 1, date.d)).getUTCDay();
    for (const e of s.events) {
      if (e.days.includes(weekday)) all.push({ at: occurrence(date, e, s), on: e.on });
    }
  }
  all.sort((a, b) => a.at.getTime() - b.at.getTime());
  const last = all.filter((o) => o.at <= now).at(-1);
  const open = last?.on === true;
  const opensAt = open ? last!.at : (all.find((o) => o.at > now && o.on)?.at ?? null);
  const closesAt = opensAt ? (all.find((o) => o.at > opensAt && !o.on)?.at ?? null) : null;
  return { open, opensAt, closesAt };
}
