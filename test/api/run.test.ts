import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ItemDto, RunDto } from '../../src/shared/types.js';
import {
  authHeaders,
  createSession,
  createTestHarness,
  TEST_PASSWORD,
  waitFor,
  type TestHarness,
} from './helpers.js';

function itemPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'blog-sync',
    sourceUrl: 'git@github.com:me/blog.git',
    targetUrl: 'git@gitlab.example.com:mirror/blog.git',
    branches: '*',
    syncTags: true,
    intervalSeconds: 300,
    enabled: true,
    sourceCredentialId: null,
    targetCredentialId: null,
    alertEmails: 'ops@example.com',
    ...overrides,
  };
}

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

describe('同步执行与告警', () => {
  let h: TestHarness;
  let cookie: string;

  beforeEach(async () => {
    h = await createTestHarness({ adminPassword: TEST_PASSWORD });
    cookie = await createSession(h);
  });

  afterEach(async () => {
    await h.cleanup();
  });

  async function createItem(overrides: Record<string, unknown> = {}): Promise<ItemDto> {
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/items',
      headers: authHeaders(cookie),
      payload: itemPayload(overrides),
    });
    expect(response.statusCode).toBe(201);
    return (response.json() as { item: ItemDto }).item;
  }

  async function triggerRun(itemId: number): Promise<number> {
    const response = await h.app.inject({
      method: 'POST',
      url: `/api/items/${itemId}/run`,
      headers: authHeaders(cookie),
    });
    expect(response.statusCode).toBe(202);
    const body = response.json() as { queued: boolean; runId: number; message: string };
    expect(body.queued).toBe(true);
    expect(body.runId).toBeGreaterThan(0);
    return body.runId;
  }

  async function waitForRun(runId: number, status: RunDto['status']): Promise<RunDto> {
    await waitFor(() => {
      const run = h.ctx.stores.runs.get(runId);
      expect(run?.status).toBe(status);
    });
    await h.syncService.waitForIdle(5000);
    const response = await h.app.inject({
      method: 'GET',
      url: `/api/runs/${runId}`,
      headers: authHeaders(cookie),
    });
    expect(response.statusCode).toBe(200);
    return (response.json() as { run: RunDto }).run;
  }

  it('手动触发成功：返回 202 并写入运行记录与同步项状态', async () => {
    const item = await createItem();
    const runId = await triggerRun(item.id);

    const run = await waitForRun(runId, 'success');
    expect(run.itemId).toBe(item.id);
    expect(run.itemName).toBe('blog-sync');
    expect(run.trigger).toBe('manual');
    expect(run.finishedAt).toBeTruthy();
    expect(run.durationMs).toBeGreaterThanOrEqual(0);
    expect(run.summary).toBe('已同步 1 个分支（main）');
    expect(run.error).toBeNull();
    expect(run.alertSent).toBe(false);
    expect(run.detail?.mode).toBe('sync');
    expect(run.detail?.branches).toHaveLength(1);
    expect(run.detail?.branches[0]?.branch).toBe('main');
    expect(run.log).toContain('[start]');
    expect(run.log).toContain('git fetch origin');

    const updated = h.ctx.stores.items.get(item.id);
    expect(updated?.lastStatus).toBe('success');
    expect(updated?.lastRunAt).toBeTruthy();
    expect(updated?.lastSuccessAt).toBeTruthy();
    expect(updated?.consecutiveFailures).toBe(0);
    expect(updated?.lastMessage).toBe('已同步 1 个分支（main）');

    const detail = await h.app.inject({
      method: 'GET',
      url: `/api/runs/${runId}`,
      headers: authHeaders(cookie),
    });
    expect(detail.statusCode).toBe(200);
    const detailBody = detail.json() as { run: RunDto };
    expect(detailBody.run.log).toContain('[start]');
    expect(detailBody.run.log).toContain('git fetch origin');
  });

  it('失败告警、冷却期内不重复、恢复后发送恢复邮件', async () => {
    const item = await createItem();
    h.engine.setResult(FAILED_RESULT);

    const firstRunId = await triggerRun(item.id);
    const firstRun = await waitForRun(firstRunId, 'failed');
    expect(firstRun.alertSent).toBe(true);
    expect(h.mailer.sent).toHaveLength(1);
    const firstMail = h.mailer.sent[0]!;
    expect(firstMail.to).toEqual(['ops@example.com']);
    expect(firstMail.subject).toBe('[Git Sync] 同步失败：blog-sync');
    expect(firstMail.text).toContain('同步项：blog-sync');
    expect(firstMail.text).toContain('源地址：git@github.com:me/blog.git');
    expect(firstMail.text).toContain('目标地址：git@gitlab.example.com:mirror/blog.git');
    expect(firstMail.text).toContain('触发方式：手动触发');
    expect(firstMail.text).toContain('错误信息：Permission denied (publickey).');
    expect(firstMail.text).toContain('最近日志');

    let updated = h.ctx.stores.items.get(item.id);
    expect(updated?.lastStatus).toBe('failed');
    expect(updated?.consecutiveFailures).toBe(1);
    expect(updated?.lastAlertAt).toBeTruthy();

    // Second failure within the cooldown window: no new e-mail.
    const secondRunId = await triggerRun(item.id);
    const secondRun = await waitForRun(secondRunId, 'failed');
    expect(secondRun.alertSent).toBe(false);
    expect(h.mailer.sent).toHaveLength(1);
    updated = h.ctx.stores.items.get(item.id);
    expect(updated?.consecutiveFailures).toBe(2);

    // Recovery: success after failures triggers the recovery e-mail.
    h.engine.setResult({
      status: 'success',
      summary: '已同步 2 个分支（main、dev）',
      mode: 'sync',
      sourceChanged: true,
      branches: [{ branch: 'main', action: 'up_to_date' }],
      tags: { pushed: 0, total: 0 },
      log: 'up to date',
    });
    const recoveryRunId = await triggerRun(item.id);
    const recoveryRun = await waitForRun(recoveryRunId, 'success');
    expect(recoveryRun.alertSent).toBe(true);
    expect(h.mailer.sent).toHaveLength(2);
    const recoveryMail = h.mailer.sent[1]!;
    expect(recoveryMail.subject).toBe('[Git Sync] 已恢复：blog-sync');
    expect(recoveryMail.text).toContain('已恢复');
    expect(recoveryMail.text).toContain('此前连续失败 2 次');

    updated = h.ctx.stores.items.get(item.id);
    expect(updated?.lastStatus).toBe('success');
    expect(updated?.consecutiveFailures).toBe(0);
  });

  it('合并冲突写入 detail.conflicts 并发送冲突告警', async () => {
    const item = await createItem();
    h.engine.setResult({
      status: 'conflict',
      summary: '1 个分支发生合并冲突',
      error: 'merge conflict',
      mode: 'sync',
      sourceChanged: true,
      branches: [
        { branch: 'main', action: 'conflict', conflicts: ['src/a.ts', 'src/b.ts'] },
        { branch: 'dev', action: 'fast_forward', sourceSha: 'abc1234' },
      ],
      tags: { pushed: 0, total: 0 },
      log: 'CONFLICT (content): Merge conflict in src/a.ts',
    });

    const runId = await triggerRun(item.id);
    const run = await waitForRun(runId, 'conflict');
    expect(run.detail?.conflicts).toEqual([
      { branch: 'main', files: ['src/a.ts', 'src/b.ts'] },
    ]);
    expect(run.summary).toBe('1 个分支发生合并冲突');
    expect(h.mailer.sent).toHaveLength(1);
    expect(h.mailer.sent[0]!.subject).toBe('[Git Sync] 合并冲突：blog-sync');
    expect(h.mailer.sent[0]!.text).toContain('冲突分支：');
    expect(h.mailer.sent[0]!.text).toContain('main');

    const updated = h.ctx.stores.items.get(item.id);
    expect(updated?.lastStatus).toBe('conflict');
    expect(updated?.consecutiveFailures).toBe(1);
  });

  it('备份模式失败使用「运行失败」主题并记录目标为本地备份', async () => {
    const item = await createItem({ targetUrl: null });
    h.engine.setResult({ ...FAILED_RESULT, mode: 'backup' });

    const runId = await triggerRun(item.id);
    await waitForRun(runId, 'failed');
    const context = h.engine.runCalls[0]!;
    expect(context.mode).toBe('backup');
    expect(context.targetUrl).toBeNull();
    expect(h.mailer.sent[0]!.subject).toBe('[Git Sync] 运行失败：blog-sync');
    expect(h.mailer.sent[0]!.text).toContain('目标地址：本地备份');
  });

  it('告警邮件发送失败不影响运行状态', async () => {
    const item = await createItem();
    h.engine.setResult(FAILED_RESULT);
    h.mailer.setResult({ ok: false, error: 'SMTP 认证失败' });

    const runId = await triggerRun(item.id);
    const run = await waitForRun(runId, 'failed');
    expect(run.alertSent).toBe(false);
    expect(run.log).toContain('告警邮件发送失败');
    const updated = h.ctx.stores.items.get(item.id);
    expect(updated?.lastStatus).toBe('failed');
    expect(updated?.lastAlertAt).toBeNull();
  });

  it('同步项未配置告警邮箱时使用默认告警邮箱', async () => {
    await h.app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: authHeaders(cookie),
      payload: { defaultAlertEmails: 'default@example.com' },
    });
    const item = await createItem({ alertEmails: null });
    h.engine.setResult(FAILED_RESULT);

    const runId = await triggerRun(item.id);
    await waitForRun(runId, 'failed');
    expect(h.mailer.sent).toHaveLength(1);
    expect(h.mailer.sent[0]!.to).toEqual(['default@example.com']);
  });

  it('运行中重复触发返回 409 already_running', async () => {
    const item = await createItem();
    const release = h.engine.hold();

    const firstResponse = await h.app.inject({
      method: 'POST',
      url: `/api/items/${item.id}/run`,
      headers: authHeaders(cookie),
    });
    expect(firstResponse.statusCode).toBe(202);
    const firstRunId = (firstResponse.json() as { runId: number }).runId;

    // Wait until the engine is actually running, then trigger again.
    await waitFor(() => {
      expect(h.engine.runCalls.length).toBeGreaterThan(0);
    });
    const secondResponse = await h.app.inject({
      method: 'POST',
      url: `/api/items/${item.id}/run`,
      headers: authHeaders(cookie),
    });
    expect(secondResponse.statusCode).toBe(409);
    expect((secondResponse.json() as { error: string }).error).toBe('already_running');

    release();
    await waitForRun(firstRunId, 'success');
  });

  it('test-connection 调用引擎并清理临时目录', async () => {
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/items/test-connection',
      headers: authHeaders(cookie),
      payload: {
        sourceUrl: 'git@github.com:me/blog.git',
        sourceCredentialId: null,
        targetUrl: 'git@gitlab.example.com:mirror/blog.git',
        targetCredentialId: null,
      },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      source: { ok: boolean; message: string; branches?: string[] };
      target?: { ok: boolean; message: string };
    };
    expect(body.source.ok).toBe(true);
    expect(body.source.branches).toEqual(['main', 'dev']);
    expect(body.target?.ok).toBe(true);

    expect(h.engine.testCalls).toHaveLength(1);
    const workDir = h.engine.testCalls[0]!.workDir;
    expect(workDir).toContain('test-');
    // The scratch directory is removed before the response is sent.
    const fs = await import('node:fs');
    expect(fs.existsSync(workDir)).toBe(false);
  });

  it('test-connection 解析凭据为引擎认证材料', async () => {
    const credential = await h.app.inject({
      method: 'POST',
      url: '/api/credentials',
      headers: authHeaders(cookie),
      payload: {
        name: 'github-key',
        type: 'ssh_key',
        secret: '-----BEGIN OPENSSH PRIVATE KEY-----\nsecret\n-----END OPENSSH PRIVATE KEY-----',
        passphrase: 'pp',
      },
    });
    expect(credential.statusCode).toBe(201);
    const credentialId = (credential.json() as { credential: { id: number } }).credential.id;

    const response = await h.app.inject({
      method: 'POST',
      url: '/api/items/test-connection',
      headers: authHeaders(cookie),
      payload: { sourceUrl: 'git@github.com:me/blog.git', sourceCredentialId: credentialId },
    });
    expect(response.statusCode).toBe(200);
    const context = h.engine.testCalls[0]!;
    expect(context.sourceAuth?.type).toBe('ssh_key');
    if (context.sourceAuth?.type === 'ssh_key') {
      expect(context.sourceAuth.privateKey).toContain('BEGIN OPENSSH PRIVATE KEY');
      expect(context.sourceAuth.passphrase).toBe('pp');
    }
  });

  it('运行记录写入后 syncService 统计归零', async () => {
    const item = await createItem();
    const runId = await triggerRun(item.id);
    await waitForRun(runId, 'success');
    const stats = h.syncService.getStats();
    expect(stats.queueSize).toBe(0);
    expect(stats.runningCount).toBe(0);
    expect(h.syncService.isActive(item.id)).toBe(false);
  });
});
