import Fastify, { type FastifyInstance } from 'fastify';
import type { Clock } from './clock.js';
import type { Config } from './config.js';

export interface AppDeps {
  config: Config;
  clock: Clock;
  logger?: boolean | { level: string };
}

/** Builds the HTTP app from injected dependencies, so tests use the real wiring. */
export function buildApp({ config, clock, logger = false }: AppDeps): FastifyInstance {
  const app = Fastify({ logger });

  app.get('/api/health', async () => ({
    ok: true,
    now: clock.now().toISOString(),
    dryRun: config.dryRun,
  }));

  return app;
}
