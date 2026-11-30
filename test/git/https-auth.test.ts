/**
 * End-to-end HTTPS username+token authentication against a local smart HTTP git
 * server that enforces HTTP Basic auth (401 + WWW-Authenticate), exactly like
 * GitHub/GitLab do.
 *
 * This exercises the real credential path: git receives a 401, invokes the
 * GIT_ASKPASS helper materialised by `prepareGitAuth`, retries and succeeds.
 */
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitEngine } from '../../src/server/git/engine.js';
import type { GitAuth } from '../../src/server/git/types.js';
import type { SyncEngineContext } from '../../src/server/git/types.js';
import { startHttpGitServer } from './http-auth-server.js';
import type { HttpGitServer } from './http-auth-server.js';
import {
  cleanupSuiteDir,
  commitFile,
  commitFiles,
  createBranch,
  createLogCollector,
  git,
  initBareRepo,
  listBranches,
  makeRepo,
  makeSuiteDir,
  makeSyncContext,
  makeTestConnectionContext,
  revParse,
} from './helpers.js';

const USERNAME = 'gituser';
const PASSWORD = 'token-abc-123-xyz';

let suite: string;
let server: HttpGitServer;
let sourceRepo: string;
let targetRepo: string;
let sourceUrl: string;
let targetUrl: string;
let emptyTargetUrl: string;
const engine = createGitEngine();

function tokenAuth(password = PASSWORD): GitAuth {
  return { type: 'https_token', username: USERNAME, password };
}

beforeAll(async () => {
  suite = await makeSuiteDir('https-auth');
  const httpRoot = path.join(suite, 'http-root');
  sourceRepo = initBareRepo(path.join(httpRoot, 'source.git'));
  targetRepo = initBareRepo(path.join(httpRoot, 'target.git'));
  // Pushing over HTTP is disabled by default by git http-backend.
  git(targetRepo, 'config', 'http.receivepack', 'true');
  const emptyTarget = initBareRepo(path.join(httpRoot, 'empty-target.git'));
  git(emptyTarget, 'config', 'http.receivepack', 'true');

  // Seed the source through a local push so no HTTP is needed during setup.
  const seed = makeRepo(path.join(suite, 'seed'));
  commitFiles(seed, { 'README.md': '# hello\n' }, 'initial commit');
  createBranch(seed, 'dev');
  commitFile(seed, 'dev.txt', 'dev\n', 'dev work');
  git(seed, 'push', '-q', sourceRepo, 'main', 'dev');

  server = await startHttpGitServer({ rootDir: httpRoot, username: USERNAME, password: PASSWORD });
  sourceUrl = server.repoUrl('source.git');
  targetUrl = server.repoUrl('target.git');
  emptyTargetUrl = server.repoUrl('empty-target.git');
});

afterAll(async () => {
  if (server) await server.close();
  if (suite) await cleanupSuiteDir(suite);
});

function syncContext(name: string, overrides: Partial<SyncEngineContext> = {}): SyncEngineContext {
  return makeSyncContext({
    itemId: 11,
    mode: 'sync',
    sourceUrl,
    targetUrl,
    sourceAuth: tokenAuth(),
    targetAuth: tokenAuth(),
    repoDir: path.join(suite, name, 'repos', '11'),
    ...overrides,
  });
}

describe('HTTPS token authentication over a real Basic-auth smart HTTP server', () => {
  it('fetches and pushes with the correct username and token', async () => {
    const collector = createLogCollector();
    const result = await engine.run(syncContext('ok', { onLog: collector.onLog }));

    expect(result.status).toBe('success');
    expect(result.branches.map((entry) => entry.action)).toEqual(['created', 'created']);
    expect(listBranches(targetRepo).sort()).toEqual(['dev', 'main']);
    expect(revParse(targetRepo, 'refs/heads/main')).toBe(revParse(sourceRepo, 'refs/heads/main'));
    // The credential was actually exercised (401 then retried with askpass).
    expect(server.unauthorizedCount).toBeGreaterThan(0);
    expect(server.requestCount).toBeGreaterThan(0);

    // The token must never appear in the persisted log or the progress lines.
    for (const line of collector.lines) expect(line).not.toContain(PASSWORD);
    expect(result.log).not.toContain(PASSWORD);
    expect(result.log).toContain('fetch --prune --tags source');
    // Credential helper is explicitly disabled for authenticated commands.
    expect(result.log).toContain('$ git -c credential.helper= fetch --prune --tags source');

    // A second run is stable and needs no push.
    const again = await engine.run(syncContext('ok'));
    expect(again.status).toBe('success');
    expect(again.summary).toBe('无变更');
    expect(again.branches.every((entry) => entry.action === 'up_to_date')).toBe(true);
  });

  it('fails with a readable authentication error when the token is wrong', async () => {
    const collector = createLogCollector();
    const result = await engine.run(
      syncContext('bad-token', {
        targetAuth: tokenAuth('definitely-wrong-token'),
        onLog: collector.onLog,
      }),
    );

    expect(result.status).toBe('failed');
    expect(result.error ?? '').toMatch(/认证|鉴权|Authentication|Unauthorized|401/i);
    // The wrong token must be redacted from the log/error and progress lines.
    expect(result.log).not.toContain('definitely-wrong-token');
    expect(result.error ?? '').not.toContain('definitely-wrong-token');
    for (const line of collector.lines) expect(line).not.toContain('definitely-wrong-token');
    expect(result.summary).toContain('拉取目标仓库失败');
  });

  it('reports testConnection ok:false for wrong credentials', async () => {
    const wrong = tokenAuth('wrong-token-value');
    const result = await engine.testConnection(
      makeTestConnectionContext({
        sourceUrl,
        sourceAuth: wrong,
        targetUrl,
        targetAuth: wrong,
        workDir: path.join(suite, 'connection', 'work'),
        timeoutMs: 30_000,
      }),
    );

    expect(result.source.ok).toBe(false);
    expect(result.source.message).toMatch(/认证|鉴权|Authentication|Unauthorized|连接失败/i);
    expect(result.target?.ok).toBe(false);
    expect(result.source.message).not.toContain('wrong-token-value');
  });

  it('reports testConnection ok:true and branches with correct credentials', async () => {
    const result = await engine.testConnection(
      makeTestConnectionContext({
        sourceUrl,
        sourceAuth: tokenAuth(),
        targetUrl: emptyTargetUrl,
        targetAuth: tokenAuth(),
        workDir: path.join(suite, 'connection', 'work-ok'),
        timeoutMs: 30_000,
      }),
    );

    expect(result.source.ok).toBe(true);
    expect([...(result.source.branches ?? [])].sort()).toEqual(['dev', 'main']);
    expect(result.target?.ok).toBe(true);
    expect(result.target?.message).toBe('目标仓库为空，将作为新仓库推送');
  });
});
