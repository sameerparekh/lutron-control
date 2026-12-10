import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { ASSESSMENTS } from '../rules/decide.js';
import { TRIGGERS, type LogEntry, type Logger } from './controller.js';

/** What the controller keeps across restarts. */
export interface PersistedState {
  /** The server turned the outlet off at `since` and may turn it back on. */
  hold: { since: Date } | null;
  /** The latest server turn-on (SERVER_ON_AT) acted on, so a restart never repeats it. */
  serverOnDone: Date | null;
  /** The outlet's state when last seen, so a change made while the server was down is noticed. */
  outletOn: boolean | null;
}

export interface StateStore {
  load(): PersistedState;
  save(state: PersistedState): void;
  /** The decision log, newest first; empty if there is none or it is unreadable. */
  loadLog(): LogEntry[];
  saveLog(entries: readonly LogEntry[]): void;
  /** Why the last write (or the startup probe) failed, or null; shown on the status page. */
  error(): string | null;
}

const FILE = 'state.json';
const LOG_FILE = 'log.json';
const mphOrNull = z.number().nullable();
/** The full LogEntry shape, so a file from another version is checked, not trusted. */
const SavedLog = z.array(
  z.object({
    at: z.string().datetime(),
    trigger: z.enum(TRIGGERS),
    assessment: z.enum(ASSESSMENTS).nullable(),
    command: z.enum(['off', 'on']).nullable(),
    sent: z.boolean(),
    error: z.string().nullable(),
    gustMph: mphOrNull,
    sustainedMph: mphOrNull,
    reasons: z.array(z.string()),
    outlet: z
      .object({ on: z.boolean(), by: z.literal('other') })
      .nullable()
      .optional(),
  }),
);
const Saved = z.object({
  hold: z.object({ since: z.string().datetime() }).nullable(),
  // Absent in files written before the server's own turn-on existed.
  serverOnDone: z.string().datetime().nullable().default(null),
  // Absent in files written before the outlet's last state was kept.
  outletOn: z.boolean().nullable().default(null),
});
const EMPTY: PersistedState = { hold: null, serverOnDone: null, outletOn: null };
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * State in `<dir>/state.json`, written atomically (temp file + rename). An unreadable file is
 * logged and treated as no hold: the safe direction, since without a hold the server never turns
 * on an outlet. Nothing here throws: persistence must never stop a shutoff. The directory is
 * probed at creation, so an unwritable one is reported at boot, not at the first hold.
 */
export function createFileStateStore(dir: string, logger: Logger): StateStore {
  const path = join(dir, FILE);
  /** Separate slots, so a working write never clears the other file's error. */
  let stateError: string | null = null;
  let logError: string | null = null;

  const write = (name: string, body: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.tmp`), body);
    renameSync(join(dir, `${name}.tmp`), join(dir, name));
  };
  const fail = (e: unknown, what: string) => {
    stateError = `cannot save state in ${dir}: ${message(e)}; a restart forgets that the server turned the outlet off`;
    logger.error({ err: e }, `${what}: ${stateError}`);
  };

  try {
    write('.probe', 'ok\n');
    rmSync(join(dir, '.probe'), { force: true });
  } catch (e) {
    fail(e, 'state directory check failed');
  }

  const unreadable = (e: unknown): PersistedState => {
    logger.warn({ err: e }, `state file ${path} unreadable; starting without a hold`);
    return EMPTY;
  };

  return {
    load() {
      let text: string;
      try {
        text = readFileSync(path, 'utf8');
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'ENOENT' ? EMPTY : unreadable(e);
      }
      try {
        const saved = Saved.parse(JSON.parse(text));
        return {
          hold: saved.hold ? { since: new Date(saved.hold.since) } : null,
          serverOnDone: saved.serverOnDone ? new Date(saved.serverOnDone) : null,
          outletOn: saved.outletOn,
        };
      } catch (e) {
        return unreadable(e);
      }
    },
    save(state) {
      try {
        write(
          FILE,
          JSON.stringify({
            hold: state.hold ? { since: state.hold.since.toISOString() } : null,
            serverOnDone: state.serverOnDone?.toISOString() ?? null,
            outletOn: state.outletOn,
          }) + '\n',
        );
        stateError = null;
      } catch (e) {
        fail(e, 'saving state failed');
      }
    },
    loadLog() {
      try {
        return SavedLog.parse(JSON.parse(readFileSync(join(dir, LOG_FILE), 'utf8')));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
          logger.warn({ err: e }, `decision log in ${dir} unreadable; starting a new one`);
        }
        return [];
      }
    },
    saveLog(entries) {
      try {
        write(LOG_FILE, JSON.stringify(entries) + '\n');
        logError = null;
      } catch (e) {
        logError = `cannot save the decision log in ${dir}: ${message(e)}; a restart loses the log`;
        logger.error({ err: e }, logError);
      }
    },
    error: () => [stateError, logError].filter((e) => e !== null).join('; ') || null,
  };
}
