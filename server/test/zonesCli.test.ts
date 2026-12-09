import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadLeapTls } from '../src/lutron/certs.js';
import { runZones } from '../src/cli/zones.js';
import { makeTestCerts, type TestCerts } from './helpers/certs.js';
import { FakeBridge } from './helpers/fakeBridge.js';

let certs: TestCerts;
let bridge: FakeBridge;
let port: number;
let certDir: string;

beforeAll(async () => {
  certs = makeTestCerts();
  certDir = mkdtempSync(join(tmpdir(), 'pairing-'));
  writeFileSync(join(certDir, 'bridge-ca.crt'), certs.ca);
  writeFileSync(join(certDir, 'client.crt'), certs.clientCert);
  writeFileSync(join(certDir, 'client.key'), certs.clientKey);
  bridge = new FakeBridge(certs);
  port = await bridge.start();
});

afterAll(async () => {
  await bridge.stop();
});

describe('pairing certificates', () => {
  it('reads the three files the pairing step writes', () => {
    expect(loadLeapTls(certDir)).toEqual({
      ca: certs.ca,
      cert: certs.clientCert,
      key: certs.clientKey,
    });
  });

  it('names every missing file at once and says how to pair', () => {
    const empty = mkdtempSync(join(tmpdir(), 'unpaired-'));
    expect(() => loadLeapTls(empty)).toThrow(
      /bridge-ca\.crt[\s\S]*client\.crt[\s\S]*client\.key[\s\S]*pair/,
    );
  });
});

describe('zones CLI', () => {
  it('prints every zone on the bridge with its id and device type', async () => {
    const lines: string[] = [];
    const code = await runZones(
      {
        LUTRON_BRIDGE_HOST: '127.0.0.1',
        LUTRON_BRIDGE_PORT: String(port),
        LUTRON_CERT_DIR: certDir,
      },
      (l) => lines.push(l),
    );
    expect(code).toBe(0);
    const out = lines.join('\n');
    expect(out).toMatch(/1\s+Hallway \/ Lights\s+WallDimmer/);
    expect(out).toMatch(/2\s+Hallway \/ Fan\s+CasetaFanSpeedController/);
    expect(out).toContain('LUTRON_ZONE_NAME');
  });

  it('exits non-zero with the reason when it cannot start', async () => {
    const lines: string[] = [];
    expect(await runZones({}, (l) => lines.push(l))).toBe(1);
    expect(lines.join('\n')).toContain('LUTRON_BRIDGE_HOST');
  });
});
