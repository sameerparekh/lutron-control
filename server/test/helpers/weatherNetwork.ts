import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Fetch } from '../../src/weather/client.js';

const DIR = join(import.meta.dirname, '../fixtures/weather/20261209T0052Z');
const HRRR_META = join(
  import.meta.dirname,
  '../fixtures/weather/20261211T2114Z/open-meteo-hrrr-meta.json',
);
/** Recent KBDU reports recorded at 02:14Z; one (23:55Z) has no wind value. */
const RECENT = join(import.meta.dirname, '../fixtures/weather/20261209T0214Z/nws-kbdu-recent.json');
/** CWOP stations near the sample point, as findu listed them at 2026-12-11T21:30Z. */
const FINDU = join(import.meta.dirname, '../fixtures/weather/20261211T2130Z/findu-wxnear.html');
const WIND_SAMPLE = join(
  import.meta.dirname,
  '../fixtures/weather/20261209T0053Z/nws-alerts-wind-sample.json',
);
/** Just enough of the NWS JSON shape to scale wind values; the rest passes through untouched. */
interface NwsJson {
  properties: Record<
    'windGust' | 'windSpeed',
    { value: number | null; values: { value: number | null }[] }
  >;
}
const read = (name: string) => JSON.parse(readFileSync(join(DIR, name), 'utf8')) as NwsJson;

/**
 * Fake weather network serving the responses recorded at 2026-12-09T00:52Z. `windScale`
 * multiplies every wind value in the Open-Meteo and NWS grid forecasts and the KBDU observation,
 * so one recording can stand in for a calm or a windy day. In the 3 h after the recording time
 * Open-Meteo's gusts peak at 6.5 mph, so it takes a scale of 4 to pass the default 20 mph shutoff; `windAlerts` serves the recorded wind-alert sample;
 * `down` answers 503 for every request.
 */
export class WeatherNetwork {
  windScale = 1;
  windAlerts = false;
  down = false;
  /** Answer 503 for Open-Meteo only, so the client falls back to the NWS grid. */
  openMeteoDown = false;
  /** Answer 503 for findu's nearby-stations list only. */
  nearbyDown = false;
  /**
   * Multiplies the nearby stations' wind on top of windScale, to make only them windy. Unscaled,
   * their 75th percentile (gust 19, sustained 6) is between the default thresholds, as the
   * forecast is; windScale 0.5 makes both calm, 4 both windy.
   */
  nearbyScale = 1;
  /** Serve a real KBDU report with no decoded wind and no METAR, and no recent list. */
  observationWithoutWind = false;
  readonly requests: string[] = [];

  readonly fetch: Fetch = async (url) => {
    this.requests.push(url);
    if (this.down) return new Response('unavailable', { status: 503 });
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    if (/\/points\//.test(url)) return json(read('nws-points.json'));
    if (/\/gridpoints\//.test(url)) {
      const g = read('nws-gridpoints.json');
      for (const k of ['windGust', 'windSpeed'] as const) {
        for (const v of g.properties[k].values) if (v.value !== null) v.value *= this.windScale;
      }
      return json(g);
    }
    if (/\/alerts\/active/.test(url)) {
      return json(
        this.windAlerts
          ? JSON.parse(readFileSync(WIND_SAMPLE, 'utf8'))
          : read('nws-alerts-active.json'),
      );
    }
    if (this.observationWithoutWind && /\/observations/.test(url)) {
      if (!/\/latest/.test(url)) return new Response('unavailable', { status: 503 });
      const recent = JSON.parse(readFileSync(RECENT, 'utf8')) as {
        features: { properties: { windSpeed: { value: number | null }; rawMessage: string } }[];
      };
      // With its METAR removed too, as in the recorded 2026-12-11T19:55Z report.
      const report = recent.features.find((f) => f.properties.windSpeed.value === null)!;
      report.properties.rawMessage = '';
      return json(report);
    }
    if (/\/observations\/latest/.test(url)) {
      const o = read('nws-kbdu-latest.json');
      for (const k of ['windSpeed', 'windGust'] as const) {
        if (o.properties[k].value !== null) o.properties[k].value *= this.windScale;
      }
      return json(o);
    }
    if (/findu\.com\/cgi-bin\/wxnear\.cgi/.test(url)) {
      if (this.nearbyDown) return new Response('unavailable', { status: 503 });
      // Scale the speed and gust cells (the two after temperature) of every station row.
      const scale = this.windScale * this.nearbyScale;
      const html = readFileSync(FINDU, 'utf8').replace(
        /(<\/td><td>[A-Z]{1,2}<\/td><td>[\d:]+ <\/td><td>-?\d+<\/td>)<td>(\d+)<\/td><td>(\d+)<\/td>/g,
        (_m, head: string, speed: string, gust: string) =>
          `${head}<td>${Number(speed) * scale}</td><td>${Number(gust) * scale}</td>`,
      );
      return new Response(html, { status: 200 });
    }
    if (/open-meteo/.test(url)) {
      if (this.openMeteoDown) return new Response('unavailable', { status: 503 });
      if (/\/static\/meta\.json$/.test(url)) {
        // The recorded HRRR metadata, with its run time moved to this recording's hour.
        const meta = JSON.parse(readFileSync(HRRR_META, 'utf8')) as Record<string, unknown>;
        meta.last_run_initialisation_time = Date.parse('2026-12-09T00:00:00Z') / 1000;
        return json(meta);
      }
      const o = JSON.parse(readFileSync(join(DIR, 'open-meteo.json'), 'utf8')) as {
        current: Record<'wind_speed_10m' | 'wind_gusts_10m', number>;
        hourly: Record<'wind_speed_10m' | 'wind_gusts_10m', (number | null)[]>;
      };
      for (const k of ['wind_speed_10m', 'wind_gusts_10m'] as const) {
        o.current[k] *= this.windScale;
        o.hourly[k] = o.hourly[k].map((v) => (v === null ? v : v * this.windScale));
      }
      return json(o);
    }
    return new Response('not found', { status: 404 });
  };
}
