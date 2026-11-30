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

const EXPECTED_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'cross-origin-opener-policy': 'same-origin',
};

const EXPECTED_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; " +
  "form-action 'self'; frame-ancestors 'none'; object-src 'none'";

describe('安全响应头', () => {
  let h: TestHarness;
  let distDir: string;
  let cookie: string;

  beforeEach(async () => {
    distDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'git-sync-headers-dist-'));
    await fs.promises.writeFile(
      path.join(distDir, 'index.html'),
      '<!doctype html><html><head><link rel="icon" href="data:image/svg+xml,abc"></head><body>SPA</body></html>',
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

  function expectSecurityHeaders(headers: Record<string, unknown>): void {
    for (const [name, value] of Object.entries(EXPECTED_HEADERS)) {
      expect(headers[name], `缺少响应头 ${name}`).toBe(value);
    }
    expect(headers['content-security-policy']).toBe(EXPECTED_CSP);
  }

  it('匿名 API 响应（200）带全部安全响应头', async () => {
    const response = await h.app.inject({ method: 'GET', url: '/api/health' });
    expect(response.statusCode).toBe(200);
    expectSecurityHeaders(response.headers as Record<string, unknown>);
  });

  it('受保护 API 响应（200/201）带安全响应头', async () => {
    const items = await h.app.inject({
      method: 'GET',
      url: '/api/items',
      headers: authHeaders(cookie),
    });
    expect(items.statusCode).toBe(200);
    expectSecurityHeaders(items.headers as Record<string, unknown>);

    const created = await h.app.inject({
      method: 'POST',
      url: '/api/credentials',
      headers: authHeaders(cookie),
      payload: { name: 'token', type: 'https_token', secret: 'ghp_xxx', username: 'me' },
    });
    expect(created.statusCode).toBe(201);
    expectSecurityHeaders(created.headers as Record<string, unknown>);
  });

  it('错误响应（401/404）也带安全响应头', async () => {
    const unauthorized = await h.app.inject({ method: 'GET', url: '/api/items' });
    expect(unauthorized.statusCode).toBe(401);
    expectSecurityHeaders(unauthorized.headers as Record<string, unknown>);

    const notFound = await h.app.inject({
      method: 'GET',
      url: '/api/nope',
      headers: authHeaders(cookie),
    });
    expect(notFound.statusCode).toBe(404);
    expectSecurityHeaders(notFound.headers as Record<string, unknown>);
  });

  it('静态 HTML 与静态资源带安全响应头', async () => {
    const index = await h.app.inject({ method: 'GET', url: '/', headers: { accept: 'text/html' } });
    expect(index.statusCode).toBe(200);
    expect(index.headers['content-type']).toContain('text/html');
    expectSecurityHeaders(index.headers as Record<string, unknown>);

    const asset = await h.app.inject({ method: 'GET', url: '/app.js' });
    expect(asset.statusCode).toBe(200);
    expectSecurityHeaders(asset.headers as Record<string, unknown>);
  });

  it('CSP 兼容 data: favicon 与外部 Vite 构建产物', async () => {
    const index = await h.app.inject({ method: 'GET', url: '/', headers: { accept: 'text/html' } });
    const csp = String(index.headers['content-security-policy']);
    // 内联 SVG favicon 需要 img-src data:。
    expect(csp).toContain("img-src 'self' data:");
    // Vite 构建产物是同源外链脚本/样式。
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    expect(csp).toContain("connect-src 'self'");
    // 禁止被 iframe 嵌套、禁止 object/embed。
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'none'");
  });

  it('SPA fallback 页面同样带安全响应头', async () => {
    const response = await h.app.inject({
      method: 'GET',
      url: '/items/42',
      headers: { accept: 'text/html' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('SPA');
    expectSecurityHeaders(response.headers as Record<string, unknown>);
  });
});
