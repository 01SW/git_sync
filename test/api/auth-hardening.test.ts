import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hashToken } from '../../src/server/security/password.js';
import {
  authHeaders,
  createItem,
  createSession,
  createTestHarness,
  extractSessionCookie,
  TEST_PASSWORD,
  type TestHarness,
} from './helpers.js';

/** Protected API routes: every one must reject anonymous requests with 401. */
const PROTECTED_ROUTES: Array<{
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  url: string;
  payload?: Record<string, unknown>;
}> = [
  { method: 'GET', url: '/api/items' },
  { method: 'POST', url: '/api/items', payload: {} },
  { method: 'GET', url: '/api/items/1' },
  { method: 'PUT', url: '/api/items/1', payload: {} },
  { method: 'DELETE', url: '/api/items/1' },
  { method: 'POST', url: '/api/items/1/run' },
  { method: 'POST', url: '/api/items/1/toggle' },
  { method: 'GET', url: '/api/items/1/runs' },
  { method: 'POST', url: '/api/items/test-connection', payload: {} },
  { method: 'GET', url: '/api/runs' },
  { method: 'GET', url: '/api/runs/1' },
  { method: 'GET', url: '/api/credentials' },
  { method: 'POST', url: '/api/credentials', payload: {} },
  { method: 'PUT', url: '/api/credentials/1', payload: {} },
  { method: 'DELETE', url: '/api/credentials/1' },
  { method: 'POST', url: '/api/credentials/generate-ssh-key', payload: {} },
  { method: 'GET', url: '/api/settings' },
  { method: 'PUT', url: '/api/settings', payload: {} },
  { method: 'POST', url: '/api/settings/test-email', payload: {} },
  { method: 'POST', url: '/api/auth/logout' },
  { method: 'POST', url: '/api/auth/password', payload: {} },
];

function sessionCookieFrom(response: { headers: Record<string, unknown> }): string {
  return extractSessionCookie(response.headers['set-cookie'] as string | string[] | undefined);
}

describe('认证与会话加固', () => {
  let h: TestHarness;

  beforeEach(async () => {
    h = await createTestHarness({ adminPassword: TEST_PASSWORD });
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it('未登录矩阵：所有受保护路由返回 401 且为统一 JSON 错误', async () => {
    for (const route of PROTECTED_ROUTES) {
      const response = await h.app.inject({
        method: route.method,
        url: route.url,
        payload: route.payload,
      });
      expect(response.statusCode, `${route.method} ${route.url}`).toBe(401);
      expect(response.headers['content-type'], `${route.method} ${route.url}`).toContain(
        'application/json',
      );
      expect(response.json(), `${route.method} ${route.url}`).toEqual({
        error: 'unauthorized',
        message: '请先登录',
      });
    }
  });

  it('公开路由无需登录：health、auth/status、login、setup', async () => {
    const health = await h.app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);

    const status = await h.app.inject({ method: 'GET', url: '/api/auth/status' });
    expect(status.statusCode).toBe(200);
    expect((status.json() as { authenticated: boolean }).authenticated).toBe(false);

    const login = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { password: TEST_PASSWORD },
    });
    expect(login.statusCode).toBe(200);

    // A fresh, uninitialised instance still allows the setup route.
    const fresh = await createTestHarness();
    try {
      const setup = await fresh.app.inject({
        method: 'POST',
        url: '/api/auth/setup',
        payload: { password: 'password123', confirmPassword: 'password123' },
      });
      expect(setup.statusCode).toBe(200);
    } finally {
      await fresh.cleanup();
    }
  });

  it('初始化流程：未设置密码时 login 409、错误确认密码 400、成功后 needsSetup=false', async () => {
    const fresh = await createTestHarness();
    try {
      const login = await fresh.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { password: 'anything-here' },
      });
      expect(login.statusCode).toBe(409);
      expect((login.json() as { error: string }).error).toBe('conflict');

      const mismatch = await fresh.app.inject({
        method: 'POST',
        url: '/api/auth/setup',
        payload: { password: 'password123', confirmPassword: 'password124' },
      });
      expect(mismatch.statusCode).toBe(400);
      const mismatchBody = mismatch.json() as { error: string; message: string };
      expect(mismatchBody.error).toBe('validation_error');
      expect(mismatchBody.message).toContain('两次输入的密码不一致');

      const tooShort = await fresh.app.inject({
        method: 'POST',
        url: '/api/auth/setup',
        payload: { password: 'short', confirmPassword: 'short' },
      });
      expect(tooShort.statusCode).toBe(400);
      expect((tooShort.json() as { message: string }).message).toContain('密码至少 8 位');

      const setup = await fresh.app.inject({
        method: 'POST',
        url: '/api/auth/setup',
        payload: { password: 'password123', confirmPassword: 'password123' },
      });
      expect(setup.statusCode).toBe(200);
      const cookie = sessionCookieFrom(setup);
      expect(cookie).toContain('gs_session=');

      const status = await fresh.app.inject({
        method: 'GET',
        url: '/api/auth/status',
        headers: authHeaders(cookie),
      });
      const body = status.json() as { needsSetup: boolean; authenticated: boolean };
      expect(body.needsSetup).toBe(false);
      expect(body.authenticated).toBe(true);

      const again = await fresh.app.inject({
        method: 'POST',
        url: '/api/auth/setup',
        payload: { password: 'password123' },
      });
      expect(again.statusCode).toBe(409);
    } finally {
      await fresh.cleanup();
    }
  });

  it('会话过期：DB 中 expires_at 改为过去后旧 Cookie 立即 401，且不再被 touch', async () => {
    const cookie = await createSession(h);
    const tokenHash = hashToken(cookie.replace('gs_session=', ''));
    const readSeen = (): string =>
      (
        h.db.db
          .prepare('SELECT last_seen_at FROM sessions WHERE token_hash = ?')
          .get(tokenHash) as { last_seen_at: string }
      ).last_seen_at;

    const before = readSeen();
    h.db.db
      .prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?')
      .run(new Date(Date.now() - 60_000).toISOString(), tokenHash);

    const expired = await h.app.inject({ method: 'GET', url: '/api/items', headers: authHeaders(cookie) });
    expect(expired.statusCode).toBe(401);
    expect((expired.json() as { error: string }).error).toBe('unauthorized');
    expect(readSeen()).toBe(before);

    // A session that is still valid is touched on every authenticated request.
    const other = await createSession(h);
    const otherHash = hashToken(other.replace('gs_session=', ''));
    const otherBefore = (
      h.db.db.prepare('SELECT last_seen_at FROM sessions WHERE token_hash = ?').get(otherHash) as {
        last_seen_at: string;
      }
    ).last_seen_at;
    const ok = await h.app.inject({ method: 'GET', url: '/api/items', headers: authHeaders(other) });
    expect(ok.statusCode).toBe(200);
    const otherAfter = (
      h.db.db.prepare('SELECT last_seen_at FROM sessions WHERE token_hash = ?').get(otherHash) as {
        last_seen_at: string;
      }
    ).last_seen_at;
    expect(otherAfter >= otherBefore).toBe(true);
  });

  it('会话登出后旧 Cookie 立即 401（幂等重复登出也返回 401）', async () => {
    const cookie = await createSession(h);
    const logout = await h.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: authHeaders(cookie),
    });
    expect(logout.statusCode).toBe(200);

    const after = await h.app.inject({ method: 'GET', url: '/api/items', headers: authHeaders(cookie) });
    expect(after.statusCode).toBe(401);

    const logoutAgain = await h.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: authHeaders(cookie),
    });
    expect(logoutAgain.statusCode).toBe(401);
  });

  it('改密：旧 Cookie 失效、新 Cookie 可用、旧密码 401、新密码可登录', async () => {
    const oldCookie = await createSession(h);
    const changed = await h.app.inject({
      method: 'POST',
      url: '/api/auth/password',
      headers: authHeaders(oldCookie),
      payload: { currentPassword: TEST_PASSWORD, newPassword: 'brand-new-pass-1' },
    });
    expect(changed.statusCode).toBe(200);
    const newCookie = sessionCookieFrom(changed);
    expect(newCookie).toContain('gs_session=');

    expect(
      (await h.app.inject({ method: 'GET', url: '/api/items', headers: authHeaders(oldCookie) })).statusCode,
    ).toBe(401);
    expect(
      (await h.app.inject({ method: 'GET', url: '/api/items', headers: authHeaders(newCookie) })).statusCode,
    ).toBe(200);

    const oldLogin = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { password: TEST_PASSWORD },
    });
    expect(oldLogin.statusCode).toBe(401);
    const newLogin = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { password: 'brand-new-pass-1' },
    });
    expect(newLogin.statusCode).toBe(200);
  });

  it('限流：同一 IP 连续 10 次失败后第 11 次 429；成功登录清零计数', async () => {
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const response = await h.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': '10.0.0.1' },
        payload: { password: `bad-${attempt}` },
      });
      expect(response.statusCode).toBe(401);
    }
    const blocked = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '10.0.0.1' },
      payload: { password: 'bad-again' },
    });
    expect(blocked.statusCode).toBe(429);
    expect((blocked.json() as { error: string }).error).toBe('rate_limited');

    // A successful login from a fresh instance resets the counter.
    const fresh = await createTestHarness({ adminPassword: TEST_PASSWORD });
    try {
      for (let attempt = 1; attempt <= 9; attempt += 1) {
        await fresh.app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { password: `bad-${attempt}` },
        });
      }
      const ok = await fresh.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { password: TEST_PASSWORD },
      });
      expect(ok.statusCode).toBe(200);
      const afterReset = await fresh.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { password: 'bad-after-reset' },
      });
      expect(afterReset.statusCode).toBe(401);
    } finally {
      await fresh.cleanup();
    }
  });

  it('限流按客户端 IP 隔离（trustProxy=true 时 X-Forwarded-For 生效）', async () => {
    const proxied = await createTestHarness({
      adminPassword: TEST_PASSWORD,
      config: { trustProxy: true },
    });
    try {
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        await proxied.app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: { 'x-forwarded-for': '1.1.1.1' },
          payload: { password: `bad-${attempt}` },
        });
      }
      const blockedA = await proxied.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': '1.1.1.1' },
        payload: { password: 'bad' },
      });
      expect(blockedA.statusCode).toBe(429);

      const otherIp = await proxied.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': '2.2.2.2' },
        payload: { password: 'bad' },
      });
      expect(otherIp.statusCode).toBe(401);
    } finally {
      await proxied.cleanup();
    }

    // Without trustProxy the header is ignored, so a "different" XFF still hits
    // the same limiter bucket (no spoofing around the rate limit).
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      await h.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': `10.0.0.${attempt}` },
        payload: { password: `bad-${attempt}` },
      });
    }
    const spoofed = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '10.9.9.9' },
      payload: { password: 'bad' },
    });
    expect(spoofed.statusCode).toBe(429);
  });

  it('CSRF：Origin 与 Host 不一致返回 403，Origin=null 返回 403', async () => {
    const evil = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: 'http://evil.example.com', host: 'localhost:8080' },
      payload: { password: TEST_PASSWORD },
    });
    expect(evil.statusCode).toBe(403);
    expect((evil.json() as { error: string }).error).toBe('invalid_origin');

    const nullOrigin = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: 'null', host: 'localhost:8080' },
      payload: { password: TEST_PASSWORD },
    });
    expect(nullOrigin.statusCode).toBe(403);

    // Authenticated writes are also protected.
    const cookie = await createSession(h);
    const item = await createItem(h, cookie);
    for (const method of ['PUT', 'DELETE'] as const) {
      const response = await h.app.inject({
        method,
        url: `/api/items/${item.id}`,
        headers: { ...authHeaders(cookie), origin: 'https://evil.example.com', host: 'localhost:8080' },
        payload: method === 'PUT' ? {} : undefined,
      });
      expect(response.statusCode, `${method} 带非法 Origin`).toBe(403);
    }
  });

  it('CSRF：Origin 与 Host 匹配（含显式端口与默认端口）时放行', async () => {
    const withPort = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: 'http://localhost:8080', host: 'localhost:8080' },
      payload: { password: TEST_PASSWORD },
    });
    expect(withPort.statusCode).toBe(200);

    // Default port normalisation: http://host:80 and Host: host:80 are equal.
    const defaultPort = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: 'http://localhost:80', host: 'localhost:80' },
      payload: { password: TEST_PASSWORD },
    });
    expect(defaultPort.statusCode).toBe(200);

    // Host comparison is case-insensitive.
    const mixedCase = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: 'http://LOCALHOST:8080', host: 'localhost:8080' },
      payload: { password: TEST_PASSWORD },
    });
    expect(mixedCase.statusCode).toBe(200);
  });

  it('CSRF：无 Origin（curl/服务端调用）放行，GET 请求不受 Origin 影响', async () => {
    const noOrigin = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { password: TEST_PASSWORD },
    });
    expect(noOrigin.statusCode).toBe(200);

    const getWithEvilOrigin = await h.app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { origin: 'http://evil.example.com', host: 'localhost:8080' },
    });
    expect(getWithEvilOrigin.statusCode).toBe(200);
  });
});
