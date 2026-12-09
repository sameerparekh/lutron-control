import type { Logger } from '../service/controller.js';
import { findZone, listZones, onZoneStatus, readZoneOn, setZoneOn, type Zone } from './bridge.js';
import { LeapConnection, type LeapTls } from './leap.js';
import { readZoneSchedule } from './schedule.js';
import type { ZoneEvent } from '../rules/schedule.js';

export { UnknownZoneError } from './bridge.js';

/** The one outlet the server controls, as the controller sees it. */
export interface Outlet {
  /** The resolved zone, once connected. */
  readonly zone: Zone | null;
  /** Connects (if needed) and resolves the zone; rejects with UnknownZoneError for a bad name. */
  connect(): Promise<void>;
  read(): Promise<boolean>;
  set(on: boolean): Promise<void>;
  /** The Lutron app's timeclock events that switch this zone (read-only). */
  readSchedule(): Promise<ZoneEvent[]>;
  close(): void;
}

export interface LeapOutletDeps {
  bridgeHost: string;
  bridgePort: number;
  zoneName: string;
  requestTimeoutMs: number;
  tls: LeapTls;
  logger: Logger;
  /** The bridge reported the outlet's state: after our command, the schedule, the app or a Pico. */
  onChange: (on: boolean) => void;
  /** A connection opened; any pushes sent while there was none were missed. */
  onConnect?: () => void;
}

/**
 * The outlet over one LEAP connection, opened on first use and reopened on the next use after
 * the bridge drops it. Zone status pushes for this zone go to `onChange`.
 */
export function createLeapOutlet(deps: LeapOutletDeps): Outlet {
  let conn: LeapConnection | undefined;
  let zone: Zone | null = null;
  let connecting: Promise<{ conn: LeapConnection; zone: Zone }> | undefined;
  let closed = false;

  async function open(): Promise<{ conn: LeapConnection; zone: Zone }> {
    const c = await LeapConnection.connect(deps.bridgeHost, deps.bridgePort, deps.tls, {
      requestTimeoutMs: deps.requestTimeoutMs,
    });
    try {
      const z = findZone(await listZones(c), deps.zoneName);
      c.on('listenerError', (err) =>
        deps.logger.error({ err }, `outlet change listener failed: ${err.message}`),
      );
      c.on('close', () => {
        if (conn === c) conn = undefined;
        if (!closed)
          deps.logger.warn({}, 'Lutron bridge connection closed; reconnecting on next use');
      });
      onZoneStatus(c, (id, on) => {
        if (id === z.id) deps.onChange(on);
      });
      if (closed) c.close();
      else {
        conn = c;
        zone = z;
        deps.logger.info(
          { zone: z },
          `connected to Lutron bridge; outlet is zone ${z.id} "${z.name}"`,
        );
        deps.onConnect?.();
      }
      return { conn: c, zone: z };
    } catch (e) {
      c.close();
      throw e;
    }
  }

  async function ensure(): Promise<{ conn: LeapConnection; zone: Zone }> {
    if (conn && zone) return { conn, zone };
    connecting ??= open().finally(() => (connecting = undefined));
    return connecting;
  }

  return {
    get zone() {
      return zone;
    },
    connect: async () => {
      await ensure();
    },
    read: async () => {
      const { conn: c, zone: z } = await ensure();
      return readZoneOn(c, z.id);
    },
    set: async (on) => {
      const { conn: c, zone: z } = await ensure();
      await setZoneOn(c, z.id, on);
    },
    readSchedule: async () => {
      const { conn: c, zone: z } = await ensure();
      return readZoneSchedule(c, z.id);
    },
    close: () => {
      closed = true;
      conn?.close();
    },
  };
}
