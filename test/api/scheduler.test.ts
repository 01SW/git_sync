import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ItemRecord } from '../../src/server/db/types.js';
import { createTestHarness, TEST_PASSWORD, waitFor, type TestHarness } from './helpers.js';

describe('调度器', () => {
  let h: TestHarness;

  beforeEach(async () => {
    h = await createTestHarness({ adminPassword: TEST_PASSWORD });
  });

  afterEach(async () => {
    h.scheduler.stop();
    await h.cleanup();
  });

  function createItem(overrides: Partial<Parameters<TestHarness['ctx']['stores']['items']['create']>[0]> = {}): ItemRecord {
    return h.ctx.stores.items.create({
      name: 'due-sync',
      sourceUrl: 'git@github.com:me/blog.git',
      targetUrl: null,
      branches: '*',
      syncTags: true,
      intervalSeconds: 10,
      enabled: true,
      sourceCredentialId: null,
      targetCredentialId: null,
      alertEmails: null,
      ...overrides,
    });
  }

  it('start/stop 切换 isRunning 状态', async () => {
    expect(h.scheduler.isRunning()).toBe(false);
    h.scheduler.start();
    expect(h.scheduler.isRunning()).toBe(true);
    h.scheduler.stop();
    expect(h.scheduler.isRunning()).toBe(false);
  });

  it('tick 将到期任务加入队列，未到期任务跳过', async () => {
    const item = createItem({ intervalSeconds: 10 });
    await h.ctx.scheduler.tick();

    await waitFor(() => {
      const latest = h.ctx.stores.runs.latestForItem(item.id);
      expect(latest?.status).toBe('success');
    });
    const afterFirst = h.ctx.stores.runs.list({ itemId: item.id, limit: 10, offset: 0 });
    expect(afterFirst.total).toBe(1);

    // Same tick right after the run: lastRunAt is fresh, so nothing is due.
    await h.ctx.scheduler.tick();
    const afterSecond = h.ctx.stores.runs.list({ itemId: item.id, limit: 10, offset: 0 });
    expect(afterSecond.total).toBe(1);
  });

  it('停用的同步项不会被调度', async () => {
    const item = createItem({ enabled: false });
    await h.ctx.scheduler.tick();
    expect(h.ctx.stores.runs.list({ itemId: item.id, limit: 10, offset: 0 }).total).toBe(0);
    expect(h.syncService.isActive(item.id)).toBe(false);
  });

  it('tick 清理超过保留期的运行记录', async () => {
    const item = createItem({ enabled: false });
    const run = h.ctx.stores.runs.create({
      itemId: item.id,
      trigger: 'schedule',
      startedAt: new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString(),
    });
    h.ctx.stores.runs.finish(run.id, {
      status: 'success',
      finishedAt: new Date().toISOString(),
      durationMs: 10,
      summary: '旧记录',
      error: null,
      detailJson: null,
      log: '',
    });

    await h.ctx.scheduler.tick();
    expect(h.ctx.stores.runs.get(run.id)).toBeNull();
  });
});
