import type { Clock } from '../clock.js';
import type { Config, WindConfig } from '../config.js';
import type { Outlet } from '../lutron/outlet.js';
import {
  decide,
  measuredFresh,
  gustOver,
  sustainedOver,
  type Assessment,
  type Decision,
  type Hold,
} from '../rules/decide.js';
import { scheduleWindow, type ZoneEvent, type ZoneSchedule } from '../rules/schedule.js';
import type { WindSnapshot } from '../weather/client.js';
import { hasWind } from '../weather/nws.js';
import { maxInWindow } from '../weather/units.js';
import type { StateStore } from './stateStore.js';

/** The slice of pino the service uses; Fastify's logger satisfies it. */
export interface Logger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export const TRIGGERS = ['poll', 'outlet-change', 'reconnect', 'boot'] as const;
export type Trigger = (typeof TRIGGERS)[number];

export interface LogEntry {
  at: string;
  trigger: Trigger;
  /** null for an entry that records an outside change, made before any decision. */
  assessment: Assessment | null;
  command: Decision['command'];
  /** False in dry run, or when the command failed. */
  sent: boolean;
  error: string | null;
  gustMph: number | null;
  sustainedMph: number | null;
  reasons: string[];
  /** Set when the entry records a change to the outlet that this server did not make. */
  outlet?: { on: boolean; by: 'other' } | null;
}

/** What GET /api/status returns; the status page renders it. */
export interface Status {
  now: string;
  dryRun: boolean;
  outlet: {
    zone: { id: string; name: string } | null;
    on: boolean | null;
    error: string | null;
    lastChange: { on: boolean; at: string; by: 'server' | 'other' } | null;
  };
  decision: {
    at: string;
    assessment: Assessment;
    command: Decision['command'];
    gustMph: number | null;
    sustainedMph: number | null;
    /** Over the restore look-ahead only (rules/decide.ts Decision). */
    restoreGustMph: number | null;
    restoreSustainedMph: number | null;
    /** At or above the shutoff thresholds (rules/decide.ts gustOver / sustainedOver). */
    gustOver: boolean;
    sustainedOver: boolean;
    reasons: string[];
    hold: { since: string } | null;
  } | null;
  thresholds: WindConfig;
  weather: {
    source: WindSnapshot['source'] | null;
    fetchedAt: string | null;
    forecastIssuedAt: string | null;
    lastAttemptAt: string | null;
    error: string | null;
    /** Why earlier forecast sources were skipped in the latest fetch (WindSnapshot.skipped). */
    skipped: string[];
    measured: { at: string; sustainedMph: number | null; gustMph: number | null } | null;
    /** Why there is no measured wind to judge, if there isn't; null when there is. */
    measuredNote: string | null;
    /** NEARBY_STATIONS_PERCENTILE of the nearby CWOP stations, with the stations it was taken over; null if none. */
    nearby: {
      at: string;
      sustainedMph: number | null;
      gustMph: number | null;
      radiusMiles: number;
      percentile: number;
      stations: {
        call: string;
        distanceMiles: number;
        at: string;
        sustainedMph: number | null;
        gustMph: number | null;
      }[];
    } | null;
    /** Why there is no nearby percentile, if there isn't. */
    nearbyNote: string | null;
    alerts: { event: string; onset: string; ends: string }[] | null;
  };
  /** Hourly maxima for the next FORECAST_HOURS hours, from the current hour. */
  forecast: {
    start: string;
    gustMph: number | null;
    sustainedMph: number | null;
    gustOver: boolean;
    sustainedOver: boolean;
  }[];
  /** The Lutron app's schedule for the outlet, as last read from the bridge. */
  schedule: {
    open: boolean;
    opensAt: string | null;
    closesAt: string | null;
    /** The events that switch the outlet; empty until a read succeeds (window stays closed). */
    events: ZoneEvent[];
    /** Timeclock events skipped because their program has no preset (lutron/schedule.ts). */
    ignored: string[];
    readAt: string | null;
    /** Why the latest read failed, or null. */
    error: string | null;
    /** The server's own daily turn-on (SERVER_ON_AT); `at` is null when it has none. */
    serverOn: { at: string | null; next: string | null; lastDone: string | null };
  };
  /** Why state can't be saved across restarts (STATE_DIR), or null when it can. */
  stateError: string | null;
  /** Decisions that sent a command or changed the assessment, newest first. */
  log: LogEntry[];
}

export interface Controller {
  /** One poll: fetch the weather, then decide and act. */
  tick(): Promise<void>;
  /** The bridge reported the outlet's state; re-decide on the wind already known. */
  outletChanged(on: boolean): void;
  /** The bridge connection (re)opened: read the outlet and re-decide, since pushes were missed. */
  outletReconnected(): void;
  /** When the server's own next turn-on is due, so main.ts can poll right then; null if none. */
  nextWake(): Date | null;
  status(): Status;
}

export interface ControllerDeps {
  config: Config;
  clock: Clock;
  weather: { fetch(): Promise<WindSnapshot> };
  outlet: Outlet;
  logger: Logger;
  /** Keeps the hold across restarts (service/stateStore.ts). */
  store: StateStore;
}

/** Decision log entries kept, newest first; saved in STATE_DIR so restarts keep them. */
export const LOG_SIZE = 200;
/** Hours of forecast the status shows. Display only; decide() uses WIND_LOOKAHEAD_MINUTES. */
export const FORECAST_HOURS = 12;
const MINUTE = 60_000;
const sameHold = (a: Hold | null, b: Hold | null) => a?.since.getTime() === b?.since.getTime();
const HOUR = 60 * MINUTE;
const iso = (d: Date) => d.toISOString();
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createController({
  config,
  clock,
  weather,
  outlet,
  logger,
  store,
}: ControllerDeps): Controller {
  let snapshot: WindSnapshot | null = null;
  let weatherError: string | null = null;
  let lastAttemptAt: Date | null = null;
  let outletOn: boolean | null = null;
  let outletError: string | null = null;
  let lastChange: Status['outlet']['lastChange'] = null;
  /** The state we last commanded, so the push that confirms it is credited to the server. */
  let expecting: boolean | null = null;
  const saved = store.load();
  let hold: Hold | null = saved.hold;
  let serverOnDone: Date | null = saved.serverOnDone;
  if (hold) logger.info({ hold }, `resuming a hold from ${hold.since.toISOString()}`);
  /**
   * True while a poll or a command is using the outlet. A connection it opens needs no resync:
   * the poll reads and decides right after, and a command's confirming push re-decides.
   */
  let usingOutlet = false;
  let scheduleEvents: ZoneEvent[] = [];
  let scheduleIgnored: string[] = [];
  let scheduleReadAt: Date | null = null;
  let scheduleAttemptAt: Date | null = null;
  let scheduleError: string | null = null;
  let last: { at: Date; decision: Decision } | null = null;
  const log: LogEntry[] = store.loadLog().slice(0, LOG_SIZE);
  const addLog = (entry: LogEntry) => {
    log.unshift(entry);
    log.length = Math.min(log.length, LOG_SIZE);
    store.saveLog(log);
  };
  /** The outlet's state when last read, by this process or (until its first read) the previous one. */
  let lastSeen: boolean | null = saved.outletOn;
  let readSinceBoot = false;
  const saveState = () => store.save({ hold, serverOnDone, outletOn: lastSeen });
  /** Records a change to the outlet that this server did not make, in the log and the logs. */
  const noteOutside = (on: boolean, trigger: Trigger, why: string) => {
    const reason = `outlet turned ${on ? 'on' : 'off'} ${why}`;
    // Info, not warn: the Lutron schedule's own on/off events are outside changes every day.
    logger.info({}, reason);
    const d = last?.decision;
    addLog({
      at: iso(clock.now()),
      trigger,
      assessment: d?.assessment ?? null,
      command: null,
      sent: false,
      error: null,
      gustMph: d?.gustMph ?? null,
      sustainedMph: d?.sustainedMph ?? null,
      reasons: [reason],
      outlet: { on, by: 'other' },
    });
  };
  // Evaluations run one at a time, so a zone push can't interleave with a poll.
  let queue: Promise<void> = Promise.resolve();
  const serial = (job: () => Promise<void>) => {
    queue = queue.then(job, job).catch((e: unknown) => {
      logger.error({ err: e }, `evaluation failed: ${message(e)}`);
    });
    return queue;
  };

  function noteOutlet(on: boolean, trigger: Trigger) {
    const first = !readSinceBoot;
    readSinceBoot = true;
    // Compared with the last state ever seen, not just the last reading: a change made while the
    // server was down, or while the bridge was unreachable, is still caught.
    if (lastSeen !== null && on !== lastSeen) {
      const by = expecting === on ? 'server' : 'other';
      if (!first) lastChange = { on, at: iso(clock.now()), by };
      if (by === 'other') {
        const was = lastSeen ? 'on' : 'off';
        if (first) noteOutside(on, 'boot', `while this server was not running (last seen ${was})`);
        else if (outletOn === null) {
          noteOutside(on, trigger, `while the bridge was unreachable (last seen ${was})`);
        } else noteOutside(on, trigger, 'by something other than this server');
      }
    }
    if (expecting === on) expecting = null;
    outletOn = on;
    if (on !== lastSeen) {
      lastSeen = on;
      saveState();
    }
  }

  /** Why the station gives no measured wind right now, or null. Decisions then use the forecast. */
  function measuredNote(s: WindSnapshot | null): string | null {
    if (s === null) return null;
    const station = config.observationStation;
    if (s.measured === null) return `${station}: no report could be read; deciding on the forecast`;
    if (!hasWind(s.measured)) {
      return `${station}: the latest reports have no wind value; deciding on the forecast`;
    }
    const now = clock.now();
    if (!measuredFresh(s.measured, now, config.wind)) {
      const age = Math.round((now.getTime() - s.measured.at.getTime()) / MINUTE);
      const limit = config.wind.measuredMaxAgeMinutes;
      return `${station}: newest wind report is ${age} min old (limit ${limit}); deciding on the forecast`;
    }
    return null;
  }

  async function refreshWeather() {
    lastAttemptAt = clock.now();
    try {
      const previousNote = measuredNote(snapshot);
      const previousSkipped = snapshot?.skipped.join('\n') ?? '';
      snapshot = await weather.fetch();
      weatherError = null;
      const note = measuredNote(snapshot);
      if (note !== null && note !== previousNote) logger.warn({}, note);
      // Logged when the reasons change, not on every poll; the status page shows them throughout.
      if (snapshot.skipped.join('\n') !== previousSkipped) {
        for (const why of snapshot.skipped) {
          logger.warn({}, `forecast source skipped, using ${snapshot.source}: ${why}`);
        }
      }
    } catch (e) {
      weatherError = message(e);
      logger.warn({ err: e }, `weather fetch failed: ${weatherError}`);
    }
  }

  /**
   * Re-reads the schedule every SCHEDULE_REFRESH_MINUTES, and on every poll until a read has
   * succeeded. A failed re-read keeps the last schedule read; with none, the window stays closed
   * and the server never turns the outlet back on (fail safe).
   */
  async function refreshSchedule(): Promise<void> {
    const now = clock.now();
    const due =
      scheduleReadAt === null ||
      scheduleAttemptAt === null ||
      now.getTime() - scheduleAttemptAt.getTime() >= config.schedule.refreshMinutes * MINUTE;
    if (!due) return;
    scheduleAttemptAt = now;
    try {
      usingOutlet = true;
      const read = await outlet.readSchedule().finally(() => (usingOutlet = false));
      if (scheduleReadAt === null || scheduleError !== null) {
        const skipped = read.ignored.length ? `; ignored ${read.ignored.join(', ')}` : '';
        logger.info(
          { events: read.events, ignored: read.ignored },
          `read the Lutron schedule: ${read.events.length} event(s) switch the outlet${skipped}`,
        );
      }
      scheduleEvents = read.events;
      scheduleIgnored = read.ignored;
      scheduleReadAt = now;
      scheduleError = null;
    } catch (e) {
      scheduleError = message(e);
      const fallback = scheduleReadAt
        ? `keeping the one read at ${iso(scheduleReadAt)}`
        : 'the outlet will not be turned back on until it can be read';
      logger.warn({ err: e }, `could not read the Lutron schedule (${scheduleError}); ${fallback}`);
    }
  }

  function windowAt(now: Date) {
    const s: ZoneSchedule = {
      timeZone: config.schedule.timeZone,
      latitude: config.schedule.latitude,
      longitude: config.schedule.longitude,
      events: scheduleEvents,
      serverOn: config.serverOn.at,
    };
    return scheduleWindow(now, s);
  }

  async function readOutlet() {
    try {
      usingOutlet = true;
      noteOutlet(await outlet.read().finally(() => (usingOutlet = false)), 'poll');
      outletError = null;
    } catch (e) {
      outletOn = null;
      outletError = message(e);
      logger.warn({ err: e }, `could not read the outlet: ${outletError}`);
    }
  }

  async function evaluate(trigger: Trigger) {
    const now = clock.now();
    const window = windowAt(now);
    const decision = decide({
      now,
      snapshot,
      outletOn,
      hold,
      windowOpen: scheduleReadAt === null ? null : window.open,
      windowOpenedAt: window.open ? window.opensAt : null,
      serverOn: {
        // Not before the Lutron schedule is read: its "off" events decide which window this is.
        at: scheduleReadAt === null ? null : window.serverOnAt,
        doneAt: serverOnDone,
        graceMinutes: config.serverOn.graceMinutes,
      },
      wind: config.wind,
    });
    if (
      !sameHold(decision.hold, hold) ||
      decision.serverOnDone?.getTime() !== serverOnDone?.getTime()
    ) {
      hold = decision.hold;
      serverOnDone = decision.serverOnDone;
      saveState();
    }
    let sent = false;
    let error: string | null = null;
    if (decision.command !== null) {
      const on = decision.command === 'on';
      const why = decision.reasons.join('; ');
      if (config.dryRun) {
        logger.info({ decision }, `dry run: would turn the outlet ${decision.command} (${why})`);
      } else {
        try {
          expecting = on;
          usingOutlet = true;
          await outlet.set(on).finally(() => (usingOutlet = false));
          noteOutlet(on, trigger);
          outletError = null;
          sent = true;
          logger.info({ decision }, `turned the outlet ${decision.command} (${why})`);
        } catch (e) {
          expecting = null;
          error = message(e);
          outletError = error;
          logger.error(
            { err: e, decision },
            `failed to turn the outlet ${decision.command}: ${error}`,
          );
        }
      }
    }
    if (decision.command !== null || decision.assessment !== last?.decision.assessment) {
      addLog({
        at: iso(now),
        trigger,
        assessment: decision.assessment,
        command: decision.command,
        sent,
        error,
        gustMph: decision.gustMph,
        sustainedMph: decision.sustainedMph,
        reasons: decision.reasons,
      });
    }
    last = { at: now, decision };
  }

  function forecast(now: Date): Status['forecast'] {
    const start = Math.floor(now.getTime() / HOUR) * HOUR;
    return Array.from({ length: FORECAST_HOURS }, (_, i) => {
      const from = new Date(start + i * HOUR);
      const to = new Date(start + (i + 1) * HOUR);
      const gustMph = snapshot ? maxInWindow(snapshot.gust, from, to) : null;
      const sustainedMph = snapshot ? maxInWindow(snapshot.sustained, from, to) : null;
      return {
        start: iso(from),
        gustMph,
        sustainedMph,
        gustOver: gustOver(gustMph, config.wind),
        sustainedOver: sustainedOver(sustainedMph, config.wind),
      };
    });
  }

  return {
    tick: () =>
      serial(async () => {
        await refreshWeather();
        await readOutlet();
        // Before deciding: a hold must never be judged against a schedule not yet read.
        await refreshSchedule();
        await evaluate('poll');
      }),

    outletChanged: (on) => {
      void serial(async () => {
        noteOutlet(on, 'outlet-change');
        await evaluate('outlet-change');
      });
    },

    outletReconnected: () => {
      if (usingOutlet) return;
      void serial(async () => {
        await readOutlet();
        // Before the first weather attempt (boot), there is nothing to judge yet: the first
        // poll follows at once. Deciding now would fail safe and switch off for no reason.
        if (lastAttemptAt !== null) await evaluate('reconnect');
      });
    },

    nextWake: () => windowAt(clock.now()).nextServerOnAt,

    status: () => {
      const now = clock.now();
      const window = windowAt(now);
      const zone = outlet.zone;
      const d = last?.decision;
      return {
        now: iso(now),
        dryRun: config.dryRun,
        outlet: {
          zone: zone ? { id: zone.id, name: zone.name } : null,
          on: outletOn,
          error: outletError,
          lastChange,
        },
        decision:
          last && d
            ? {
                at: iso(last.at),
                assessment: d.assessment,
                command: d.command,
                gustMph: d.gustMph,
                sustainedMph: d.sustainedMph,
                restoreGustMph: d.restoreGustMph,
                restoreSustainedMph: d.restoreSustainedMph,
                gustOver: gustOver(d.gustMph, config.wind),
                sustainedOver: sustainedOver(d.sustainedMph, config.wind),
                reasons: d.reasons,
                hold: d.hold ? { since: iso(d.hold.since) } : null,
              }
            : null,
        thresholds: config.wind,
        weather: {
          source: snapshot?.source ?? null,
          fetchedAt: snapshot ? iso(snapshot.fetchedAt) : null,
          forecastIssuedAt: snapshot?.forecastIssuedAt ? iso(snapshot.forecastIssuedAt) : null,
          lastAttemptAt: lastAttemptAt ? iso(lastAttemptAt) : null,
          error: weatherError,
          skipped: snapshot?.skipped ?? [],
          measured: snapshot?.measured
            ? {
                at: iso(snapshot.measured.at),
                sustainedMph: snapshot.measured.sustainedMph,
                gustMph: snapshot.measured.gustMph,
              }
            : null,
          measuredNote: measuredNote(snapshot),
          nearby: snapshot?.nearby
            ? {
                at: iso(snapshot.nearby.at),
                sustainedMph: snapshot.nearby.sustainedMph,
                gustMph: snapshot.nearby.gustMph,
                radiusMiles: config.nearby.radiusMiles,
                percentile: config.nearby.percentile,
                stations: snapshot.nearby.stations.map((st) => ({ ...st, at: iso(st.at) })),
              }
            : null,
          nearbyNote: snapshot?.nearbyNote ?? null,
          alerts:
            snapshot?.alerts?.map((a) => ({
              event: a.event,
              onset: iso(a.onset),
              ends: iso(a.ends),
            })) ?? null,
        },
        forecast: forecast(now),
        schedule: {
          open: window.open,
          opensAt: window.opensAt ? iso(window.opensAt) : null,
          closesAt: window.closesAt ? iso(window.closesAt) : null,
          events: scheduleEvents,
          ignored: scheduleIgnored,
          readAt: scheduleReadAt ? iso(scheduleReadAt) : null,
          error: scheduleError,
          serverOn: {
            at: config.serverOn.at ? config.serverOn.text : null,
            next: window.nextServerOnAt ? iso(window.nextServerOnAt) : null,
            lastDone: serverOnDone ? iso(serverOnDone) : null,
          },
        },
        stateError: store.error(),
        log: [...log],
      };
    },
  };
}
