/**
 * Adversarial: the target repository rejects pushes (server-side hook).
 *
 * A rejected push must surface as `failed` with a readable error and must never
 * be reported as success; removing the hook must recover on the next run.
 */
import { chmodSync, existsSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitEngine } from '../../src/server/git/engine.js';
import type { SyncEngineContext } from '../../src/server/git/types.js';
import {
  cleanupSuiteDir,
  commitFile,
  commitFiles,
  createBranch,
  git,
  hasRef,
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
  suite = await makeSuiteDir('push-reject');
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
    itemId: 61,
    sourceUrl,
    targetUrl,
    repoDir: path.join(suite, name, 'repos', '61'),
    ...overrides,
  });
}

function installHook(targetRepo: string, script: string): string {
  const hook = path.join(targetRepo, 'hooks', 'pre-receive');
  writeFileSync(hook, script, 'utf8');
  chmodSync(hook, 0o755);
  return hook;
}

describe('push rejected by the target', () => {
  it('reports failed with the hook stderr and recovers once the hook is removed', async () => {
    const source = makeRepo(path.join(suite, 'reject-src'));
    const sourceSha = commitFile(source, 'a.txt', 'one\n', 'one');
    const target = initBareRepo(path.join(suite, 'reject-target.git'));
    const hook = installHook(
      target,
      '#!/bin/sh\necho "拒绝推送：测试钩子" >&2\nexit 1\n',
    );

    const result = await engine.run(syncContext('reject', source, target));

    expect(result.status).toBe('failed');
    expect(result.summary).toContain('推送失败');
    expect(result.summary).toContain('main');
    // Readable error carrying the remote side's message.
    expect(result.error ?? '').toMatch(/pre-receive|remote rejected|拒绝推送/);
    // Log contains a stderr excerpt, not a fake success.
    expect(result.log).toMatch(/pre-receive|remote rejected/);
    expect(result.log).not.toContain('同步完成：已同步');
    expect(result.branches).toHaveLength(1);
    expect(result.branches[0]?.action).toBe('skipped');
    expect(result.branches[0]?.detail ?? '').toContain('推送失败');
    // Nothing reached the target.
    expect(listBranches(target)).toEqual([]);
    expect(hasRef(target, 'refs/heads/main')).toBe(false);

    // Remove the hook: the next run must recover and create the branch.
    unlinkSync(hook);
    expect(existsSync(hook)).toBe(false);
    const recovered = await engine.run(syncContext('reject', source, target));
    expect(recovered.status).toBe('success');
    expect(recovered.branches[0]?.action).toBe('created');
    expect(revParse(target, 'refs/heads/main')).toBe(sourceSha);
  });

  it('keeps syncing other branches when only one branch is rejected', async () => {
    const source = makeRepo(path.join(suite, 'partial-src'));
    commitFiles(source, { 'a.txt': 'one\n' }, 'one');
    createBranch(source, 'dev');
    commitFile(source, 'dev.txt', 'dev\n', 'dev');
    git(source, 'checkout', '-q', 'main');

    const target = initBareRepo(path.join(suite, 'partial-target.git'));
    installHook(
      target,
      [
        '#!/bin/sh',
        'while read old new ref; do',
        '  case "$ref" in',
        '    refs/heads/dev) echo "拒绝 dev 分支" >&2; exit 1 ;;',
        '  esac',
        'done',
        'exit 0',
        '',
      ].join('\n'),
    );

    const result = await engine.run(syncContext('partial', source, target));

    expect(result.status).toBe('failed');
    const dev = result.branches.find((entry) => entry.branch === 'dev');
    const main = result.branches.find((entry) => entry.branch === 'main');
    expect(dev?.action).toBe('skipped');
    expect(main?.action).toBe('created');
    expect(result.error ?? '').toContain('dev');
    // main was pushed even though dev was rejected; dev stayed out.
    expect(listBranches(target)).toEqual(['main']);
    expect(hasRef(target, 'refs/heads/dev')).toBe(false);
  });
});
