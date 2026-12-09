import { buildApp } from './app.js';
import { liveClock } from './clock.js';
import { ConfigError, loadConfig } from './config.js';

function main(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(e.message);
      process.exit(1);
    }
    throw e;
  }

  const app = buildApp({ config, clock: liveClock, logger: { level: config.logLevel } });
  app.log.info({ dryRun: config.dryRun, wind: config.wind }, 'starting lutron-control');
  return app.listen({ host: config.host, port: config.port }).then(() => undefined);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
