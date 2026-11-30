import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ItemDto, RunDto } from '../../src/shared/types.js';
import {
  authHeaders,
  createItem,
  createSession,
  createTestHarness,
  TEST_PASSWORD,
  triggerRun,
  updateSettings,
  waitFor,
  type TestHarness,
} from './helpers.js';

const FAILED_RESULT = {
  status: 'failed' as const,
  summary: '推送失败',
  error: 'Permission denied (publickey).',
  mode: 'sync' as const,
  sourceChanged: false,
  branches: [],
  tags: { pushed: 0, total: 0 },
  log: 'git push origin main\nfatal: Could not read from remote repository.',
};

const CONFLICT_RESULT = {
  status: 'conflict' as const,
  summary: '1 个分支发生合并冲突',
  error: 'merge conflict',
  mode: 'sync' as const,
  sourceChanged: true,
  branches: [{ branch: 'main', action: 'conflict' as const, conflicts: ['src/a.ts'] }],
  tags: { pushed: 0, total: 0 },
  log: 'CONFLICT (content): Merge conflict in src/a.ts',
};

const SUCCESS_RESULT = {
  status: 'success' as const,
  summary: '已同步 1 个分支（main）',
  mode: 'sync' as const,
  sourceChanged: true,
  branches: [{ branch: 'main', action: 'fast_forward' as const, sourceSha: 'abc1234' }],
  tags: { pushed: 0, total: 0 },
  log: 'git fetch origin\ngit push origin main',
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('执行队列、调度与告警', () => {
  let h: TestHarness;
  let cookie: string;

  beforeEach(async () => {
    h = await createTestHarness({ adminPassword: TEST_PASSWORD });
    cookie = await createSession(h);
  });

  afterEach(async () => {
    await h.syncService.waitForIdle(5000);
    await h.cleanup();
  });

  async function waitRun(runId: number, status: RunDto['status']): Promise<RunDto> {
    await waitFor(() => {
      expect(h.ctx.stores.runs.get(runId)?.status).toBe(status);
    });
    await h.syncService.waitForIdle(10_000);
    const response = await h.app.inject({
      method: 'GET',
      url: `/api/runs/${runId}`,
      headers: authHeaders(cookie),
    });
    expect(response.statusCode).toBe(200);
    return (response.json() as { run: RunDto }).run;
  }

  async function runItem(item: ItemDto): Promise<RunDto> {
    const runId = await triggerRun(h, cookie, item.id);
    return waitRun(runId, 'success');
  }

  /* ---------------------------------------------------------------- */
  /* 队列                                                              */
  /* ---------------------------------------------------------------- */

  it('队列去重：同一同步项运行中再次触发 409，完成后可再次触发 202', async () => {
    const item = await createItem(h, cookie);
    const release = h.engine.hold();
    const firstRunId = await triggerRun(h, cookie, item.id);
    await waitFor(() => {
      expect(h.engine.runCalls).toHaveLength(1);
    });

    const duplicate = await h.app.inject({
      method: 'POST',
      url: `/api/items/${item.id}/run`,
      headers: authHeaders(cookie),
    });
    expect(duplicate.statusCode).toBe(409);
    expect((duplicate.json() as { error: string }).error).toBe('already_running');

    release();
    await waitRun(firstRunId, 'success');

    const again = await h.app.inject({
      method: 'POST',
      url: `/api/items/${item.id}/run`,
      headers: authHeaders(cookie),
    });
    expect(again.statusCode).toBe(202);
    const againRunId = (again.json() as { runId: number }).runId;
    await waitRun(againRunId, 'success');
  });

  it('并发上限：maxConcurrentRuns=1 时 3 个同步项串行执行，启动顺序 FIFO', async () => {
    await updateSettings(h, cookie, { maxConcurrentRuns: 1 });
    h.engine.setDelay(60);
    h.engine.resetRunStats();

    const items: ItemDto[] = [];
    for (let index = 0; index < 3; index += 1) {
      items.push(await createItem(h, cookie, { name: `serial-${index}` }));
    }
    for (const item of items) {
      const response = await h.app.inject({
        method: 'POST',
        url: `/api/items/${item.id}/run`,
        headers: authHeaders(cookie),
      });
      expect(response.statusCode).toBe(202);
    }

    await waitFor(() => {
      expect(h.syncService.getStats()).toEqual({ queueSize: 0, runningCount: 0 });
      const runs = h.ctx.stores.runs.list({ limit: 50, offset: 0 }).runs;
      expect(runs).toHaveLength(3);
      expect(runs.every((run) => run.status === 'success')).toBe(true);
    }, 15_000);

    const stats = h.engine.getRunStats();
    expect(stats.peakConcurrency).toBe(1);
    expect(stats.startOrder).toEqual(items.map((item) => item.id));
  });

  it('并发上限：maxConcurrentRuns=2 时并发峰值为 2 且保持 FIFO 启动顺序', async () => {
    await updateSettings(h, cookie, { maxConcurrentRuns: 2 });
    h.engine.setDelay(100);
    h.engine.resetRunStats();

    const items: ItemDto[] = [];
    for (let index = 0; index < 3; index += 1) {
      items.push(await createItem(h, cookie, { name: `parallel-${index}` }));
    }
    for (const item of items) {
      const response = await h.app.inject({
        method: 'POST',
        url: `/api/items/${item.id}/run`,
        headers: authHeaders(cookie),
      });
      expect(response.statusCode).toBe(202);
    }

    await waitFor(() => {
      expect(h.syncService.getStats()).toEqual({ queueSize: 0, runningCount: 0 });
      expect(h.ctx.stores.runs.list({ limit: 50, offset: 0 }).runs).toHaveLength(3);
    }, 15_000);

    const stats = h.engine.getRunStats();
    expect(stats.peakConcurrency).toBe(2);
    expect(stats.startOrder).toEqual(items.map((item) => item.id));
  });

  it('删除排队中的同步项：队列移除、运行记录级联删除、统计归零', async () => {
    await updateSettings(h, cookie, { maxConcurrentRuns: 1 });
    const running = await createItem(h, cookie, { name: 'running' });
    const queued = await createItem(h, cookie, { name: 'queued' });

    const release = h.engine.hold();
    await triggerRun(h, cookie, running.id);
    await waitFor(() => {
      expect(h.engine.runCalls).toHaveLength(1);
    });
    await triggerRun(h, cookie, queued.id);
    expect(h.syncService.getStats().queueSize).toBe(1);

    const removed = await h.app.inject({
      method: 'DELETE',
      url: `/api/items/${queued.id}`,
      headers: authHeaders(cookie),
    });
    expect(removed.statusCode).toBe(200);
    expect((removed.json() as { ok: boolean }).ok).toBe(true);
    expect(h.ctx.stores.items.get(queued.id)).toBeNull();
    expect(h.ctx.stores.runs.list({ itemId: queued.id, limit: 10, offset: 0 }).total).toBe(0);
    expect(h.syncService.getStats().queueSize).toBe(0);
    expect(h.syncService.isActive(queued.id)).toBe(false);

    release();
    await waitFor(() => {
      expect(h.syncService.getStats()).toEqual({ queueSize: 0, runningCount: 0 });
    });
    expect(h.ctx.stores.runs.list({ itemId: running.id, limit: 10, offset: 0 }).total).toBe(1);
  });

  it('删除运行中的同步项：请求成功、运行记录消失、worker 正常收尾并继续处理队列', async () => {
    const running = await createItem(h, cookie, { name: 'running' });
    const next = await createItem(h, cookie, { name: 'next' });

    const release = h.engine.hold();
    const runId = await triggerRun(h, cookie, running.id);
    await waitFor(() => {
      expect(h.engine.runCalls).toHaveLength(1);
    });

    const removed = await h.app.inject({
      method: 'DELETE',
      url: `/api/items/${running.id}`,
      headers: authHeaders(cookie),
    });
    expect(removed.statusCode).toBe(200);
    expect((removed.json() as { ok: boolean }).ok).toBe(true);
    expect(h.ctx.stores.runs.get(runId)).toBeNull();
    expect(h.ctx.stores.items.get(running.id)).toBeNull();

    // A queued item behind the deleted one still runs after the worker unwinds.
    const nextRunId = await triggerRun(h, cookie, next.id);
    release();
    await waitFor(() => {
      expect(h.ctx.stores.runs.get(nextRunId)?.status).toBe('success');
    });
    await waitFor(() => {
      expect(h.syncService.getStats()).toEqual({ queueSize: 0, runningCount: 0 });
    });
    expect(h.ctx.stores.items.get(next.id)?.lastStatus).toBe('success');
  });

  /* ---------------------------------------------------------------- */
  /* 日志 / 清理                                                        */
  /* ---------------------------------------------------------------- */

  it('日志截断：300KB 日志持久化后被截断并带提示，详情接口正常返回，列表不含 log', async () => {
    const item = await createItem(h, cookie);
    h.engine.setResult({
      ...SUCCESS_RESULT,
      log: 'x'.repeat(300 * 1024),
    });
    const runId = await triggerRun(h, cookie, item.id);
    const run = await waitRun(runId, 'success');

    expect(run.log).toBeTruthy();
    expect(run.log!.length).toBeLessThanOrEqual(210 * 1024);
    expect(run.log!.length).toBeGreaterThan(190 * 1024);
    expect(run.log).toContain('截断');

    const list = await h.app.inject({ method: 'GET', url: '/api/runs', headers: authHeaders(cookie) });
    expect(list.statusCode).toBe(200);
    const listRuns = (list.json() as { runs: RunDto[] }).runs;
    expect(listRuns[0]).not.toHaveProperty('log');

    const itemRuns = await h.app.inject({
      method: 'GET',
      url: `/api/items/${item.id}/runs`,
      headers: authHeaders(cookie),
    });
    expect(itemRuns.statusCode).toBe(200);
    expect((itemRuns.json() as { runs: RunDto[] }).runs[0]).not.toHaveProperty('log');
  });

  it('运行记录清理：保留天数生效，旧记录被删除、新记录保留', async () => {
    await updateSettings(h, cookie, { runRetentionDays: 1 });
    const item = await createItem(h, cookie, { enabled: false });

    const oldRun = h.ctx.stores.runs.create({
      itemId: item.id,
      trigger: 'schedule',
      startedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
    });
    h.ctx.stores.runs.finish(oldRun.id, {
      status: 'success',
      finishedAt: new Date().toISOString(),
      durationMs: 1,
      summary: '旧记录',
      error: null,
      detailJson: null,
      log: '',
    });
    const recentRun = await runItem(item);

    await h.scheduler.tick();
    expect(h.ctx.stores.runs.get(oldRun.id)).toBeNull();
    expect(h.ctx.stores.runs.get(recentRun.id)).not.toBeNull();
  });

  /* ---------------------------------------------------------------- */
  /* 调度补跑                                                          */
  /* ---------------------------------------------------------------- */

  it('scheduler 补跑：lastRunAt 很旧的同步项在启动后触发一次，运行期间不重复入队', async () => {
    const sched = await createTestHarness({
      adminPassword: TEST_PASSWORD,
      config: { schedulerTickMs: 50 },
    });
    try {
      const schedCookie = await createSession(sched);
      const item = await createItem(sched, schedCookie);
      sched.ctx.stores.items.applyRunResult(item.id, {
        lastRunAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
        status: 'success',
        message: '旧状态',
        success: true,
        alertAt: null,
      });

      const release = sched.engine.hold();
      sched.scheduler.start();
      await waitFor(() => {
        expect(sched.engine.runCalls).toHaveLength(1);
      });
      expect(sched.scheduler.isRunning()).toBe(true);

      // Several 50ms ticks while the run is active must not enqueue duplicates.
      await sleep(250);
      expect(sched.engine.runCalls).toHaveLength(1);
      expect(sched.ctx.stores.runs.list({ itemId: item.id, limit: 10, offset: 0 }).total).toBe(1);

      release();
      await waitFor(() => {
        const runs = sched.ctx.stores.runs.list({ itemId: item.id, limit: 10, offset: 0 }).runs;
        expect(runs[0]?.status).toBe('success');
      });
      await sched.syncService.waitForIdle(5000);
      expect(sched.ctx.stores.runs.list({ itemId: item.id, limit: 10, offset: 0 }).total).toBe(1);
    } finally {
      sched.scheduler.stop();
      await sched.cleanup();
    }
  });

  /* ---------------------------------------------------------------- */
  /* 告警冷却与恢复                                                    */
  /* ---------------------------------------------------------------- */

  it('告警冷却为 0 时连续失败每次都发邮件', async () => {
    await updateSettings(h, cookie, { alertCooldownMinutes: 0 });
    const item = await createItem(h, cookie, { alertEmails: 'ops@example.com' });
    h.engine.setResult(FAILED_RESULT);

    const first = await waitRun(await triggerRun(h, cookie, item.id), 'failed');
    expect(first.alertSent).toBe(true);
    const second = await waitRun(await triggerRun(h, cookie, item.id), 'failed');
    expect(second.alertSent).toBe(true);
    expect(h.mailer.sent).toHaveLength(2);
    expect(h.ctx.stores.items.get(item.id)?.consecutiveFailures).toBe(2);
  });

  it('冲突告警同样受冷却限制', async () => {
    const item = await createItem(h, cookie, { alertEmails: 'ops@example.com' });
    h.engine.setResult(CONFLICT_RESULT);

    const first = await waitRun(await triggerRun(h, cookie, item.id), 'conflict');
    expect(first.alertSent).toBe(true);
    expect(h.mailer.sent).toHaveLength(1);
    expect(h.mailer.sent[0]!.subject).toBe('[Git Sync] 合并冲突：blog-sync');

    const second = await waitRun(await triggerRun(h, cookie, item.id), 'conflict');
    expect(second.alertSent).toBe(false);
    expect(h.mailer.sent).toHaveLength(1);
  });

  it('恢复邮件：连续失败后成功会发恢复邮件；关闭 recoveryEmailEnabled 则不发', async () => {
    const item = await createItem(h, cookie, { alertEmails: 'ops@example.com' });
    h.engine.setResult(FAILED_RESULT);
    await waitRun(await triggerRun(h, cookie, item.id), 'failed');
    await waitRun(await triggerRun(h, cookie, item.id), 'failed');
    expect(h.mailer.sent).toHaveLength(1);
    expect(h.ctx.stores.items.get(item.id)?.consecutiveFailures).toBe(2);

    h.engine.setResult(SUCCESS_RESULT);
    const recovery = await waitRun(await triggerRun(h, cookie, item.id), 'success');
    expect(recovery.alertSent).toBe(true);
    expect(h.mailer.sent).toHaveLength(2);
    expect(h.mailer.sent[1]!.subject).toBe('[Git Sync] 已恢复：blog-sync');
    expect(h.ctx.stores.items.get(item.id)?.consecutiveFailures).toBe(0);

    // Disabled recovery notifications: failure then success sends no mail.
    await updateSettings(h, cookie, { recoveryEmailEnabled: false });
    h.engine.setResult(FAILED_RESULT);
    await waitRun(await triggerRun(h, cookie, item.id), 'failed');
    const sentAfterFailure = h.mailer.sent.length;
    h.engine.setResult(SUCCESS_RESULT);
    const silentRecovery = await waitRun(await triggerRun(h, cookie, item.id), 'success');
    expect(silentRecovery.alertSent).toBe(false);
    expect(h.mailer.sent).toHaveLength(sentAfterFailure);
    expect(h.ctx.stores.items.get(item.id)?.consecutiveFailures).toBe(0);
  });

  it('收件人回退：同步项无邮箱时用全局默认；两者都为空则不发邮件', async () => {
    await updateSettings(h, cookie, { defaultAlertEmails: 'default@example.com' });
    const withFallback = await createItem(h, cookie, { alertEmails: null });
    h.engine.setResult(FAILED_RESULT);
    await waitRun(await triggerRun(h, cookie, withFallback.id), 'failed');
    expect(h.mailer.sent).toHaveLength(1);
    expect(h.mailer.sent[0]!.to).toEqual(['default@example.com']);

    await updateSettings(h, cookie, { defaultAlertEmails: '' });
    const withoutRecipients = await createItem(h, cookie, { alertEmails: null });
    const run = await waitRun(await triggerRun(h, cookie, withoutRecipients.id), 'failed');
    expect(run.alertSent).toBe(false);
    expect(h.mailer.sent).toHaveLength(1);
    expect(run.log).toContain('未配置告警收件人');
  });
});
