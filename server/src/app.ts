import Fastify, { type FastifyInstance } from 'fastify';
import type { Clock } from './clock.js';
import type { Config } from './config.js';
import type { Status } from './service/controller.js';
import { STATUS_PAGE } from './web/statusPage.js';

export interface AppDeps {
  config: Config;
  clock: Clock;
  logger?: boolean | { level: string };
  /** The controller's current state; absent only in tests that exercise health alone. */
  status?: () => Status;
}

/** Builds the HTTP app from injected dependencies, so tests use the real wiring. */
export function buildApp({ config, clock, logger = false, status }: AppDeps): FastifyInstance {
  const app = Fastify({ logger });

  app.get('/api/health', async () => ({
    ok: true,
    now: clock.now().toISOString(),
    dryRun: config.dryRun,
  }));

  if (status) {
    app.get('/api/status', async () => status());
    app.get('/', async (_req, reply) => reply.type('text/html; charset=utf-8').send(STATUS_PAGE));
  }

  return app;
}
