/**
 * Seed demo data for UI verification / screenshots.
 *
 * Prerequisites: the server is running (default 127.0.0.1:8080) with
 * ADMIN_PASSWORD set. Real git repos are created under test/tmp/ui-demo so the
 * dashboard shows genuine success / conflict / failed / never-run states.
 *
 * Usage: ADMIN_PASSWORD=xxx pnpm demo:seed
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
const PASSWORD = process.env.ADMIN_PASSWORD ?? 'ui-demo-pass';
const ROOT = path.resolve('test/tmp/ui-demo');
const GIT = path.join(ROOT, 'git');

let cookie = '';

function git(args: string[], cwd?: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'demo',
      GIT_AUTHOR_EMAIL: 'demo@test.local',
      GIT_COMMITTER_NAME: 'demo',
      GIT_COMMITTER_EMAIL: 'demo@test.local',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function commit(repo: string, file: string, text: string, message: string): void {
  write(path.join(repo, file), text);
  git(['add', '-A'], repo);
  git(['commit', '-q', '-m', message], repo);
}

async function api(method: string, apiPath: string, body?: unknown): Promise<any> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${BASE}${apiPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) {
    const match = /gs_session=([^;]+)/.exec(setCookie);
    if (match) cookie = `gs_session=${match[1]}`;
  }
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`${method} ${apiPath} -> ${res.status}: ${text}`);
  return data;
}

async function apiRaw(method: string, apiPath: string, body?: unknown): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${BASE}${apiPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

async function waitForRunFinish(runId: number, timeoutMs = 120_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await api('GET', `/api/runs/${runId}`);
    if (run.run.status !== 'running') return run.run;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`运行 #${runId} 超时`);
}

async function waitForItemIdle(itemId: number, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const item = await api('GET', `/api/items/${itemId}`);
    if (item.item.lastStatus !== 'running') return;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

/** Trigger a manual run; when the scheduler already picked it up, wait and retry. */
async function triggerRun(itemId: number): Promise<void> {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const res = await apiRaw('POST', `/api/items/${itemId}/run`);
    if (res.status === 202) {
      await waitForRunFinish(Number(res.data.runId));
      return;
    }
    if (res.status === 409) {
      await waitForItemIdle(itemId);
      continue;
    }
    throw new Error(`触发运行失败 #${itemId}: ${res.status} ${JSON.stringify(res.data)}`);
  }
  throw new Error(`触发运行超时 #${itemId}`);
}

function makeRepos(): { sourceBare: string; targetBare: string; seed: string; conflictSource: string; conflictTarget: string } {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(GIT, { recursive: true });

  const sourceBare = path.join(GIT, 'blog-source.git');
  const targetBare = path.join(GIT, 'blog-target.git');
  git(['init', '--bare', '-q', '--initial-branch=main', sourceBare]);
  git(['init', '--bare', '-q', '--initial-branch=main', targetBare]);
  const seed = path.join(GIT, 'blog-seed');
  git(['clone', '-q', sourceBare, seed]);
  git(['config', 'user.name', 'demo'], seed);
  git(['config', 'user.email', 'demo@test.local'], seed);
  commit(seed, 'README.md', '# Demo Blog\n\nA demo repository.\n', 'docs: init readme');
  commit(seed, 'posts/hello-world.md', '# Hello World\n', 'post: hello world');
  git(['tag', 'v1.0.0'], seed);
  git(['push', '-q', 'origin', 'main', '--tags'], seed);

  const conflictSource = path.join(GIT, 'docs-source.git');
  const conflictTarget = path.join(GIT, 'docs-target.git');
  git(['init', '--bare', '-q', '--initial-branch=main', conflictSource]);
  git(['init', '--bare', '-q', '--initial-branch=main', conflictTarget]);
  const cseed = path.join(GIT, 'docs-seed');
  git(['clone', '-q', conflictSource, cseed]);
  git(['config', 'user.name', 'demo'], cseed);
  git(['config', 'user.email', 'demo@test.local'], cseed);
  commit(cseed, 'guide.md', '# Guide\n\nline one\nline two\n', 'docs: init guide');
  git(['push', '-q', 'origin', 'main'], cseed);

  // First sync so the target exists, then diverge both sides.
  return { sourceBare, targetBare, seed, conflictSource, conflictTarget };
}

async function main(): Promise<void> {
  console.log(`Seeding demo data into ${BASE} ...`);
  const { sourceBare, targetBare, conflictSource, conflictTarget } = makeRepos();

  await api('POST', '/api/auth/login', { password: PASSWORD });

  // Credentials (display only; local repos need no auth).
  // One server-generated SSH key pair (public key shown in the UI for deployment).
  const ssh = await api('POST', '/api/credentials/generate-ssh-key', {
    name: 'GitHub 部署密钥',
    keyType: 'ed25519',
    comment: 'git-sync@demo',
  });
  await api('POST', '/api/credentials', {
    name: 'GitLab HTTPS Token',
    type: 'https_token',
    username: 'oauth2',
    secret: 'glpat-demo-token-not-real',
  });

  // 1) A successfully synced source -> target item.
  const syncItem = await api('POST', '/api/items', {
    name: '博客仓库同步',
    sourceUrl: sourceBare,
    targetUrl: targetBare,
    branches: '*',
    syncTags: true,
    intervalSeconds: 300,
    enabled: true,
    sourceCredentialId: null,
    targetCredentialId: null,
    alertEmails: 'dev@example.com',
  });
  await triggerRun(syncItem.item.id);

  // 2) A local mirror backup item.
  const backupItem = await api('POST', '/api/items', {
    name: '内部工具库（本地备份）',
    sourceUrl: sourceBare,
    targetUrl: null,
    branches: '*',
    syncTags: true,
    intervalSeconds: 3600,
    enabled: true,
    sourceCredentialId: ssh.credential.id,
    targetCredentialId: null,
    alertEmails: 'ops@example.com',
  });
  await triggerRun(backupItem.item.id);

  // 3) A failing item (source does not exist) -> failed state + alert attempt.
  const failingItem = await api('POST', '/api/items', {
    name: '旧版文档镜像',
    sourceUrl: path.join(GIT, 'missing-legacy.git'),
    targetUrl: null,
    branches: '*',
    syncTags: true,
    intervalSeconds: 900,
    enabled: true,
    sourceCredentialId: null,
    targetCredentialId: null,
    alertEmails: 'oncall@example.com',
  });
  await triggerRun(failingItem.item.id);

  // 4) A disabled item that never ran.
  await api('POST', '/api/items', {
    name: '实验分支同步（已暂停）',
    sourceUrl: sourceBare,
    targetUrl: targetBare,
    branches: 'main,release/*',
    syncTags: false,
    intervalSeconds: 1800,
    enabled: false,
    sourceCredentialId: null,
    targetCredentialId: null,
    alertEmails: '',
  });

  // 5) Create a merge conflict: target diverges, then source commits.
  const conflictItem = await api('POST', '/api/items', {
    name: '文档仓库同步',
    sourceUrl: conflictSource,
    targetUrl: conflictTarget,
    branches: '*',
    syncTags: true,
    intervalSeconds: 600,
    enabled: true,
    sourceCredentialId: null,
    targetCredentialId: null,
    alertEmails: 'docs-team@example.com',
  });
  await triggerRun(conflictItem.item.id);

  const targetWork = path.join(GIT, 'docs-target-work');
  git(['clone', '-q', conflictTarget, targetWork]);
  git(['config', 'user.name', 'demo'], targetWork);
  git(['config', 'user.email', 'demo@test.local'], targetWork);
  commit(targetWork, 'guide.md', '# Guide\n\ntarget edit\nline two\n', 'docs: target side edit');
  git(['push', '-q', 'origin', 'main'], targetWork);

  const cseed = path.join(GIT, 'docs-seed');
  commit(cseed, 'guide.md', '# Guide\n\nsource edit\nline two\n', 'docs: source side edit');
  git(['push', '-q', 'origin', 'main'], cseed);
  await triggerRun(conflictItem.item.id);

  // Settings for the settings page.
  await api('PUT', '/api/settings', {
    smtp: {
      host: 'smtp.example.com',
      port: 465,
      secure: true,
      user: 'git-sync@example.com',
      from: 'Git Sync <git-sync@example.com>',
      password: 'demo-smtp-password',
    },
    defaultAlertEmails: 'ops@example.com, dev@example.com',
    alertCooldownMinutes: 30,
    recoveryEmailEnabled: true,
    maxConcurrentRuns: 2,
    runRetentionDays: 30,
    gitTimeoutSeconds: 600,
  });

  // Give the scheduler a moment to settle any queued runs, then print a summary.
  for (const item of [syncItem, backupItem, failingItem, conflictItem]) {
    await waitForItemIdle(item.item.id).catch(() => undefined);
  }

  const items = await api('GET', '/api/items');
  console.log('\nDemo items:');
  for (const item of items.items) {
    console.log(`  #${item.id}  ${item.name}  status=${item.lastStatus}  target=${item.targetUrl ?? '本地备份'}`);
  }
  console.log(`\nDone. Open ${BASE} and log in with the ADMIN_PASSWORD you started the server with.`);
}

main().catch((err) => {
  console.error('Seed failed:', err);
  process.exitCode = 1;
});
