/**
 * End-to-end verification.
 *
 * Boots the compiled server (dist/server/index.js) against a temporary data dir,
 * creates real git repositories (source/target bare repos), drives the HTTP API,
 * captures alert e-mails with an in-process SMTP server and asserts the sync
 * semantics: fast-forward, no-change, target-ahead, divergent merge, conflict,
 * fetch failure + e-mail alert, recovery e-mail, backup mirror mode, auth.
 *
 * The extra scenario groups (test/e2e/scenarios-*.ts) run after the core ones
 * and reuse the shared helpers from test/e2e/lib.ts.
 *
 * Run: pnpm build && pnpm e2e
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  ADMIN_PASSWORD,
  ALERT_TO,
  BASE,
  DATA_DIR,
  DEFAULT_ITEM_SETTINGS,
  GIT_DIR,
  ROOT,
  api,
  assert,
  cloneRepo,
  commitFile,
  emails,
  git,
  login,
  runItem,
  setupCoreRepos,
  sleep,
  startPrimaryServer,
  startSmtp,
  stopAllServers,
  stopSmtp,
  test,
  waitForEmail,
  waitForRun,
  writeFile,
  results,
  primaryServer,
} from './lib.js';
import { runSyncExtraScenarios } from './scenarios-sync.js';
import { runRecoveryScenarios } from './scenarios-recovery.js';
import { runAuthAndStaticScenarios } from './scenarios-auth-static.js';

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

async function main(): Promise<void> {
  console.log(`E2E 临时目录: ${ROOT}`);
  console.log('准备 git 仓库与 SMTP...');
  const { sourceBare, targetBare, seed } = setupCoreRepos();
  const smtpPort = await startSmtp();
  await startPrimaryServer();
  await login();

  const itemSettings = { ...DEFAULT_ITEM_SETTINGS };

  await test('认证：未登录访问受保护接口返回 401', async () => {
    const res = await api('GET', '/api/items', undefined, { auth: false });
    assert(res.status === 401, `期望 401，实际 ${res.status}`);
  });

  await test('认证：错误密码返回 401', async () => {
    const res = await api('POST', '/api/auth/login', { password: 'wrong-password' }, { auth: false });
    assert(res.status === 401, `期望 401，实际 ${res.status} ${JSON.stringify(res.data)}`);
  });

  await test('设置：配置 SMTP 与告警默认值', async () => {
    const res = await api('PUT', '/api/settings', {
      smtp: { host: '127.0.0.1', port: smtpPort, secure: false, user: '', from: 'git-sync@test.local' },
      defaultAlertEmails: ALERT_TO,
      alertCooldownMinutes: 0,
      recoveryEmailEnabled: true,
      maxConcurrentRuns: 2,
      gitTimeoutSeconds: 120,
    });
    assert(res.status === 200, `保存设置失败: ${res.status} ${JSON.stringify(res.data)}`);
    assert(res.data.smtp.hasPassword === false, '不应有 SMTP 密码');
  });

  await test('设置：发送测试邮件能被 SMTP 捕获', async () => {
    const before = emails.length;
    const res = await api('POST', '/api/settings/test-email', { to: 'test@example.com' });
    assert(res.status === 200, `测试邮件失败: ${res.status} ${JSON.stringify(res.data)}`);
    await waitForEmail((e) => /台账|Git Sync/i.test(e.subject) && emails.length > before);
  });

  let syncItemId = 0;

  await test('同步项：创建并测试连接', async () => {
    const res = await api('POST', '/api/items', {
      name: 'e2e-sync',
      sourceUrl: sourceBare,
      targetUrl: targetBare,
      ...itemSettings,
    });
    assert(res.status === 201, `创建同步项失败: ${res.status} ${JSON.stringify(res.data)}`);
    syncItemId = res.data.item.id;
    assert(syncItemId > 0, '同步项 id 无效');

    const testRes = await api('POST', '/api/items/test-connection', {
      sourceUrl: sourceBare,
      targetUrl: targetBare,
    });
    assert(testRes.status === 200, `测试连接失败: ${testRes.status} ${JSON.stringify(testRes.data)}`);
    assert(testRes.data.source.ok === true, `源连接失败: ${JSON.stringify(testRes.data.source)}`);
    assert(testRes.data.target?.ok === true, `目标连接失败: ${JSON.stringify(testRes.data.target)}`);
    assert(
      Array.isArray(testRes.data.source.branches) && testRes.data.source.branches.includes('main'),
      '应发现 main 分支',
    );
  });

  await test('同步：首次运行推送全部分支与标签到目标', async () => {
    const run = await runItem(syncItemId);
    assert(run.status === 'success', `期望 success，实际 ${run.status}: ${run.error ?? ''}`);
    const sourceHead = git(['rev-parse', 'main'], sourceBare);
    const targetHead = git(['rev-parse', 'main'], targetBare);
    assert(sourceHead === targetHead, `目标 HEAD 未同步: ${sourceHead} != ${targetHead}`);

    // Every source branch must exist on the target with the same commit.
    const sourceBranches = git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], sourceBare)
      .split('\n')
      .filter(Boolean)
      .sort();
    const targetBranches = git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], targetBare)
      .split('\n')
      .filter(Boolean)
      .sort();
    assert(
      sourceBranches.join(',') === targetBranches.join(','),
      `目标分支与源不一致: 源=[${sourceBranches}] 目标=[${targetBranches}]`,
    );
    for (const branch of sourceBranches) {
      const sourceSha = git(['rev-parse', `refs/heads/${branch}`], sourceBare);
      const targetSha = git(['rev-parse', `refs/heads/${branch}`], targetBare);
      assert(sourceSha === targetSha, `分支 ${branch} 未同步: ${sourceSha} != ${targetSha}`);
    }
    assert(sourceBranches.length >= 3, `应至少同步 3 个分支，实际 ${sourceBranches.length}`);

    const tags = git(['tag', '-l'], targetBare);
    assert(tags.includes('v1.0.0'), `目标缺少标签: ${tags}`);
    assert(run.detail?.mode === 'sync', 'detail.mode 应为 sync');
    const mainAction = run.detail.branches.find((b: any) => b.branch === 'main')?.action;
    assert(mainAction === 'created' || mainAction === 'fast_forward', `main 动作异常: ${mainAction}`);
    const devAction = run.detail.branches.find((b: any) => b.branch === 'dev')?.action;
    assert(devAction === 'created' || devAction === 'fast_forward', `dev 分支动作异常: ${devAction}`);
  });

  await test('同步：源仓库新建的分支在下一轮自动同步到目标', async () => {
    git(['checkout', '-q', '-b', 'feature/new-thing'], seed);
    commitFile(seed, 'feature.txt', 'new feature\n', 'feature: add file');
    git(['push', '-q', 'origin', 'feature/new-thing'], seed);
    git(['checkout', '-q', 'main'], seed);
    const sourceSha = git(['rev-parse', 'refs/heads/feature/new-thing'], sourceBare);

    const run = await runItem(syncItemId);
    assert(run.status === 'success', `期望 success，实际 ${run.status}: ${run.error ?? ''}`);
    const targetSha = git(['rev-parse', 'refs/heads/feature/new-thing'], targetBare);
    assert(sourceSha === targetSha, `新分支未同步: ${sourceSha} != ${targetSha}`);
    const action = run.detail.branches.find((b: any) => b.branch === 'feature/new-thing')?.action;
    assert(action === 'created', `新分支动作应为 created，实际 ${action}`);
  });

  await test('同步：无新提交时运行成功且不产生推送', async () => {
    const run = await runItem(syncItemId);
    assert(run.status === 'success', `期望 success，实际 ${run.status}`);
    assert(run.detail?.sourceChanged === false, 'sourceChanged 应为 false');
    assert(/无变更/.test(run.summary), `摘要应提示无变更: ${run.summary}`);
  });

  await test('同步：目标领先时不回退目标', async () => {
    const targetWork = cloneRepo(targetBare, path.join(GIT_DIR, 'target-work'));
    commitFile(targetWork, 'target-only.txt', 'target own commit\n', 'target only');
    git(['push', '-q', 'origin', 'main'], targetWork);
    const aheadSha = git(['rev-parse', 'main'], targetBare);

    const run = await runItem(syncItemId);
    assert(run.status === 'success', `期望 success，实际 ${run.status}`);
    const targetHead = git(['rev-parse', 'main'], targetBare);
    assert(targetHead === aheadSha, '目标领先时不应被回退');
    const action = run.detail.branches.find((b: any) => b.branch === 'main')?.action;
    assert(action === 'target_ahead', `期望 target_ahead，实际 ${action}`);
  });

  await test('同步：双方分叉时自动合并并推送合并提交', async () => {
    // Source gets a new commit, target already has its own commit -> diverged.
    commitFile(seed, 'a.txt', 'one\nsource change\n', 'source change');
    git(['push', '-q', 'origin', 'main'], seed);

    const run = await runItem(syncItemId);
    assert(run.status === 'success', `期望 success，实际 ${run.status}: ${run.error ?? ''}`);
    const action = run.detail.branches.find((b: any) => b.branch === 'main')?.action;
    assert(action === 'merged', `期望 merged，实际 ${action}`);

    const targetHead = git(['rev-parse', 'main'], targetBare);
    const parents = git(['rev-list', '--parents', '-n', '1', targetHead], targetBare).split(' ');
    assert(parents.length === 3, `目标 HEAD 应为合并提交（2 个父提交），实际 parents=${parents.length}`);
    assert(git(['show', targetHead + ':target-only.txt'], targetBare).includes('target own commit'), '合并结果应保留目标侧文件');
    assert(git(['show', targetHead + ':a.txt'], targetBare).includes('source change'), '合并结果应包含源侧修改');
  });

  let conflictRunId = 0;

  await test('同步：合并冲突时中止且不推送，运行状态为 conflict', async () => {
    const targetWork = cloneRepo(targetBare, path.join(GIT_DIR, 'target-work2'));
    commitFile(targetWork, 'shared.txt', 'target edit\nline2\nline3\n', 'target edits shared line');
    git(['push', '-q', 'origin', 'main'], targetWork);
    commitFile(seed, 'shared.txt', 'source edit\nline2\nline3\n', 'source edits shared line');
    git(['push', '-q', 'origin', 'main'], seed);
    const targetBefore = git(['rev-parse', 'main'], targetBare);

    const run = await runItem(syncItemId);
    conflictRunId = run.id;
    assert(run.status === 'conflict', `期望 conflict，实际 ${run.status}: ${run.error ?? ''}`);
    assert(Array.isArray(run.detail?.conflicts) && run.detail.conflicts.length > 0, '应记录冲突分支');
    const conflictFiles = run.detail.conflicts[0].files.join(',');
    assert(conflictFiles.includes('shared.txt'), `冲突文件应包含 shared.txt: ${conflictFiles}`);
    const targetAfter = git(['rev-parse', 'main'], targetBare);
    assert(targetBefore === targetAfter, '冲突时不应向目标推送任何提交');
    assert(/冲突/.test(run.summary), `摘要应包含冲突: ${run.summary}`);
  });

  await test('告警：合并冲突发送邮件告警', async () => {
    const email = await waitForEmail((e) => e.subject.includes('合并冲突'));
    assert(email.to.includes(ALERT_TO), `收件人异常: ${email.to}`);
    assert(/e2e-sync/.test(email.text), '邮件正文应包含同步项名称');
    assert(/shared\.txt/.test(email.text), '邮件正文应包含冲突文件');
    const detail = await api('GET', `/api/runs/${conflictRunId}`);
    assert(detail.data.run.alertSent === true, 'run.alertSent 应为 true');
  });

  let backupItemId = 0;

  await test('备份模式：目标为空时把源仓库镜像到本地', async () => {
    const res = await api('POST', '/api/items', {
      name: 'e2e-backup',
      sourceUrl: sourceBare,
      targetUrl: null,
      ...itemSettings,
    });
    assert(res.status === 201, `创建备份项失败: ${res.status} ${JSON.stringify(res.data)}`);
    backupItemId = res.data.item.id;

    const run = await runItem(backupItemId);
    assert(run.status === 'success', `期望 success，实际 ${run.status}: ${run.error ?? ''}`);
    assert(run.detail?.mode === 'backup', 'detail.mode 应为 backup');
    const mirror = path.join(DATA_DIR, 'repos', String(backupItemId), 'mirror.git');
    assert(fs.existsSync(mirror), `镜像目录不存在: ${mirror}`);
    const mirrorHead = git(['--git-dir', mirror, 'rev-parse', 'main']);
    assert(mirrorHead === git(['rev-parse', 'main'], sourceBare), '镜像 HEAD 与源不一致');

    // New source commit must be picked up by the next backup run.
    commitFile(seed, 'backup-new.txt', 'new file\n', 'new commit for backup');
    git(['push', '-q', 'origin', 'main'], seed);
    const run2 = await runItem(backupItemId);
    assert(run2.status === 'success', `备份增量运行失败: ${run2.status}`);
    assert(run2.detail?.sourceChanged === true, '备份增量运行应检测到源变化');
    const mirrorHead2 = git(['--git-dir', mirror, 'rev-parse', 'main']);
    assert(mirrorHead2 === git(['rev-parse', 'main'], sourceBare), '镜像未更新到最新源提交');
  });

  let failingItemId = 0;

  await test('告警：拉取失败发送邮件告警', async () => {
    const res = await api('POST', '/api/items', {
      name: 'e2e-failing',
      sourceUrl: path.join(GIT_DIR, 'missing-repo.git'),
      targetUrl: null,
      ...itemSettings,
    });
    assert(res.status === 201, `创建失败项错误: ${JSON.stringify(res.data)}`);
    failingItemId = res.data.item.id;
    const run = await runItem(failingItemId);
    assert(run.status === 'failed', `期望 failed，实际 ${run.status}`);
    assert(typeof run.error === 'string' && run.error.length > 0, '失败运行应包含错误信息');
    const email = await waitForEmail((e) => e.subject.includes('失败') && /e2e-failing/.test(e.text));
    assert(email.to.includes(ALERT_TO), `告警收件人异常: ${email.to}`);
  });

  await test('告警：修复后发送恢复邮件', async () => {
    const update = await api('PUT', `/api/items/${failingItemId}`, {
      name: 'e2e-failing',
      sourceUrl: sourceBare,
      targetUrl: null,
      ...itemSettings,
    });
    assert(update.status === 200, `更新同步项失败: ${JSON.stringify(update.data)}`);
    const run = await runItem(failingItemId);
    assert(run.status === 'success', `恢复运行应成功，实际 ${run.status}`);
    const email = await waitForEmail((e) => e.subject.includes('已恢复') && /e2e-failing/.test(e.text));
    assert(email.to.includes(ALERT_TO), '恢复邮件收件人异常');
  });

  await test('告警冷却：冷却期内重复失败不重复发信', async () => {
    // Re-enable cooldown for this check.
    await api('PUT', '/api/settings', { alertCooldownMinutes: 30 });
    const res = await api('POST', '/api/items', {
      name: 'e2e-cooldown',
      sourceUrl: path.join(GIT_DIR, 'missing-repo-2.git'),
      targetUrl: null,
      ...itemSettings,
    });
    const itemId = res.data.item.id;
    const run1 = await runItem(itemId);
    assert(run1.status === 'failed', '第一次应失败');
    await waitForEmail((e) => /e2e-cooldown/.test(e.text));
    const before = emails.length;
    const run2 = await runItem(itemId);
    assert(run2.status === 'failed', '第二次应失败');
    await sleep(1500);
    assert(emails.length === before, `冷却期内不应再次发信（收到 ${emails.length - before} 封新邮件）`);
    await api('PUT', '/api/settings', { alertCooldownMinutes: 0 });
  });

  await test('凭据：服务端生成 SSH 密钥并返回公钥/指纹（不回显私钥）', async () => {
    const gen = await api('POST', '/api/credentials/generate-ssh-key', {
      name: 'e2e-generated',
      keyType: 'ed25519',
      comment: 'e2e@test',
    });
    assert(gen.status === 201, `生成 SSH 密钥失败: ${gen.status} ${JSON.stringify(gen.data)}`);
    assert(String(gen.data.publicKey).startsWith('ssh-ed25519 '), `公钥格式不正确: ${gen.data.publicKey}`);
    assert(String(gen.data.fingerprint).startsWith('SHA256:'), `指纹格式不正确: ${gen.data.fingerprint}`);
    assert(gen.data.credential.hasSecret === true, 'hasSecret 应为 true');
    assert(gen.data.credential.publicKey === gen.data.publicKey, 'DTO 中应包含公钥');
    assert(!JSON.stringify(gen.data).includes('BEGIN OPENSSH PRIVATE KEY'), '响应不应包含私钥');
    const generatedId = gen.data.credential.id;

    const rsa = await api('POST', '/api/credentials/generate-ssh-key', {
      name: 'e2e-generated-rsa',
      keyType: 'rsa',
      bits: 2048,
      passphrase: 'rsa-pass',
    });
    assert(rsa.status === 201, `生成 RSA 密钥失败: ${rsa.status} ${JSON.stringify(rsa.data)}`);
    assert(String(rsa.data.publicKey).startsWith('ssh-rsa '), `RSA 公钥格式不正确: ${rsa.data.publicKey}`);

    const list = await api('GET', '/api/credentials');
    const generated = list.data.credentials.find((c: any) => c.id === generatedId);
    assert(generated?.publicKey === gen.data.publicKey, '列表应返回生成凭据的公钥');

    const renamed = await api('PUT', `/api/credentials/${generatedId}`, { name: 'e2e-generated-renamed' });
    assert(renamed.status === 200, '重命名生成凭据失败');
    assert(renamed.data.credential.publicKey === gen.data.publicKey, '重命名后公钥应保留');
    await api('DELETE', `/api/credentials/${generatedId}`);
    await api('DELETE', `/api/credentials/${rsa.data.credential.id}`);
  });

  await test('凭据：非法 SSH 私钥保存时给出 publicKeyWarning', async () => {
    const bad = await api('POST', '/api/credentials', {
      name: 'e2e-bad-key',
      type: 'ssh_key',
      secret: 'this-is-not-a-private-key',
    });
    assert(bad.status === 201, `非法私钥也应保存但带警告: ${bad.status} ${JSON.stringify(bad.data)}`);
    assert(bad.data.credential.publicKey === null, '非法私钥不应有公钥');
    assert(typeof bad.data.publicKeyWarning === 'string' && bad.data.publicKeyWarning.length > 0, '应有警告信息');
    await api('DELETE', `/api/credentials/${bad.data.credential.id}`);
  });

  await test('凭据：创建后不回显密钥，可用于引用', async () => {
    const secret = '-----BEGIN OPENSSH PRIVATE KEY-----\ne2e-fake-key\n-----END OPENSSH PRIVATE KEY-----\n';
    const create = await api('POST', '/api/credentials', {
      name: 'e2e-key',
      type: 'ssh_key',
      username: null,
      secret,
      passphrase: 'pw',
    });
    assert(create.status === 201, `创建凭据失败: ${JSON.stringify(create.data)}`);
    const id = create.data.credential.id;
    assert(create.data.credential.hasSecret === true, 'hasSecret 应为 true');
    assert(!JSON.stringify(create.data).includes('BEGIN OPENSSH'), '接口不应回显私钥');

    const list = await api('GET', '/api/credentials');
    assert(!JSON.stringify(list.data).includes('BEGIN OPENSSH'), '列表不应回显私钥');

    const update = await api('PUT', `/api/credentials/${id}`, { name: 'e2e-key-renamed' });
    assert(update.status === 200, '更新凭据失败');
    assert(update.data.credential.name === 'e2e-key-renamed', '凭据名称未更新');

    const del = await api('DELETE', `/api/credentials/${id}`);
    assert(del.status === 200, '删除凭据失败');
  });

  await test('运行记录：列表、过滤与分页可用', async () => {
    const list = await api('GET', '/api/runs?limit=5&offset=0');
    assert(list.status === 200, `运行列表失败: ${list.status}`);
    assert(list.data.total > 0, '运行记录总数应大于 0');
    assert(list.data.runs.length <= 5, '分页 limit 未生效');
    assert(list.data.runs[0].log === undefined, '列表不应包含完整日志');

    const filtered = await api('GET', `/api/runs?itemId=${syncItemId}&status=conflict`);
    assert(filtered.status === 200, '过滤查询失败');
    assert(filtered.data.total >= 1, '应能查到冲突记录');
    assert(filtered.data.runs.every((r: any) => r.status === 'conflict' && r.itemId === syncItemId), '过滤条件未生效');

    const detail = await api('GET', `/api/runs/${conflictRunId}`);
    assert(typeof detail.data.run.log === 'string' && detail.data.run.log.length > 0, '详情应包含 git 日志');
  });

  await test('同步项：编辑、停用与删除', async () => {
    const detail = await api('GET', `/api/items/${syncItemId}`);
    const item = detail.data.item;
    const update = await api('PUT', `/api/items/${syncItemId}`, {
      name: 'e2e-sync-renamed',
      sourceUrl: item.sourceUrl,
      targetUrl: item.targetUrl,
      branches: 'main',
      syncTags: false,
      intervalSeconds: 600,
      enabled: true,
      sourceCredentialId: null,
      targetCredentialId: null,
      alertEmails: '',
    });
    assert(update.status === 200, `更新失败: ${JSON.stringify(update.data)}`);
    assert(update.data.item.name === 'e2e-sync-renamed', '名称未更新');
    assert(update.data.item.alertEmails === null, '空告警邮箱应归一为 null');

    const toggle = await api('POST', `/api/items/${syncItemId}/toggle`);
    assert(toggle.status === 200 && toggle.data.item.enabled === false, '停用失败');

    const del = await api('DELETE', `/api/items/${syncItemId}`);
    assert(del.status === 200, '删除失败');
    const missing = await api('GET', `/api/items/${syncItemId}`);
    assert(missing.status === 404, `删除后应 404，实际 ${missing.status}`);
  });

  await test('Web 静态资源：首页可访问', async () => {
    const res = await fetch(`${BASE}/`);
    const html = await res.text();
    assert(res.status === 200, `首页返回 ${res.status}`);
    assert(/<div id="root">|<div id="app">/.test(html), '首页缺少挂载节点');
    assert(/Git Sync/.test(html), '首页缺少标题');
    const fallback = await fetch(`${BASE}/items/new`, { headers: { Accept: 'text/html' } });
    assert(fallback.status === 200, `SPA fallback 失败: ${fallback.status}`);
  });

  await test('健康检查与调度器状态', async () => {
    const health = await fetch(`${BASE}/api/health`);
    assert(health.status === 200, 'health 失败');
    const data: any = await health.json();
    assert(data.ok === true, 'health.ok 应为 true');
    const settings = await api('GET', '/api/settings');
    assert(settings.status === 200, '设置读取失败');
    assert(settings.data.schedulerRunning === true, '调度器应处于运行状态');
    assert(typeof settings.data.dataDir === 'string', '设置应返回数据目录');
  });

  // Wait for a scheduled (interval) run? Interval is >= 10s; optional quick check.
  await test('调度器：短间隔同步项会被自动执行', async () => {
    const res = await api('POST', '/api/items', {
      name: 'e2e-scheduled',
      sourceUrl: sourceBare,
      targetUrl: targetBare,
      ...itemSettings,
      intervalSeconds: 10,
    });
    assert(res.status === 201, '创建定时项失败');
    const itemId = res.data.item.id;
    const deadline = Date.now() + 45_000;
    let sawRun = false;
    while (Date.now() < deadline && !sawRun) {
      const runs = await api('GET', `/api/runs?itemId=${itemId}&limit=5`);
      if (runs.status === 200 && runs.data.total > 0) {
        sawRun = runs.data.runs.some((r: any) => r.status !== 'running' && r.status !== 'failed');
      }
      if (!sawRun) await sleep(1000);
    }
    assert(sawRun, '定时调度未在 45 秒内触发成功运行');
    await api('DELETE', `/api/items/${itemId}`);
  });

  await test('健康检查：并发手动触发被拒绝（already_running）', async () => {
    const res = await api('POST', '/api/items', {
      name: 'e2e-busy',
      sourceUrl: path.join(GIT_DIR, 'missing-busy.git'),
      targetUrl: null,
      ...itemSettings,
    });
    const itemId = res.data.item.id;
    const first = await api('POST', `/api/items/${itemId}/run`);
    assert(first.status === 202, '第一次触发应入队');
    const second = await api('POST', `/api/items/${itemId}/run`);
    assert(second.status === 409, `重复触发应 409，实际 ${second.status}`);
    await waitForRun(Number(first.data.runId));
    await api('DELETE', `/api/items/${itemId}`);
  });

  /* ---------------------------------------------------------------- */
  /* Extra scenario groups                                             */
  /* ---------------------------------------------------------------- */

  await runSyncExtraScenarios();
  await runRecoveryScenarios();
  await runAuthAndStaticScenarios();

  /* ---------------------------------------------------------------- */
  /* Summary                                                           */
  /* ---------------------------------------------------------------- */

  const failed = results.filter((r) => !r.ok);
  console.log('\n================ E2E 结果 ================');
  console.log(`通过 ${results.length - failed.length}/${results.length}`);
  for (const item of failed) {
    console.log(`  ✘ ${item.name}\n    ${item.error}`);
  }
  const serverOutput = primaryServer().output();
  if (serverOutput.trim().length > 0) {
    console.log('\n--- 服务端输出（最近 60 行）---');
    console.log(serverOutput.trim().split('\n').slice(-60).join('\n'));
  }
  if (failed.length > 0) {
    console.log(`\n临时目录保留以便排查: ${ROOT}`);
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error('E2E 致命错误:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    const allPassed = results.length > 0 && results.every((r) => r.ok);
    await stopAllServers().catch(() => undefined);
    await stopSmtp().catch(() => undefined);
    if (allPassed) {
      fs.rmSync(ROOT, { recursive: true, force: true });
    } else if (!fs.existsSync(ROOT)) {
      // Nothing to keep.
    } else {
      console.log(`临时目录保留以便排查: ${ROOT}`);
    }
  });
