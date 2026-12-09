import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Fetch } from '../../src/weather/client.js';

const DIR = join(import.meta.dirname, '../fixtures/weather/20261209T0052Z');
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
 * multiplies every wind value in the grid forecast and the KBDU observation, so one recording
 * can stand in for a calm or a windy day; `windAlerts` serves the recorded wind-alert sample;
 * `down` answers 503 for every request.
 */
export class WeatherNetwork {
  windScale = 1;
  windAlerts = false;
  down = false;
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
    if (/\/observations\/latest/.test(url)) {
      const o = read('nws-kbdu-latest.json');
      for (const k of ['windSpeed', 'windGust'] as const) {
        if (o.properties[k].value !== null) o.properties[k].value *= this.windScale;
      }
      return json(o);
    }
    if (/open-meteo/.test(url)) return json(read('open-meteo.json'));
    return new Response('not found', { status: 404 });
  };
}
