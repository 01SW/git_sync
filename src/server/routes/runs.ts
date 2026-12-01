import type { FastifyPluginAsync } from 'fastify';
import {
  runActivityQuerySchema,
  runFailureQuerySchema,
  runListQuerySchema,
} from '../../shared/types.js';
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
      since: query.since,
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

  app.get('/runs/activity', async (request) => {
    const query = runActivityQuerySchema.parse(request.query ?? {});
    const days = query.days;
    // 按服务器本地自然日切桶：凌晨的同步不会被算到前一天
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    start.setDate(start.getDate() - (days - 1));
    const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + days);
    const rows = stores.runs.dailyActivity(start.toISOString(), end.toISOString());
    const last24h = stores.runs.countSince(
      new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
    );
    const byDay = new Map(rows.map((row) => [row.day, row]));
    const points = Array.from({ length: days }, (_, index) => {
      const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + index);
      const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
        date.getDate(),
      ).padStart(2, '0')}`;
      const row = byDay.get(key);
      return { date: key, total: row?.total ?? 0, failed: row?.failed ?? 0 };
    });
    return { days, points, last24h };
  });

  app.get('/runs/failures', async (request) => {
    const query = runFailureQuerySchema.parse(request.query ?? {});
    // 与 /runs/activity 使用同一个「本地自然日」窗口，避免两个卡片的总数对不上
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    start.setDate(start.getDate() - (query.days - 1));
    const since = start.toISOString();
    const report = stores.runs.failureReasons(since, query.limit);
    return {
      days: query.days,
      reasons: report.reasons,
      totalFailed: report.totalFailed,
      reasonCount: report.reasonCount,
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
