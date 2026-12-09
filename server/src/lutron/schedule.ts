import { z } from 'zod';
import type { EventTime, ZoneEvent } from '../rules/schedule.js';
import type { LeapConnection } from './leap.js';

/**
 * Reads the Lutron app's schedule for one zone from the bridge. Read requests only. The chain,
 * as recorded from the owner's bridge (server/test/fixtures/lutron/schedule/):
 * /timeclock → /timeclock/{id}/timeclockevent → each event's /programmingmodel → its /preset →
 * the preset's /presetassignment entries, whose AffectedZone and Level say what the event does.
 * A failed read, or an event for the zone it cannot place in time, fails the whole read, so the
 * caller fails safe. An event whose program has no preset can't set a zone level and is ignored,
 * by name, so the status shows it.
 */

export interface ZoneScheduleRead {
  events: ZoneEvent[];
  /** Events skipped because their programming model has no preset, with the model type. */
  ignored: string[];
}

const href = z.object({ href: z.string() });

const timeclocksBody = z.object({ Timeclocks: z.array(href) });

const DAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

const timeclockEvent = z
  .object({
    href: z.string(),
    Name: z.string(),
    ProgrammingModel: href,
    ScheduleType: z.string(),
    TimeclockEventType: z.string(),
    TimeOfDay: z.object({ Hour: z.number().int(), Minute: z.number().int() }).optional(),
    AstronomicEventType: z.string().optional(),
    AstronomicTimeOffset: z.string().optional(),
  })
  .passthrough();
type TimeclockEvent = z.infer<typeof timeclockEvent>;

const eventsBody = z.object({ TimeclockEvents: z.array(timeclockEvent) });

const programmingModelBody = z.object({
  ProgrammingModel: z.object({ ProgrammingModelType: z.string(), Preset: href.optional() }),
});

const presetBody = z.object({
  Preset: z.object({ PresetAssignments: z.array(href).optional() }),
});

const presetAssignmentBody = z.object({
  PresetAssignment: z.object({ AffectedZone: href, Level: z.number() }),
});

/**
 * "-1:00:00", "-30:00", "30:00" → signed minutes. All three were recorded from the owner's bridge
 * (events 16/29, 24 and 27; server/test/lutron.test.ts): H:MM:SS, or MM:SS when under an hour.
 */
export function parseOffset(text: string | undefined): number {
  if (text === undefined) throw new Error('astronomic event has no offset');
  const m = /^(-?)(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(text);
  if (!m) throw new Error(`unrecognised astronomic offset "${text}"`);
  const minutes = Number(m[2] ?? 0) * 60 + Number(m[3]) + Number(m[4]) / 60;
  return m[1] === '-' ? -minutes : minutes;
}

function timeOf(e: TimeclockEvent): EventTime {
  if (e.TimeclockEventType === 'FixedTime' && e.TimeOfDay) {
    return { kind: 'fixed', hour: e.TimeOfDay.Hour, minute: e.TimeOfDay.Minute };
  }
  if (e.TimeclockEventType === 'Astronomic') {
    const offsetMinutes = parseOffset(e.AstronomicTimeOffset);
    if (e.AstronomicEventType === 'Sunrise') return { kind: 'sunrise', offsetMinutes };
    if (e.AstronomicEventType === 'Sunset') return { kind: 'sunset', offsetMinutes };
  }
  throw new Error(
    `schedule event "${e.Name}" has an unsupported time (${e.TimeclockEventType} ${e.AstronomicEventType ?? ''})`.trim(),
  );
}

function daysOf(e: TimeclockEvent): number[] {
  if (e.ScheduleType !== 'DayOfWeek') {
    throw new Error(`schedule event "${e.Name}" has an unsupported ScheduleType ${e.ScheduleType}`);
  }
  const record = e as Record<string, unknown>;
  return DAYS.flatMap((d, i) => (record[d] === true ? [i] : []));
}

async function read<T>(conn: LeapConnection, url: string, schema: z.ZodType<T>): Promise<T> {
  const res = await conn.request('ReadRequest', url);
  return schema.parse(res.Body);
}

/** The events of the bridge's timeclocks that set zone `zoneId`, in the bridge's order. */
export async function readZoneSchedule(
  conn: LeapConnection,
  zoneId: string,
): Promise<ZoneScheduleRead> {
  const zoneHref = `/zone/${zoneId}`;
  const { Timeclocks } = await read(conn, '/timeclock', timeclocksBody);
  const events: ZoneEvent[] = [];
  const ignored: string[] = [];
  for (const clock of Timeclocks) {
    const { TimeclockEvents } = await read(conn, `${clock.href}/timeclockevent`, eventsBody);
    for (const e of TimeclockEvents) {
      const { ProgrammingModel: pm } = await read(
        conn,
        e.ProgrammingModel.href,
        programmingModelBody,
      );
      if (!pm.Preset) {
        ignored.push(`${e.Name} (${pm.ProgrammingModelType}, no preset)`);
        continue;
      }
      const { Preset } = await read(conn, pm.Preset.href, presetBody);
      const levels: number[] = [];
      for (const a of Preset.PresetAssignments ?? []) {
        const { PresetAssignment } = await read(conn, a.href, presetAssignmentBody);
        if (PresetAssignment.AffectedZone.href === zoneHref) levels.push(PresetAssignment.Level);
      }
      if (levels.length === 0) continue;
      events.push({
        name: e.Name,
        days: daysOf(e),
        time: timeOf(e),
        on: levels.some((l) => l > 0),
      });
    }
  }
  return { events, ignored };
}
