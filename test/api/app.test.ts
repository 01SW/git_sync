import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  authHeaders,
  createSession,
  createTestHarness,
  TEST_PASSWORD,
  type TestHarness,
} from './helpers.js';

describe('应用装配与静态托管', () => {
  let h: TestHarness;
  let distDir: string;
  let cookie: string;

  beforeEach(async () => {
    distDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'git-sync-web-dist-'));
    await fs.promises.writeFile(
      path.join(distDir, 'index.html'),
      '<!doctype html><html><body>Git Sync SPA</body></html>',
    );
    await fs.promises.writeFile(path.join(distDir, 'app.js'), 'console.log("app");');
    h = await createTestHarness({
      adminPassword: TEST_PASSWORD,
      config: { webDistDir: distDir },
    });
    cookie = await createSession(h);
  });

  afterEach(async () => {
    await h.cleanup();
    fs.rmSync(distDir, { recursive: true, force: true });
  });

  it('首页返回 index.html', async () => {
    const response = await h.app.inject({
      method: 'GET',
      url: '/',
      headers: { accept: 'text/html' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.body).toContain('Git Sync SPA');
  });

  it('静态资源可访问', async () => {
    const response = await h.app.inject({ method: 'GET', url: '/app.js' });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('console.log');
  });

  it('非 API 的 GET 且接受 HTML 时回退到 index.html（SPA fallback）', async () => {
    const response = await h.app.inject({
      method: 'GET',
      url: '/items/12',
      headers: { accept: 'text/html,application/xhtml+xml' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('Git Sync SPA');
  });

  it('未知 API 返回 JSON 404，不会被 SPA fallback 吞掉', async () => {
    const response = await h.app.inject({
      method: 'GET',
      url: '/api/does-not-exist',
      headers: { accept: 'text/html', ...authHeaders(cookie) },
    });
    expect(response.statusCode).toBe(404);
    const body = response.json() as { error: string; message: string };
    expect(body.error).toBe('not_found');
  });

  it('未知非 HTML 请求返回 JSON 404', async () => {
    const response = await h.app.inject({
      method: 'GET',
      url: '/unknown-asset',
      headers: { accept: 'application/json' },
    });
    expect(response.statusCode).toBe(404);
    expect((response.json() as { error: string }).error).toBe('not_found');
  });
});
