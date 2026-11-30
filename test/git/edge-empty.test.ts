/**
 * Adversarial: empty repositories.
 *
 * An empty source has nothing to synchronise; that is a success, not a failure.
 * An empty target whose HEAD points at an unborn `master` must still accept the
 * first `main` push without errors.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitEngine } from '../../src/server/git/engine.js';
import type { SyncEngineContext } from '../../src/server/git/types.js';
import {
  cleanupSuiteDir,
  commitFile,
  git,
  hasRef,
  initBareRepo,
  listBranches,
  makeRepo,
  makeSuiteDir,
  makeSyncContext,
  revParse,
  revParseOrNull,
} from './helpers.js';

let suite: string;
const engine = createGitEngine();

beforeAll(async () => {
  suite = await makeSuiteDir('empty');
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
    itemId: 31,
    mode: overrides.mode ?? 'sync',
    sourceUrl,
    targetUrl,
    repoDir: path.join(suite, name, 'repos', '31'),
    ...overrides,
  });
}

describe('empty source repository', () => {
  it('succeeds with a clear summary when the source has no branches (sync mode)', async () => {
    const source = initBareRepo(path.join(suite, 'empty-src.git'));
    const target = initBareRepo(path.join(suite, 'empty-src-target.git'));

    const result = await engine.run(syncContext('empty-src', source, target));

    expect(result.status).toBe('success');
    expect(result.mode).toBe('sync');
    expect(result.branches).toEqual([]);
    expect(result.tags).toEqual({ pushed: 0, total: 0 });
    expect(result.summary).toContain('源仓库没有分支');
    expect(result.log).toContain('源仓库没有分支');
    expect(listBranches(target)).toEqual([]);

    // Re-running against the still-empty source stays a success.
    const again = await engine.run(syncContext('empty-src', source, target));
    expect(again.status).toBe('success');
    expect(again.summary).toContain('源仓库没有分支');
  });

  it('creates a mirror for an empty source in backup mode', async () => {
    const source = initBareRepo(path.join(suite, 'empty-backup-src.git'));
    const repoDir = path.join(suite, 'empty-backup', 'repos', '31');

    const result = await engine.run(
      syncContext('empty-backup', source, null, { mode: 'backup', itemId: 31 }),
    );

    expect(result.status).toBe('success');
    expect(result.mode).toBe('backup');
    expect(result.branches).toEqual([]);
    expect(result.backup?.headSha).toBeNull();
    expect(result.backup?.refCount).toBe(0);
    expect(result.summary).toContain('空仓库');
    const mirror = path.join(repoDir, 'mirror.git');
    expect(existsSync(mirror)).toBe(true);
    expect(revParseOrNull(mirror, 'HEAD')).toBeNull();

    const again = await engine.run(
      syncContext('empty-backup', source, null, { mode: 'backup', itemId: 31 }),
    );
    expect(again.status).toBe('success');
    expect(again.sourceChanged).toBe(false);
    expect(again.summary).toBe('镜像无变更');
  });
});

describe('empty target repository whose HEAD points at master', () => {
  it('accepts the first push of a main branch and is stable afterwards', async () => {
    const source = makeRepo(path.join(suite, 'head-master-src'));
    const sourceSha = commitFile(source, 'a.txt', 'one\n', 'one');
    const target = initBareRepo(path.join(suite, 'head-master-target.git'));
    // Force the classic situation: bare repo initialised with HEAD -> master,
    // while the source branch is called main.
    git(target, 'symbolic-ref', 'HEAD', 'refs/heads/master');
    expect(git(target, 'symbolic-ref', 'HEAD')).toBe('refs/heads/master');

    const first = await engine.run(syncContext('head-master', source, target));
    expect(first.status).toBe('success');
    expect(first.branches).toHaveLength(1);
    expect(first.branches[0]?.action).toBe('created');
    expect(hasRef(target, 'refs/heads/main')).toBe(true);
    expect(revParse(target, 'refs/heads/main')).toBe(sourceSha);
    // The engine must not have moved the target HEAD / created a master branch.
    expect(git(target, 'symbolic-ref', 'HEAD')).toBe('refs/heads/master');
    expect(hasRef(target, 'refs/heads/master')).toBe(false);

    const second = await engine.run(syncContext('head-master', source, target));
    expect(second.status).toBe('success');
    expect(second.summary).toBe('无变更');
    expect(second.branches.every((entry) => entry.action === 'up_to_date')).toBe(true);
  });
});
