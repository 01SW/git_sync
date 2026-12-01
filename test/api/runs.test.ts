import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ItemDto, RunDto, RunStatus } from '../../src/shared/types.js';
import {
  authHeaders,
  createSession,
  createTestHarness,
  TEST_PASSWORD,
  type TestHarness,
} from './helpers.js';

const DETAIL = {
  mode: 'sync',
  sourceChanged: true,
  branches: [{ branch: 'main', action: 'fast_forward', sourceSha: 'abc1234' }],
  tags: { pushed: 0, total: 0 },
  conflicts: [],
};

describe('运行记录 API', () => {
  let h: TestHarness;
  let cookie: string;
  let item: ItemDto;

  beforeEach(async () => {
    h = await createTestHarness({ adminPassword: TEST_PASSWORD });
    cookie = await createSession(h);
    const created = await h.app.inject({
      method: 'POST',
      url: '/api/items',
      headers: authHeaders(cookie),
      payload: {
        name: 'blog-sync',
        sourceUrl: 'git@github.com:me/blog.git',
        targetUrl: null,
        branches: '*',
        syncTags: true,
        intervalSeconds: 300,
        enabled: true,
        alertEmails: null,
      },
    });
    expect(created.statusCode).toBe(201);
    item = (created.json() as { item: ItemDto }).item;
  });

  afterEach(async () => {
    await h.cleanup();
  });

  function seedRun(
    status: RunStatus,
    options: { startedAt: string; summary?: string; log?: string; itemId?: number },
  ): number {
    const run = h.ctx.stores.runs.create({
      itemId: options.itemId ?? item.id,
      trigger: 'schedule',
      startedAt: options.startedAt,
    });
    if (status === 'running') return run.id;
    h.ctx.stores.runs.finish(run.id, {
      status,
      finishedAt: options.startedAt,
      durationMs: 1234,
      summary: options.summary ?? `运行 ${status}`,
      error: status === 'failed' ? '推送失败' : null,
      detailJson: JSON.stringify(DETAIL),
      log: options.log ?? `全部 git 输出（${status}）`,
      alertSent: false,
    });
    return run.id;
  }

  function iso(minutesAgo: number): string {
    return new Date(Date.now() - minutesAgo * 60_000).toISOString();
  }

  it('最近 24 小时汇总与列表条数无关', async () => {
    seedRun('failed', { startedAt: iso(10) });
    seedRun('success', { startedAt: iso(20) });
    seedRun('conflict', { startedAt: iso(23 * 60) });
    seedRun('success', { startedAt: iso(25 * 60) });

    const response = await h.app.inject({
      method: 'GET',
      url: '/api/runs/activity?days=7',
      headers: authHeaders(cookie),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { last24h: { total: number; failed: number } };
    // 25 小时前的那条不计入；冲突算失败
    expect(body.last24h).toEqual({ total: 3, failed: 2 });
  });

  it('失败原因超出上限时给出总数与类别数', async () => {
    seedRun('failed', { startedAt: iso(10), summary: '拉取源仓库失败' });
    seedRun('failed', { startedAt: iso(20), summary: '拉取源仓库失败' });
    seedRun('failed', { startedAt: iso(30), summary: '推送目标仓库失败' });

    const response = await h.app.inject({
      method: 'GET',
      url: '/api/runs/failures?days=7&limit=1',
      headers: authHeaders(cookie),
    });
    const body = response.json() as {
      reasons: Array<{ reason: string; count: number }>;
      totalFailed: number;
      reasonCount: number;
    };
    expect(body.reasons).toEqual([{ reason: '拉取源仓库失败', count: 2 }]);
    expect(body.totalFailed).toBe(3);
    expect(body.reasonCount).toBe(2);
  });

  it('按 since 时间筛选运行记录', async () => {
    const recent = seedRun('success', { startedAt: iso(5) });
    seedRun('success', { startedAt: iso(180) });

    const cutoff = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const response = await h.app.inject({
      method: 'GET',
      url: `/api/runs?since=${encodeURIComponent(cutoff)}`,
      headers: authHeaders(cookie),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { total: number; runs: RunDto[] };
    expect(body.total).toBe(1);
    expect(body.runs[0]!.id).toBe(recent);
  });

  it('按摘要归并失败原因并排序', async () => {
    seedRun('failed', { startedAt: iso(10), summary: '拉取源仓库失败' });
    seedRun('failed', { startedAt: iso(20), summary: '拉取源仓库失败' });
    seedRun('conflict', { startedAt: iso(30), summary: '合并冲突：main（1 个文件）' });
    seedRun('conflict', { startedAt: iso(40), summary: '合并冲突：dev（2 个文件）' });
    seedRun('success', { startedAt: iso(50), summary: '无变更' });

    const response = await h.app.inject({
      method: 'GET',
      url: '/api/runs/failures?days=7&limit=5',
      headers: authHeaders(cookie),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      days: number;
      reasons: Array<{ reason: string; count: number }>;
      totalFailed: number;
      reasonCount: number;
    };
    expect(body.days).toBe(7);
    expect(body.totalFailed).toBe(4);
    expect(body.reasonCount).toBe(2);
    // 次数相同按摘要升序（UTF-8 字节序），因此「合并冲突」在前
    expect(body.reasons).toEqual([
      { reason: '合并冲突', count: 2 },
      { reason: '拉取源仓库失败', count: 2 },
    ]);
  });

  it('按天汇总最近 N 天的运行与失败次数', async () => {
    const now = new Date();
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const yesterday = new Date(today.getTime() - 24 * 3600 * 1000);
    const old = new Date(today.getTime() - 20 * 24 * 3600 * 1000);

    seedRun('success', { startedAt: new Date(today.getTime() + 3600_000).toISOString() });
    seedRun('failed', { startedAt: new Date(today.getTime() + 2 * 3600_000).toISOString() });
    seedRun('conflict', { startedAt: new Date(today.getTime() + 3 * 3600_000).toISOString() });
    seedRun('success', { startedAt: new Date(yesterday.getTime() + 3600_000).toISOString() });
    seedRun('failed', { startedAt: old.toISOString() });

    const response = await h.app.inject({
      method: 'GET',
      url: '/api/runs/activity?days=7',
      headers: authHeaders(cookie),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      days: number;
      points: Array<{ date: string; total: number; failed: number }>;
      last24h: { total: number; failed: number };
    };
    expect(body.days).toBe(7);
    expect(body.points).toHaveLength(7);

    const todayKey = today.toISOString().slice(0, 10);
    const yesterdayKey = yesterday.toISOString().slice(0, 10);
    const todayPoint = body.points.find((point) => point.date === todayKey)!;
    const yesterdayPoint = body.points.find((point) => point.date === yesterdayKey)!;
    expect(todayPoint).toEqual({ date: todayKey, total: 3, failed: 2 });
    expect(yesterdayPoint).toEqual({ date: yesterdayKey, total: 1, failed: 0 });
    // 20 天前的运行不在窗口内
    expect(body.points.reduce((sum, point) => sum + point.total, 0)).toBe(4);
  });

  it('列表按开始时间倒序、不含 log、支持筛选与分页', async () => {
    const olderSuccess = seedRun('success', { startedAt: iso(30), summary: '较早的成功' });
    const newerFailed = seedRun('failed', { startedAt: iso(10), summary: '较新的失败' });
    const running = seedRun('running', { startedAt: iso(1) });

    const list = await h.app.inject({ method: 'GET', url: '/api/runs', headers: authHeaders(cookie) });
    expect(list.statusCode).toBe(200);
    const body = list.json() as { total: number; limit: number; offset: number; runs: RunDto[] };
    expect(body.total).toBe(3);
    expect(body.limit).toBe(50);
    expect(body.offset).toBe(0);
    expect(body.runs.map((run) => run.id)).toEqual([running, newerFailed, olderSuccess]);
    for (const run of body.runs) {
      expect('log' in run).toBe(false);
    }

    const byItem = await h.app.inject({
      method: 'GET',
      url: `/api/runs?itemId=${item.id}`,
      headers: authHeaders(cookie),
    });
    expect((byItem.json() as { total: number }).total).toBe(3);

    const byStatus = await h.app.inject({
      method: 'GET',
      url: '/api/runs?status=success',
      headers: authHeaders(cookie),
    });
    const statusBody = byStatus.json() as { total: number; runs: RunDto[] };
    expect(statusBody.total).toBe(1);
    expect(statusBody.runs[0]!.id).toBe(olderSuccess);

    const page = await h.app.inject({
      method: 'GET',
      url: '/api/runs?limit=1&offset=1',
      headers: authHeaders(cookie),
    });
    const pageBody = page.json() as { total: number; limit: number; offset: number; runs: RunDto[] };
    expect(pageBody.total).toBe(3);
    expect(pageBody.limit).toBe(1);
    expect(pageBody.offset).toBe(1);
    expect(pageBody.runs).toHaveLength(1);
    expect(pageBody.runs[0]!.id).toBe(newerFailed);
  });

  it('无效查询参数返回 400', async () => {
    const response = await h.app.inject({
      method: 'GET',
      url: '/api/runs?status=weird&limit=999',
      headers: authHeaders(cookie),
    });
    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe('validation_error');
  });

  it('详情包含 log 与解析后的 detail', async () => {
    const runId = seedRun('success', { startedAt: iso(5), log: 'git fetch origin\nAlready up to date.' });
    const response = await h.app.inject({
      method: 'GET',
      url: `/api/runs/${runId}`,
      headers: authHeaders(cookie),
    });
    expect(response.statusCode).toBe(200);
    const run = (response.json() as { run: RunDto }).run;
    expect(run.id).toBe(runId);
    expect(run.itemName).toBe('blog-sync');
    expect(run.log).toContain('Already up to date.');
    expect(run.detail?.mode).toBe('sync');
    expect(run.detail?.branches[0]?.branch).toBe('main');

    const missing = await h.app.inject({
      method: 'GET',
      url: '/api/runs/99999',
      headers: authHeaders(cookie),
    });
    expect(missing.statusCode).toBe(404);
  });

  it('同步项运行记录列表带分页字段且不含 log', async () => {
    seedRun('success', { startedAt: iso(20) });
    seedRun('failed', { startedAt: iso(10) });

    const response = await h.app.inject({
      method: 'GET',
      url: `/api/items/${item.id}/runs?limit=1&offset=0`,
      headers: authHeaders(cookie),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { total: number; limit: number; offset: number; runs: RunDto[] };
    expect(body.total).toBe(2);
    expect(body.limit).toBe(1);
    expect(body.offset).toBe(0);
    expect(body.runs).toHaveLength(1);
    expect('log' in body.runs[0]!).toBe(false);

    const missing = await h.app.inject({
      method: 'GET',
      url: '/api/items/99999/runs',
      headers: authHeaders(cookie),
    });
    expect(missing.statusCode).toBe(404);
  });

  it('删除同步项级联删除运行记录', async () => {
    const runId = seedRun('success', { startedAt: iso(3) });
    const deletion = await h.app.inject({
      method: 'DELETE',
      url: `/api/items/${item.id}`,
      headers: authHeaders(cookie),
    });
    expect(deletion.statusCode).toBe(200);
    expect(h.ctx.stores.runs.get(runId)).toBeNull();
  });
});
