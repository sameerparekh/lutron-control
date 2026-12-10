import { buildApp } from './app.js';
import { liveClock } from './clock.js';
import { loadConfig } from './config.js';
import { loadLeapTls } from './lutron/certs.js';
import { createLeapOutlet, UnknownZoneError } from './lutron/outlet.js';
import { createController, type Controller } from './service/controller.js';
import { createFileStateStore } from './service/stateStore.js';
import { createWeatherClient } from './weather/client.js';

const MINUTE = 60_000;
/** Wake just after the turn-on's instant, so the schedule already counts it as fired. */
const WAKE_SLACK_MS = 1_000;

async function main(): Promise<void> {
  let config;
  let tls;
  try {
    config = loadConfig(process.env);
    tls = loadLeapTls(config.lutron.certDir);
  } catch (e) {
    // ConfigError is an Error; its message lists every problem.
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }

  // The app needs the controller's status and the controller needs the app's logger.
  const ref: { controller?: Controller } = {};
  const app = buildApp({
    config,
    clock: liveClock,
    logger: { level: config.logLevel },
    status: () => ref.controller!.status(),
  });
  const logger = app.log;

  const outlet = createLeapOutlet({
    ...config.lutron,
    tls,
    logger,
    onChange: (on) => ref.controller?.outletChanged(on),
    onConnect: () => ref.controller?.outletReconnected(),
  });
  const weather = createWeatherClient({
    fetch: (url, init) => fetch(url, init),
    clock: liveClock,
    location: config.location,
    userAgent: config.nwsUserAgent,
    station: config.observationStation,
    requestTimeoutMs: config.weatherRequestTimeoutMs,
    openSnow: config.openSnow,
  });
  const controller = createController({
    config,
    clock: liveClock,
    weather,
    outlet,
    logger,
    store: createFileStateStore(config.stateDir, logger),
  });
  ref.controller = controller;

  logger.info(
    {
      dryRun: config.dryRun,
      wind: config.wind,
      zone: config.lutron.zoneName,
      // The key itself is never logged.
      forecastSources: [...(config.openSnow ? ['opensnow'] : []), 'nws', 'open-meteo'],
    },
    'starting lutron-control',
  );
  if (!config.openSnow) logger.info({}, 'OpenSnow is off: OPENSNOW_API_KEY is not set');
  if (config.dryRun) logger.warn({}, 'DRY_RUN is on: decisions are logged, no commands are sent');

  try {
    await outlet.connect();
  } catch (e) {
    // A wrong zone name is a config error: fail boot with the list of zones. An unreachable
    // bridge is not: keep running, report it on the status page, and retry.
    if (e instanceof UnknownZoneError) {
      logger.error({}, e.message);
      process.exit(1);
    }
    logger.error({ err: e }, 'Lutron bridge unreachable at boot; will retry');
  }

  await app.listen({ host: config.host, port: config.port });

  // Besides the regular poll, wake for the server's own turn-on, so it is on time, not up to a
  // poll interval late. Re-armed after every tick. That wake is a full tick, so it adds one
  // weather fetch a day outside WEATHER_POLL_MINUTES; the turn-on must be judged on fresh wind.
  let wake: NodeJS.Timeout | undefined;
  const tick = async () => {
    await controller.tick();
    clearTimeout(wake);
    const next = controller.nextWake();
    if (next) {
      const ms = Math.max(0, next.getTime() - liveClock.now().getTime()) + WAKE_SLACK_MS;
      wake = setTimeout(() => void tick(), ms);
    }
  };
  await tick();
  const poll = setInterval(() => void tick(), config.wind.pollMinutes * MINUTE);
  const reconnect = setInterval(() => {
    outlet
      .connect()
      .catch((e: unknown) => logger.warn({ err: e }, 'Lutron bridge still unreachable'));
  }, config.lutron.reconnectCheckMs);

  const stop = () => {
    clearInterval(poll);
    clearInterval(reconnect);
    clearTimeout(wake);
    outlet.close();
    void app.close().then(() => process.exit(0));
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
