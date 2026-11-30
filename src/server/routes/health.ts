import type { FastifyPluginAsync } from 'fastify';
import type { AppContext } from '../services/context.js';

export interface HealthRoutesOptions {
  ctx: AppContext;
}

export const healthRoutes: FastifyPluginAsync<HealthRoutesOptions> = async (app, opts) => {
  app.get('/health', async () => ({
    ok: true,
    status: 'ok',
    version: opts.ctx.config.version,
    uptimeSeconds: Math.floor(process.uptime()),
  }));
};
