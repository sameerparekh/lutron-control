import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Logger } from './controller.js';

/** What the controller keeps across restarts. */
export interface PersistedState {
  /** The server turned the outlet off at `since` and may turn it back on. */
  hold: { since: Date } | null;
  /** The latest server turn-on (SERVER_ON_AT) acted on, so a restart never repeats it. */
  serverOnDone: Date | null;
}

export interface StateStore {
  load(): PersistedState;
  save(state: PersistedState): void;
  /** Why the last write (or the startup probe) failed, or null; shown on the status page. */
  error(): string | null;
}

const FILE = 'state.json';
const Saved = z.object({
  hold: z.object({ since: z.string().datetime() }).nullable(),
  // Absent in files written before the server's own turn-on existed.
  serverOnDone: z.string().datetime().nullable().default(null),
});
const EMPTY: PersistedState = { hold: null, serverOnDone: null };
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * State in `<dir>/state.json`, written atomically (temp file + rename). An unreadable file is
 * logged and treated as no hold: the safe direction, since without a hold the server never turns
 * on an outlet. Nothing here throws: persistence must never stop a shutoff. The directory is
 * probed at creation, so an unwritable one is reported at boot, not at the first hold.
 */
export function createFileStateStore(dir: string, logger: Logger): StateStore {
  const path = join(dir, FILE);
  let lastError: string | null = null;

  const write = (name: string, body: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.tmp`), body);
    renameSync(join(dir, `${name}.tmp`), join(dir, name));
  };
  const fail = (e: unknown, what: string) => {
    lastError = `cannot save state in ${dir}: ${message(e)}`;
    logger.error({ err: e }, `${what}: ${lastError}; holds will not survive a restart`);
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
          }) + '\n',
        );
        lastError = null;
      } catch (e) {
        fail(e, 'saving state failed');
      }
    },
    error: () => lastError,
  };
}
