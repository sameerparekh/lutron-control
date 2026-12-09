import { buildApp } from './app.js';
import { liveClock } from './clock.js';
import { ConfigError, loadConfig } from './config.js';
import { loadLeapTls } from './lutron/certs.js';
import { createLeapOutlet, UnknownZoneError } from './lutron/outlet.js';
import { createController, type Controller } from './service/controller.js';
import { createWeatherClient } from './weather/client.js';

const MINUTE = 60_000;
/** How often to reopen a dropped bridge connection, so zone pushes keep arriving between polls. */
const RECONNECT_CHECK_MS = MINUTE;

async function main(): Promise<void> {
  let config;
  let tls;
  try {
    config = loadConfig(process.env);
    tls = loadLeapTls(config.lutron.certDir);
  } catch (e) {
    console.error(e instanceof ConfigError || e instanceof Error ? e.message : e);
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
  });
  const weather = createWeatherClient({
    fetch: (url, init) => fetch(url, init),
    clock: liveClock,
    location: config.location,
    userAgent: config.nwsUserAgent,
    station: config.observationStation,
    requestTimeoutMs: config.weatherRequestTimeoutMs,
  });
  const controller = createController({ config, clock: liveClock, weather, outlet, logger });
  ref.controller = controller;

  logger.info(
    { dryRun: config.dryRun, wind: config.wind, zone: config.lutron.zoneName },
    'starting lutron-control',
  );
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

  await controller.tick();
  const poll = setInterval(() => void controller.tick(), config.wind.pollMinutes * MINUTE);
  const reconnect = setInterval(() => {
    outlet
      .connect()
      .catch((e: unknown) => logger.warn({ err: e }, 'Lutron bridge still unreachable'));
  }, RECONNECT_CHECK_MS);

  const stop = () => {
    clearInterval(poll);
    clearInterval(reconnect);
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
