import fs from 'node:fs';
import path from 'node:path';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import {
  giteaDeletionHoldSchema,
  giteaInstanceInputSchema,
  giteaRepoQuerySchema,
  giteaRunQuerySchema,
} from '../../shared/types.js';
import type { GiteaRepoRecord } from '../db/types.js';
import { isInside } from '../gitea/paths.js';
import type { AppContext } from '../services/context.js';
import { credentialNameMap, mapGiteaInstanceDto, mapGiteaRepoDetailDto, mapGiteaRepoDto, mapGiteaRunDto } from './dto.js';
import { ApiError, notFound, parseIdParam } from './helpers.js';

export interface GiteaRoutesOptions {
  ctx: AppContext;
}

const runBodySchema = z
  .object({
    forceDeletion: z.boolean().optional(),
  })
  .strict();

export const giteaRoutes: FastifyPluginAsync<GiteaRoutesOptions> = async (app, opts) => {
  const { ctx } = opts;
  const { stores, giteaService } = ctx;

  function instanceDto(id: number) {
    const record = stores.giteaInstances.get(id);
    if (!record) return null;
    return mapGiteaInstanceDto(
      record,
      stores.giteaRepos.counts(id),
      credentialNameMap(stores.credentials.list()),
    );
  }

  function requireInstance(id: number) {
    const record = stores.giteaInstances.get(id);
    if (!record) throw new ApiError(404, 'not_found', 'Gitea 备份实例不存在');
    return record;
  }

  function requireRepo(instanceId: number, repoId: number): GiteaRepoRecord {
    const repo = stores.giteaRepos.get(repoId);
    if (!repo || repo.instanceId !== instanceId) {
      throw new ApiError(404, 'not_found', '仓库记录不存在');
    }
    return repo;
  }

  function assertTokenCredential(credentialId: number): void {
    const credential = stores.credentials.get(credentialId);
    if (!credential) throw new ApiError(400, 'validation_error', '访问令牌凭据不存在，请重新选择');
    if (credential.type !== 'https_token') {
      throw new ApiError(400, 'validation_error', 'Gitea 全盘备份需要 HTTPS Token 凭据（不能使用 SSH 密钥）');
    }
  }

  function conflict(message: string): never {
    throw new ApiError(409, 'conflict', message);
  }

  app.get('/gitea/instances', async () => {
    const names = credentialNameMap(stores.credentials.list());
    return {
      instances: stores.giteaInstances.list().map((record) =>
        mapGiteaInstanceDto(record, stores.giteaRepos.counts(record.id), names),
      ),
    };
  });

  app.post('/gitea/instances', async (request, reply) => {
    const input = giteaInstanceInputSchema.parse(request.body ?? {});
    assertTokenCredential(input.tokenCredentialId);
    const record = stores.giteaInstances.create(input);
    return reply.code(201).send({ instance: instanceDto(record.id) });
  });

  app.get<{ Params: { id: string } }>('/gitea/instances/:id', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) return notFound(reply, 'Gitea 备份实例不存在');
    const dto = instanceDto(id);
    if (!dto) return notFound(reply, 'Gitea 备份实例不存在');
    return { instance: dto };
  });

  app.put<{ Params: { id: string } }>('/gitea/instances/:id', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) return notFound(reply, 'Gitea 备份实例不存在');
    const current = stores.giteaInstances.get(id);
    if (!current) return notFound(reply, 'Gitea 备份实例不存在');
    if (giteaService.isActive(id)) conflict('该实例正在运行，请等待结束后再修改');
    const input = giteaInstanceInputSchema.parse(request.body ?? {});
    assertTokenCredential(input.tokenCredentialId);
    const updated = stores.giteaInstances.update(id, input);
    if (!updated) return notFound(reply, 'Gitea 备份实例不存在');
    if (updated.retentionDays !== current.retentionDays) {
      stores.giteaRepos.recalcPurgeAfter(id, updated.retentionDays);
    }
    return { instance: instanceDto(id) };
  });

  app.delete<{ Params: { id: string }; Querystring: { purgeData?: string } }>(
    '/gitea/instances/:id',
    async (request, reply) => {
      const id = parseIdParam(request.params.id);
      if (id === null) return notFound(reply, 'Gitea 备份实例不存在');
      if (!stores.giteaInstances.get(id)) return notFound(reply, 'Gitea 备份实例不存在');
      if (giteaService.isActive(id)) conflict('该实例正在运行，请等待结束后再删除');
      const purgeData = request.query?.purgeData === 'true';
      try {
        const result = await giteaService.deleteInstanceData(id, purgeData);
        return { ok: true, orphanedTo: result.orphanedTo, purgeError: result.purgeError };
      } catch (error) {
        throw new ApiError(409, 'conflict', error instanceof Error ? error.message : '删除失败');
      }
    },
  );

  app.post<{ Params: { id: string } }>('/gitea/instances/:id/toggle', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) return notFound(reply, 'Gitea 备份实例不存在');
    const toggled = stores.giteaInstances.toggleEnabled(id);
    if (!toggled) return notFound(reply, 'Gitea 备份实例不存在');
    return { instance: instanceDto(id) };
  });

  app.post<{ Params: { id: string } }>('/gitea/instances/:id/test', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) return notFound(reply, 'Gitea 备份实例不存在');
    if (!stores.giteaInstances.get(id)) return notFound(reply, 'Gitea 备份实例不存在');
    const result = await giteaService.testConnection(id);
    if (result.isAdmin !== null) {
      stores.giteaInstances.setAdmin(id, result.isAdmin);
    }
    return result;
  });

  app.post<{ Params: { id: string } }>('/gitea/instances/:id/run', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) return notFound(reply, 'Gitea 备份实例不存在');
    if (!stores.giteaInstances.get(id)) return notFound(reply, 'Gitea 备份实例不存在');
    const body = runBodySchema.parse(request.body ?? {});
    const result = giteaService.enqueue(id, 'manual', {
      forceDeletion: body.forceDeletion === true,
    });
    if (!result.queued) {
      if (result.reason === 'already_running') conflict('该实例正在运行或排队中');
      if (result.reason === 'disabled') conflict('实例已停用，请先启用后再备份');
      return notFound(reply, 'Gitea 备份实例不存在');
    }
    return reply.code(202).send({ queued: true, runId: result.runId ?? 0, message: '已加入备份队列' });
  });

  app.post<{ Params: { id: string } }>('/gitea/instances/:id/deletion-hold', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) return notFound(reply, 'Gitea 备份实例不存在');
    const instance = requireInstance(id);
    const body = giteaDeletionHoldSchema.parse(request.body ?? {});
    try {
      if (body.action === 'dismiss') {
        giteaService.dismissDeletionHold(id);
        return { ok: true, message: '已忽略本轮删除，缺失计数已清零' };
      }
      if (!instance.deletionHold) {
        return { ok: true, message: '当前没有待确认的删除' };
      }
      const result = giteaService.enqueue(id, 'manual', { forceDeletion: true });
      if (!result.queued) {
        if (result.reason === 'disabled') conflict('实例已停用，请先启用后再确认删除');
        conflict('该实例正在运行或排队中');
      }
      return reply
        .code(202)
        .send({ ok: true, runId: result.runId ?? 0, message: '已开始执行人工确认的删除' });
    } catch (error) {
      throw new ApiError(409, 'conflict', error instanceof Error ? error.message : '操作失败');
    }
  });

  app.get<{ Params: { id: string }; Querystring: Record<string, string> }>(
    '/gitea/instances/:id/repos',
    async (request, reply) => {
      const id = parseIdParam(request.params.id);
      if (id === null) return notFound(reply, 'Gitea 备份实例不存在');
      if (!stores.giteaInstances.get(id)) return notFound(reply, 'Gitea 备份实例不存在');
      const query = giteaRepoQuerySchema.parse(request.query ?? {});
      const { total, repos } = stores.giteaRepos.listByInstance(id, query);
      return { total, limit: query.limit, offset: query.offset, repos: repos.map(mapGiteaRepoDto) };
    },
  );

  app.get<{ Params: { id: string; repoId: string } }>(
    '/gitea/instances/:id/repos/:repoId',
    async (request, reply) => {
      const id = parseIdParam(request.params.id);
      const repoId = parseIdParam(request.params.repoId);
      if (id === null || repoId === null) return notFound(reply, '仓库记录不存在');
      const repo = stores.giteaRepos.get(repoId);
      if (!repo || repo.instanceId !== id) return notFound(reply, '仓库记录不存在');
      return { repo: mapGiteaRepoDetailDto(repo) };
    },
  );

  app.post<{ Params: { id: string; repoId: string } }>(
    '/gitea/instances/:id/repos/:repoId/restore',
    async (request, reply) => {
      const id = parseIdParam(request.params.id);
      const repoId = parseIdParam(request.params.repoId);
      if (id === null || repoId === null) return notFound(reply, '仓库记录不存在');
      const repo = requireRepo(id, repoId);
      if (repo.state !== 'trashed') conflict('只有回收站中的仓库可以恢复');
      try {
        const result = await giteaService.restoreRepo(id, repoId);
        return { ok: true, repo: mapGiteaRepoDto(result.repo) };
      } catch (error) {
        throw new ApiError(409, 'conflict', error instanceof Error ? error.message : '恢复失败');
      }
    },
  );

  app.delete<{ Params: { id: string; repoId: string } }>(
    '/gitea/instances/:id/repos/:repoId',
    async (request, reply) => {
      const id = parseIdParam(request.params.id);
      const repoId = parseIdParam(request.params.repoId);
      if (id === null || repoId === null) return notFound(reply, '仓库记录不存在');
      const repo = requireRepo(id, repoId);
      if (repo.state !== 'trashed') conflict('只有回收站中的仓库可以彻底删除');
      try {
        await giteaService.purgeRepo(id, repoId);
        return { ok: true };
      } catch (error) {
        throw new ApiError(409, 'conflict', error instanceof Error ? error.message : '删除失败');
      }
    },
  );

  app.get<{ Params: { id: string }; Querystring: Record<string, string> }>(
    '/gitea/instances/:id/trash',
    async (request, reply) => {
      const id = parseIdParam(request.params.id);
      if (id === null) return notFound(reply, 'Gitea 备份实例不存在');
      if (!stores.giteaInstances.get(id)) return notFound(reply, 'Gitea 备份实例不存在');
      const query = giteaRepoQuerySchema.parse({ ...request.query, state: 'trashed' });
      const { total, repos } = stores.giteaRepos.listByInstance(id, query);
      return { total, repos: repos.map(mapGiteaRepoDto) };
    },
  );

  app.get<{ Params: { id: string }; Querystring: Record<string, string> }>(
    '/gitea/instances/:id/runs',
    async (request, reply) => {
      const id = parseIdParam(request.params.id);
      if (id === null) return notFound(reply, 'Gitea 备份实例不存在');
      if (!stores.giteaInstances.get(id)) return notFound(reply, 'Gitea 备份实例不存在');
      const query = giteaRunQuerySchema.parse(request.query ?? {});
      const { total, runs } = stores.giteaRuns.list(id, query.limit, query.offset);
      return { total, limit: query.limit, offset: query.offset, runs: runs.map(mapGiteaRunDto) };
    },
  );

  app.get<{ Querystring: Record<string, string> }>('/gitea/runs', async (request) => {
    const query = giteaRunQuerySchema.parse(request.query ?? {});
    const instanceIdRaw = request.query?.instanceId;
    const instanceId = instanceIdRaw ? parseIdParam(instanceIdRaw) : null;
    if (instanceIdRaw && instanceId === null) {
      throw new ApiError(400, 'validation_error', 'instanceId 不合法');
    }
    const { total, runs } = stores.giteaRuns.list(instanceId ?? undefined, query.limit, query.offset);
    return { total, limit: query.limit, offset: query.offset, runs: runs.map(mapGiteaRunDto) };
  });

  app.get<{ Params: { id: string } }>('/gitea/runs/:id', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) return notFound(reply, '运行记录不存在');
    const run = stores.giteaRuns.get(id);
    if (!run) return notFound(reply, '运行记录不存在');
    return { run: mapGiteaRunDto(run) };
  });

  app.get<{ Params: { id: string } }>('/gitea/runs/:id/log', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) return notFound(reply, '运行记录不存在');
    const run = stores.giteaRuns.get(id);
    if (!run) return notFound(reply, '运行记录不存在');
    if (!run.logPath) {
      return reply.code(404).send({ error: 'not_found', message: '该运行没有日志文件' });
    }
    const root = path.join(ctx.config.dataDir, 'gitea');
    if (!isInside(root, run.logPath)) {
      return reply.code(404).send({ error: 'not_found', message: '日志路径无效' });
    }
    try {
      const content = await fs.promises.readFile(run.logPath, 'utf8');
      reply.header('content-type', 'text/plain; charset=utf-8');
      reply.header('content-disposition', `attachment; filename="gitea-run-${id}.log"`);
      return content;
    } catch {
      return reply.code(404).send({ error: 'not_found', message: '日志文件不存在' });
    }
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    '/gitea/instances/:id/events',
    async (request, reply) => {
      const id = parseIdParam(request.params.id);
      if (id === null) return notFound(reply, 'Gitea 备份实例不存在');
      if (!stores.giteaInstances.get(id)) return notFound(reply, 'Gitea 备份实例不存在');
      const raw = Number(request.query?.limit ?? 50);
      const limit = Number.isFinite(raw) ? Math.min(200, Math.max(1, Math.floor(raw))) : 50;
      return { events: stores.giteaEvents.listByInstance(id, limit) };
    },
  );
};
