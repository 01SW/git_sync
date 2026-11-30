/**
 * Adversarial: tag boundaries and branch filter edge cases.
 */
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitEngine } from '../../src/server/git/engine.js';
import type { SyncEngineContext } from '../../src/server/git/types.js';
import {
  checkoutBranch,
  cleanupSuiteDir,
  commitFile,
  commitFiles,
  createBranch,
  git,
  hasRef,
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
  suite = await makeSuiteDir('tags-filters');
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
    itemId: 51,
    sourceUrl,
    targetUrl,
    repoDir: path.join(suite, name, 'repos', '51'),
    ...overrides,
  });
}

describe('tag boundaries', () => {
  it('syncs newly added lightweight and annotated tags incrementally', async () => {
    const source = makeRepo(path.join(suite, 'tag-inc-src'));
    commitFiles(source, { 'a.txt': 'one\n' }, 'one');
    const target = initBareRepo(path.join(suite, 'tag-inc-target.git'));

    const first = await engine.run(syncContext('tag-inc', source, target));
    expect(first.status).toBe('success');
    expect(first.tags).toEqual({ pushed: 0, total: 0 });

    tagRepo(source, 'v1-light');
    tagRepo(source, 'v1-annotated', { annotated: true, message: 'annotated v1' });
    const second = await engine.run(syncContext('tag-inc', source, target));

    expect(second.status).toBe('success');
    expect(second.tags).toEqual({ pushed: 2, total: 2 });
    expect(listTags(target).sort()).toEqual(['v1-annotated', 'v1-light']);
    expect(git(target, 'cat-file', '-t', 'refs/tags/v1-annotated')).toBe('tag');
    expect(git(target, 'cat-file', '-t', 'refs/tags/v1-light')).toBe('commit');
    // The annotated tag resolves to the same commit as the source tag.
    expect(git(target, 'rev-parse', 'refs/tags/v1-annotated^{commit}')).toBe(
      git(source, 'rev-parse', 'refs/tags/v1-annotated^{commit}'),
    );

    const third = await engine.run(syncContext('tag-inc', source, target));
    expect(third.status).toBe('success');
    expect(third.tags.pushed).toBe(0);
  });

  it('syncs a tag that points at a commit outside any branch', async () => {
    const source = makeRepo(path.join(suite, 'tag-orphan-src'));
    commitFiles(source, { 'a.txt': 'one\n' }, 'one');
    createBranch(source, 'temporary');
    const orphanCommit = commitFile(source, 'orphan.txt', 'orphan\n', 'orphan work');
    checkoutBranch(source, 'main');
    git(source, 'branch', '-D', 'temporary');
    // Tag the now-unreachable commit explicitly (not HEAD, which is main).
    git(source, 'tag', 'orphan-tag', orphanCommit);
    expect(revParse(source, 'refs/tags/orphan-tag')).toBe(orphanCommit);

    const target = initBareRepo(path.join(suite, 'tag-orphan-target.git'));
    const result = await engine.run(syncContext('tag-orphan', source, target));

    expect(result.status).toBe('success');
    expect(result.tags).toEqual({ pushed: 1, total: 1 });
    expect(revParse(target, 'refs/tags/orphan-tag')).toBe(orphanCommit);
    // Only main was synced as a branch; the orphan commit travelled with the tag.
    expect(listBranches(target)).toEqual(['main']);
  });

  it('skips a same-name tag with different content and still reports success', async () => {
    const source = makeRepo(path.join(suite, 'tag-conflict-src'));
    commitFiles(source, { 'a.txt': 'one\n' }, 'one');
    tagRepo(source, 'v1', { annotated: true, message: 'source v1' });
    const target = initBareRepo(path.join(suite, 'tag-conflict-target.git'));
    const first = await engine.run(syncContext('tag-conflict', source, target));
    expect(first.status).toBe('success');
    expect(first.tags.pushed).toBe(1);

    // Re-create the same annotated tag name on the target with different content.
    const mainSha = revParse(target, 'refs/heads/main');
    git(target, 'tag', '-a', '-f', 'v1', '-m', 'target v1', mainSha);
    const conflictingSha = revParse(target, 'refs/tags/v1');
    expect(conflictingSha).not.toBe(revParse(source, 'refs/tags/v1'));

    const result = await engine.run(syncContext('tag-conflict', source, target));

    expect(result.status).toBe('success');
    expect(result.tags).toEqual({ pushed: 0, total: 1 });
    expect(revParse(target, 'refs/tags/v1')).toBe(conflictingSha);
    expect(result.log).toContain('已跳过');
    expect(result.log).toContain('同名但内容不同');
  });
});

describe('branch filter edge cases', () => {
  async function makeFilterSource(name: string): Promise<string> {
    const source = makeRepo(path.join(suite, name));
    commitFiles(source, { 'a.txt': 'one\n' }, 'one');
    createBranch(source, 'dev');
    commitFile(source, 'dev.txt', 'dev\n', 'dev');
    checkoutBranch(source, 'main');
    createBranch(source, 'release/1.0-rc.1');
    commitFile(source, 'rc.txt', 'rc\n', 'rc');
    checkoutBranch(source, 'main');
    createBranch(source, '功能/测试');
    commitFile(source, 'zh.txt', 'zh\n', 'zh');
    checkoutBranch(source, 'main');
    return source;
  }

  it('accepts whitespace around comma separated branch names', async () => {
    const source = await makeFilterSource('filter-space-src');
    const target = initBareRepo(path.join(suite, 'filter-space-target.git'));
    const result = await engine.run(
      syncContext('filter-space', source, target, { branches: 'main, dev' }),
    );

    expect(result.status).toBe('success');
    expect(result.branches.map((entry) => entry.branch).sort()).toEqual(['dev', 'main']);
    expect(listBranches(target).sort()).toEqual(['dev', 'main']);
  });

  it('treats "*" and empty/blank specs as "all branches"', async () => {
    for (const [name, spec] of [
      ['star', '*'],
      ['empty', ''],
      ['blank', '   '],
      ['commas', ' , , '],
    ] as const) {
      const source = await makeFilterSource(`filter-${name}-src`);
      const target = initBareRepo(path.join(suite, `filter-${name}-target.git`));
      const result = await engine.run(
        syncContext(`filter-${name}`, source, target, { branches: spec }),
      );

      expect(result.status, `spec ${JSON.stringify(spec)}`).toBe('success');
      expect(listBranches(target).sort(), `spec ${JSON.stringify(spec)}`).toEqual([
        'dev',
        'main',
        'release/1.0-rc.1',
        '功能/测试',
      ]);
    }
  });

  it('matches release/* globs including dots and dashes', async () => {
    const source = await makeFilterSource('filter-glob2-src');
    const target = initBareRepo(path.join(suite, 'filter-glob2-target.git'));
    const result = await engine.run(
      syncContext('filter-glob2', source, target, { branches: 'release/*' }),
    );

    expect(result.status).toBe('success');
    expect(result.branches.map((entry) => entry.branch)).toEqual(['release/1.0-rc.1']);
    expect(listBranches(target)).toEqual(['release/1.0-rc.1']);
  });

  it('matches a literal branch name with dots and dashes', async () => {
    const source = await makeFilterSource('filter-literal2-src');
    const target = initBareRepo(path.join(suite, 'filter-literal2-target.git'));
    const result = await engine.run(
      syncContext('filter-literal2', source, target, { branches: 'release/1.0-rc.1' }),
    );

    expect(result.status).toBe('success');
    expect(listBranches(target)).toEqual(['release/1.0-rc.1']);
    expect(hasRef(target, 'refs/heads/main')).toBe(false);
  });

  it('succeeds with no branches when the filter matches nothing', async () => {
    const source = await makeFilterSource('filter-none-src');
    const target = initBareRepo(path.join(suite, 'filter-none-target.git'));
    for (const spec of ['does-not-exist', 'release/9.*', '..']) {
      const result = await engine.run(
        syncContext('filter-none', source, target, { branches: spec }),
      );
      expect(result.status, `spec ${spec}`).toBe('success');
      expect(result.branches, `spec ${spec}`).toEqual([]);
      expect(result.summary, `spec ${spec}`).toBe('无变更');
      expect(listBranches(target), `spec ${spec}`).toEqual([]);
    }
  });

  it('creates and syncs a Chinese branch name', async () => {
    const source = await makeFilterSource('filter-cn-src');
    const target = initBareRepo(path.join(suite, 'filter-cn-target.git'));
    const result = await engine.run(
      syncContext('filter-cn', source, target, { branches: '功能/测试' }),
    );

    expect(result.status).toBe('success');
    expect(result.branches.map((entry) => entry.branch)).toEqual(['功能/测试']);
    expect(listBranches(target)).toEqual(['功能/测试']);
    expect(git(target, 'show', '功能/测试:zh.txt')).toBe('zh');
  });
});
