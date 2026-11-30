import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunDto } from '../../src/shared/types.js';
import {
  authHeaders,
  createItem,
  createSession,
  createTestHarness,
  TEST_PASSWORD,
  triggerRun,
  updateSettings,
  type TestHarness,
} from './helpers.js';

const FAILED_RESULT = {
  status: 'failed' as const,
  summary: '拉取源仓库失败',
  error: 'fatal: Authentication failed',
  mode: 'sync' as const,
  sourceChanged: false,
  branches: [],
  tags: { pushed: 0, total: 0 },
  log: '$ git fetch --prune source\nfatal: Authentication failed\n',
};

async function poll<T>(fn: () => Promise<T | null> | T | null, timeoutMs = 10_000, label = '条件'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== null && value !== undefined && value !== false) return value as T;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`等待超时：${label}`);
}

async function waitForRun(h: TestHarness, cookie: string, runId: number): Promise<RunDto> {
  return poll(
    async () => {
      const response = await h.app.inject({
        method: 'GET',
        url: `/api/runs/${runId}`,
        headers: authHeaders(cookie),
      });
      if (response.statusCode !== 200) return null;
      const run = (response.json() as { run: RunDto }).run;
      return run.status === 'running' ? null : run;
    },
    10_000,
    `运行 #${runId} 完成`,
  );
}

describe('同步执行服务加固', () => {
  let h: TestHarness;
  let cookie: string;

  beforeEach(async () => {
    h = await createTestHarness({ adminPassword: TEST_PASSWORD });
    cookie = await createSession(h);
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it('日志与告警邮件会脱敏 URL 中的用户名/令牌，但 API 仍返回原始地址', async () => {
    h.engine.setResult(FAILED_RESULT);
    const rawUrl = 'https://user:supersecret-token@example.com/repo.git';
    const item = await createItem(h, cookie, {
      sourceUrl: rawUrl,
      targetUrl: null,
      alertEmails: 'ops@example.com',
    });

    const runId = await triggerRun(h, cookie, item.id);
    const run = await waitForRun(h, cookie, runId);
    expect(run.status).toBe('failed');

    const detail = await h.app.inject({
      method: 'GET',
      url: `/api/runs/${runId}`,
      headers: authHeaders(cookie),
    });
    const log = (detail.json() as { run: RunDto }).run.log ?? '';
    expect(log).toContain('[start] 源地址：https://***@example.com/repo.git');
    expect(log).not.toContain('supersecret-token');

    expect(h.mailer.sent).toHaveLength(1);
    const mail = h.mailer.sent[0]!;
    expect(mail.text).not.toContain('supersecret-token');
    expect(mail.text).toContain('https://***@example.com/repo.git');
    expect(mail.subject).toContain('同步失败');

    // The admin UI still sees the exact address the user configured.
    const itemResponse = await h.app.inject({
      method: 'GET',
      url: `/api/items/${item.id}`,
      headers: authHeaders(cookie),
    });
    expect((itemResponse.json() as { item: { sourceUrl: string } }).item.sourceUrl).toBe(rawUrl);
  });

  it('运行期间同步项被删除时不发送告警邮件，也不产生未处理异常', async () => {
    h.engine.setResult(FAILED_RESULT);
    const item = await createItem(h, cookie, { alertEmails: 'ops@example.com' });
    const release = h.engine.hold();

    const runId = await triggerRun(h, cookie, item.id);
    await poll(() => (h.engine.runCalls.length >= 1 ? true : null), 5_000, '引擎开始执行');

    const deleted = await h.app.inject({
      method: 'DELETE',
      url: `/api/items/${item.id}`,
      headers: authHeaders(cookie),
    });
    expect(deleted.statusCode).toBe(200);

    release();
    await poll(
      () =>
        h.syncService.getStats().runningCount === 0 && h.syncService.getStats().queueSize === 0
          ? true
          : null,
      10_000,
      '同步服务空闲',
    );
    // Give the (now item-less) run a moment to finish any alert attempt.
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(h.mailer.sent).toHaveLength(0);
    const runs = await h.app.inject({
      method: 'GET',
      url: `/api/runs?limit=10`,
      headers: authHeaders(cookie),
    });
    expect((runs.json() as { total: number }).total).toBe(0);
    expect(runId).toBeGreaterThan(0);
  });

  it('成功恢复时发恢复邮件；告警冷却期内不重复发信', async () => {
    // Failure #1 -> alert, failure #2 within cooldown -> suppressed, then success -> recovery.
    h.engine.setResult(FAILED_RESULT);
    const item = await createItem(h, cookie, { alertEmails: 'ops@example.com' });

    const firstRun = await triggerRun(h, cookie, item.id);
    await waitForRun(h, cookie, firstRun);
    expect(h.mailer.sent).toHaveLength(1);
    expect(h.mailer.sent[0]!.subject).toContain('同步失败');

    const secondRun = await triggerRun(h, cookie, item.id);
    await waitForRun(h, cookie, secondRun);
    expect(h.mailer.sent).toHaveLength(1); // still cooling down

    h.engine.setResult({
      status: 'success',
      summary: '无变更',
      mode: 'sync',
      sourceChanged: false,
      branches: [{ branch: 'main', action: 'up_to_date' }],
      tags: { pushed: 0, total: 0 },
      log: 'up to date',
    });
    const thirdRun = await triggerRun(h, cookie, item.id);
    const third = await waitForRun(h, cookie, thirdRun);
    expect(third.status).toBe('success');
    expect(h.mailer.sent).toHaveLength(2);
    expect(h.mailer.sent[1]!.subject).toContain('已恢复');

    const itemResponse = await h.app.inject({
      method: 'GET',
      url: `/api/items/${item.id}`,
      headers: authHeaders(cookie),
    });
    const itemDto = (itemResponse.json() as { item: { consecutiveFailures: number; lastStatus: string } })
      .item;
    expect(itemDto.consecutiveFailures).toBe(0);
    expect(itemDto.lastStatus).toBe('success');
  });

  it('提高 maxConcurrentRuns 后排队任务立即开始执行', async () => {
    await updateSettings(h, cookie, { maxConcurrentRuns: 1 });
    const release = h.engine.hold();
    h.engine.setResult(FAILED_RESULT);

    const first = await createItem(h, cookie, { name: 'queue-a' });
    const second = await createItem(h, cookie, { name: 'queue-b' });
    const third = await createItem(h, cookie, { name: 'queue-c' });
    const runIds = [
      await triggerRun(h, cookie, first.id),
      await triggerRun(h, cookie, second.id),
      await triggerRun(h, cookie, third.id),
    ];

    await poll(() => (h.engine.runCalls.length >= 1 ? true : null), 5_000, '第一个任务开始');
    expect(h.engine.getRunStats().activeRuns).toBe(1);
    expect(h.syncService.getStats().queueSize).toBe(2);

    // Raising the limit must start the queued runs without waiting for another event.
    await updateSettings(h, cookie, { maxConcurrentRuns: 3 });
    await poll(() => (h.engine.runCalls.length >= 3 ? true : null), 5_000, '排队任务被唤醒');
    expect(h.engine.getRunStats().activeRuns).toBe(3);

    release();
    await poll(
      () =>
        h.syncService.getStats().runningCount === 0 && h.syncService.getStats().queueSize === 0
          ? true
          : null,
      10_000,
      '队列排空',
    );
    for (const runId of runIds) {
      const run = await waitForRun(h, cookie, runId);
      expect(run.status).toBe('failed');
      // startedAt must be the real execution start (>= enqueue), not left stale.
      expect(new Date(run.startedAt).getTime()).toBeLessThanOrEqual(
        new Date(run.finishedAt as string).getTime(),
      );
    }
  });

  it('目标地址包含空白字符时被拒绝（共享 schema 校验）', async () => {
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/items',
      headers: authHeaders(cookie),
      payload: {
        name: 'bad-target',
        sourceUrl: '/srv/source.git',
        targetUrl: 'git@host:bad path.git',
        branches: '*',
        syncTags: true,
        intervalSeconds: 300,
        enabled: true,
      },
    });
    expect(response.statusCode).toBe(400);
    expect((response.json() as { message: string }).message).toContain('空白字符');
  });
});
