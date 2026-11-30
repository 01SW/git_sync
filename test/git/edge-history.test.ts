/**
 * Adversarial: unrelated histories, source force-push / history rewrite and
 * mirror pruning in backup mode.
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
  commitMessage,
  commitParents,
  createBranch,
  git,
  headSha,
  initBareRepo,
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
  suite = await makeSuiteDir('history');
});

afterAll(async () => {
  await cleanupSuiteDir(suite);
});

function syncContext(
  name: string,
  sourceUrl: string,
  targetUrl: string | null,
  overrides: Partial<SyncEngineContext> = {},
): SyncEngineContext {
  return makeSyncContext({
    itemId: 41,
    sourceUrl,
    targetUrl,
    repoDir: path.join(suite, name, 'repos', '41'),
    ...overrides,
  });
}

function mirrorRefs(repoDir: string): string[] {
  const mirror = path.join(repoDir, 'mirror.git');
  const out = git(
    path.dirname(mirror),
    '--git-dir',
    mirror,
    'for-each-ref',
    '--format=%(objectname) %(refname)',
  );
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .sort();
}

function sourceRefs(repo: string): string[] {
  const out = git(repo, 'for-each-ref', '--format=%(objectname) %(refname)');
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .sort();
}

function isAncestor(repo: string, ancestor: string, descendant: string): boolean {
  return git(repo, 'merge-base', '--is-ancestor', ancestor, descendant) !== null;
}

describe('unrelated histories', () => {
  it('reports a conflict without touching the target or creating half-merged commits', async () => {
    const source = makeRepo(path.join(suite, 'unrelated-src'));
    commitFiles(source, { 'source.txt': 'source\n' }, 'source root');
    const sourceSha = headSha(source);

    const target = initBareRepo(path.join(suite, 'unrelated-target.git'));
    const seed = makeRepo(path.join(suite, 'unrelated-seed'));
    commitFiles(seed, { 'target.txt': 'target\n' }, 'target root');
    const targetSha = headSha(seed);
    git(seed, 'push', '-q', target, 'main');

    const result = await engine.run(syncContext('unrelated', source, target));

    expect(result.status).toBe('conflict');
    const main = result.branches.find((entry) => entry.branch === 'main');
    expect(main?.action).toBe('conflict');
    expect(main?.detail ?? '').toContain('没有共同祖先');
    expect(main?.conflicts).toEqual([]);
    expect(result.summary).toContain('合并冲突');
    expect(result.error).toBeUndefined();

    // Target history untouched: still the single unrelated root commit.
    expect(revParse(target, 'refs/heads/main')).toBe(targetSha);
    expect(revParse(target, 'refs/heads/main')).not.toBe(sourceSha);
    expect(commitMessage(target, 'main')).toBe('target root');
    expect(commitParents(target, 'main')).toHaveLength(0);
    // No temporary merge state left behind in the work repository.
    const work = path.join(suite, 'unrelated', 'repos', '41', 'work');
    expect(git(work, 'status', '--porcelain')).toBe('');
  });
});

describe('source force push / history rewrite', () => {
  it('never force-pushes over the target; it merges instead and keeps target history reachable', async () => {
    const source = makeRepo(path.join(suite, 'force-src'));
    const c1 = commitFiles(source, { 'a.txt': 'one\n', 'shared.txt': 'base\n' }, 'one');
    const c2 = commitFile(source, 'a.txt', 'one\ntwo\n', 'two');
    const target = initBareRepo(path.join(suite, 'force-target.git'));
    const first = await engine.run(syncContext('force', source, target));
    expect(first.status).toBe('success');
    expect(revParse(target, 'refs/heads/main')).toBe(c2);

    // Rewrite source history: drop c2 and create a different c2' on top of c1
    // that touches another file, so the automatic merge can succeed.
    git(source, 'reset', '--hard', c1);
    const rewritten = commitFile(source, 'b.txt', 'source side\n', 'two rewritten');
    expect(rewritten).not.toBe(c2);

    const result = await engine.run(syncContext('force', source, target));

    expect(result.status).toBe('success');
    const main = result.branches.find((entry) => entry.branch === 'main');
    expect(main?.action).toBe('merged');
    expect(main?.mergeSha).toBeTruthy();

    // The merge commit is on top of both sides; the old target commit is still
    // reachable and was not overwritten by a force push.
    const targetHead = revParse(target, 'refs/heads/main');
    expect(targetHead).toBe(main?.mergeSha);
    expect(isAncestor(target, c2, targetHead)).toBe(true);
    expect(isAncestor(target, rewritten, targetHead)).toBe(true);
    expect(commitParents(target, 'main')).toHaveLength(2);
    // Both sides survived the merge: target's a.txt change and source's b.txt.
    expect(showFile(target, 'main', 'a.txt')).toBe('one\ntwo\n');
    expect(showFile(target, 'main', 'b.txt')).toBe('source side\n');

    // No command in the log ever used --force / -f for pushing.
    for (const line of result.log.split(/\r?\n/)) {
      if (line.includes('$ git') && line.includes('push')) {
        expect(line).not.toMatch(/--force|-f\b/);
      }
    }

    // A later backwards force push (source reset to c1, dropping everything)
    // must leave the target ahead branch untouched.
    const targetBefore = revParse(target, 'refs/heads/main');
    git(source, 'reset', '--hard', c1);
    const second = await engine.run(syncContext('force', source, target));
    expect(second.status).toBe('success');
    expect(second.branches[0]?.action).toBe('target_ahead');
    expect(revParse(target, 'refs/heads/main')).toBe(targetBefore);
  });
});

describe('backup mirror pruning', () => {
  it('mirrors branch deletions, force-pushed history and tag changes exactly', async () => {
    const source = makeRepo(path.join(suite, 'prune-src'));
    commitFiles(source, { 'a.txt': 'one\n' }, 'one');
    createBranch(source, 'doomed');
    commitFile(source, 'doomed.txt', 'doomed\n', 'doomed work');
    checkoutBranch(source, 'main');
    tagRepo(source, 'v1');
    tagRepo(source, 'v1-annotated', { annotated: true, message: 'v1' });

    const repoDir = path.join(suite, 'prune', 'repos', '41');
    const first = await engine.run(
      syncContext('prune', source, null, { mode: 'backup', itemId: 41 }),
    );
    expect(first.status).toBe('success');
    expect(first.sourceChanged).toBe(true);
    expect(mirrorRefs(repoDir)).toEqual(sourceRefs(source));
    expect(mirrorRefs(repoDir).some((ref) => ref.includes('refs/heads/doomed'))).toBe(true);

    // Rewrite history (amend), delete a branch, delete one tag and add another.
    commitFile(source, 'a.txt', 'one\ntwo\n', 'two');
    git(source, 'reset', '--soft', 'HEAD~1');
    git(source, 'commit', '-q', '--amend', '-m', 'one rewritten');
    const rewrittenMain = headSha(source);
    git(source, 'branch', '-D', 'doomed');
    git(source, 'tag', '-d', 'v1');
    git(source, 'tag', 'v2');

    const second = await engine.run(
      syncContext('prune', source, null, { mode: 'backup', itemId: 41 }),
    );

    expect(second.status).toBe('success');
    expect(second.sourceChanged).toBe(true);
    expect(second.summary).toContain('镜像备份已更新');
    // The mirror must be an exact copy of the source: deleted refs pruned,
    // force-updated main replaced, tags synchronised.
    expect(mirrorRefs(repoDir)).toEqual(sourceRefs(source));
    const mirror = path.join(repoDir, 'mirror.git');
    expect(revParse(mirror, 'refs/heads/main')).toBe(rewrittenMain);
    expect(mirrorRefs(repoDir).some((ref) => ref.includes('refs/heads/doomed'))).toBe(false);
    expect(mirrorRefs(repoDir).some((ref) => ref.endsWith(' refs/tags/v1'))).toBe(false);
    expect(mirrorRefs(repoDir).some((ref) => ref.endsWith(' refs/tags/v2'))).toBe(true);
    expect(mirrorRefs(repoDir).some((ref) => ref.endsWith(' refs/tags/v1-annotated'))).toBe(true);

    // A third run without changes is a no-op.
    const third = await engine.run(
      syncContext('prune', source, null, { mode: 'backup', itemId: 41 }),
    );
    expect(third.status).toBe('success');
    expect(third.sourceChanged).toBe(false);
    expect(third.summary).toBe('镜像无变更');
  });
});
