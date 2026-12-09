import { describe, expect, it } from 'vitest';
import { scheduleWindow, type ZoneSchedule } from '../src/rules/schedule.js';

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

/** The owner's program as the bridge reports it: "Inflaties Wake Up" and "Inflaties Sleep". */
const SCHEDULE: ZoneSchedule = {
  timeZone: 'America/Denver',
  latitude: 40.015,
  longitude: -105.2705,
  events: [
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
  ],
};

/**
 * Published sunrise times for the same day differ by a couple of minutes (NOAA PSL lists 7:09 AM
 * for Dec 9, https://sunrise-sunset.org/us/boulder-co lists 7:11:19 AM), so allow 5 minutes.
 */
const TOLERANCE = 5 * 60_000;
const near = (actual: Date, expected: string) =>
  expect(Math.abs(actual.getTime() - new Date(expected).getTime())).toBeLessThanOrEqual(TOLERANCE);

describe('scheduleWindow', () => {
  // NOAA PSL Boulder table (https://psl.noaa.gov/boulder/boulder.sunset.html):
  // Dec 9 sunrise 7:09 AM MST = 14:09Z, so the window opens about 13:09Z.
  it('opens an hour before sunrise and closes at 22:00 local, in winter (MST)', () => {
    const w = scheduleWindow(new Date('2026-12-09T13:00:00Z'), SCHEDULE);
    near(w.opensAt!, '2026-12-09T13:09:00Z');
    expect(w.closesAt).toEqual(new Date('2026-12-10T05:00:00Z'));
    expect(w.open).toBe(false);
  });

  it('is open between the two', () => {
    expect(scheduleWindow(new Date('2026-12-09T13:15:00Z'), SCHEDULE).open).toBe(true);
    expect(scheduleWindow(new Date('2026-12-10T04:59:00Z'), SCHEDULE).open).toBe(true);
  });

  it('is closed from 22:00 local until the next opening, and reports that next opening', () => {
    const after = scheduleWindow(new Date('2026-12-10T05:00:00Z'), SCHEDULE);
    expect(after.open).toBe(false);
    near(after.opensAt!, '2026-12-10T13:10:00Z');
    expect(after.closesAt).toEqual(new Date('2026-12-11T05:00:00Z'));
    // 23:30 MST Dec 9 belongs to Dec 9's local day; the next opening is Dec 10's.
    expect(scheduleWindow(new Date('2026-12-10T06:30:00Z'), SCHEDULE).open).toBe(false);
  });

  // Same table: Jun 21 sunrise 4:32 AM MST, i.e. 5:32 AM MDT = 11:32Z; opens about 10:32Z.
  it('follows daylight saving time in summer (MDT)', () => {
    const w = scheduleWindow(new Date('2026-06-21T12:00:00Z'), SCHEDULE);
    near(w.opensAt!, '2026-06-21T10:32:00Z');
    expect(w.closesAt).toEqual(new Date('2026-06-22T04:00:00Z'));
    expect(w.open).toBe(true);
  });

  it('rolls over to the next calendar day on the night daylight saving starts', () => {
    // Sat 2027-03-13 23:30 MST; DST starts Sun 2027-03-14 at 02:00. 24 real hours later is
    // already Monday local time, so the next window must come from the calendar date.
    const w = scheduleWindow(new Date('2027-03-14T06:30:00Z'), SCHEDULE);
    expect(w.open).toBe(false);
    expect(w.closesAt).toEqual(new Date('2027-03-15T04:00:00Z')); // Sun 22:00 MDT
    // The next opening is Sunday's, an hour before Sunday's sunrise.
    expect(w.opensAt! > new Date('2027-03-14T06:30:00Z')).toBe(true);
    expect(w.opensAt! < new Date('2027-03-15T04:00:00Z')).toBe(true);
  });

  it('is closed, with no opening, when no event switches the zone (fail safe: never restores)', () => {
    const w = scheduleWindow(new Date('2026-12-09T18:00:00Z'), { ...SCHEDULE, events: [] });
    expect(w).toEqual({ open: false, opensAt: null, closesAt: null });
  });

  it('only counts an event on its days of the week', () => {
    // Weekdays only (Mon-Fri). Sat 2026-12-12 noon MST: Friday 22:00 closed it, nothing opened since.
    const weekdays = {
      ...SCHEDULE,
      events: SCHEDULE.events.map((e) => ({ ...e, days: [1, 2, 3, 4, 5] })),
    };
    const sat = scheduleWindow(new Date('2026-12-12T19:00:00Z'), weekdays);
    expect(sat.open).toBe(false);
    // Monday's opening: the same instant the every-day schedule gives on Monday morning.
    const monday = scheduleWindow(new Date('2026-12-14T12:00:00Z'), SCHEDULE);
    expect(sat.opensAt).toEqual(monday.opensAt);
    expect(scheduleWindow(new Date('2026-12-11T19:00:00Z'), weekdays).open).toBe(true); // Friday
  });

  it('stays open with no closing when nothing turns the zone off', () => {
    const w = scheduleWindow(new Date('2026-12-09T18:00:00Z'), {
      ...SCHEDULE,
      events: [SCHEDULE.events[0]!],
    });
    expect(w.open).toBe(true);
    expect(w.closesAt).toBeNull();
  });

  it('handles sunset events with an offset', () => {
    const w = scheduleWindow(new Date('2026-12-09T23:00:00Z'), {
      ...SCHEDULE,
      events: [
        { name: 'dusk', days: EVERY_DAY, time: { kind: 'sunset', offsetMinutes: 30 }, on: true },
        SCHEDULE.events[1]!,
      ],
    });
    expect(w.open).toBe(false);
    // 30 min after sunset, which in Boulder in December is late afternoon (16:00-17:30 MST).
    expect(w.opensAt! > new Date('2026-12-09T23:00:00Z')).toBe(true);
    expect(w.opensAt! < new Date('2026-12-10T01:00:00Z')).toBe(true);
    expect(
      scheduleWindow(new Date(w.opensAt!.getTime() + 60_000), {
        ...SCHEDULE,
        events: [
          { name: 'dusk', days: EVERY_DAY, time: { kind: 'sunset', offsetMinutes: 30 }, on: true },
          SCHEDULE.events[1]!,
        ],
      }).open,
    ).toBe(true);
  });
});
