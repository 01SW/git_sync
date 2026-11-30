/**
 * Helpers for the git engine tests.
 *
 * Every repository lives under `test/tmp/` (git-ignored) and is created with
 * the system `git` binary using local paths only - the tests never touch the
 * network.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import type {
  SyncEngineContext,
  TestConnectionContext,
} from '../../src/server/git/types.js';

export const TEST_TMP_ROOT = path.resolve('test/tmp');

export interface GitRunResult {
  status: number;
  stdout: string;
  stderr: string;
}

/** Environment for the helper git commands: no system/user config, fixed identity. */
export function testGitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    ...extra,
  };
}

/** Run git and return the raw result (never throws for non-zero exit). */
export function gitRaw(cwd: string | null, args: readonly string[]): GitRunResult {
  const result = spawnSync('git', [...args], {
    cwd: cwd ?? TEST_TMP_ROOT,
    encoding: 'utf8',
    env: testGitEnv(),
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

/** Run git, throw on failure and return trimmed stdout. */
export function git(cwd: string, ...args: string[]): string {
  const result = gitRaw(cwd, args);
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败（${result.status}）：${result.stderr}`);
  }
  return result.stdout.trim();
}

/** Create a fresh directory under test/tmp for one test file. */
export async function makeSuiteDir(name: string): Promise<string> {
  await mkdir(TEST_TMP_ROOT, { recursive: true });
  return mkdtemp(path.join(TEST_TMP_ROOT, `${name}-`));
}

export async function cleanupSuiteDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

/** Initialise a normal (non-bare) repository with a fixed identity. */
export function makeRepo(dir: string, branch = 'main'): string {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', branch);
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
  return dir;
}

/** Initialise a bare repository. */
export function initBareRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '--bare');
  return dir;
}

/** Write files, stage everything and create a commit. Returns the new HEAD sha. */
export function commitFiles(
  repo: string,
  files: Record<string, string>,
  message: string,
): string {
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(repo, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

/** Convenience wrapper for a single-file commit. */
export function commitFile(
  repo: string,
  relative: string,
  content: string,
  message: string,
): string {
  return commitFiles(repo, { [relative]: content }, message);
}

export function createBranch(repo: string, name: string, from = 'HEAD'): void {
  git(repo, 'checkout', '-q', '-b', name, from);
}

export function checkoutBranch(repo: string, name: string): void {
  git(repo, 'checkout', '-q', name);
}

export function tagRepo(
  repo: string,
  name: string,
  options: { annotated?: boolean; message?: string } = {},
): void {
  if (options.annotated) {
    git(repo, 'tag', '-a', name, '-m', options.message ?? name);
  } else {
    git(repo, 'tag', name);
  }
}

/** Clone a local repository (optionally bare / specific branch). */
export function cloneRepo(
  url: string,
  dest: string,
  options: { branch?: string; bare?: boolean } = {},
): string {
  mkdirSync(path.dirname(dest), { recursive: true });
  const args = ['clone', '-q'];
  if (options.bare) args.push('--bare');
  if (options.branch) args.push('-b', options.branch);
  args.push(url, dest);
  git(TEST_TMP_ROOT, ...args);
  if (!options.bare) {
    git(dest, 'config', 'user.name', 'Test');
    git(dest, 'config', 'user.email', 'test@example.com');
  }
  return dest;
}

export function headSha(repo: string): string {
  return git(repo, 'rev-parse', 'HEAD');
}

export function revParse(repo: string, ref: string): string {
  return git(repo, 'rev-parse', ref);
}

export function revParseOrNull(repo: string, ref: string): string | null {
  const result = gitRaw(repo, ['rev-parse', '--verify', '--quiet', ref]);
  return result.status === 0 ? result.stdout.trim() : null;
}

export function hasRef(repo: string, ref: string): boolean {
  return gitRaw(repo, ['rev-parse', '--verify', '--quiet', ref]).status === 0;
}

export function listBranches(repo: string): string[] {
  const out = git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads');
  return out.split(/\r?\n/).filter((line) => line.length > 0);
}

export function listTags(repo: string): string[] {
  const out = git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/tags');
  return out.split(/\r?\n/).filter((line) => line.length > 0);
}

/** File content at a ref, preserving the exact bytes (including trailing newlines). */
export function showFile(repo: string, ref: string, relative: string): string {
  const result = gitRaw(repo, ['show', `${ref}:${relative}`]);
  if (result.status !== 0) {
    throw new Error(`git show ${ref}:${relative} 失败（${result.status}）：${result.stderr}`);
  }
  return result.stdout;
}

export function commitMessage(repo: string, ref = 'HEAD'): string {
  return git(repo, 'log', '-1', '--format=%s', ref);
}

export function commitParents(repo: string, ref = 'HEAD'): string[] {
  return git(repo, 'rev-list', '--parents', '-n', '1', ref).split(/\s+/).slice(1);
}

export function logOneline(repo: string, ref = 'HEAD', limit = 10): string {
  return git(repo, 'log', '--oneline', `-n${limit}`, ref);
}

export function fileUrl(localPath: string): string {
  return `file://${localPath}`;
}

/**
 * Build a SyncEngineContext with sane defaults for tests.
 * `repoDir` is intentionally required: an empty repoDir resolves to the process
 * cwd and would pollute the project checkout (see validateRepoDir in the engine).
 */
export function makeSyncContext(
  overrides: Partial<SyncEngineContext> & { repoDir: string },
): SyncEngineContext {
  return {
    itemId: 1,
    mode: 'sync',
    sourceUrl: '',
    targetUrl: null,
    branches: '*',
    syncTags: true,
    sourceAuth: null,
    targetAuth: null,
    timeoutMs: 60_000,
    ...overrides,
  };
}

/** Build a TestConnectionContext with sane defaults for tests. */
export function makeTestConnectionContext(
  overrides: Partial<TestConnectionContext>,
): TestConnectionContext {
  return {
    sourceUrl: '',
    sourceAuth: null,
    targetUrl: null,
    targetAuth: null,
    workDir: '',
    timeoutMs: 60_000,
    ...overrides,
  };
}

/** Collects progress lines passed through `onLog`. */
export function createLogCollector(): { lines: string[]; onLog: (line: string) => void } {
  const lines: string[] = [];
  return { lines, onLog: (line: string) => lines.push(line) };
}
