import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  authHeaders,
  createSession,
  createTestHarness,
  extractSessionCookie,
  TEST_PASSWORD,
  type TestHarness,
} from './helpers.js';

describe('认证 API', () => {
  let h: TestHarness;

  beforeEach(async () => {
    h = await createTestHarness();
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it('GET /api/health 无需登录', async () => {
    const response = await h.app.inject({ method: 'GET', url: '/api/health' });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { ok: boolean; status: string; version: string; uptimeSeconds: number };
    expect(body.ok).toBe(true);
    expect(body.status).toBe('ok');
    expect(body.version).toBe('0.1.0');
    expect(typeof body.uptimeSeconds).toBe('number');
  });

  it('未初始化时 auth/status 返回 needsSetup=true', async () => {
    const response = await h.app.inject({ method: 'GET', url: '/api/auth/status' });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { needsSetup: boolean; authenticated: boolean; version: string };
    expect(body.needsSetup).toBe(true);
    expect(body.authenticated).toBe(false);
    expect(body.version).toBe('0.1.0');
  });

  it('setup 设置密码并自动登录，重复初始化返回 409', async () => {
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { password: TEST_PASSWORD, confirmPassword: TEST_PASSWORD },
    });
    expect(response.statusCode).toBe(200);
    expect((response.json() as { ok: boolean }).ok).toBe(true);

    const cookie = extractSessionCookie(response.headers['set-cookie']);
    expect(cookie).toContain('gs_session=');

    // Cookie attributes: HttpOnly + SameSite=Strict + Path=/ + Max-Age=TTL.
    const rawCookie = String(
      (response.headers['set-cookie'] as string[] | string | undefined) ?? '',
    );
    expect(rawCookie).toContain('HttpOnly');
    expect(rawCookie).toContain('SameSite=Strict');
    expect(rawCookie).toContain('Path=/');
    expect(rawCookie).toContain(`Max-Age=${h.config.sessionTtlHours * 3600}`);

    const status = await h.app.inject({
      method: 'GET',
      url: '/api/auth/status',
      headers: authHeaders(cookie),
    });
    const statusBody = status.json() as { needsSetup: boolean; authenticated: boolean };
    expect(statusBody.needsSetup).toBe(false);
    expect(statusBody.authenticated).toBe(true);

    const again = await h.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { password: TEST_PASSWORD },
    });
    expect(again.statusCode).toBe(409);
    expect((again.json() as { error: string }).error).toBe('conflict');
  });

  it('setup 密码过短返回中文校验错误', async () => {
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { password: 'short' },
    });
    expect(response.statusCode).toBe(400);
    const body = response.json() as { error: string; message: string; issues: { path: string; message: string }[] };
    expect(body.error).toBe('validation_error');
    expect(body.message).toContain('密码至少 8 位');
    expect(body.issues[0]?.path).toBe('password');
  });

  it('登录失败返回 401，成功返回 Cookie，未登录访问受保护接口返回 401', async () => {
    await createSession(h, TEST_PASSWORD);

    const unauthorized = await h.app.inject({ method: 'GET', url: '/api/items' });
    expect(unauthorized.statusCode).toBe(401);
    const unauthorizedBody = unauthorized.json() as { error: string; message: string };
    expect(unauthorizedBody.error).toBe('unauthorized');
    expect(unauthorizedBody.message).toBe('请先登录');

    const wrong = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { password: 'wrong-password' },
    });
    expect(wrong.statusCode).toBe(401);
    expect((wrong.json() as { error: string }).error).toBe('invalid_credentials');
    expect((wrong.json() as { message: string }).message).toBe('密码错误');

    const login = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { password: TEST_PASSWORD },
    });
    expect(login.statusCode).toBe(200);
    const loginBody = login.json() as { ok: boolean; needsSetup: boolean };
    expect(loginBody.ok).toBe(true);
    expect(loginBody.needsSetup).toBe(false);

    const cookie = extractSessionCookie(login.headers['set-cookie']);
    const items = await h.app.inject({ method: 'GET', url: '/api/items', headers: authHeaders(cookie) });
    expect(items.statusCode).toBe(200);
    expect((items.json() as { items: unknown[] }).items).toEqual([]);
  });

  it('登出后会话失效', async () => {
    const cookie = await createSession(h, TEST_PASSWORD);
    const logout = await h.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: authHeaders(cookie),
    });
    expect(logout.statusCode).toBe(200);
    expect((logout.json() as { ok: boolean }).ok).toBe(true);

    const items = await h.app.inject({ method: 'GET', url: '/api/items', headers: authHeaders(cookie) });
    expect(items.statusCode).toBe(401);
  });

  it('连续登录失败 10 次后触发限流 429', async () => {
    await createSession(h, TEST_PASSWORD);
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const response = await h.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { password: `bad-${attempt}` },
      });
      expect(response.statusCode).toBe(401);
    }
    const blocked = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { password: 'bad-more' },
    });
    expect(blocked.statusCode).toBe(429);
    const body = blocked.json() as { error: string; message: string };
    expect(body.error).toBe('rate_limited');
    expect(body.message).toBe('尝试次数过多，请稍后再试');
  });

  it('成功登录会清空失败计数', async () => {
    await createSession(h, TEST_PASSWORD);
    for (let attempt = 1; attempt <= 9; attempt += 1) {
      await h.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { password: `bad-${attempt}` },
      });
    }
    const ok = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { password: TEST_PASSWORD },
    });
    expect(ok.statusCode).toBe(200);

    const afterReset = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { password: 'still-bad' },
    });
    expect(afterReset.statusCode).toBe(401);
  });

  it('写请求 Origin 与 Host 不一致时返回 403', async () => {
    const csrf = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: 'http://evil.example.com', host: 'localhost' },
      payload: { password: TEST_PASSWORD },
    });
    expect(csrf.statusCode).toBe(403);
    expect((csrf.json() as { error: string }).error).toBe('invalid_origin');
  });

  it('Origin 与 Host 一致时写请求放行', async () => {
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: 'http://localhost:8080', host: 'localhost:8080' },
      payload: { password: TEST_PASSWORD },
    });
    // Not initialized yet -> conflict, but definitely not a CSRF rejection.
    expect(response.statusCode).toBe(409);
  });

  it('修改密码：校验当前密码、清空旧会话并签发新会话', async () => {
    const cookie = await createSession(h, TEST_PASSWORD);

    const wrong = await h.app.inject({
      method: 'POST',
      url: '/api/auth/password',
      headers: authHeaders(cookie),
      payload: { currentPassword: 'not-the-password', newPassword: 'new-password-1' },
    });
    expect(wrong.statusCode).toBe(401);

    const changed = await h.app.inject({
      method: 'POST',
      url: '/api/auth/password',
      headers: authHeaders(cookie),
      payload: { currentPassword: TEST_PASSWORD, newPassword: 'new-password-1' },
    });
    expect(changed.statusCode).toBe(200);
    const newCookie = extractSessionCookie(changed.headers['set-cookie']);
    expect(newCookie.length).toBeGreaterThan(0);

    // Old session has been revoked by deleteAll().
    const oldSession = await h.app.inject({
      method: 'GET',
      url: '/api/items',
      headers: authHeaders(cookie),
    });
    expect(oldSession.statusCode).toBe(401);

    const newSession = await h.app.inject({
      method: 'GET',
      url: '/api/items',
      headers: authHeaders(newCookie),
    });
    expect(newSession.statusCode).toBe(200);

    const oldPasswordLogin = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { password: TEST_PASSWORD },
    });
    expect(oldPasswordLogin.statusCode).toBe(401);

    const newPasswordLogin = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { password: 'new-password-1' },
    });
    expect(newPasswordLogin.statusCode).toBe(200);
  });

  it('环境变量管理员密码种子：已有 hash 时无需初始化', async () => {
    const seeded = await createTestHarness({ adminPassword: 'seed-password' });
    try {
      const status = await seeded.app.inject({ method: 'GET', url: '/api/auth/status' });
      expect((status.json() as { needsSetup: boolean }).needsSetup).toBe(false);

      const login = await seeded.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { password: 'seed-password' },
      });
      expect(login.statusCode).toBe(200);
    } finally {
      await seeded.cleanup();
    }
  });
});
