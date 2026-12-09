import { z } from 'zod';
import type { LeapConnection, LeapMessage } from './leap.js';

/** A controllable zone on the bridge, named the way the Lutron app shows it ("Area / Device"). */
export interface Zone {
  id: string;
  name: string;
  deviceType: string;
}

const devicesBody = z.object({
  Devices: z.array(
    z.object({
      FullyQualifiedName: z.array(z.string()).optional(),
      Name: z.string().optional(),
      DeviceType: z.string(),
      LocalZones: z.array(z.object({ href: z.string() })).optional(),
    }),
  ),
});

const zoneStatusBody = z.object({
  ZoneStatus: z.object({
    Level: z.number(),
    Zone: z.object({ href: z.string() }),
  }),
});

const zoneId = (href: string) => /^\/zone\/(\d+)$/.exec(href)?.[1];

/** Collapses spacing around " / " and case, so "garage/outdoor" finds "Garage / Outdoor". */
const normalise = (name: string) =>
  name
    .split('/')
    .map((p) => p.trim().replace(/\s+/g, ' ').toLowerCase())
    .join(' / ');

export async function listZones(conn: LeapConnection): Promise<Zone[]> {
  const res = await conn.request('ReadRequest', '/device');
  const { Devices } = devicesBody.parse(res.Body);
  const zones: Zone[] = [];
  for (const d of Devices) {
    const href = d.LocalZones?.[0]?.href;
    const id = href ? zoneId(href) : undefined;
    if (!id) continue;
    zones.push({
      id,
      name: (d.FullyQualifiedName ?? [d.Name ?? `zone ${id}`]).join(' / '),
      deviceType: d.DeviceType,
    });
  }
  return zones;
}

/** The configured zone name is not on the bridge: a config error, so boot fails on it. */
export class UnknownZoneError extends Error {
  override name = 'UnknownZoneError';
}

/** Finds the configured zone (config: LUTRON_ZONE_NAME); the error lists every zone there is. */
export function findZone(zones: Zone[], name: string): Zone {
  const wanted = normalise(name);
  const found = zones.find((z) => normalise(z.name) === wanted);
  if (found) return found;
  const names = zones.map((z) => `  - ${z.name} (${z.deviceType})`).join('\n');
  throw new UnknownZoneError(
    `No Lutron zone named "${name.trim()}". Zones on this bridge:\n${names}`,
  );
}

export async function readZoneOn(conn: LeapConnection, id: string): Promise<boolean> {
  const res = await conn.request('ReadRequest', `/zone/${id}/status`);
  return zoneStatusBody.parse(res.Body).ZoneStatus.Level > 0;
}

/** On is level 100, off is 0: the outlet is a switch, so nothing in between. */
export async function setZoneOn(conn: LeapConnection, id: string, on: boolean): Promise<void> {
  await conn.request('CreateRequest', `/zone/${id}/commandprocessor`, {
    Command: { CommandType: 'GoToLevel', Parameter: [{ Type: 'Level', Value: on ? 100 : 0 }] },
  });
}

/**
 * Calls back whenever the bridge pushes a zone's status on its own, which Caséta does for every
 * change (a schedule, the app, a Pico, our own command). Returns a function that unsubscribes.
 */
export function onZoneStatus(
  conn: LeapConnection,
  cb: (zoneId: string, on: boolean) => void,
): () => void {
  const listener = (msg: LeapMessage) => {
    if (msg.Header?.MessageBodyType !== 'OneZoneStatus') return;
    const parsed = zoneStatusBody.safeParse(msg.Body);
    if (!parsed.success) return;
    const id = zoneId(parsed.data.ZoneStatus.Zone.href);
    if (id) cb(id, parsed.data.ZoneStatus.Level > 0);
  };
  conn.on('unsolicited', listener);
  return () => conn.off('unsolicited', listener);
}
