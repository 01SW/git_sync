/**
 * Adversarial: the configured target repository changes between runs.
 *
 * The engine keeps a per-item work repository with `refs/remotes/target/*`
 * tracking refs. If those refs are not pruned after the target url changes, a
 * new (empty) target looks like it already has the old target's branches and
 * the engine silently skips pushes, or merges unrelated history into it.
 */
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitEngine } from '../../src/server/git/engine.js';
import type { SyncEngineContext } from '../../src/server/git/types.js';
import type { BranchSyncResult } from '../../src/shared/types.js';
import {
  checkoutBranch,
  cleanupSuiteDir,
  commitFile,
  commitFiles,
  commitMessage,
  commitParents,
  createBranch,
  git,
  initBareRepo,
  listBranches,
  makeRepo,
  makeSuiteDir,
  makeSyncContext,
  revParse,
} from './helpers.js';

let suite: string;
const engine = createGitEngine();

beforeAll(async () => {
  suite = await makeSuiteDir('target-change');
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
    itemId: 21,
    mode: 'sync',
    sourceUrl,
    targetUrl,
    repoDir: path.join(suite, name, 'repos', '21'),
    ...overrides,
  });
}

function workDir(name: string): string {
  return path.join(suite, name, 'repos', '21', 'work');
}

/** Branch names of `refs/remotes/target/*` in the engine work repository. */
function targetTrackingBranches(name: string): string[] {
  const out = git(workDir(name), 'for-each-ref', '--format=%(refname:short)', 'refs/remotes/target');
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => (line.startsWith('target/') ? line.slice('target/'.length) : line))
    .filter((line) => line !== 'HEAD')
    .sort();
}

function actionOf(
  branches: BranchSyncResult[],
  branch: string,
): BranchSyncResult['action'] | undefined {
  return branches.find((entry) => entry.branch === branch)?.action;
}

describe('target repository url change', () => {
  it('prunes stale target tracking refs and creates all branches on the new empty target', async () => {
    const source = makeRepo(path.join(suite, 'empty-switch-src'));
    commitFiles(source, { 'README.md': '# repo\n' }, 'initial');
    createBranch(source, 'feature');
    commitFile(source, 'feature.txt', 'feature\n', 'feature work');
    checkoutBranch(source, 'main');

    const targetA = initBareRepo(path.join(suite, 'empty-switch-a.git'));
    const first = await engine.run(syncContext('empty-switch', source, targetA));
    expect(first.status).toBe('success');
    expect(listBranches(targetA).sort()).toEqual(['feature', 'main']);

    // Switch to a brand new empty repository. The source did not change, so a
    // stale `refs/remotes/target/feature` (same sha as source) would make the
    // engine believe the new target already has the branch.
    const targetB = initBareRepo(path.join(suite, 'empty-switch-b.git'));
    const second = await engine.run(syncContext('empty-switch', source, targetB));

    expect(second.status).toBe('success');
    expect(actionOf(second.branches, 'main')).toBe('created');
    expect(actionOf(second.branches, 'feature')).toBe('created');
    expect(second.sourceChanged).toBe(false);
    expect(listBranches(targetB).sort()).toEqual(['feature', 'main']);
    expect(revParse(targetB, 'refs/heads/main')).toBe(revParse(source, 'refs/heads/main'));

    // The work repository must track exactly the new target, with no leftovers.
    expect(targetTrackingBranches('empty-switch')).toEqual(['feature', 'main']);
    // The old target must not have been touched after the switch.
    expect(listBranches(targetA).sort()).toEqual(['feature', 'main']);
    expect(second.log).toContain('已更新远程仓库 target 的地址');

    // Subsequent runs stay stable.
    const third = await engine.run(syncContext('empty-switch', source, targetB));
    expect(third.status).toBe('success');
    expect(third.summary).toBe('无变更');
    expect(third.branches.every((entry) => entry.action === 'up_to_date')).toBe(true);
  });

  it('does not treat stale refs as "target already has the branch" when the new target has other history', async () => {
    const source = makeRepo(path.join(suite, 'diff-layout-src'));
    commitFiles(source, { 'source.txt': 'source\n' }, 'source base');
    createBranch(source, 'feature');
    commitFile(source, 'feature.txt', 'feature\n', 'feature work');
    checkoutBranch(source, 'main');

    const targetA = initBareRepo(path.join(suite, 'diff-layout-a.git'));
    await engine.run(syncContext('diff-layout', source, targetA));
    expect(listBranches(targetA).sort()).toEqual(['feature', 'main']);

    // New target: unrelated `main` history, no `feature` branch.
    const targetB = initBareRepo(path.join(suite, 'diff-layout-b.git'));
    const seed = makeRepo(path.join(suite, 'diff-layout-seed'));
    commitFiles(seed, { 'other.txt': 'other\n' }, 'unrelated history');
    const unrelatedSha = revParse(seed, 'HEAD');
    git(seed, 'push', '-q', targetB, 'main');

    const result = await engine.run(syncContext('diff-layout', source, targetB));

    // Unrelated `main` is a conflict; the stale `feature` ref must NOT be
    // reused, so `feature` is created instead of being reported up_to_date.
    expect(result.status).toBe('conflict');
    expect(actionOf(result.branches, 'main')).toBe('conflict');
    expect(actionOf(result.branches, 'feature')).toBe('created');
    expect(listBranches(targetB).sort()).toEqual(['feature', 'main']);
    expect(revParse(targetB, 'refs/heads/main')).toBe(unrelatedSha);
    // The unrelated target main must not have gained a merge commit (it is
    // still the single root commit seeded above).
    expect(commitParents(targetB, 'main')).toHaveLength(0);
    expect(commitMessage(targetB, 'main')).toBe('unrelated history');
    // Only the new target is tracked now.
    expect(targetTrackingBranches('diff-layout')).toEqual(['feature', 'main']);
  });
});
