import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitEngine } from '../../src/server/git/engine.js';
import type { SyncEngineContext } from '../../src/server/git/types.js';
import {
  cleanupSuiteDir,
  commitFile,
  commitFiles,
  createBranch,
  checkoutBranch,
  fileUrl,
  git,
  headSha,
  makeRepo,
  makeSuiteDir,
  makeSyncContext,
  tagRepo,
} from './helpers.js';

let suite: string;
const engine = createGitEngine();

beforeAll(async () => {
  suite = await makeSuiteDir('backup');
});

afterAll(async () => {
  await cleanupSuiteDir(suite);
});

function backupRepoDir(name: string): string {
  return path.join(suite, name, 'repos', '42');
}

function backupContext(
  name: string,
  sourceUrl: string,
  overrides: Partial<SyncEngineContext> = {},
): SyncEngineContext {
  return makeSyncContext({
    itemId: 42,
    mode: 'backup',
    sourceUrl,
    targetUrl: null,
    repoDir: backupRepoDir(name),
    ...overrides,
  });
}

function mirrorPath(repoDir: string): string {
  return path.join(repoDir, 'mirror.git');
}

function mirrorRefs(repoDir: string): string[] {
  const mirror = mirrorPath(repoDir);
  const out = git(path.dirname(mirror), '--git-dir', mirror, 'for-each-ref', '--format=%(refname)');
  return out.split(/\r?\n/).filter((line) => line.length > 0);
}

function mirrorRefSha(repoDir: string, ref: string): string {
  const mirror = mirrorPath(repoDir);
  return git(path.dirname(mirror), '--git-dir', mirror, 'rev-parse', ref);
}

function mirrorOriginUrl(repoDir: string): string {
  const mirror = mirrorPath(repoDir);
  return git(path.dirname(mirror), '--git-dir', mirror, 'remote', 'get-url', 'origin');
}

describe('backup mode', () => {
  it('clones the source as a bare mirror on the first run', async () => {
    const source = makeRepo(path.join(suite, 'src-first'));
    commitFiles(source, { 'README.md': '# hello\n' }, 'initial commit');
    commitFile(source, 'app.ts', 'export const a = 1;\n', 'add app');
    createBranch(source, 'dev');
    commitFile(source, 'dev.txt', 'dev\n', 'dev commit');
    checkoutBranch(source, 'main');
    tagRepo(source, 'v1.0.0', { annotated: true, message: 'release 1.0.0' });
    tagRepo(source, 'v1.0.0-light');

    const mainSha = headSha(source);
    const repoDir = backupRepoDir('first');
    const result = await engine.run(backupContext('first', source));

    expect(result.status).toBe('success');
    expect(result.mode).toBe('backup');
    expect(result.sourceChanged).toBe(true);
    expect(result.summary).toContain('镜像备份已创建');
    expect(result.backup).toEqual({ headSha: mainSha, headBranch: 'main', refCount: 4 });
    expect(result.tags).toEqual({ pushed: 0, total: 2 });
    expect(result.branches).toEqual([]);
    expect(result.log).toContain('$ git clone --mirror');
    expect(result.log).toContain('镜像备份完成');

    expect(existsSync(mirrorPath(repoDir))).toBe(true);
    expect(mirrorRefSha(repoDir, 'refs/heads/main')).toBe(mainSha);
    expect(mirrorRefs(repoDir)).toContain('refs/heads/dev');
    expect(mirrorRefs(repoDir)).toContain('refs/tags/v1.0.0');
    expect(mirrorRefs(repoDir)).toContain('refs/tags/v1.0.0-light');
  });

  it('updates the mirror incrementally and detects new refs and tags', async () => {
    const source = makeRepo(path.join(suite, 'src-inc'));
    commitFile(source, 'a.txt', 'one\n', 'initial');
    const repoDir = backupRepoDir('incremental');
    const first = await engine.run(backupContext('incremental', source));
    expect(first.status).toBe('success');
    expect(first.sourceChanged).toBe(true);

    commitFile(source, 'a.txt', 'one\ntwo\n', 'second');
    createBranch(source, 'feature/login');
    commitFile(source, 'login.ts', 'login\n', 'feature');
    checkoutBranch(source, 'main');
    tagRepo(source, 'v2.0.0');

    const second = await engine.run(backupContext('incremental', source));
    const newMainSha = headSha(source);
    expect(second.status).toBe('success');
    expect(second.sourceChanged).toBe(true);
    expect(second.summary).toContain('镜像备份已更新');
    expect(second.backup?.headSha).toBe(newMainSha);
    expect(second.tags.total).toBe(1);
    expect(mirrorRefSha(repoDir, 'refs/heads/main')).toBe(newMainSha);
    expect(mirrorRefs(repoDir)).toContain('refs/heads/feature/login');
    expect(mirrorRefs(repoDir)).toContain('refs/tags/v2.0.0');

    const third = await engine.run(backupContext('incremental', source));
    expect(third.status).toBe('success');
    expect(third.sourceChanged).toBe(false);
    expect(third.summary).toBe('镜像无变更');
  });

  it('updates the origin url when the configured source changes', async () => {
    const firstSource = makeRepo(path.join(suite, 'src-origin-a'));
    commitFile(firstSource, 'a.txt', 'a\n', 'a');
    const repoDir = backupRepoDir('origin-change');
    const first = await engine.run(backupContext('origin-change', firstSource));
    expect(first.status).toBe('success');

    const secondSource = makeRepo(path.join(suite, 'src-origin-b'));
    commitFile(secondSource, 'b.txt', 'b\n', 'b');
    const secondSha = headSha(secondSource);

    const second = await engine.run(backupContext('origin-change', secondSource));
    expect(second.status).toBe('success');
    expect(second.backup?.headSha).toBe(secondSha);
    expect(mirrorOriginUrl(repoDir)).toBe(secondSource);
    expect(mirrorRefSha(repoDir, 'refs/heads/main')).toBe(secondSha);
  });

  it('backs up file:// urls without credentials', async () => {
    const source = makeRepo(path.join(suite, 'src-file-url'));
    commitFile(source, 'a.txt', 'a\n', 'a');
    const result = await engine.run(backupContext('file-url', fileUrl(source)));
    expect(result.status).toBe('success');
    expect(result.backup?.headSha).toBe(headSha(source));
  });

  it('fails gracefully when the source repository does not exist', async () => {
    const result = await engine.run(
      backupContext('missing-source', path.join(suite, 'does-not-exist.git')),
    );
    expect(result.status).toBe('failed');
    expect(result.summary).toBe('拉取源仓库失败');
    expect(result.error && result.error.length > 0).toBe(true);
    expect(result.log).toContain('$ git clone --mirror');
    expect(result.backup).toBeUndefined();
  });

  it('never leaks credentials embedded in the source url', async () => {
    const result = await engine.run(
      backupContext('redaction', 'https://user:s3cr3t-token-value@127.0.0.1:1/group/repo.git', {
        timeoutMs: 20_000,
      }),
    );
    expect(result.status).toBe('failed');
    expect(result.log).not.toContain('s3cr3t-token-value');
    expect(result.log).toContain('https://***@127.0.0.1:1/group/repo.git');
    expect(result.error ?? '').not.toContain('s3cr3t-token-value');
  });
});

