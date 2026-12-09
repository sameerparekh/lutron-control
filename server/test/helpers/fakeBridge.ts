import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type Server, type TLSSocket } from 'node:tls';
import type { AddressInfo } from 'node:net';
import type { TestCerts } from './certs.js';

interface Message {
  CommuniqueType: string;
  Header: { Url: string; ClientTag?: string };
  Body?: { Command?: { CommandType: string; Parameter?: { Type: string; Value: number }[] } };
}

const DEVICES = readFileSync(join(import.meta.dirname, '../fixtures/lutron/devices.json'), 'utf8');
const SCHEDULE_DIR = join(import.meta.dirname, '../fixtures/lutron/schedule');
/** The zone the recorded schedule switches (fixtures/lutron/schedule/README.md). */
const RECORDED_SCHEDULE_ZONE = '"/zone/8"';

/**
 * A fake Caséta bridge speaking LEAP over mutually-authenticated TLS, CRLF-delimited JSON, the
 * way pylutron-caseta's leap.py frames it. Zone status changes are pushed unsolicited, as Caséta
 * does. Serves the recorded /device response and the recorded timeclock schedule.
 */
export class FakeBridge {
  readonly requests: Message[] = [];
  readonly levels = new Map<string, number>([
    ['1', 0],
    ['2', 0],
  ]);
  /** When true, zone commands are refused, as a bridge in trouble might. */
  rejectCommands = false;
  /** The zone the recorded schedule (on 1 h before sunrise, off 22:00) switches. */
  scheduleZone = '1';
  /** Read responses that replace or add to the recorded ones, by URL; null answers 404. */
  readonly reads = new Map<string, { bodyType: string; body: object } | null>();
  /** URLs the bridge reads but never answers, to exercise timeouts. */
  readonly silent = new Set<string>();
  private readonly sockets = new Set<TLSSocket>();
  private server?: Server;

  constructor(private readonly certs: TestCerts) {}

  async start(): Promise<number> {
    return this.startOn(0);
  }

  /** Listens on a given port (0 = any), so a test can restart "the same" bridge. */
  async startOn(port: number): Promise<number> {
    this.server = createServer(
      {
        cert: this.certs.serverCert,
        key: this.certs.serverKey,
        ca: this.certs.ca,
        requestCert: true,
        rejectUnauthorized: true,
      },
      (socket) => this.accept(socket),
    );
    await new Promise<void>((r) => this.server!.listen(port, '127.0.0.1', r));
    return (this.server.address() as AddressInfo).port;
  }

  /** The port it is listening on. */
  port(): number {
    return (this.server!.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server?.close(() => r()));
  }

  /** Something other than the server (the Lutron schedule, a person) changes a zone. */
  setLevelExternally(zone: string, level: number): void {
    this.levels.set(zone, level);
    this.broadcast(zone);
  }

  /** Pushes a raw line to every client, to exercise malformed or unexpected messages. */
  sendRaw(line: string): void {
    for (const s of this.sockets) s.write(line + '\r\n');
  }

  private accept(socket: TLSSocket) {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let i;
      while ((i = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        if (line.trim()) this.handle(socket, JSON.parse(line) as Message);
      }
    });
  }

  private send(socket: TLSSocket, msg: object) {
    socket.write(JSON.stringify(msg) + '\r\n');
  }

  private zoneStatus(zone: string) {
    return {
      ZoneStatus: {
        Level: this.levels.get(zone),
        Zone: { href: `/zone/${zone}` },
        StatusAccuracy: 'Good',
      },
    };
  }

  private broadcast(zone: string) {
    for (const s of this.sockets) {
      this.send(s, {
        CommuniqueType: 'ReadResponse',
        Header: {
          MessageBodyType: 'OneZoneStatus',
          StatusCode: '200 OK',
          Url: `/zone/${zone}/status`,
        },
        Body: this.zoneStatus(zone),
      });
    }
  }

  private handle(socket: TLSSocket, msg: Message) {
    this.requests.push(msg);
    const { Url: url, ClientTag: tag } = msg.Header;
    if (this.silent.has(url)) return;
    const reply = (communique: string, status: string, bodyType?: string, body?: object) =>
      this.send(socket, {
        CommuniqueType: communique,
        Header: { StatusCode: status, Url: url, ClientTag: tag, MessageBodyType: bodyType },
        ...(body ? { Body: body } : {}),
      });

    if (msg.CommuniqueType === 'ReadRequest' && url === '/device') {
      const recorded = JSON.parse(DEVICES) as { Header: object; Body: object };
      return this.send(socket, { ...recorded, Header: { ...recorded.Header, ClientTag: tag } });
    }
    if (msg.CommuniqueType === 'ReadRequest' && this.reads.has(url)) {
      const r = this.reads.get(url);
      return r
        ? reply('ReadResponse', '200 OK', r.bodyType, r.body)
        : reply('ExceptionResponse', '404 NotFound');
    }
    const recordedFile = join(SCHEDULE_DIR, `${url.slice(1).replaceAll('/', '_')}.json`);
    if (
      msg.CommuniqueType === 'ReadRequest' &&
      /^\/[a-z0-9/]+$/.test(url) &&
      existsSync(recordedFile)
    ) {
      const text = readFileSync(recordedFile, 'utf8').replaceAll(
        RECORDED_SCHEDULE_ZONE,
        `"/zone/${this.scheduleZone}"`,
      );
      const recorded = JSON.parse(text) as { Header: object; Body: object };
      return this.send(socket, { ...recorded, Header: { ...recorded.Header, ClientTag: tag } });
    }
    const status = /^\/zone\/(\d+)\/status$/.exec(url);
    if (msg.CommuniqueType === 'ReadRequest' && status && this.levels.has(status[1]!)) {
      return reply('ReadResponse', '200 OK', 'OneZoneStatus', this.zoneStatus(status[1]!));
    }
    const cmd = /^\/zone\/(\d+)\/commandprocessor$/.exec(url);
    if (msg.CommuniqueType === 'CreateRequest' && cmd && this.rejectCommands) {
      return reply('ExceptionResponse', '500 InternalServerError');
    }
    if (msg.CommuniqueType === 'CreateRequest' && cmd && this.levels.has(cmd[1]!)) {
      const c = msg.Body?.Command;
      const level = c?.Parameter?.find((p) => p.Type === 'Level')?.Value;
      if (c?.CommandType !== 'GoToLevel' || level === undefined) {
        return reply('ExceptionResponse', '400 BadRequest');
      }
      this.levels.set(cmd[1]!, level);
      reply('CreateResponse', '201 Created', 'OneZoneStatus', this.zoneStatus(cmd[1]!));
      return this.broadcast(cmd[1]!);
    }
    reply('ExceptionResponse', '404 NotFound');
  }
}
