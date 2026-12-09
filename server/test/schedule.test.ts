import { describe, expect, it } from 'vitest';
import { scheduleWindow, type ScheduleConfig } from '../src/rules/schedule.js';

/** Mirrors the owner's Lutron program: on 1 h before sunrise, off at 22:00, Boulder. */
const SCHEDULE: ScheduleConfig = {
  timeZone: 'America/Denver',
  onSunriseOffsetMinutes: -60,
  offLocalTime: { hour: 22, minute: 0 },
  latitude: 40.015,
  longitude: -105.2705,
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
    near(w.opensAt, '2026-12-09T13:09:00Z');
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
    near(after.opensAt, '2026-12-10T13:10:00Z');
    expect(after.closesAt).toEqual(new Date('2026-12-11T05:00:00Z'));
    // 23:30 MST Dec 9 belongs to Dec 9's local day; the next opening is Dec 10's.
    expect(scheduleWindow(new Date('2026-12-10T06:30:00Z'), SCHEDULE).open).toBe(false);
  });

  // Same table: Jun 21 sunrise 4:32 AM MST, i.e. 5:32 AM MDT = 11:32Z; opens about 10:32Z.
  it('follows daylight saving time in summer (MDT)', () => {
    const w = scheduleWindow(new Date('2026-06-21T12:00:00Z'), SCHEDULE);
    near(w.opensAt, '2026-06-21T10:32:00Z');
    expect(w.closesAt).toEqual(new Date('2026-06-22T04:00:00Z'));
    expect(w.open).toBe(true);
  });

  it('rolls over to the next calendar day on the night daylight saving starts', () => {
    // Sat 2027-03-13 23:30 MST; DST starts Sun 2027-03-14 at 02:00. 24 real hours later is
    // already Monday local time, so the next window must come from the calendar date.
    const w = scheduleWindow(new Date('2027-03-14T06:30:00Z'), SCHEDULE);
    expect(w.open).toBe(false);
    expect(w.closesAt).toEqual(new Date('2027-03-15T04:00:00Z')); // Sun 22:00 MDT
    expect(w.opensAt < w.closesAt).toBe(true);
    expect(w.opensAt > new Date('2027-03-14T06:30:00Z')).toBe(true);
  });
});
