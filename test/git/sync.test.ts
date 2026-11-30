import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitEngine } from '../../src/server/git/engine.js';
import type { SyncEngineContext } from '../../src/server/git/types.js';
import type { BranchSyncResult } from '../../src/shared/types.js';
import {
  checkoutBranch,
  cleanupSuiteDir,
  cloneRepo,
  commitFile,
  commitFiles,
  commitMessage,
  commitParents,
  createBranch,
  git,
  headSha,
  hasRef,
  initBareRepo,
  listBranches,
  listTags,
  makeRepo,
  makeSuiteDir,
  makeSyncContext,
  revParse,
  showFile,
  tagRepo,
} from './helpers.js';

let suite: string;
const engine = createGitEngine();

beforeAll(async () => {
  suite = await makeSuiteDir('sync');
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
    itemId: 7,
    mode: 'sync',
    sourceUrl,
    targetUrl,
    repoDir: path.join(suite, name, 'repos', '7'),
    ...overrides,
  });
}

function actionOf(branches: BranchSyncResult[], branch: string): BranchSyncResult['action'] | undefined {
  return branches.find((entry) => entry.branch === branch)?.action;
}

describe('sync mode', () => {
  it('creates all source branches on the target on the first run', async () => {
    const source = makeRepo(path.join(suite, 'multi-src'));
    const initial = commitFiles(source, { 'README.md': '# repo\n' }, 'initial commit');
    createBranch(source, 'dev');
    commitFile(source, 'dev.txt', 'dev\n', 'dev work');
    createBranch(source, 'release/1.0', 'main');
    commitFile(source, 'release.txt', 'release\n', 'release work');
    checkoutBranch(source, 'main');

    const target = initBareRepo(path.join(suite, 'multi-target.git'));
    const result = await engine.run(syncContext('multi', source, target));

    expect(result.status).toBe('success');
    expect(result.mode).toBe('sync');
    expect(result.sourceChanged).toBe(true);
    expect(result.branches).toHaveLength(3);
    expect(actionOf(result.branches, 'main')).toBe('created');
    expect(actionOf(result.branches, 'dev')).toBe('created');
    expect(actionOf(result.branches, 'release/1.0')).toBe('created');
    expect(result.summary).toContain('已同步 3 个分支');
    expect(result.summary).toContain('新建');
    expect(result.tags).toEqual({ pushed: 0, total: 0 });
    expect(result.log).toContain('$ git fetch --prune --tags source');
    expect(listBranches(target).sort()).toEqual(['dev', 'main', 'release/1.0']);
    expect(revParse(target, 'refs/heads/main')).toBe(initial);
    expect(showFile(target, 'dev', 'dev.txt')).toBe('dev\n');

    // A second run without source changes is a no-op.
    const again = await engine.run(syncContext('multi', source, target));
    expect(again.status).toBe('success');
    expect(again.sourceChanged).toBe(false);
    expect(again.summary).toBe('无变更');
    expect(again.branches.every((entry) => entry.action === 'up_to_date')).toBe(true);
  });

  it('fast-forwards branches that are behind the source', async () => {
    const source = makeRepo(path.join(suite, 'ff-src'));
    commitFiles(source, { 'a.txt': 'one\n' }, 'one');
    const target = initBareRepo(path.join(suite, 'ff-target.git'));
    await engine.run(syncContext('ff', source, target));

    const newSha = commitFile(source, 'a.txt', 'one\ntwo\n', 'two');
    const result = await engine.run(syncContext('ff', source, target));

    expect(result.status).toBe('success');
    expect(result.sourceChanged).toBe(true);
    expect(actionOf(result.branches, 'main')).toBe('fast_forward');
    expect(result.summary).toContain('快进');
    expect(revParse(target, 'refs/heads/main')).toBe(newSha);
    expect(showFile(target, 'main', 'a.txt')).toBe('one\ntwo\n');
  });

  it('leaves target-ahead branches untouched', async () => {
    const source = makeRepo(path.join(suite, 'ahead-src'));
    commitFiles(source, { 'a.txt': 'one\n' }, 'one');
    const target = initBareRepo(path.join(suite, 'ahead-target.git'));
    await engine.run(syncContext('ahead', source, target));

    const targetWork = cloneRepo(target, path.join(suite, 'ahead-target-work'), {
      branch: 'main',
    });
    const targetSha = commitFile(targetWork, 'target-only.txt', 'target\n', 'target ahead');
    git(targetWork, 'push', '-q', 'origin', 'main');
    expect(revParse(target, 'refs/heads/main')).toBe(targetSha);

    const result = await engine.run(syncContext('ahead', source, target));
    expect(result.status).toBe('success');
    expect(actionOf(result.branches, 'main')).toBe('target_ahead');
    expect(result.branches[0]?.detail).toContain('目标仓库领先');
    expect(revParse(target, 'refs/heads/main')).toBe(targetSha);
    expect(result.summary).toBe('无变更');
  });

  it('merges diverged branches and pushes the merge commit', async () => {
    const source = makeRepo(path.join(suite, 'merge-src'));
    commitFiles(source, { 'shared.txt': 'base\n' }, 'base');
    const target = initBareRepo(path.join(suite, 'merge-target.git'));
    await engine.run(syncContext('merge', source, target));

    const targetWork = cloneRepo(target, path.join(suite, 'merge-target-work'), { branch: 'main' });
    commitFile(targetWork, 'target-side.txt', 'target side\n', 'target change');
    git(targetWork, 'push', '-q', 'origin', 'main');
    const targetHeadBefore = revParse(target, 'refs/heads/main');

    commitFile(source, 'source-side.txt', 'source side\n', 'source change');
    const sourceHead = headSha(source);

    const result = await engine.run(syncContext('merge', source, target));
    expect(result.status).toBe('success');
    const main = result.branches.find((entry) => entry.branch === 'main');
    expect(main?.action).toBe('merged');
    expect(main?.sourceSha).toBe(sourceHead);
    expect(main?.targetSha).toBe(targetHeadBefore);
    expect(main?.mergeSha).toBeTruthy();
    expect(result.summary).toContain('已同步 1 个分支');
    expect(result.summary).toContain('合并');

    const targetHead = revParse(target, 'refs/heads/main');
    expect(targetHead).toBe(main?.mergeSha);
    expect(commitParents(target, 'main')).toHaveLength(2);
    expect(commitMessage(target, 'main')).toBe("Merge target branch 'main' for git-sync");
    expect(showFile(target, 'main', 'source-side.txt')).toBe('source side\n');
    expect(showFile(target, 'main', 'target-side.txt')).toBe('target side\n');
    expect(showFile(target, 'main', 'shared.txt')).toBe('base\n');
  });

  it('reports conflicts without pushing and keeps the target intact', async () => {
    const source = makeRepo(path.join(suite, 'conflict-src'));
    commitFiles(source, { 'shared.txt': 'line1\nline2\nline3\n' }, 'base');
    const target = initBareRepo(path.join(suite, 'conflict-target.git'));
    await engine.run(syncContext('conflict', source, target));

    const targetWork = cloneRepo(target, path.join(suite, 'conflict-target-work'), {
      branch: 'main',
    });
    commitFile(targetWork, 'shared.txt', 'line1\nTARGET\nline3\n', 'target edit');
    git(targetWork, 'push', '-q', 'origin', 'main');
    const targetHeadBefore = revParse(target, 'refs/heads/main');

    commitFile(source, 'shared.txt', 'line1\nSOURCE\nline3\n', 'source edit');

    const result = await engine.run(syncContext('conflict', source, target));
    expect(result.status).toBe('conflict');
    const main = result.branches.find((entry) => entry.branch === 'main');
    expect(main?.action).toBe('conflict');
    expect(main?.conflicts).toContain('shared.txt');
    expect(result.summary).toContain('合并冲突');
    expect(result.summary).toContain('1 个文件');
    expect(revParse(target, 'refs/heads/main')).toBe(targetHeadBefore);
    expect(showFile(target, 'main', 'shared.txt')).toBe('line1\nTARGET\nline3\n');

    // The merge must have been aborted: the work repo is clean.
    const status = git(path.join(suite, 'conflict', 'repos', '7', 'work'), 'status', '--porcelain');
    expect(status).toBe('');
  });

  it('syncs tags and skips conflicting tag updates', async () => {
    const source = makeRepo(path.join(suite, 'tags-src'));
    commitFiles(source, { 'a.txt': 'one\n' }, 'one');
    tagRepo(source, 'v1.0.0', { annotated: true, message: 'v1' });
    tagRepo(source, 'v1.0.0-light');
    const target = initBareRepo(path.join(suite, 'tags-target.git'));

    const first = await engine.run(syncContext('tags', source, target));
    expect(first.status).toBe('success');
    expect(first.tags).toEqual({ pushed: 2, total: 2 });
    expect(listTags(target).sort()).toEqual(['v1.0.0', 'v1.0.0-light']);

    tagRepo(source, 'v2.0.0', { annotated: true, message: 'v2' });
    const second = await engine.run(syncContext('tags', source, target));
    expect(second.status).toBe('success');
    expect(second.tags).toEqual({ pushed: 1, total: 3 });
    expect(second.summary).toBe('已同步 1 个标签');
    expect(listTags(target)).toContain('v2.0.0');

    // Create a tag with the same name but different content on the target.
    const targetWork = cloneRepo(target, path.join(suite, 'tags-target-work'), { branch: 'main' });
    const otherSha = commitFile(targetWork, 'local.txt', 'local\n', 'local commit');
    git(targetWork, 'tag', '-f', 'v1.0.0-light', otherSha);
    git(targetWork, 'push', '-q', '-f', 'origin', 'refs/tags/v1.0.0-light');
    const conflictingTagSha = revParse(target, 'refs/tags/v1.0.0-light');
    expect(conflictingTagSha).toBe(otherSha);

    const third = await engine.run(syncContext('tags', source, target));
    expect(third.status).toBe('success');
    expect(third.tags.total).toBe(3);
    expect(third.tags.pushed).toBe(0);
    expect(revParse(target, 'refs/tags/v1.0.0-light')).toBe(conflictingTagSha);
    expect(third.log).toContain('已跳过');
  });

  it('honours the branch filter for plain names', async () => {
    const source = makeRepo(path.join(suite, 'filter-src'));
    commitFiles(source, { 'a.txt': 'one\n' }, 'one');
    createBranch(source, 'dev');
    commitFile(source, 'dev.txt', 'dev\n', 'dev');
    checkoutBranch(source, 'main');
    createBranch(source, 'release/1.0');
    commitFile(source, 'rel.txt', 'rel\n', 'rel');
    checkoutBranch(source, 'main');
    const target = initBareRepo(path.join(suite, 'filter-target.git'));

    const result = await engine.run(
      syncContext('filter-main', source, target, { branches: 'main' }),
    );
    expect(result.status).toBe('success');
    expect(result.branches.map((entry) => entry.branch)).toEqual(['main']);
    expect(listBranches(target)).toEqual(['main']);
  });

  it('supports glob branch filters', async () => {
    const source = makeRepo(path.join(suite, 'glob-src'));
    commitFiles(source, { 'a.txt': 'one\n' }, 'one');
    createBranch(source, 'release/1.0');
    commitFile(source, 'r1.txt', 'r1\n', 'r1');
    checkoutBranch(source, 'main');
    createBranch(source, 'release/2.0');
    commitFile(source, 'r2.txt', 'r2\n', 'r2');
    checkoutBranch(source, 'main');
    createBranch(source, 'dev');
    commitFile(source, 'd.txt', 'd\n', 'd');
    checkoutBranch(source, 'main');
    const target = initBareRepo(path.join(suite, 'glob-target.git'));

    const result = await engine.run(
      syncContext('filter-glob', source, target, { branches: 'release/*' }),
    );
    expect(result.status).toBe('success');
    expect(result.branches.map((entry) => entry.branch).sort()).toEqual([
      'release/1.0',
      'release/2.0',
    ]);
    expect(listBranches(target).sort()).toEqual(['release/1.0', 'release/2.0']);
    expect(hasRef(target, 'refs/heads/main')).toBe(false);
  });

  it('supports comma separated filters and escapes glob metacharacters', async () => {
    const source = makeRepo(path.join(suite, 'literal-src'));
    commitFiles(source, { 'a.txt': 'one\n' }, 'one');
    createBranch(source, 'dev');
    commitFile(source, 'dev.txt', 'dev\n', 'dev');
    checkoutBranch(source, 'main');
    createBranch(source, 'feature/v1.0+fix');
    commitFile(source, 'fix.txt', 'fix\n', 'fix');
    checkoutBranch(source, 'main');
    const target = initBareRepo(path.join(suite, 'literal-target.git'));

    const result = await engine.run(
      syncContext('filter-literal', source, target, {
        branches: 'dev,feature/v1.0+fix',
      }),
    );
    expect(result.status).toBe('success');
    expect(result.branches.map((entry) => entry.branch).sort()).toEqual([
      'dev',
      'feature/v1.0+fix',
    ]);
    expect(listBranches(target).sort()).toEqual(['dev', 'feature/v1.0+fix']);
    expect(hasRef(target, 'refs/heads/main')).toBe(false);
  });

  it('does not sync tags when syncTags is disabled', async () => {
    const source = makeRepo(path.join(suite, 'notags-src'));
    commitFiles(source, { 'a.txt': 'one\n' }, 'one');
    tagRepo(source, 'v1.0.0');
    const target = initBareRepo(path.join(suite, 'notags-target.git'));

    const result = await engine.run(
      syncContext('notags', source, target, { syncTags: false }),
    );
    expect(result.status).toBe('success');
    expect(result.tags).toEqual({ pushed: 0, total: 0 });
    expect(listTags(target)).toEqual([]);
    expect(listBranches(target)).toEqual(['main']);
  });

  it('fails gracefully when the source repository does not exist', async () => {
    const target = initBareRepo(path.join(suite, 'missing-target.git'));
    const result = await engine.run(
      syncContext('missing-source', path.join(suite, 'no-such-repo.git'), target),
    );
    expect(result.status).toBe('failed');
    expect(result.summary).toBe('拉取源仓库失败');
    expect(result.error && result.error.length > 0).toBe(true);
    expect(result.branches).toEqual([]);
    expect(listBranches(target)).toEqual([]);
    expect(result.log).toContain('$ git fetch --prune --tags source');
  });

  it('reports a failed status when the target rejects a push', async () => {
    const source = makeRepo(path.join(suite, 'pushfail-src'));
    commitFiles(source, { 'a.txt': 'one\n' }, 'one');
    // A non-bare target with main checked out refuses pushes to main.
    const target = cloneRepo(source, path.join(suite, 'pushfail-target'), { branch: 'main' });
    commitFile(source, 'a.txt', 'one\ntwo\n', 'two');

    const result = await engine.run(syncContext('pushfail', source, target));
    expect(result.status).toBe('failed');
    expect(result.summary).toContain('推送失败');
    expect(result.error && result.error.length > 0).toBe(true);
    expect(actionOf(result.branches, 'main')).toBe('skipped');
    // Target must not have been force-updated (the checked out branch still has the old commit).
    expect(showFile(target, 'main', 'a.txt')).toBe('one\n');
    expect(revParse(target, 'refs/heads/main')).toBe(revParse(source, 'HEAD~1'));
  });

  it('keeps the repository state when there are no changes at all', async () => {
    const source = makeRepo(path.join(suite, 'noop-src'));
    commitFiles(source, { 'a.txt': 'one\n' }, 'one');
    const target = initBareRepo(path.join(suite, 'noop-target.git'));
    const first = await engine.run(syncContext('noop', source, target));
    expect(first.status).toBe('success');
    const second = await engine.run(syncContext('noop', source, target));
    expect(second.status).toBe('success');
    expect(second.sourceChanged).toBe(false);
    expect(second.summary).toBe('无变更');
    expect(second.tags).toEqual({ pushed: 0, total: 0 });
    expect(existsSync(path.join(suite, 'noop', 'repos', '7', 'work', '.git'))).toBe(true);
  });
});
