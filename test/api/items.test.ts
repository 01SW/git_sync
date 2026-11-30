import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ItemDto } from '../../src/shared/types.js';
import {
  authHeaders,
  createSession,
  createTestHarness,
  TEST_PASSWORD,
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

describe('同步项 API', () => {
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

  it('创建同步项返回完整 ItemDto', async () => {
    const item = await createItem();
    expect(item.id).toBeGreaterThan(0);
    expect(item.name).toBe('blog-sync');
    expect(item.sourceUrl).toBe('git@github.com:me/blog.git');
    expect(item.targetUrl).toBe('git@gitlab.example.com:mirror/blog.git');
    expect(item.branches).toBe('*');
    expect(item.syncTags).toBe(true);
    expect(item.intervalSeconds).toBe(300);
    expect(item.enabled).toBe(true);
    expect(item.lastStatus).toBe('never');
    expect(item.consecutiveFailures).toBe(0);
    expect(item.lastRunAt).toBeNull();
    expect(item.nextRunAt).not.toBeNull();
    expect(item.sourceCredentialName).toBeNull();
    expect(item.targetCredentialName).toBeNull();
    expect(item.createdAt).toBeTruthy();
  });

  it('targetUrl 为空字符串时保存为 null（本地备份模式）', async () => {
    const item = await createItem({ targetUrl: '' });
    expect(item.targetUrl).toBeNull();
  });

  it('校验失败返回中文 validation_error', async () => {
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/items',
      headers: authHeaders(cookie),
      payload: itemPayload({ intervalSeconds: 5 }),
    });
    expect(response.statusCode).toBe(400);
    const body = response.json() as {
      error: string;
      message: string;
      issues: { path: string; message: string }[];
    };
    expect(body.error).toBe('validation_error');
    expect(body.message).toBe('间隔不能小于 10 秒');
    expect(body.issues.some((issue) => issue.path === 'intervalSeconds')).toBe(true);
  });

  it('邮箱格式错误返回中文校验信息', async () => {
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/items',
      headers: authHeaders(cookie),
      payload: itemPayload({ alertEmails: 'not-an-email' }),
    });
    expect(response.statusCode).toBe(400);
    expect((response.json() as { message: string }).message).toContain('邮箱地址格式不正确');
  });

  it('列表按 id 升序并带凭据名称', async () => {
    const credential = await h.app.inject({
      method: 'POST',
      url: '/api/credentials',
      headers: authHeaders(cookie),
      payload: { name: 'github-key', type: 'ssh_key', secret: '-----BEGIN KEY-----\nabc\n' },
    });
    expect(credential.statusCode).toBe(201);
    const credentialId = (credential.json() as { credential: { id: number } }).credential.id;

    const first = await createItem({ name: 'a-sync' });
    const second = await createItem({ name: 'b-sync', sourceCredentialId: credentialId });

    const response = await h.app.inject({
      method: 'GET',
      url: '/api/items',
      headers: authHeaders(cookie),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { items: ItemDto[] };
    expect(body.items.map((item) => item.id)).toEqual([first.id, second.id]);
    const secondDto = body.items.find((item) => item.id === second.id);
    expect(secondDto?.sourceCredentialName).toBe('github-key');
  });

  it('获取、更新与 404', async () => {
    const item = await createItem();

    const get = await h.app.inject({
      method: 'GET',
      url: `/api/items/${item.id}`,
      headers: authHeaders(cookie),
    });
    expect(get.statusCode).toBe(200);
    expect((get.json() as { item: ItemDto }).item.name).toBe('blog-sync');

    const update = await h.app.inject({
      method: 'PUT',
      url: `/api/items/${item.id}`,
      headers: authHeaders(cookie),
      payload: itemPayload({ name: 'renamed-sync', intervalSeconds: 900, targetUrl: null }),
    });
    expect(update.statusCode).toBe(200);
    const updated = (update.json() as { item: ItemDto }).item;
    expect(updated.name).toBe('renamed-sync');
    expect(updated.intervalSeconds).toBe(900);
    expect(updated.targetUrl).toBeNull();

    const missing = await h.app.inject({
      method: 'GET',
      url: '/api/items/9999',
      headers: authHeaders(cookie),
    });
    expect(missing.statusCode).toBe(404);
    expect((missing.json() as { error: string }).error).toBe('not_found');

    const badUpdate = await h.app.inject({
      method: 'PUT',
      url: '/api/items/9999',
      headers: authHeaders(cookie),
      payload: itemPayload(),
    });
    expect(badUpdate.statusCode).toBe(404);
  });

  it('切换启用状态后 nextRunAt 为 null', async () => {
    const item = await createItem();
    const response = await h.app.inject({
      method: 'POST',
      url: `/api/items/${item.id}/toggle`,
      headers: authHeaders(cookie),
    });
    expect(response.statusCode).toBe(200);
    const toggled = (response.json() as { item: ItemDto }).item;
    expect(toggled.enabled).toBe(false);
    expect(toggled.nextRunAt).toBeNull();

    const back = await h.app.inject({
      method: 'POST',
      url: `/api/items/${item.id}/toggle`,
      headers: authHeaders(cookie),
    });
    const enabled = (back.json() as { item: ItemDto }).item;
    expect(enabled.enabled).toBe(true);
    expect(enabled.nextRunAt).not.toBeNull();
  });

  it('删除同步项同时删除本地仓库目录', async () => {
    const item = await createItem();
    const repoDir = path.join(h.config.reposDir, String(item.id));
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'HEAD'), 'ref: refs/heads/main\n');

    const response = await h.app.inject({
      method: 'DELETE',
      url: `/api/items/${item.id}`,
      headers: authHeaders(cookie),
    });
    expect(response.statusCode).toBe(200);
    expect((response.json() as { ok: boolean }).ok).toBe(true);
    expect(fs.existsSync(repoDir)).toBe(false);

    const get = await h.app.inject({
      method: 'GET',
      url: `/api/items/${item.id}`,
      headers: authHeaders(cookie),
    });
    expect(get.statusCode).toBe(404);

    const deleteAgain = await h.app.inject({
      method: 'DELETE',
      url: `/api/items/${item.id}`,
      headers: authHeaders(cookie),
    });
    expect(deleteAgain.statusCode).toBe(404);
  });

  it('未登录访问同步项接口返回 401', async () => {
    const response = await h.app.inject({ method: 'GET', url: '/api/items' });
    expect(response.statusCode).toBe(401);
  });
});
