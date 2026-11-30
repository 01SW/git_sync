import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CredentialDto, ItemDto } from '../../src/shared/types.js';
import {
  authHeaders,
  createItem,
  createSession,
  createTestHarness,
  TEST_PASSWORD,
  type TestHarness,
} from './helpers.js';

const INVALID_PRIVATE_KEY =
  '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3NzaC1yc2E\n-----END OPENSSH PRIVATE KEY-----';

interface ErrorBody {
  error: string;
  message: string;
  issues?: { path: string; message: string }[];
}

describe('输入校验与错误码', () => {
  let h: TestHarness;
  let cookie: string;

  beforeEach(async () => {
    h = await createTestHarness({ adminPassword: TEST_PASSWORD });
    cookie = await createSession(h);
  });

  afterEach(async () => {
    await h.cleanup();
  });

  async function expectJsonError(
    response: { statusCode: number; headers: Record<string, unknown>; json(): unknown; body: string },
    status: number,
    errorCode: string,
  ): Promise<ErrorBody> {
    expect(response.statusCode).toBe(status);
    expect(response.headers['content-type']).toContain('application/json');
    const body = response.json() as ErrorBody;
    expect(body.error).toBe(errorCode);
    expect(typeof body.message).toBe('string');
    return body;
  }

  /* ---------------------------------------------------------------- */
  /* 不存在的凭据引用                                                  */
  /* ---------------------------------------------------------------- */

  it('创建同步项引用不存在的凭据返回 400 而非 500，且不落库', async () => {
    for (const field of ['sourceCredentialId', 'targetCredentialId']) {
      const response = await h.app.inject({
        method: 'POST',
        url: '/api/items',
        headers: authHeaders(cookie),
        payload: {
          name: 'bad-ref',
          sourceUrl: 'git@github.com:me/blog.git',
          targetUrl: 'git@github.com:me/mirror.git',
          branches: '*',
          intervalSeconds: 60,
          enabled: true,
          sourceCredentialId: null,
          targetCredentialId: null,
          [field]: 9999,
        },
      });
      const body = await expectJsonError(response, 400, 'validation_error');
      expect(body.message).toContain('凭据不存在');
    }
    const list = await h.app.inject({ method: 'GET', url: '/api/items', headers: authHeaders(cookie) });
    expect((list.json() as { items: ItemDto[] }).items).toHaveLength(0);
  });

  it('更新同步项引用不存在的凭据返回 400，且原值不变', async () => {
    const item = await createItem(h, cookie);
    for (const field of ['sourceCredentialId', 'targetCredentialId']) {
      const response = await h.app.inject({
        method: 'PUT',
        url: `/api/items/${item.id}`,
        headers: authHeaders(cookie),
        payload: {
          name: item.name,
          sourceUrl: item.sourceUrl,
          targetUrl: item.targetUrl,
          branches: item.branches,
          intervalSeconds: item.intervalSeconds,
          enabled: item.enabled,
          sourceCredentialId: null,
          targetCredentialId: null,
          [field]: 8888,
        },
      });
      await expectJsonError(response, 400, 'validation_error');
    }
    const current = h.ctx.stores.items.get(item.id);
    expect(current?.sourceCredentialId).toBeNull();
    expect(current?.targetCredentialId).toBeNull();
  });

  /* ---------------------------------------------------------------- */
  /* 凭据类型切换                                                      */
  /* ---------------------------------------------------------------- */

  it('凭据类型切换但不提供新密钥返回 400；提供新密钥则成功且认证类型正确', async () => {
    const created = await h.app.inject({
      method: 'POST',
      url: '/api/credentials',
      headers: authHeaders(cookie),
      payload: { name: 'key', type: 'ssh_key', secret: INVALID_PRIVATE_KEY },
    });
    expect(created.statusCode).toBe(201);
    const credentialId = (created.json() as { credential: CredentialDto }).credential.id;

    const rejected = await h.app.inject({
      method: 'PUT',
      url: `/api/credentials/${credentialId}`,
      headers: authHeaders(cookie),
      payload: { type: 'https_token' },
    });
    const body = await expectJsonError(rejected, 400, 'validation_error');
    expect(body.message).toContain('切换凭据类型');
    expect(body.message).toContain('新的密钥或令牌');

    // The stored credential must stay untouched after the rejection.
    const afterReject = h.ctx.stores.credentials.get(credentialId);
    expect(afterReject?.type).toBe('ssh_key');

    const switched = await h.app.inject({
      method: 'PUT',
      url: `/api/credentials/${credentialId}`,
      headers: authHeaders(cookie),
      payload: { type: 'https_token', secret: 'ghp_new_token', username: 'mirror-user' },
    });
    expect(switched.statusCode).toBe(200);
    const switchedDto = (switched.json() as { credential: CredentialDto }).credential;
    expect(switchedDto.type).toBe('https_token');
    expect(switchedDto.publicKey).toBeNull();
    expect(switchedDto.fingerprint).toBeNull();

    // The engine now receives HTTPS token auth, not the old SSH key.
    const test = await h.app.inject({
      method: 'POST',
      url: '/api/items/test-connection',
      headers: authHeaders(cookie),
      payload: { sourceUrl: 'https://github.com/me/blog.git', sourceCredentialId: credentialId },
    });
    expect(test.statusCode).toBe(200);
    const auth = h.engine.testCalls[0]!.sourceAuth;
    expect(auth?.type).toBe('https_token');
    if (auth?.type === 'https_token') {
      expect(auth.username).toBe('mirror-user');
      expect(auth.password).toBe('ghp_new_token');
    }

    // And switching back without a new secret is rejected again.
    const backRejected = await h.app.inject({
      method: 'PUT',
      url: `/api/credentials/${credentialId}`,
      headers: authHeaders(cookie),
      payload: { type: 'ssh_key' },
    });
    await expectJsonError(backRejected, 400, 'validation_error');

    const backOk = await h.app.inject({
      method: 'PUT',
      url: `/api/credentials/${credentialId}`,
      headers: authHeaders(cookie),
      payload: { type: 'ssh_key', secret: INVALID_PRIVATE_KEY },
    });
    expect(backOk.statusCode).toBe(200);
    expect((backOk.json() as { credential: CredentialDto }).credential.type).toBe('ssh_key');
  });

  it('仅改名称/用户名/口令等非类型字段不需要新密钥', async () => {
    const created = await h.app.inject({
      method: 'POST',
      url: '/api/credentials',
      headers: authHeaders(cookie),
      payload: { name: 'key', type: 'ssh_key', secret: INVALID_PRIVATE_KEY, passphrase: 'old-pass' },
    });
    const credentialId = (created.json() as { credential: CredentialDto }).credential.id;
    const renamed = await h.app.inject({
      method: 'PUT',
      url: `/api/credentials/${credentialId}`,
      headers: authHeaders(cookie),
      payload: { name: 'key-renamed', passphrase: 'new-pass' },
    });
    expect(renamed.statusCode).toBe(200);
    expect((renamed.json() as { credential: CredentialDto }).credential.name).toBe('key-renamed');
  });

  /* ---------------------------------------------------------------- */
  /* 字段校验矩阵                                                      */
  /* ---------------------------------------------------------------- */

  it('同步项字段校验失败统一返回 400 validation_error', async () => {
    const base = {
      name: 'ok',
      sourceUrl: 'git@github.com:me/blog.git',
      targetUrl: 'git@github.com:me/mirror.git',
      branches: '*',
      intervalSeconds: 300,
      enabled: true,
      sourceCredentialId: null,
      targetCredentialId: null,
      alertEmails: null,
    };
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['名称过长', { name: 'x'.repeat(101) }, '名称过长'],
      ['名称空白', { name: '   ' }, '名称不能为空'],
      ['间隔小于 10 秒', { intervalSeconds: 9 }, '间隔不能小于 10 秒'],
      ['间隔非整数', { intervalSeconds: 10.5 }, ''],
      ['非法分支 bad..branch', { branches: 'bad..branch' }, '分支格式不正确'],
      ['分支含空格', { branches: 'main dev' }, '分支格式不正确'],
      ['分支含全角逗号', { branches: 'main，dev' }, '分支格式不正确'],
      ['告警邮箱非法', { alertEmails: 'not-an-email' }, '邮箱地址格式不正确'],
      ['目标地址含空格', { targetUrl: 'git@github.com:me/mirror repo.git' }, '空白字符'],
      ['源地址含空格', { sourceUrl: 'git@github.com:me/blog repo.git' }, '空白字符'],
      ['未知字段', { extra: 1 }, ''],
    ];
    for (const [label, overrides, message] of cases) {
      const response = await h.app.inject({
        method: 'POST',
        url: '/api/items',
        headers: authHeaders(cookie),
        payload: { ...base, ...overrides },
      });
      const body = await expectJsonError(response, 400, 'validation_error');
      if (message) expect(body.message, label).toContain(message);
    }

    // Boundary values are accepted.
    for (const overrides of [
      { name: 'x'.repeat(100) },
      { intervalSeconds: 10 },
      { branches: 'main,dev,release/*' },
      { targetUrl: null },
    ]) {
      const response = await h.app.inject({
        method: 'POST',
        url: '/api/items',
        headers: authHeaders(cookie),
        payload: { ...base, ...overrides },
      });
      expect(response.statusCode, JSON.stringify(overrides)).toBe(201);
    }

    // The same target-URL guard applies to updates and connection tests.
    const item = await createItem(h, cookie);
    const badUpdate = await h.app.inject({
      method: 'PUT',
      url: `/api/items/${item.id}`,
      headers: authHeaders(cookie),
      payload: { ...base, name: item.name, targetUrl: 'git@github.com:me/mirror repo.git' },
    });
    await expectJsonError(badUpdate, 400, 'validation_error');

    const badTestConnection = await h.app.inject({
      method: 'POST',
      url: '/api/items/test-connection',
      headers: authHeaders(cookie),
      payload: {
        sourceUrl: 'git@github.com:me/blog.git',
        targetUrl: 'git@github.com:me/mirror repo.git',
      },
    });
    const testBody = await expectJsonError(badTestConnection, 400, 'validation_error');
    expect(testBody.message).toContain('空白字符');
  });

  it('设置项校验失败统一返回 400 validation_error', async () => {
    const cases: Array<Record<string, unknown>> = [
      { smtp: { port: 0 } },
      { smtp: { port: 65536 } },
      { smtp: { port: 'abc' } },
      { defaultAlertEmails: 'bad-email' },
      { defaultAlertEmails: 'a@example.com, bad' },
      { alertCooldownMinutes: -1 },
      { alertCooldownMinutes: 10081 },
      { maxConcurrentRuns: 0 },
      { maxConcurrentRuns: 9 },
      { runRetentionDays: 0 },
      { runRetentionDays: 366 },
      { gitTimeoutSeconds: 29 },
      { gitTimeoutSeconds: 7201 },
      { unknownSetting: true },
    ];
    for (const payload of cases) {
      const response = await h.app.inject({
        method: 'PUT',
        url: '/api/settings',
        headers: authHeaders(cookie),
        payload,
      });
      await expectJsonError(response, 400, 'validation_error');
    }
  });

  it('凭据与密钥生成校验失败统一返回 400 validation_error', async () => {
    const cases: Array<[string, string, Record<string, unknown>]> = [
      ['凭据名过长', '/api/credentials', { name: 'x'.repeat(101), type: 'https_token', secret: 'a' }],
      ['凭据 secret 为空', '/api/credentials', { name: 'c', type: 'https_token', secret: '' }],
      ['凭据类型非法', '/api/credentials', { name: 'c', type: 'token', secret: 'a' }],
      ['密钥类型非法', '/api/credentials/generate-ssh-key', { name: 'k', keyType: 'dsa' }],
      ['RSA 位数过小', '/api/credentials/generate-ssh-key', { name: 'k', keyType: 'rsa', bits: 1024 }],
      ['RSA 位数过大', '/api/credentials/generate-ssh-key', { name: 'k', keyType: 'rsa', bits: 9000 }],
      ['密钥名缺失', '/api/credentials/generate-ssh-key', { keyType: 'ed25519' }],
    ];
    for (const [label, url, payload] of cases) {
      const response = await h.app.inject({
        method: 'POST',
        url,
        headers: authHeaders(cookie),
        payload,
      });
      await expectJsonError(response, 400, 'validation_error');
      expect(response.statusCode, label).toBe(400);
    }
  });

  it('分页/筛选参数越界返回 400', async () => {
    const item = await createItem(h, cookie);
    for (const url of [
      '/api/runs?limit=0',
      '/api/runs?limit=201',
      '/api/runs?limit=abc',
      '/api/runs?offset=-1',
      '/api/runs?status=unknown',
      '/api/runs?itemId=abc',
      `/api/items/${item.id}/runs?limit=0`,
      `/api/items/${item.id}/runs?limit=201`,
      `/api/items/${item.id}/runs?offset=-2`,
    ]) {
      const response = await h.app.inject({ method: 'GET', url, headers: authHeaders(cookie) });
      await expectJsonError(response, 400, 'validation_error');
    }
  });

  it('非法 JSON / 空请求体 / 不支持的 Content-Type / 超大请求体返回统一 JSON', async () => {
    const invalidJson = await h.app.inject({
      method: 'POST',
      url: '/api/items',
      headers: { ...authHeaders(cookie), 'content-type': 'application/json' },
      payload: '{"name":',
    });
    const invalidBody = await expectJsonError(invalidJson, 400, 'validation_error');
    expect(invalidBody.message).toContain('JSON');

    const emptyBody = await h.app.inject({
      method: 'POST',
      url: '/api/items',
      headers: { ...authHeaders(cookie), 'content-type': 'application/json' },
      payload: '',
    });
    const empty = await expectJsonError(emptyBody, 400, 'validation_error');
    expect(empty.message).toContain('不能为空');

    for (const contentType of ['application/xml', 'application/x-www-form-urlencoded']) {
      const unsupported = await h.app.inject({
        method: 'POST',
        url: '/api/items',
        headers: { ...authHeaders(cookie), 'content-type': contentType },
        payload: '<xml/>',
      });
      await expectJsonError(unsupported, 415, 'unsupported_media_type');
    }

    // text/plain is parsed by Fastify's built-in parser into a string, so the
    // body schema rejects it with a unified 400 (never a 500 / HTML page).
    const textPlain = await h.app.inject({
      method: 'POST',
      url: '/api/items',
      headers: { ...authHeaders(cookie), 'content-type': 'text/plain' },
      payload: 'hello',
    });
    await expectJsonError(textPlain, 400, 'validation_error');

    const tooLarge = await h.app.inject({
      method: 'POST',
      url: '/api/items',
      headers: authHeaders(cookie),
      payload: { name: 'x'.repeat(1024 * 1024 + 100) },
    });
    const large = await expectJsonError(tooLarge, 413, 'payload_too_large');
    expect(large.message).toContain('请求体过大');
  });

  it('测试邮件：未配置 SMTP / 收件人缺失或非法 / 发送失败的错误码', async () => {
    // SMTP not configured: 400 smtp_not_configured takes precedence.
    const notConfigured = await h.app.inject({
      method: 'POST',
      url: '/api/settings/test-email',
      headers: authHeaders(cookie),
      payload: { to: 'ops@example.com' },
    });
    await expectJsonError(notConfigured, 400, 'smtp_not_configured');

    await h.app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: authHeaders(cookie),
      payload: { smtp: { host: 'smtp.example.com' } },
    });

    // No recipient anywhere.
    const noRecipient = await h.app.inject({
      method: 'POST',
      url: '/api/settings/test-email',
      headers: authHeaders(cookie),
      payload: {},
    });
    const noRecipientBody = await expectJsonError(noRecipient, 400, 'validation_error');
    expect(noRecipientBody.message).toContain('收件人');

    // Explicit invalid recipient.
    const invalidRecipient = await h.app.inject({
      method: 'POST',
      url: '/api/settings/test-email',
      headers: authHeaders(cookie),
      payload: { to: 'not-an-email' },
    });
    const invalidBody = await expectJsonError(invalidRecipient, 400, 'validation_error');
    expect(invalidBody.message).toContain('邮箱地址格式不正确');

    // Invalid default alert e-mail is rejected by the settings schema too.
    const invalidDefault = await h.app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: authHeaders(cookie),
      payload: { defaultAlertEmails: 'also-not-an-email' },
    });
    await expectJsonError(invalidDefault, 400, 'validation_error');

    // Mailer failure surfaces as 502.
    h.mailer.setResult({ ok: false, error: 'SMTP 认证失败' });
    const failed = await h.app.inject({
      method: 'POST',
      url: '/api/settings/test-email',
      headers: authHeaders(cookie),
      payload: { to: 'ops@example.com' },
    });
    const failedBody = await expectJsonError(failed, 502, 'smtp_send_failed');
    expect(failedBody.message).toContain('SMTP 认证失败');
  });

  /* ---------------------------------------------------------------- */
  /* Unicode / XSS 字符串                                              */
  /* ---------------------------------------------------------------- */

  it('Unicode 与 XSS 字符串原样写入并按 JSON 返回，不渲染 HTML', async () => {
    const xssName = '<script>alert(1)</script> 同步任务';
    const xssCredName = '<img src=x onerror=alert(1)> 凭据';
    const item = await createItem(h, cookie, { name: xssName });
    expect(item.name).toBe(xssName);

    const credential = await h.app.inject({
      method: 'POST',
      url: '/api/credentials',
      headers: authHeaders(cookie),
      payload: { name: xssCredName, type: 'https_token', secret: 'token-<script>' },
    });
    expect(credential.statusCode).toBe(201);
    expect(credential.headers['content-type']).toContain('application/json');
    expect((credential.json() as { credential: CredentialDto }).credential.name).toBe(xssCredName);

    const list = await h.app.inject({ method: 'GET', url: '/api/items', headers: authHeaders(cookie) });
    expect(list.headers['content-type']).toContain('application/json');
    const body = list.json() as { items: ItemDto[] };
    expect(body.items.find((entry) => entry.id === item.id)?.name).toBe(xssName);
    expect(list.body).toContain(xssName);

    // Invalid alert e-mail carrying markup is still rejected.
    const badEmail = await h.app.inject({
      method: 'POST',
      url: '/api/items',
      headers: authHeaders(cookie),
      payload: {
        name: 'x',
        sourceUrl: 'git@github.com:me/blog.git',
        branches: '*',
        intervalSeconds: 60,
        alertEmails: '<script>alert(1)</script>',
      },
    });
    await expectJsonError(badEmail, 400, 'validation_error');
  });

  /* ---------------------------------------------------------------- */
  /* 路径 / 静态资源安全                                               */
  /* ---------------------------------------------------------------- */

  describe('静态资源与路径穿越', () => {
    let distDir: string;
    let sentinelPath: string;
    let staticHarness: TestHarness;

    beforeEach(async () => {
      distDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'git-sync-static-dist-'));
      await fs.promises.writeFile(path.join(distDir, 'index.html'), '<html>SPA-INDEX</html>');
      await fs.promises.writeFile(path.join(distDir, 'app.js'), 'console.log("app");');
      sentinelPath = path.join(path.dirname(distDir), 'git-sync-sentinel-outside.txt');
      await fs.promises.writeFile(sentinelPath, 'SENTINEL_OUTSIDE_SECRET');
      staticHarness = await createTestHarness({
        adminPassword: TEST_PASSWORD,
        config: { webDistDir: distDir },
      });
    });

    afterEach(async () => {
      await staticHarness.cleanup();
      fs.rmSync(distDir, { recursive: true, force: true });
      fs.rmSync(sentinelPath, { force: true });
    });

    it('目录穿越尝试不会返回静态根之外的文件内容', async () => {
      const cookie = await createSession(staticHarness);
      const urls = [
        '/../git-sync-sentinel-outside.txt',
        '/%2e%2e/git-sync-sentinel-outside.txt',
        '/assets/../../git-sync-sentinel-outside.txt',
        '/..%2f..%2fetc/passwd',
        '/%2e%2e/%2e%2e/etc/passwd',
        '/api/../git-sync-sentinel-outside.txt',
        '/foo/../git-sync-sentinel-outside.txt',
      ];
      for (const url of urls) {
        const response = await staticHarness.app.inject({
          method: 'GET',
          url,
          headers: { accept: 'text/html', ...authHeaders(cookie) },
        });
        expect(response.statusCode, url).not.toBe(500);
        expect(response.body, url).not.toContain('SENTINEL_OUTSIDE_SECRET');
        expect(response.body, url).not.toContain('root:');
        expect(response.body, url).not.toContain('"name": "git-sync"');
      }
    });

    it('未知 API 返回 JSON 404，非 GET 的静态路径不返回 HTML', async () => {
      const cookie = await createSession(staticHarness);
      const unknown = await staticHarness.app.inject({
        method: 'GET',
        url: '/api/unknown',
        headers: { accept: 'text/html', ...authHeaders(cookie) },
      });
      expect(unknown.statusCode).toBe(404);
      expect(unknown.headers['content-type']).toContain('application/json');
      expect((unknown.json() as { error: string }).error).toBe('not_found');

      for (const [method, url] of [
        ['POST', '/index.html'],
        ['PUT', '/app.js'],
        ['DELETE', '/assets/app.js'],
        ['PATCH', '/'],
      ] as const) {
        const response = await staticHarness.app.inject({
          method,
          url,
          headers: { accept: 'text/html', ...authHeaders(cookie) },
          payload: method === 'POST' ? {} : undefined,
        });
        expect([404, 405], `${method} ${url}`).toContain(response.statusCode);
        expect(response.headers['content-type'], `${method} ${url}`).not.toContain('text/html');
        expect((response.json() as { error: string }).error).toBeTruthy();
      }
    });

    it('正常静态资源仍可访问', async () => {
      const index = await staticHarness.app.inject({
        method: 'GET',
        url: '/',
        headers: { accept: 'text/html' },
      });
      expect(index.statusCode).toBe(200);
      expect(index.body).toContain('SPA-INDEX');
      const asset = await staticHarness.app.inject({ method: 'GET', url: '/app.js' });
      expect(asset.statusCode).toBe(200);
      expect(asset.body).toContain('console.log');
    });
  });
});
