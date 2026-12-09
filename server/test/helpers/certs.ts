import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface TestCerts {
  /** CA that signs both the fake bridge's certificate and the client's, like a paired bridge. */
  ca: string;
  serverCert: string;
  serverKey: string;
  clientCert: string;
  clientKey: string;
  /** A client identity from an unrelated CA, which the bridge must refuse. */
  strangerCert: string;
  strangerKey: string;
  dir: string;
}

/** Throwaway certificates for the fake bridge (docs/process/secrets.md: never real ones). */
export function makeTestCerts(): TestCerts {
  const dir = mkdtempSync(join(tmpdir(), 'leap-certs-'));
  const ssl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
  const ca = (name: string) =>
    ssl(
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '2',
      '-subj',
      `/CN=${name}`,
      '-keyout',
      `${name}.key`,
      '-out',
      `${name}.crt`,
    );
  const leaf = (name: string, signer: string, ext?: string) => {
    ssl(
      'req',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-subj',
      `/CN=${name}`,
      '-keyout',
      `${name}.key`,
      '-out',
      `${name}.csr`,
    );
    const extArgs = ext ? ['-extfile', 'ext.cnf'] : [];
    if (ext) writeFileSync(join(dir, 'ext.cnf'), ext);
    ssl(
      'x509',
      '-req',
      '-in',
      `${name}.csr`,
      '-CA',
      `${signer}.crt`,
      '-CAkey',
      `${signer}.key`,
      '-CAcreateserial',
      '-days',
      '2',
      '-out',
      `${name}.crt`,
      ...extArgs,
    );
  };
  ca('bridge-ca');
  ca('stranger-ca');
  leaf('bridge', 'bridge-ca', 'subjectAltName=IP:127.0.0.1');
  leaf('client', 'bridge-ca');
  leaf('stranger', 'stranger-ca');
  const read = (f: string) => readFileSync(join(dir, f), 'utf8');
  return {
    ca: read('bridge-ca.crt'),
    serverCert: read('bridge.crt'),
    serverKey: read('bridge.key'),
    clientCert: read('client.crt'),
    clientKey: read('client.key'),
    strangerCert: read('stranger.crt'),
    strangerKey: read('stranger.key'),
    dir,
  };
}
