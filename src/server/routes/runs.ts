import type { FastifyPluginAsync } from 'fastify';
import { runListQuerySchema } from '../../shared/types.js';
import type { AppContext } from '../services/context.js';
import { mapRunDto } from './dto.js';
import { notFound, parseIdParam } from './helpers.js';

export interface RunsRoutesOptions {
  ctx: AppContext;
}

export const runsRoutes: FastifyPluginAsync<RunsRoutesOptions> = async (app, opts) => {
  const { stores } = opts.ctx;

  app.get('/runs', async (request) => {
    const query = runListQuerySchema.parse(request.query ?? {});
    const { total, runs } = stores.runs.list({
      itemId: query.itemId,
      status: query.status,
      limit: query.limit,
      offset: query.offset,
    });
    return {
      total,
      limit: query.limit,
      offset: query.offset,
      runs: runs.map((run) => mapRunDto(run, false)),
    };
  });

  app.get<{ Params: { id: string } }>('/runs/:id', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) return notFound(reply, '运行记录不存在');
    const run = stores.runs.get(id);
    if (!run) return notFound(reply, '运行记录不存在');
    return { run: mapRunDto(run, true) };
  });
};
