import type { WindConfig } from '../config.js';
import type { WindSnapshot } from '../weather/client.js';
import { maxInWindow, type WindReading } from '../weather/units.js';

/** The server turned the outlet off at `since`, and may turn it back on. */
export interface Hold {
  since: Date;
}

export interface DecideInput {
  now: Date;
  /** The latest successful weather fetch, or null if there has never been one. */
  snapshot: WindSnapshot | null;
  /** The outlet's state as the bridge last reported it; null if unknown. */
  outletOn: boolean | null;
  hold: Hold | null;
  /** Whether now is inside the Lutron schedule's on-window; null while the schedule is unknown. */
  windowOpen: boolean | null;
  /** When the current schedule window opened; null when closed. A hold from before it is stale. */
  windowOpenedAt: Date | null;
  /**
   * The server's own daily turn-on (SERVER_ON_AT): `at` is the one that fired in the current
   * window, if any (rules/schedule.ts serverOnAt); `doneAt` the latest one already acted on.
   */
  serverOn: { at: Date | null; doneAt: Date | null; graceMinutes: number };
  wind: WindConfig;
}

/**
 * windy: at or above a shutoff threshold, an alert, or not enough data to know (fail safe).
 * calm: below every restore threshold over the restore look-ahead (WIND_RESTORE_LOOKAHEAD_MINUTES),
 * with nothing at a shutoff threshold over the full look-ahead and alerts known to be clear.
 * between: neither; nothing changes (hysteresis).
 */
export const ASSESSMENTS = ['windy', 'calm', 'between'] as const;
export type Assessment = (typeof ASSESSMENTS)[number];

export interface Decision {
  command: 'off' | 'on' | null;
  hold: Hold | null;
  assessment: Assessment;
  /** Highest gust and sustained wind over the full look-ahead (judged for shutoff), in mph; null if unknown. */
  gustMph: number | null;
  sustainedMph: number | null;
  /** The same over the restore look-ahead (judged for turning back on); null if unknown. */
  restoreGustMph: number | null;
  restoreSustainedMph: number | null;
  /** Human-readable reasons, shown on the status page and logged. */
  reasons: string[];
  /** The latest server turn-on acted on (turned on, skipped for wind, or missed); persisted. */
  serverOnDone: Date | null;
}

const MINUTE = 60_000;

/**
 * Whether a measured reading is recent enough to count (WIND_MEASURED_MAX_AGE_MINUTES). The one
 * definition: decide() uses it to judge, the status page to say when it is deciding without one.
 */
export const measuredFresh = (
  r: WindReading,
  now: Date,
  c: Pick<WindConfig, 'measuredMaxAgeMinutes'>,
): boolean => (now.getTime() - r.at.getTime()) / MINUTE <= c.measuredMaxAgeMinutes;

/** At or above the gust shutoff threshold. Also used to flag values on the status page. */
export const gustOver = (mph: number | null, c: WindConfig): boolean =>
  mph !== null && mph >= c.offGustMph;
/** At or above the sustained-wind shutoff threshold. */
export const sustainedOver = (mph: number | null, c: WindConfig): boolean =>
  mph !== null && mph >= c.offSustainedMph;

interface Wind {
  assessment: Assessment;
  gustMph: number | null;
  sustainedMph: number | null;
  restoreGustMph: number | null;
  restoreSustainedMph: number | null;
  reasons: string[];
}

/** The one place wind is judged against the thresholds (docs/process/single-source-of-truth.md). */
function assess(snapshot: WindSnapshot | null, now: Date, c: WindConfig): Wind {
  if (snapshot === null) {
    return {
      assessment: 'windy',
      gustMph: null,
      sustainedMph: null,
      restoreGustMph: null,
      restoreSustainedMph: null,
      reasons: ['no weather data yet (fail safe)'],
    };
  }
  const reasons: string[] = [];
  let unsafe = false;
  const ageMin = (d: Date) => (now.getTime() - d.getTime()) / MINUTE;

  if (ageMin(snapshot.fetchedAt) > c.staleFailsafeMinutes) {
    unsafe = true;
    reasons.push(
      `weather data stale: last fetched ${Math.round(ageMin(snapshot.fetchedAt))} min ago (fail safe)`,
    );
  }
  if (snapshot.forecastIssuedAt && ageMin(snapshot.forecastIssuedAt) > c.forecastMaxAgeMinutes) {
    unsafe = true;
    reasons.push(
      `forecast stale: issued ${Math.round(ageMin(snapshot.forecastIssuedAt))} min ago (fail safe)`,
    );
  }

  const end = new Date(now.getTime() + c.lookaheadMinutes * MINUTE);
  const forecastGust = maxInWindow(snapshot.gust, now, end);
  const forecastSustained = maxInWindow(snapshot.sustained, now, end);
  if (forecastGust === null || forecastSustained === null) {
    unsafe = true;
    reasons.push(`forecast has a gap in the next ${c.lookaheadMinutes} min (fail safe)`);
  }

  const readings = [snapshot.measured, snapshot.modelledCurrent, snapshot.nearby].filter(
    (r): r is WindReading => r !== null && measuredFresh(r, now, c),
  );
  const max = (xs: (number | null)[]) =>
    xs.reduce<number | null>((m, x) => (x === null ? m : m === null ? x : Math.max(m, x)), null);
  const gustMph = max([forecastGust, ...readings.map((r) => r.gustMph)]);
  const sustainedMph = max([forecastSustained, ...readings.map((r) => r.sustainedMph)]);

  // Restoring looks only WIND_RESTORE_LOOKAHEAD_MINUTES ahead; anything at or above a shutoff
  // threshold within the full look-ahead is judged windy below, before the restore check.
  const restoreEnd = new Date(now.getTime() + c.restoreLookaheadMinutes * MINUTE);
  const restoreGustMph = max([
    maxInWindow(snapshot.gust, now, restoreEnd),
    ...readings.map((r) => r.gustMph),
  ]);
  const restoreSustainedMph = max([
    maxInWindow(snapshot.sustained, now, restoreEnd),
    ...readings.map((r) => r.sustainedMph),
  ]);
  const judged = { gustMph, sustainedMph, restoreGustMph, restoreSustainedMph };

  if (gustOver(gustMph, c)) {
    unsafe = true;
    reasons.push(`gusts ${gustMph!.toFixed(0)} mph ≥ ${c.offGustMph}`);
  }
  if (sustainedOver(sustainedMph, c)) {
    unsafe = true;
    reasons.push(`sustained ${sustainedMph!.toFixed(0)} mph ≥ ${c.offSustainedMph}`);
  }
  const active = (snapshot.alerts ?? []).filter((a) => a.ends > now && a.onset < end);
  if (active.length > 0) {
    unsafe = true;
    reasons.push(`NWS ${active.map((a) => a.event).join(', ')}`);
  }
  if (unsafe) return { assessment: 'windy', ...judged, reasons };

  const calm =
    restoreGustMph !== null &&
    restoreSustainedMph !== null &&
    restoreGustMph < c.onGustMph &&
    restoreSustainedMph < c.onSustainedMph &&
    snapshot.alerts !== null;
  if (calm) {
    const ahead = `next ${c.restoreLookaheadMinutes} min`;
    return { assessment: 'calm', ...judged, reasons: [`calm for the ${ahead}`] };
  }
  if (snapshot.alerts === null) reasons.push('wind alerts unknown');
  else
    reasons.push(
      `between thresholds (restore once below ${c.onGustMph} gust / ${c.onSustainedMph} sustained for the next ${c.restoreLookaheadMinutes} min)`,
    );
  return { assessment: 'between', ...judged, reasons };
}

/**
 * The one on/off decision. Pure: no I/O, no clock reads. Turns the outlet off in wind, and back
 * on only if the server turned it off, it is calm, the minimum time off has passed, and the
 * schedule's window is open, so the server never fights the schedule. Its own daily turn-on
 * (SERVER_ON_AT) turns the outlet on unless the wind is over a shutoff threshold; then it holds,
 * and the outlet comes on once calm.
 */
export function decide({
  now,
  snapshot,
  outletOn,
  hold,
  windowOpen,
  windowOpenedAt,
  serverOn,
  wind: c,
}: DecideInput): Decision {
  const w = assess(snapshot, now, c);
  let serverOnDone = serverOn.doneAt;
  const notes: string[] = [];
  const out = (command: Decision['command'], h: Hold | null, extra: string[] = []): Decision => ({
    command,
    hold: h,
    assessment: w.assessment,
    gustMph: w.gustMph,
    sustainedMph: w.sustainedMph,
    restoreGustMph: w.restoreGustMph,
    restoreSustainedMph: w.restoreSustainedMph,
    reasons: [...w.reasons, ...notes, ...extra],
    serverOnDone,
  });

  // The server's own turn-on, acted on once (wait while the outlet's state is unknown). Like
  // the Lutron schedule turning the outlet on, it takes no hold when the outlet is already on.
  const fired = serverOn.at;
  if (fired !== null && (serverOnDone === null || serverOnDone < fired) && outletOn !== null) {
    serverOnDone = fired;
    const lateMin = (now.getTime() - fired.getTime()) / MINUTE;
    if (lateMin > serverOn.graceMinutes) {
      notes.push(
        `scheduled turn-on at ${fired.toISOString()} missed by ${Math.round(lateMin)} min`,
      );
    } else if (outletOn === false && (w.assessment === 'windy' || hold !== null)) {
      // In wind, or while the server is already holding the outlet off for wind, the turn-on
      // waits for the restore below: calm, and the minimum time off counted from the turn-on.
      return out(null, { since: fired }, ['scheduled turn-on skipped for wind']);
    } else if (outletOn === false) {
      return out('on', null, ['scheduled turn-on']);
    }
  }

  if (w.assessment === 'windy') {
    // On, or unknown: turn it off. Already off (e.g. by the schedule): leave it, take no hold.
    // A hold from an earlier window is renewed when the server turns the outlet off again in this
    // one (e.g. the schedule turned it on into wind), so this window's restore still applies.
    const stale = hold !== null && windowOpenedAt !== null && hold.since < windowOpenedAt;
    if (outletOn !== false) return out('off', hold === null || stale ? { since: now } : hold);
    return out(null, hold);
  }
  if (outletOn === true) return out(null, null); // on and not windy: nothing to hold
  if (hold === null) return out(null, null);
  if (windowOpen === null) {
    // Not read from the bridge yet: keep the hold (it may be from before a restart), don't restore.
    return out(null, hold, ['Lutron schedule unknown; not turning back on']);
  }
  if (!windowOpen) return out(null, null, ['outside the schedule window; hold released']);
  if (windowOpenedAt !== null && hold.since < windowOpenedAt) {
    // The window that would have released it closed while the server was away; whatever has
    // happened to the outlet since (the schedule, a person) is not the server's to undo.
    return out(null, null, ['hold is from an earlier schedule window; released']);
  }
  if (w.assessment !== 'calm') return out(null, hold);
  const offFor = (now.getTime() - hold.since.getTime()) / MINUTE;
  if (offFor < c.minOffMinutes) {
    return out(null, hold, [`off ${Math.floor(offFor)} of ${c.minOffMinutes} min minimum`]);
  }
  return out('on', null);
}
