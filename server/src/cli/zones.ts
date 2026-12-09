import { pathToFileURL } from 'node:url';
import { loadLutronConfig } from '../config.js';
import { listZones } from '../lutron/bridge.js';
import { loadLeapTls } from '../lutron/certs.js';
import { LeapConnection } from '../lutron/leap.js';

/**
 * Lists the zones on the bridge so the owner can copy the outlet's name into LUTRON_ZONE_NAME.
 * Returns the exit code; `write` is injected so tests read the output.
 */
export async function runZones(
  env: Record<string, string | undefined>,
  write: (line: string) => void,
): Promise<number> {
  let conn: LeapConnection | undefined;
  try {
    const config = loadLutronConfig(env);
    const tls = loadLeapTls(config.certDir);
    conn = await LeapConnection.connect(config.bridgeHost, config.bridgePort, tls, {
      requestTimeoutMs: config.requestTimeoutMs,
    });
    const zones = await listZones(conn);
    const width = Math.max(...zones.map((z) => z.name.length), 4);
    write(`${'id'.padEnd(4)}  ${'name'.padEnd(width)}  device type`);
    for (const z of zones) write(`${z.id.padEnd(4)}  ${z.name.padEnd(width)}  ${z.deviceType}`);
    write('');
    write(
      'Set LUTRON_ZONE_NAME to the outlet\'s name exactly as shown (case and spacing around "/" are ignored).',
    );
    return 0;
  } catch (e) {
    write(e instanceof Error ? e.message : String(e));
    return 1;
  } finally {
    conn?.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await runZones(process.env, (l) => console.log(l));
}
