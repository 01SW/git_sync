/**
 * Adversarial: misc engine hardening - local path normalisation, stale tags
 * after a source url change, command timeouts and concurrent runs on the same
 * per-item repository directory.
 */
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitEngine } from '../../src/server/git/engine.js';
import type { SyncEngineContext } from '../../src/server/git/types.js';
import { resolveLocalRepoUrl } from '../../src/server/git/util.js';
import {
  cleanupSuiteDir,
  cloneRepo,
  commitFile,
  commitFiles,
  createLogCollector,
  git,
  headSha,
  initBareRepo,
  listBranches,
  listTags,
  makeRepo,
  makeSuiteDir,
  makeSyncContext,
  revParse,
  tagRepo,
} from './helpers.js';

let suite: string;
const engine = createGitEngine();

beforeAll(async () => {
  suite = await makeSuiteDir('misc');
});

afterAll(async () => {
  await cleanupSuiteDir(suite);
});

function syncContext(
  name: string,
  sourceUrl: string,
  targetUrl: string,
  overrides: Partial<SyncEngineContext> = {},
): SyncEngineContext {
  return makeSyncContext({
    itemId: 81,
    sourceUrl,
    targetUrl,
    repoDir: path.join(suite, name, 'repos', '81'),
    ...overrides,
  });
}

describe('resolveLocalRepoUrl', () => {
  it('resolves local paths but leaves urls and scp remotes untouched', () => {
    expect(resolveLocalRepoUrl('/abs/repo.git')).toBe('/abs/repo.git');
    expect(resolveLocalRepoUrl('./relative/repo')).toBe(path.resolve('./relative/repo'));
    expect(resolveLocalRepoUrl('relative/repo')).toBe(path.resolve('relative/repo'));
    expect(resolveLocalRepoUrl('file:///abs/repo.git')).toBe('file:///abs/repo.git');
    expect(resolveLocalRepoUrl('https://example.com/group/repo.git')).toBe(
      'https://example.com/group/repo.git',
    );
    expect(resolveLocalRepoUrl('ssh://git@example.com/group/repo.git')).toBe(
      'ssh://git@example.com/group/repo.git',
    );
    expect(resolveLocalRepoUrl('git@example.com:group/repo.git')).toBe(
      'git@example.com:group/repo.git',
    );
    expect(resolveLocalRepoUrl('  /abs/repo.git  ')).toBe('/abs/repo.git');
  });
});

describe('relative local repository paths', () => {
  it('syncs a source given as a relative path from the process cwd', async () => {
    const source = makeRepo(path.join(suite, 'rel-src'));
    const sourceSha = commitFile(source, 'a.txt', 'one\n', 'one');
    const target = initBareRepo(path.join(suite, 'rel-target.git'));
    const relativeSource = path.relative(process.cwd(), source);
    expect(relativeSource.startsWith('test/')).toBe(true);

    const result = await engine.run(syncContext('rel', relativeSource, target));

    expect(result.status).toBe('success');
    expect(result.branches[0]?.action).toBe('created');
    expect(listBranches(target)).toEqual(['main']);
    expect(revParse(target, 'refs/heads/main')).toBe(sourceSha);
  });
});

describe('source url change', () => {
  it('does not push tags that only existed in the previous source', async () => {
    const sourceA = makeRepo(path.join(suite, 'switch-src-a'));
    commitFile(sourceA, 'a.txt', 'one\n', 'one');
    tagRepo(sourceA, 'vA');
    const target = initBareRepo(path.join(suite, 'switch-target.git'));

    // First run: tags disabled, so vA is fetched locally but never pushed.
    const first = await engine.run(
      syncContext('switch', sourceA, target, { syncTags: false }),
    );
    expect(first.status).toBe('success');
    expect(listTags(target)).toEqual([]);

    // New source: a clone of A plus a new commit, without vA but with vB.
    const sourceB = cloneRepo(sourceA, path.join(suite, 'switch-src-b'));
    commitFile(sourceB, 'a.txt', 'one\ntwo\n', 'two');
    git(sourceB, 'tag', '-d', 'vA');
    tagRepo(sourceB, 'vB');
    const newMain = headSha(sourceB);

    const collector = createLogCollector();
    const second = await engine.run(
      syncContext('switch', sourceB, target, { syncTags: true, onLog: collector.onLog }),
    );

    expect(second.status).toBe('success');
    expect(second.branches[0]?.action).toBe('fast_forward');
    expect(revParse(target, 'refs/heads/main')).toBe(newMain);
    // Only the new source's tag may reach the target.
    expect(listTags(target)).toEqual(['vB']);
    expect(second.tags).toEqual({ pushed: 1, total: 1 });
    expect(second.log).toContain('源仓库地址已变更');
    expect(second.log).toContain('旧源仓库本地标签');
    // The stale tag must not even be mentioned as pushed.
    expect(collector.lines.join('\n')).not.toContain('标签 vA：已推送');
  });
});

describe('engine-level timeout', () => {
  it('fails a hung http remote within the configured timeout', async () => {
    // A server that accepts connections but never answers.
    const server: Server = createServer(() => {
      // Intentionally never respond.
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const sourceUrl = `http://127.0.0.1:${port}/hung.git`;
    const target = initBareRepo(path.join(suite, 'timeout-target.git'));

    try {
      const started = Date.now();
      const result = await engine.run(
        syncContext('timeout', sourceUrl, target, { timeoutMs: 700 }),
      );
      const elapsed = Date.now() - started;

      expect(result.status).toBe('failed');
      expect(result.error ?? '').toMatch(/超时/);
      expect(result.log).toMatch(/超时/);
      expect(elapsed).toBeLessThan(20_000);
      expect(listBranches(target)).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('concurrent runs on the same repository directory', () => {
  it('never throws and leaves the target consistent', async () => {
    const source = makeRepo(path.join(suite, 'concurrent-src'));
    const sourceSha = commitFile(source, 'a.txt', 'one\n', 'one');
    const target = initBareRepo(path.join(suite, 'concurrent-target.git'));
    const ctx = syncContext('concurrent', source, target);

    const [first, second] = await Promise.all([engine.run(ctx), engine.run(ctx)]);

    for (const result of [first, second]) {
      expect(['success', 'failed']).toContain(result.status);
      expect(typeof result.log).toBe('string');
    }
    // At least one run must have done the work; the target must end up correct.
    expect([first, second].some((result) => result.status === 'success')).toBe(true);
    expect(listBranches(target)).toEqual(['main']);
    expect(revParse(target, 'refs/heads/main')).toBe(sourceSha);
  });
});
