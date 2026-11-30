import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitEngine } from '../../src/server/git/engine.js';
import {
  checkoutBranch,
  cleanupSuiteDir,
  commitFile,
  commitFiles,
  createBranch,
  fileUrl,
  git,
  initBareRepo,
  makeRepo,
  makeSuiteDir,
  makeTestConnectionContext,
} from './helpers.js';

let suite: string;
const engine = createGitEngine();

beforeAll(async () => {
  suite = await makeSuiteDir('connection');
});

afterAll(async () => {
  await cleanupSuiteDir(suite);
});

function workDir(name: string): string {
  return path.join(suite, name, 'work');
}

describe('testConnection', () => {
  it('reports source branches and an empty target', async () => {
    const source = makeRepo(path.join(suite, 'src'));
    commitFiles(source, { 'a.txt': 'a\n' }, 'a');
    createBranch(source, 'dev');
    commitFile(source, 'dev.txt', 'dev\n', 'dev');
    checkoutBranch(source, 'main');
    const target = initBareRepo(path.join(suite, 'target.git'));

    const result = await engine.testConnection(
      makeTestConnectionContext({
        sourceUrl: source,
        targetUrl: target,
        workDir: workDir('ok'),
      }),
    );

    expect(result.source.ok).toBe(true);
    expect(result.source.message).toBe('连接成功，发现 2 个分支');
    expect([...(result.source.branches ?? [])].sort()).toEqual(['dev', 'main']);
    expect(result.target?.ok).toBe(true);
    expect(result.target?.message).toBe('目标仓库为空，将作为新仓库推送');
  });

  it('supports file:// source urls', async () => {
    const source = makeRepo(path.join(suite, 'src-file'));
    commitFiles(source, { 'a.txt': 'a\n' }, 'a');

    const result = await engine.testConnection(
      makeTestConnectionContext({
        sourceUrl: fileUrl(source),
        workDir: workDir('file'),
      }),
    );
    expect(result.source.ok).toBe(true);
    expect(result.source.branches).toEqual(['main']);
    expect(result.target).toBeUndefined();
  });

  it('reports a readable reason for unreachable repositories', async () => {
    const result = await engine.testConnection(
      makeTestConnectionContext({
        sourceUrl: path.join(suite, 'missing-source.git'),
        targetUrl: path.join(suite, 'missing-target.git'),
        workDir: workDir('missing'),
      }),
    );

    expect(result.source.ok).toBe(false);
    expect(result.source.message).toMatch(/连接失败|仓库不存在/);
    expect(result.source.message.length).toBeGreaterThan(5);
    expect(result.target?.ok).toBe(false);
    expect(result.target?.message ?? '').toMatch(/连接失败|仓库不存在/);
  });

  it('reports target branches when the target is not empty', async () => {
    const source = makeRepo(path.join(suite, 'src2'));
    commitFiles(source, { 'a.txt': 'a\n' }, 'a');
    const target = initBareRepo(path.join(suite, 'target2.git'));
    const targetSeed = makeRepo(path.join(suite, 'target2-seed'));
    commitFiles(targetSeed, { 't.txt': 't\n' }, 't');
    git(targetSeed, 'push', '-q', target, 'main');

    const result = await engine.testConnection(
      makeTestConnectionContext({
        sourceUrl: source,
        targetUrl: target,
        workDir: workDir('target-branches'),
      }),
    );
    expect(result.source.ok).toBe(true);
    expect(result.target?.ok).toBe(true);
    expect(result.target?.message).toBe('连接成功，发现 1 个分支');
  });
});
