import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { itemInputSchema, testConnectionSchema } from '../../shared/types.js';
import type { ItemRecord } from '../db/types.js';
import type { GitAuth } from '../git/types.js';
import { resolveGitAuth } from '../security/credentials.js';
import type { AppContext } from '../services/context.js';
import { errorMessage, nowIso } from '../util.js';
import { credentialNameMap, mapItemDto, mapRunDto } from './dto.js';
import { ApiError, notFound, paginationQuerySchema, parseIdParam } from './helpers.js';

export interface ItemsRoutesOptions {
  ctx: AppContext;
}

const itemRunsQuerySchema = paginationQuerySchema;

export const itemsRoutes: FastifyPluginAsync<ItemsRoutesOptions> = async (app, opts) => {
  const { ctx } = opts;
  const { config, stores, syncService } = ctx;

  function listDto(records: ItemRecord[]) {
    const now = nowIso();
    const names = credentialNameMap(stores.credentials.list());
    return records.map((record) => mapItemDto(record, names, now));
  }

  function singleDto(record: ItemRecord) {
    return mapItemDto(record, credentialNameMap(stores.credentials.list()));
  }

  function resolveAuth(credentialId: number | null | undefined): GitAuth | null {
    if (!credentialId) return null;
    const record = stores.credentials.get(credentialId);
    if (!record) throw new ApiError(404, 'not_found', '凭据不存在，请重新选择');
    try {
      return resolveGitAuth(record, ctx.secretBox);
    } catch {
      throw new ApiError(500, 'internal_error', '凭据无法解析，请重新保存凭据');
    }
  }

  /**
   * Reject references to credentials that do not exist. Without this check the
   * SQLite foreign key constraint fires and the request fails with a 500.
   */
  function assertCredentialsExist(input: {
    sourceCredentialId?: number | null;
    targetCredentialId?: number | null;
  }): void {
    for (const id of [input.sourceCredentialId, input.targetCredentialId]) {
      if (id === null || id === undefined) continue;
      if (!stores.credentials.get(id)) {
        throw new ApiError(400, 'validation_error', `凭据不存在（ID: ${id}），请重新选择`);
      }
    }
  }

  /** Target URLs must not contain whitespace (a leading "/" marks a local path). */
  function assertTargetUrlValid(targetUrl: string | null | undefined): void {
    if (targetUrl && /\s/.test(targetUrl) && !targetUrl.startsWith('/')) {
      throw new ApiError(400, 'validation_error', '目标地址不能包含空白字符');
    }
  }

  app.get('/items', async () => ({ items: listDto(stores.items.list()) }));

  app.post('/items', async (request, reply) => {
    const input = itemInputSchema.parse(request.body ?? {});
    assertTargetUrlValid(input.targetUrl);
    assertCredentialsExist(input);
    const item = stores.items.create(input);
    return reply.code(201).send({ item: singleDto(item) });
  });

  app.post('/items/test-connection', async (request) => {
    const input = testConnectionSchema.parse(request.body ?? {});
    assertTargetUrlValid(input.targetUrl);
    const sourceAuth = resolveAuth(input.sourceCredentialId);
    const targetAuth = resolveAuth(input.targetCredentialId);
    const workDir = path.join(
      config.dataDir,
      'tmp',
      `test-${Date.now()}-${randomBytes(4).toString('hex')}`,
    );
    const general = stores.settings.getGeneral();
    fs.mkdirSync(workDir, { recursive: true });
    try {
      return await ctx.engine.testConnection({
        sourceUrl: input.sourceUrl,
        sourceAuth,
        targetUrl: input.targetUrl ?? null,
        targetAuth,
        workDir,
        timeoutMs: Math.max(1000, general.gitTimeoutSeconds * 1000),
      });
    } catch (err) {
      throw new ApiError(502, 'test_failed', `连接测试失败：${errorMessage(err)}`);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  app.get<{ Params: { id: string } }>('/items/:id', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) return notFound(reply, '同步项不存在');
    const item = stores.items.get(id);
    if (!item) return notFound(reply, '同步项不存在');
    return { item: singleDto(item) };
  });

  app.put<{ Params: { id: string } }>('/items/:id', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) return notFound(reply, '同步项不存在');
    if (!stores.items.get(id)) return notFound(reply, '同步项不存在');
    const input = itemInputSchema.parse(request.body ?? {});
    assertTargetUrlValid(input.targetUrl);
    assertCredentialsExist(input);
    const updated = stores.items.update(id, input);
    if (!updated) return notFound(reply, '同步项不存在');
    return { item: singleDto(updated) };
  });

  app.post<{ Params: { id: string } }>('/items/:id/toggle', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) return notFound(reply, '同步项不存在');
    const toggled = stores.items.toggleEnabled(id);
    if (!toggled) return notFound(reply, '同步项不存在');
    return { item: singleDto(toggled) };
  });

  app.delete<{ Params: { id: string } }>('/items/:id', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) return notFound(reply, '同步项不存在');
    if (!stores.items.get(id)) return notFound(reply, '同步项不存在');
    // Drop a run that is still queued; a running run finishes on its own and
    // its writes become no-ops because the item row is gone.
    syncService.removeQueued(id);
    stores.items.delete(id);
    fs.rmSync(path.join(config.reposDir, String(id)), { recursive: true, force: true });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/items/:id/run', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) return notFound(reply, '同步项不存在');
    if (!stores.items.get(id)) return notFound(reply, '同步项不存在');
    const result = syncService.enqueue(id, 'manual');
    if (!result.queued) {
      if (result.reason === 'already_running') {
        return reply
          .code(409)
          .send({ error: 'already_running', message: '该同步项正在运行或排队中' });
      }
      return notFound(reply, '同步项不存在');
    }
    return reply
      .code(202)
      .send({ queued: true, runId: result.runId ?? 0, message: '已加入执行队列' });
  });

  app.get<{ Params: { id: string } }>('/items/:id/runs', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) return notFound(reply, '同步项不存在');
    if (!stores.items.get(id)) return notFound(reply, '同步项不存在');
    const query = itemRunsQuerySchema.parse(request.query ?? {});
    const { total, runs } = stores.runs.list({ itemId: id, limit: query.limit, offset: query.offset });
    return {
      total,
      limit: query.limit,
      offset: query.offset,
      runs: runs.map((run) => mapRunDto(run, false)),
    };
  });
};

// Keep the zod import referenced for the query schema type inference.
export type ItemRunsQuery = z.infer<typeof itemRunsQuerySchema>;
