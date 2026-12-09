import { EventEmitter } from 'node:events';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';

/**
 * A minimal LEAP client: JSON messages over mutually-authenticated TLS, one per CRLF-terminated
 * line, with requests and responses paired by Header.ClientTag. Framing and verification follow
 * pylutron-caseta's leap.py / smartbridge.py (Apache-2.0), which we do not depend on at runtime.
 */

export interface LeapTls {
  /** The bridge's CA certificate, saved at pairing (bridge-ca.crt). */
  ca: string;
  /** Our client certificate and key, issued by the bridge at pairing. */
  cert: string;
  key: string;
}

export interface LeapOptions {
  /** Timeout for the TLS connect and for each request (config: LUTRON_REQUEST_TIMEOUT_SECONDS). */
  requestTimeoutMs: number;
  /** Injected so tests fire timeouts by hand; defaults to AbortSignal.timeout. */
  timeoutSignal?: (ms: number) => AbortSignal;
}

export interface LeapMessage {
  CommuniqueType: string;
  Header: {
    Url?: string;
    ClientTag?: string;
    StatusCode?: string;
    MessageBodyType?: string;
  };
  Body?: unknown;
}

export type LeapRequestType = 'ReadRequest' | 'CreateRequest' | 'UpdateRequest';

interface Pending {
  resolve: (m: LeapMessage) => void;
  reject: (e: Error) => void;
  cleanup: () => void;
}

export interface LeapConnectionEvents {
  /** A message the bridge sent on its own, such as a zone status change. */
  unsolicited: [LeapMessage];
  /** A listener threw; caught so one bad listener can't take the connection or process down. */
  listenerError: [Error];
  close: [];
}

const defaultTimeoutSignal = (ms: number) => AbortSignal.timeout(ms);

const isMessage = (v: unknown): v is LeapMessage =>
  typeof v === 'object' &&
  v !== null &&
  !Array.isArray(v) &&
  typeof (v as { Header?: unknown }).Header === 'object' &&
  (v as { Header?: unknown }).Header !== null;

export class LeapConnection extends EventEmitter<LeapConnectionEvents> {
  private readonly pending = new Map<string, Pending>();
  private nextTag = 1;
  private buffer = '';
  private closed = false;
  private readonly timeoutSignal: (ms: number) => AbortSignal;

  private constructor(
    private readonly socket: TLSSocket,
    private readonly options: LeapOptions,
  ) {
    super();
    this.timeoutSignal = options.timeoutSignal ?? defaultTimeoutSignal;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => this.receive(chunk));
    socket.on('error', (err) => this.shutdown(err));
    socket.on('close', () => this.shutdown(new Error('LEAP connection closed')));
  }

  static connect(
    host: string,
    port: number,
    tls: LeapTls,
    options: LeapOptions,
  ): Promise<LeapConnection> {
    return new Promise((resolve, reject) => {
      const socket = tlsConnect({
        host,
        port,
        ca: tls.ca,
        cert: tls.cert,
        key: tls.key,
        // Verify only that the bridge's certificate chains to the CA saved at pairing, not its
        // name, as pylutron-caseta does (utils.py:18 at 1c25f55 sets check_hostname = False).
        checkServerIdentity: () => undefined,
        rejectUnauthorized: true,
      });
      const signal = (options.timeoutSignal ?? defaultTimeoutSignal)(options.requestTimeoutMs);
      const onAbort = () => {
        socket.destroy();
        reject(new Error(`LEAP connect to ${host}:${port} timed out`));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      const fail = (err: Error) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      };
      socket.once('error', fail);
      socket.once('secureConnect', () => {
        signal.removeEventListener('abort', onAbort);
        socket.off('error', fail);
        resolve(new LeapConnection(socket, options));
      });
    });
  }

  /** Sends a request; resolves with the response, rejects on a non-2xx status or a timeout. */
  request(type: LeapRequestType, url: string, body?: unknown): Promise<LeapMessage> {
    if (this.closed) return Promise.reject(new Error('LEAP connection closed'));
    const tag = String(this.nextTag++);
    return new Promise<LeapMessage>((resolve, reject) => {
      const signal = this.timeoutSignal(this.options.requestTimeoutMs);
      const onAbort = () => {
        this.pending.delete(tag);
        reject(new Error(`LEAP ${type} ${url} timed out`));
        // A bridge that stops answering is treated as gone: drop the connection so the next
        // use reconnects instead of queueing behind a dead socket.
        this.close();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(tag, {
        resolve,
        reject,
        cleanup: () => signal.removeEventListener('abort', onAbort),
      });
      const msg: LeapMessage = {
        CommuniqueType: type,
        Header: { Url: url, ClientTag: tag },
        ...(body === undefined ? {} : { Body: body }),
      };
      this.socket.write(JSON.stringify(msg) + '\r\n');
    }).then((res) => {
      const status = res.Header.StatusCode ?? '';
      if (!/^2\d\d\b/.test(status) || res.CommuniqueType === 'ExceptionResponse') {
        throw new Error(`LEAP ${type} ${url} answered ${status || res.CommuniqueType}`);
      }
      return res;
    });
  }

  /** Closes now: pending requests fail and 'close' fires before this returns. */
  close(): void {
    this.shutdown(new Error('LEAP connection closed'));
  }

  private receive(chunk: string) {
    this.buffer += chunk;
    let i;
    while ((i = this.buffer.indexOf('\r\n')) >= 0) {
      const line = this.buffer.slice(0, i);
      this.buffer = this.buffer.slice(i + 2);
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue; // a garbled line can't be routed; the request it answered will time out
      }
      if (!isMessage(parsed)) continue; // no Header: nothing to route it by
      const msg = parsed;
      const tag = msg.Header.ClientTag;
      const waiting = tag === undefined ? undefined : this.pending.get(tag);
      if (waiting && tag !== undefined) {
        this.pending.delete(tag);
        waiting.cleanup();
        waiting.resolve(msg);
      } else {
        this.emitSafely(msg);
      }
    }
  }

  /** Runs every 'unsolicited' listener, each isolated, so a throw never escapes the data handler. */
  private emitSafely(msg: LeapMessage) {
    // rawListeners keeps once() wrappers, so a one-shot listener is removed after it runs.
    for (const listener of this.rawListeners('unsolicited') as ((m: LeapMessage) => void)[]) {
      try {
        listener(msg);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        if (this.listenerCount('listenerError') > 0) this.emit('listenerError', error);
      }
    }
  }

  private shutdown(err: Error) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      p.cleanup();
      p.reject(
        err.message.includes('closed') ? err : new Error(`LEAP connection closed: ${err.message}`),
      );
    }
    this.pending.clear();
    this.socket.destroy();
    this.emit('close');
  }
}
