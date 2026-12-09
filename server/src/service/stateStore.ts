import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Logger } from './controller.js';

/** What the controller keeps across restarts. */
export interface PersistedState {
  /** The server turned the outlet off at `since` and may turn it back on. */
  hold: { since: Date } | null;
}

export interface StateStore {
  load(): PersistedState;
  save(state: PersistedState): void;
}

const FILE = 'state.json';
const Saved = z.object({
  hold: z.object({ since: z.string().datetime() }).nullable(),
});
const EMPTY: PersistedState = { hold: null };

/**
 * State in `<dir>/state.json`, written atomically (temp file + rename). An unreadable file is
 * logged and treated as no hold: the safe direction, since without a hold the server never turns
 * on an outlet. A failed save is logged, not thrown, so persistence can't stop a shutoff.
 */
export function createFileStateStore(dir: string, logger: Logger): StateStore {
  const path = join(dir, FILE);
  return {
    load() {
      let text: string;
      try {
        text = readFileSync(path, 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY;
        logger.warn({ err: e }, `state file ${path} unreadable; starting without a hold`);
        return EMPTY;
      }
      try {
        const saved = Saved.parse(JSON.parse(text));
        return { hold: saved.hold ? { since: new Date(saved.hold.since) } : null };
      } catch (e) {
        logger.warn({ err: e }, `state file ${path} unreadable; starting without a hold`);
        return EMPTY;
      }
    },
    save(state) {
      try {
        mkdirSync(dir, { recursive: true });
        const body = JSON.stringify({
          hold: state.hold ? { since: state.hold.since.toISOString() } : null,
        });
        writeFileSync(`${path}.tmp`, body + '\n');
        renameSync(`${path}.tmp`, path);
      } catch (e) {
        logger.error({ err: e }, `could not save state to ${path}: ${(e as Error).message}`);
      }
    },
  };
}
