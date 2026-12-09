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
  /** The server's own daily turn-on (config SERVER_ON_AT), or null for none. */
  serverOn: EventTime | null;
}

export interface ScheduleWindow {
  /** Whether the last event to fire turned the zone on. */
  open: boolean;
  /** When the current window opened, or the next opening once closed; null if none is scheduled. */
  opensAt: Date | null;
  /** The first "off" event after opensAt; null if none is scheduled. */
  closesAt: Date | null;
  /** While open: the server's own turn-on that fired in this window, if one has. */
  serverOnAt: Date | null;
  /** The server's next own turn-on, so it can wake for it; null if it has none. */
  nextServerOnAt: Date | null;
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

function occurrence(date: LocalDate, time: EventTime, s: ZoneSchedule): Date {
  if (time.kind === 'fixed') return zoned(date, time.hour, time.minute, s.timeZone);
  const times = SunCalc.getTimes(zoned(date, 12, 0, s.timeZone), s.latitude, s.longitude);
  const base = time.kind === 'sunrise' ? times.sunrise : times.sunset;
  return new Date(base.getTime() + time.offsetMinutes * MINUTE);
}

/**
 * Whether the schedule has the zone on at `now`, and the window's bounds. The schedule is the
 * Lutron events plus the server's own daily turn-on, which counts as one more "on" event.
 */
export function scheduleWindow(now: Date, s: ZoneSchedule): ScheduleWindow {
  const today = localDate(now, s.timeZone);
  const all: { at: Date; on: boolean; server: boolean }[] = [];
  for (let n = -SEARCH_DAYS; n <= SEARCH_DAYS; n++) {
    // Calendar days, not 24 h steps: on a DST night those differ.
    const date = addDays(today, n);
    const weekday = new Date(Date.UTC(date.y, date.m - 1, date.d)).getUTCDay();
    for (const e of s.events) {
      if (e.days.includes(weekday)) {
        all.push({ at: occurrence(date, e.time, s), on: e.on, server: false });
      }
    }
    if (s.serverOn) all.push({ at: occurrence(date, s.serverOn, s), on: true, server: true });
  }
  all.sort((a, b) => a.at.getTime() - b.at.getTime());
  const past = all.filter((o) => o.at <= now);
  let lastOff = -1;
  past.forEach((o, i) => {
    if (!o.on) lastOff = i;
  });
  // Every event since the last "off" turned the zone on. As before the server's own turn-on
  // existed, opensAt is the latest "on" (decide() treats a hold from before it as stale).
  const sinceOff = past.slice(lastOff + 1);
  const open = sinceOff.length > 0;
  const opensAt = open ? sinceOff.at(-1)!.at : (all.find((o) => o.at > now && o.on)?.at ?? null);
  const closesAt = opensAt ? (all.find((o) => o.at > opensAt && !o.on)?.at ?? null) : null;
  const serverOnAt = open ? ([...sinceOff].reverse().find((o) => o.server)?.at ?? null) : null;
  const nextServerOnAt = all.find((o) => o.server && o.at > now)?.at ?? null;
  return { open, opensAt, closesAt, serverOnAt, nextServerOnAt };
}
