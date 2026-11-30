/**
 * Extra E2E scenarios for HTTP surface behaviour:
 *  - static assets, SPA fallback, JSON 404 and path-traversal hardening
 *  - first-run admin setup on a fresh DATA_DIR (second server instance),
 *    duplicate setup rejection and password change invalidating old sessions
 *
 * The auth scenario boots an independent server (own DATA_DIR + port) so it
 * does not disturb the main instance used by the other scenarios.
 */
import path from 'node:path';
import {
  BASE,
  PORT,
  ROOT,
  api,
  assert,
  createClient,
  login,
  rawHttpGet,
  startServer,
  test,
} from './lib.js';

export async function runAuthAndStaticScenarios(): Promise<void> {
  await test('静态与错误行为：SPA fallback、JSON 404 与路径穿越防护', async () => {
    const index = await fetch(`${BASE}/`);
    const html = await index.text();
    assert(index.status === 200, `首页返回 ${index.status}`);
    assert(/<div id="root">|<div id="app">/.test(html), '首页缺少挂载节点');
    assert(/Git Sync/.test(html), '首页缺少标题');

    const fallback = await fetch(`${BASE}/items/new`, { headers: { Accept: 'text/html' } });
    assert(fallback.status === 200, `SPA fallback 失败: ${fallback.status}`);
    const fallbackHtml = await fallback.text();
    assert(/<div id="root">|<div id="app">/.test(fallbackHtml), 'SPA fallback 未返回前端页面');

    // Unknown API route with a valid session must be a JSON 404, not the SPA.
    const unknown = await api('GET', '/api/unknown');
    assert(unknown.status === 404, `未知 API 应返回 404，实际 ${unknown.status}`);
    assert(unknown.data?.error === 'not_found', `未知 API 应返回 JSON not_found: ${JSON.stringify(unknown.data)}`);

    // Raw requests bypass URL normalisation on the client side, so the server
    // receives the literal traversal path. None of them may leak a project file.
    const probes = [
      '/assets/../../package.json',
      '/assets/%2e%2e/%2e%2e/package.json',
      '/assets/..%2f..%2fpackage.json',
      '/assets/..%252f..%252fpackage.json',
      '/assets/../../../../etc/passwd',
      '/assets/%2e%2e%2f%2e%2e%2f%2e%2e%2fetc%2fpasswd',
    ];
    for (const probe of probes) {
      const res = await rawHttpGet(PORT, probe);
      assert(res.status !== 200, `路径穿越不应返回 200: ${probe} -> ${res.status}`);
      assert(
        !res.body.includes('"name": "git-sync"') && !res.body.includes('pnpm-lock'),
        `路径穿越不应返回项目 package.json 内容: ${probe}`,
      );
      assert(
        !/root:x:0:0/.test(res.body) && !res.body.includes('/bin/bash'),
        `路径穿越不应返回 /etc/passwd 内容: ${probe}`,
      );
    }
  });

  await test('初始化管理员密码：setup 成功且二次 setup 409，改密后旧会话失效', async () => {
    const authDataDir = path.join(ROOT, 'auth-server-data');
    const server = await startServer({
      dataDir: authDataDir,
      adminPassword: null,
      label: 'auth-setup',
    });
    const client = createClient(server.base);
    try {
      const status = await client.request('GET', '/api/auth/status', undefined, { auth: false });
      assert(status.status === 200, `auth/status 失败: ${status.status}`);
      assert(status.data.needsSetup === true, '全新实例 needsSetup 应为 true');
      assert(status.data.authenticated === false, '全新实例不应已登录');

      const unauthorized = await client.request('GET', '/api/items', undefined, { auth: false });
      assert(unauthorized.status === 401, `未初始化/未登录访问受保护接口应 401，实际 ${unauthorized.status}`);

      const setup = await client.request(
        'POST',
        '/api/auth/setup',
        { password: 'setup-pass-123', confirmPassword: 'setup-pass-123' },
        { auth: false },
      );
      assert(setup.status === 200, `初始化管理员密码失败: ${setup.status} ${JSON.stringify(setup.data)}`);
      assert(setup.setCookie !== null, 'setup 应下发会话 Cookie');
      const firstCookie = client.cookie;
      assert(firstCookie.length > 0, '初始化后应持有会话 Cookie');

      const items = await client.request('GET', '/api/items');
      assert(items.status === 200, `初始化后应能访问受保护接口，实际 ${items.status}`);

      // A second setup attempt is rejected and must not change the password.
      const secondSetup = await client.request(
        'POST',
        '/api/auth/setup',
        { password: 'another-pass-123', confirmPassword: 'another-pass-123' },
        { auth: false },
      );
      assert(secondSetup.status === 409, `二次 setup 应返回 409，实际 ${secondSetup.status}`);

      const change = await client.request('POST', '/api/auth/password', {
        currentPassword: 'setup-pass-123',
        newPassword: 'new-pass-456',
      });
      assert(change.status === 200, `修改密码失败: ${change.status} ${JSON.stringify(change.data)}`);
      assert(client.cookie !== firstCookie, '改密后应下发新的会话 Cookie');

      // The pre-change cookie must be invalid now.
      const staleSession = await client.request('GET', '/api/items', undefined, { cookie: firstCookie });
      assert(staleSession.status === 401, `改密后旧 Cookie 应 401，实际 ${staleSession.status}`);
      const freshSession = await client.request('GET', '/api/items');
      assert(freshSession.status === 200, `改密后的新 Cookie 应可用，实际 ${freshSession.status}`);

      const oldLogin = await client.request('POST', '/api/auth/login', { password: 'setup-pass-123' }, { auth: false });
      assert(oldLogin.status === 401, `旧密码登录应 401，实际 ${oldLogin.status}`);
      const newLogin = await client.request('POST', '/api/auth/login', { password: 'new-pass-456' }, { auth: false });
      assert(newLogin.status === 200, `新密码登录应 200，实际 ${newLogin.status}`);
    } finally {
      await server.stop();
    }

    // The password hash is persisted in DATA_DIR: a restart must not ask for setup again.
    const restarted = await startServer({
      dataDir: authDataDir,
      port: server.port,
      adminPassword: null,
      label: 'auth-setup-restart',
    });
    try {
      const client2 = createClient(restarted.base);
      const status = await client2.request('GET', '/api/auth/status', undefined, { auth: false });
      assert(status.data.needsSetup === false, '重启后应保持已初始化状态');
      await login('new-pass-456', client2);
    } finally {
      await restarted.stop();
    }
  });
}
