/**
 * Bare mirror operations for the Gitea full backup.
 *
 * These helpers are intentionally independent from the per-item sync engine:
 * the Gitea backup needs "list remote refs first, fetch only when changed",
 * which the existing backup mode does not expose.
 */
import { createHash } from 'node:crypto';
import { mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { PreparedGitAuth } from '../git/auth.js';
import { gitErrorText, runGit } from '../git/exec.js';
import type { GitExecResult } from '../git/types.js';

export interface MirrorPaths {
  /** Parent directory that contains `mirror.git`. */
  repoDir: string;
  /** Bare repository directory. */
  mirrorDir: string;
}

export interface MirrorCommandOptions {
  repoDir: string;
  mirrorDir: string;
  url: string;
  auth: PreparedGitAuth | null;
  timeoutMs: number;
  gitBinary?: string;
  log: (line: string) => void;
}

export interface RefDiff {
  added: string[];
  updated: string[];
  deleted: string[];
  hasChanges: boolean;
}

export interface MirrorHead {
  headSha: string | null;
  headBranch: string | null;
}

export interface CommitInfo {
  sha: string;
  author: string;
  at: string;
  subject: string;
}

function resolvePaths(paths: Pick<MirrorPaths, 'repoDir' | 'mirrorDir'>): MirrorPaths {
  return {
    repoDir: path.resolve(paths.repoDir),
    mirrorDir: path.resolve(paths.mirrorDir),
  };
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

/** A bare repository has HEAD, objects/ and refs/ directly inside. */
export async function isBareRepo(mirrorDir: string): Promise<boolean> {
  const [head, objects, refs] = await Promise.all([
    pathExists(path.join(mirrorDir, 'HEAD')),
    pathExists(path.join(mirrorDir, 'objects')),
    pathExists(path.join(mirrorDir, 'refs')),
  ]);
  return head && objects && refs;
}

function runOptions(options: MirrorCommandOptions): {
  cwd: string;
  timeoutMs: number;
  gitBinary?: string;
  env?: NodeJS.ProcessEnv;
  globalArgs?: readonly string[];
  secrets?: readonly string[];
  onLog: (line: string) => void;
} {
  const auth = options.auth;
  return {
    cwd: options.repoDir,
    timeoutMs: Math.max(1000, options.timeoutMs),
    ...(options.gitBinary ? { gitBinary: options.gitBinary } : {}),
    ...(auth ? { env: auth.env, globalArgs: auth.args, secrets: auth.secrets } : {}),
    onLog: options.log,
  };
}

function failure(result: GitExecResult, auth: PreparedGitAuth | null, fallback: string): string {
  return gitErrorText(result, auth?.secrets ?? [], fallback);
}

/* ------------------------------------------------------------------ */
/* Ref parsing                                                         */
/* ------------------------------------------------------------------ */

export function parseRefLines(text: string): Map<string, string> {
  const refs = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const match = /^([0-9a-fA-F]{7,64})\s+(refs\/\S+)$/.exec(trimmed);
    if (!match?.[1] || !match[2]) continue;
    if (match[2].endsWith('^{}')) continue;
    refs.set(match[2], match[1]);
  }
  return refs;
}

export function serializeRefs(refs: Map<string, string>): string {
  const sorted: Record<string, string> = {};
  for (const key of [...refs.keys()].sort()) {
    sorted[key] = refs.get(key)!;
  }
  return JSON.stringify(sorted);
}

export function parseRefsJson(raw: string | null | undefined): Map<string, string> {
  const refs = new Map<string, string>();
  if (!raw) return refs;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return refs;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (key.startsWith('refs/') && typeof value === 'string' && /^[0-9a-fA-F]{7,64}$/.test(value)) {
        refs.set(key, value);
      }
    }
  } catch {
    // Corrupt snapshots are treated as empty so they are re-fetched, not fatal.
  }
  return refs;
}

export function hashRefs(refs: Map<string, string>): string {
  return createHash('sha256').update(serializeRefs(refs)).digest('hex');
}

export function countRefs(refs: Map<string, string>): {
  total: number;
  branches: number;
  tags: number;
} {
  let branches = 0;
  let tags = 0;
  for (const name of refs.keys()) {
    if (name.startsWith('refs/heads/')) branches += 1;
    else if (name.startsWith('refs/tags/')) tags += 1;
  }
  return { total: refs.size, branches, tags };
}

export function diffRefs(previous: Map<string, string>, next: Map<string, string>): RefDiff {
  const added: string[] = [];
  const updated: string[] = [];
  const deleted: string[] = [];
  for (const [name, sha] of next) {
    const old = previous.get(name);
    if (old === undefined) added.push(name);
    else if (old !== sha) updated.push(name);
  }
  for (const name of previous.keys()) {
    if (!next.has(name)) deleted.push(name);
  }
  added.sort();
  updated.sort();
  deleted.sort();
  return {
    added,
    updated,
    deleted,
    hasChanges: added.length > 0 || updated.length > 0 || deleted.length > 0,
  };
}

/* ------------------------------------------------------------------ */
/* Mirror operations                                                   */
/* ------------------------------------------------------------------ */

/** Clone a mirror; removes a broken/partial directory first. */
export async function cloneMirror(
  options: MirrorCommandOptions,
): Promise<{ ok: boolean; error?: string }> {
  const { repoDir, mirrorDir } = resolvePaths(options);
  await mkdir(repoDir, { recursive: true });
  if (await pathExists(mirrorDir)) {
    if (await isBareRepo(mirrorDir)) return { ok: true };
    options.log(`检测到不完整的镜像目录，重新创建：${mirrorDir}`);
    await rm(mirrorDir, { recursive: true, force: true });
  }
  options.log(`开始克隆镜像（--mirror）：${options.url}`);
  const result = await runGit(['clone', '--mirror', '--', options.url, mirrorDir], runOptions(options));
  if (!result.ok) {
    // Do not leave a half-cloned directory behind: the next run starts clean.
    await rm(mirrorDir, { recursive: true, force: true }).catch(() => {});
    const error = failure(result, options.auth, 'git clone --mirror 失败');
    options.log(`镜像克隆失败：${error}`);
    return { ok: false, error };
  }
  options.log('镜像克隆完成');
  return { ok: true };
}

/** Make sure origin points at the current clone URL (rename/transfer/base URL change). */
export async function ensureOrigin(
  options: MirrorCommandOptions,
): Promise<{ ok: boolean; changed: boolean; error?: string }> {
  const { mirrorDir } = resolvePaths(options);
  const current = await runGit(['--git-dir', mirrorDir, 'remote', 'get-url', 'origin'], runOptions(options));
  if (!current.ok) {
    const added = await runGit(
      ['--git-dir', mirrorDir, 'remote', 'add', 'origin', options.url],
      runOptions(options),
    );
    if (!added.ok) {
      return {
        ok: false,
        changed: false,
        error: failure(added, options.auth, '添加 origin 失败'),
      };
    }
    options.log('已补充 origin 远程地址');
    return { ok: true, changed: true };
  }
  const existing = current.stdout.trim();
  if (existing !== options.url) {
    const updated = await runGit(
      ['--git-dir', mirrorDir, 'remote', 'set-url', 'origin', options.url],
      runOptions(options),
    );
    if (!updated.ok) {
      return {
        ok: false,
        changed: true,
        error: failure(updated, options.auth, '更新 origin 失败'),
      };
    }
    options.log('origin 地址已更新');
    return { ok: true, changed: true };
  }
  return { ok: true, changed: false };
}

/** Update all refs from origin and prune deleted ones. */
export async function updateMirror(
  options: MirrorCommandOptions,
): Promise<{ ok: boolean; error?: string }> {
  const { mirrorDir } = resolvePaths(options);
  const origin = await ensureOrigin(options);
  if (!origin.ok) return { ok: false, error: origin.error };
  const result = await runGit(
    ['--git-dir', mirrorDir, 'remote', 'update', '--prune'],
    runOptions(options),
  );
  if (!result.ok) {
    const error = failure(result, options.auth, 'git remote update 失败');
    options.log(`镜像更新失败：${error}`);
    return { ok: false, error };
  }
  if (result.stderr.trim().length > 0) {
    options.log(result.stderr.trim().split(/\r?\n/).slice(-6).join('\n'));
  }
  return { ok: true };
}

export async function listRemoteRefs(
  options: Pick<MirrorCommandOptions, 'repoDir' | 'url' | 'auth' | 'timeoutMs' | 'gitBinary' | 'log'> & {
    mirrorDir?: string;
  },
): Promise<{ ok: boolean; refs: Map<string, string>; error?: string }> {
  const full: MirrorCommandOptions = {
    repoDir: options.repoDir,
    mirrorDir: options.mirrorDir ?? path.join(options.repoDir, 'mirror.git'),
    url: options.url,
    auth: options.auth,
    timeoutMs: options.timeoutMs,
    ...(options.gitBinary ? { gitBinary: options.gitBinary } : {}),
    log: options.log,
  };
  await mkdir(path.resolve(options.repoDir), { recursive: true });
  const result = await runGit(['ls-remote', '--refs', options.url], runOptions(full));
  if (!result.ok) {
    return {
      ok: false,
      refs: new Map(),
      error: failure(result, options.auth, 'git ls-remote 失败'),
    };
  }
  return { ok: true, refs: parseRefLines(result.stdout) };
}

export async function listLocalRefs(
  options: Pick<MirrorCommandOptions, 'repoDir' | 'mirrorDir' | 'auth' | 'timeoutMs' | 'gitBinary' | 'log'>,
): Promise<{ ok: boolean; refs: Map<string, string>; error?: string }> {
  const full: MirrorCommandOptions = {
    ...options,
    url: '',
  };
  const result = await runGit(
    ['--git-dir', options.mirrorDir, 'for-each-ref', '--format=%(objectname) %(refname)'],
    runOptions(full),
  );
  if (!result.ok) {
    return { ok: false, refs: new Map(), error: failure(result, options.auth, 'git for-each-ref 失败') };
  }
  return { ok: true, refs: parseRefLines(result.stdout) };
}

export async function readMirrorHead(
  options: Pick<MirrorCommandOptions, 'repoDir' | 'mirrorDir' | 'auth' | 'timeoutMs' | 'gitBinary' | 'log'>,
): Promise<MirrorHead> {
  const full: MirrorCommandOptions = { ...options, url: '' };
  const head = await runGit(
    ['--git-dir', options.mirrorDir, 'rev-parse', '--verify', '--quiet', 'HEAD'],
    runOptions(full),
  );
  const headSha = head.ok ? head.stdout.trim().split(/\r?\n/)[0] || null : null;
  const branch = await runGit(
    ['--git-dir', options.mirrorDir, 'symbolic-ref', '--short', 'HEAD'],
    runOptions(full),
  );
  const headBranch = branch.ok ? branch.stdout.trim().split(/\r?\n/)[0] || null : null;
  return { headSha, headBranch };
}

/** Point the mirror's HEAD at the current Gitea default branch, if it exists. */
export async function setMirrorHead(
  options: Pick<MirrorCommandOptions, 'repoDir' | 'mirrorDir' | 'auth' | 'timeoutMs' | 'gitBinary' | 'log'>,
  branch: string | null,
): Promise<boolean> {
  if (!branch) return false;
  const full: MirrorCommandOptions = { ...options, url: '' };
  const ref = `refs/heads/${branch}`;
  const exists = await runGit(
    ['--git-dir', options.mirrorDir, 'show-ref', '--verify', '--quiet', ref],
    runOptions(full),
  );
  if (!exists.ok) return false;
  const result = await runGit(
    ['--git-dir', options.mirrorDir, 'symbolic-ref', 'HEAD', ref],
    runOptions(full),
  );
  return result.ok;
}

export async function readCommitInfo(
  options: Pick<MirrorCommandOptions, 'repoDir' | 'mirrorDir' | 'auth' | 'timeoutMs' | 'gitBinary' | 'log'>,
  sha: string | null,
): Promise<CommitInfo | null> {
  if (!sha) return null;
  const full: MirrorCommandOptions = { ...options, url: '' };
  const result = await runGit(
    [
      '--git-dir',
      options.mirrorDir,
      'log',
      '-1',
      '--format=%H%x00%an%x00%at%x00%s',
      sha,
    ],
    runOptions(full),
  );
  if (!result.ok) return null;
  const [commitSha, author, at, subject] = result.stdout.trim().split('\0');
  if (!commitSha || !author || !at) return null;
  const seconds = Number(at);
  return {
    sha: commitSha,
    author,
    at: Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : new Date().toISOString(),
    subject: subject ?? '',
  };
}

export async function gcMirror(
  options: Pick<MirrorCommandOptions, 'repoDir' | 'mirrorDir' | 'auth' | 'timeoutMs' | 'gitBinary' | 'log'>,
): Promise<void> {
  const full: MirrorCommandOptions = { ...options, url: '' };
  const result = await runGit(['--git-dir', options.mirrorDir, 'gc', '--auto'], runOptions(full));
  if (!result.ok) options.log('提示：git gc --auto 失败（已忽略）');
}

/** Fetch LFS objects (only when the instance enables it and git-lfs exists). */
export async function fetchLfs(
  options: MirrorCommandOptions,
): Promise<{ ok: boolean; error?: string }> {
  const { mirrorDir } = resolvePaths(options);
  const result = await runGit(
    ['--git-dir', mirrorDir, 'lfs', 'fetch', '--all', 'origin'],
    runOptions(options),
  );
  if (!result.ok) {
    return { ok: false, error: failure(result, options.auth, 'git lfs fetch 失败') };
  }
  return { ok: true };
}

export { pathExists };
