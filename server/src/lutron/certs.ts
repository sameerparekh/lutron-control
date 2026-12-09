import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LeapTls } from './leap.js';

/** File names the pairing script writes into LUTRON_CERT_DIR (scripts/pair-bridge.sh). */
export const CERT_FILES = { ca: 'bridge-ca.crt', cert: 'client.crt', key: 'client.key' } as const;

/** Reads the pairing output; names every missing file at once (docs/process/no-dark-by-default.md). */
export function loadLeapTls(certDir: string): LeapTls {
  const missing = Object.values(CERT_FILES).filter((f) => !existsSync(join(certDir, f)));
  if (missing.length > 0) {
    throw new Error(
      `Missing Lutron pairing files in ${certDir}: ${missing.join(', ')}. ` +
        'Pair with the bridge first: scripts/pair-bridge.sh <bridge-ip> <cert-dir>',
    );
  }
  const read = (f: string) => readFileSync(join(certDir, f), 'utf8');
  return { ca: read(CERT_FILES.ca), cert: read(CERT_FILES.cert), key: read(CERT_FILES.key) };
}
