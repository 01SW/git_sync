/**
 * Git sync engine.
 *
 * Two operating modes:
 *  - backup: mirror the source repository into `<repoDir>/mirror.git`
 *  - sync:   fetch the source into a work repo and push selected branches and
 *            tags to the target repository (fast-forward or automatic merge,
 *            never force-push)
 *
 * The engine is intentionally DB/HTTP free: the caller resolves credentials
 * and paths, the engine performs git operations and returns a structured
 * result. `run()` and `testConnection()` never throw.
 */
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type {
  BranchSyncResult,
  RunDetail,
  SyncEngineResult,
  TestConnectionResult,
} from '../../shared/types.js';
import { GitCommandError, gitErrorText, runGit } from './exec.js';
import type { RunGitOptions } from './exec.js';
import { knownHostsPathFor, prepareGitAuth } from './auth.js';
import type { PreparedGitAuth } from './auth.js';
import {
  compileBranchFilter,
  countLines,
  errorMessage,
  firstLine,
  isLocalRepoUrl,
  redactForLog,
  redactUrlUserInfo,
  resolveLocalRepoUrl,
  shortSha,
  tailLines,
} from './util.js';
import type { GitEngine, GitExecResult, SyncEngineContext, TestConnectionContext } from './types.js';

/** Maximum number of characters kept in the persisted execution log (~200KB). */
const MAX_LOG_CHARS = 200_000;

export interface GitEngineOptions {
  /** git executable to spawn (defaults to `git`). */
  gitBinary?: string;
}

/* ------------------------------------------------------------------ */
/* Logging                                                             */
/* ------------------------------------------------------------------ */

class RunLog {
  private readonly lines: string[] = [];
  private size = 0;
  private truncated = false;
  private secrets: (string | null | undefined)[] = [];

  constructor(private readonly onLog?: (line: string) => void) {}

  setSecrets(secrets: readonly (string | null | undefined)[]): void {
    this.secrets = [...secrets];
  }

  add(line: string): void {
    for (const part of line.split(/\r?\n/)) {
      this.addLine(part);
    }
  }

  private addLine(line: string): void {
    const text = redactForLog(line, this.secrets);
    if (!this.truncated) {
      if (this.size + text.length + 1 > MAX_LOG_CHARS) {
        this.truncated = true;
        this.lines.push('...[日志过长已截断]...');
      } else {
        this.lines.push(text);
        this.size += text.length + 1;
      }
    }
    try {
      this.onLog?.(text);
    } catch {
      // A broken progress callback must never break a sync run.
    }
  }

  text(): string {
    return this.lines.join('\n');
  }
}

/* ------------------------------------------------------------------ */
/* Executor bound to a log + timeout                                   */
/* ------------------------------------------------------------------ */

interface GitCallOptions {
  cwd: string;
  /** Auth material for commands that talk to a remote. */
  auth?: PreparedGitAuth | null;
}

interface Executor {
  readonly timeoutMs: number;
  git(args: readonly string[], opts: GitCallOptions): Promise<GitExecResult>;
}

function normalizeTimeout(timeoutMs: number | null | undefined): number {
  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) return timeoutMs;
  return 600_000;
}

function createExecutor(gitBinary: string, timeoutMs: number, log: RunLog): Executor {
  return {
    timeoutMs,
    git(args: readonly string[], opts: GitCallOptions): Promise<GitExecResult> {
      const runOpts: RunGitOptions = {
        cwd: opts.cwd,
        timeoutMs,
        gitBinary,
        onLog: (line: string) => log.add(line),
      };
      const auth = opts.auth ?? null;
      if (auth) {
        runOpts.env = auth.env;
        runOpts.secrets = auth.secrets;
        if (auth.args.length > 0) runOpts.globalArgs = auth.args;
      }
      return runGit(args, runOpts);
    },
  };
}

/* ------------------------------------------------------------------ */
/* Small git helpers                                                   */
/* ------------------------------------------------------------------ */

async function pathExists(target: string): Promise<boolean> {
  const { stat } = await import('node:fs/promises');
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

/** A work-tree repository: `<dir>/.git` exists. */
async function isGitDirectory(workDir: string): Promise<boolean> {
  return pathExists(path.join(workDir, '.git'));
}

/** A bare repository / git dir: `HEAD` and `objects/` exist directly inside. */
async function isBareGitDirectory(gitDir: string): Promise<boolean> {
  const [head, objects] = await Promise.all([
    pathExists(path.join(gitDir, 'HEAD')),
    pathExists(path.join(gitDir, 'objects')),
  ]);
  return head && objects;
}

async function readRefSha(
  exec: Executor,
  cwd: string,
  ref: string,
): Promise<string | null> {
  const res = await exec.git(['rev-parse', '--verify', '--quiet', ref], { cwd });
  if (!res.ok) return null;
  const sha = firstLine(res.stdout);
  return sha && /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
}

async function isAncestor(
  exec: Executor,
  cwd: string,
  ancestor: string,
  descendant: string,
): Promise<boolean | null> {
  const res = await exec.git(['merge-base', '--is-ancestor', ancestor, descendant], { cwd });
  if (res.ok) return true;
  if (res.code === 1) return false;
  return null;
}

/** Snapshot of local refs (used to detect source changes between fetches). */
async function refsSnapshot(
  exec: Executor,
  cwd: string,
  patterns: readonly string[],
): Promise<string> {
  const res = await exec.git(
    ['for-each-ref', '--format=%(objectname) %(refname)', ...patterns],
    { cwd },
  );
  if (!res.ok) return '';
  const lines = res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.join('\n');
}

interface EnsureRemoteResult {
  error: string | null;
  /** True when an existing remote's url was changed. */
  urlChanged: boolean;
}

async function ensureRemote(
  exec: Executor,
  log: RunLog,
  workDir: string,
  name: string,
  url: string,
): Promise<EnsureRemoteResult> {
  const current = await exec.git(['remote', 'get-url', name], { cwd: workDir });
  if (!current.ok) {
    const added = await exec.git(['remote', 'add', name, url], { cwd: workDir });
    if (!added.ok) {
      return { error: gitErrorText(added, [], '添加远程仓库失败'), urlChanged: false };
    }
    log.add(`已添加远程仓库 ${name}`);
    return { error: null, urlChanged: false };
  }
  const existing = current.stdout.trim();
  if (existing !== url.trim()) {
    const updated = await exec.git(['remote', 'set-url', name, url], { cwd: workDir });
    if (!updated.ok) {
      return { error: gitErrorText(updated, [], '更新远程仓库地址失败'), urlChanged: true };
    }
    log.add(`已更新远程仓库 ${name} 的地址`);
    return { error: null, urlChanged: true };
  }
  return { error: null, urlChanged: false };
}

/**
 * Drop every local tag in the work repository. Called when the source url
 * changed: `git fetch --tags` adds the new source's tags but never removes tags
 * that only existed in the previous source, and those stale tags would
 * otherwise be pushed to the target.
 */
async function clearLocalTags(exec: Executor, log: RunLog, workDir: string): Promise<void> {
  const list = await exec.git(['for-each-ref', '--format=%(refname)', 'refs/tags'], {
    cwd: workDir,
  });
  if (!list.ok) {
    log.add('提示：读取旧源仓库本地标签失败（已忽略）');
    return;
  }
  const names = list.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('refs/tags/'))
    .map((line) => line.slice('refs/tags/'.length))
    .filter((line) => line.length > 0);
  if (names.length === 0) return;
  const del = await exec.git(['tag', '-d', '--', ...names], { cwd: workDir });
  if (del.ok) {
    log.add(`源仓库地址已变更，已清理 ${names.length} 个旧源仓库本地标签`);
  } else {
    log.add(`提示：清理旧源仓库本地标签失败（已忽略）：${gitErrorText(del)}`);
  }
}

function parseLsRemoteHeads(stdout: string): string[] {
  const branches: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^[0-9a-fA-F]{7,64}\trefs\/heads\/(.+)$/.exec(line.trim());
    if (match?.[1]) branches.push(match[1]);
  }
  return branches;
}

function parseTagsRef(stdout: string): { name: string; sha: string }[] {
  const tags: { name: string; sha: string }[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const space = trimmed.indexOf(' ');
    if (space <= 0) continue;
    const sha = trimmed.slice(0, space);
    const ref = trimmed.slice(space + 1);
    if (!ref.startsWith('refs/tags/')) continue;
    const name = ref.slice('refs/tags/'.length);
    if (name.length === 0) continue;
    tags.push({ name, sha });
  }
  return tags;
}

function classifyProbeFailure(text: string): string {
  const lower = text.toLowerCase();
  if (
    lower.includes('could not read username') ||
    lower.includes('authentication failed') ||
    lower.includes('permission denied') ||
    lower.includes('access denied') ||
    lower.includes('invalid username or password') ||
    lower.includes('terminal prompts disabled') ||
    lower.includes('unauthorized') ||
    lower.includes('鉴权失败') ||
    lower.includes('认证失败') ||
    lower.includes('身份验证失败')
  ) {
    return '认证失败';
  }
  if (lower.includes('does not appear to be a git repository') || lower.includes('repository not found')) {
    return '仓库不存在或不可访问';
  }
  if (
    lower.includes('could not resolve host') ||
    lower.includes('connection refused') ||
    lower.includes('connection timed out') ||
    lower.includes('network is unreachable') ||
    lower.includes('unable to access') ||
    lower.includes('failed to connect') ||
    lower.includes('no route to host')
  ) {
    return '网络连接失败';
  }
  if (lower.includes('超时')) return '连接超时';
  return '连接失败';
}

/* ------------------------------------------------------------------ */
/* Result builders                                                     */
/* ------------------------------------------------------------------ */

interface BackupState {
  sourceChanged: boolean;
  tags: { pushed: number; total: number };
  backup?: RunDetail['backup'];
}

interface SyncState {
  sourceChanged: boolean;
  branches: BranchSyncResult[];
  tags: { pushed: number; total: number };
}

function backupFailure(
  log: RunLog,
  state: BackupState,
  summary: string,
  error: string,
): SyncEngineResult {
  return {
    status: 'failed',
    summary,
    error,
    mode: 'backup',
    sourceChanged: state.sourceChanged,
    branches: [],
    tags: state.tags,
    backup: state.backup,
    log: log.text(),
  };
}

function syncFailure(
  log: RunLog,
  state: SyncState,
  summary: string,
  error: string,
): SyncEngineResult {
  return {
    status: 'failed',
    summary,
    error,
    mode: 'sync',
    sourceChanged: state.sourceChanged,
    branches: state.branches,
    tags: state.tags,
    log: log.text(),
  };
}

const CHANGED_ACTIONS = new Set<BranchSyncResult['action']>(['created', 'fast_forward', 'merged']);
const ACTION_LABELS: Record<string, string> = {
  created: '新建',
  fast_forward: '快进',
  merged: '合并',
};

function buildSuccessSummary(branches: BranchSyncResult[], tags: { pushed: number; total: number }): string {
  const changed = branches.filter((branch) => CHANGED_ACTIONS.has(branch.action));
  if (changed.length === 0) {
    if (tags.pushed > 0) return `已同步 ${tags.pushed} 个标签`;
    return '无变更';
  }
  const parts = changed
    .map((branch) => `${branch.branch}（${ACTION_LABELS[branch.action] ?? branch.action}）`)
    .join('、');
  let summary = `已同步 ${changed.length} 个分支：${parts}`;
  if (tags.pushed > 0) summary += `，${tags.pushed} 个标签`;
  return summary;
}

/**
 * The engine writes repositories under `<repoDir>/...`. An empty or cwd-relative
 * repoDir must never be used: it would resolve to the process working directory
 * and pollute the application checkout with remotes/worktrees.
 */
function validateRepoDir(repoDir: string): string | null {
  if (typeof repoDir !== 'string' || repoDir.trim() === '') {
    return 'repoDir 不能为空（同步引擎需要一个独立的仓库存储目录）';
  }
  const resolved = path.resolve(repoDir);
  if (resolved === path.resolve(process.cwd())) {
    return 'repoDir 不能是进程工作目录（会污染应用自身的代码仓库）';
  }
  return null;
}

function cleanupAuth(auth: PreparedGitAuth | null): Promise<void> {
  if (!auth) return Promise.resolve();
  return auth.cleanup().catch(() => {});
}

/* ------------------------------------------------------------------ */
/* backup mode                                                         */
/* ------------------------------------------------------------------ */

async function runBackupCycle(ctx: SyncEngineContext, gitBinary: string): Promise<SyncEngineResult> {
  const log = new RunLog(ctx.onLog);
  const timeoutMs = normalizeTimeout(ctx.timeoutMs);
  const exec = createExecutor(gitBinary, timeoutMs, log);
  const state: BackupState = { sourceChanged: false, tags: { pushed: 0, total: 0 } };
  let auth: PreparedGitAuth | null = null;

  try {
    const repoDir = path.resolve(ctx.repoDir);
    const mirrorDir = path.join(repoDir, 'mirror.git');
    const sourceUrl = resolveLocalRepoUrl(ctx.sourceUrl);
    await mkdir(repoDir, { recursive: true });

    auth = await prepareGitAuth(ctx.sourceAuth, {
      url: sourceUrl,
      knownHostsDir: path.dirname(repoDir),
    });
    log.setSecrets(auth.secrets);
    log.add(`开始镜像备份（源仓库：${redactUrlUserInfo(sourceUrl)}）`);

    let existed = await isBareGitDirectory(mirrorDir);
    if (!existed && (await pathExists(mirrorDir))) {
      // A partial/broken directory from an interrupted clone: start over.
      log.add('检测到不完整的镜像目录，重新创建');
      await rm(mirrorDir, { recursive: true, force: true });
    }

    if (!existed) {
      log.add('克隆源仓库（--mirror）...');
      const clone = await exec.git(['clone', '--mirror', sourceUrl, mirrorDir], {
        cwd: repoDir,
        auth,
      });
      if (!clone.ok) {
        log.add(`镜像克隆失败：${gitErrorText(clone, auth.secrets)}`);
        return backupFailure(
          log,
          state,
          '拉取源仓库失败',
          gitErrorText(clone, auth.secrets, 'git clone --mirror 失败'),
        );
      }
      state.sourceChanged = true;
    } else {
      const snapshotMirror = async (): Promise<string> => {
        const res = await exec.git(
          ['--git-dir', mirrorDir, 'for-each-ref', '--format=%(objectname) %(refname)'],
          { cwd: repoDir, auth },
        );
        return res.ok ? res.stdout.trim() : '';
      };
      const beforeSnapshot = await snapshotMirror();

      const currentUrl = await exec.git(
        ['--git-dir', mirrorDir, 'remote', 'get-url', 'origin'],
        { cwd: repoDir, auth },
      );
      const existingUrl = currentUrl.ok ? currentUrl.stdout.trim() : '';
      if (existingUrl.length > 0 && existingUrl !== sourceUrl) {
        log.add(`源仓库地址已变更，更新 origin：${redactUrlUserInfo(existingUrl)} -> ${redactUrlUserInfo(sourceUrl)}`);
        const setUrl = await exec.git(
          ['--git-dir', mirrorDir, 'remote', 'set-url', 'origin', sourceUrl],
          { cwd: repoDir, auth },
        );
        if (!setUrl.ok) {
          return backupFailure(
            log,
            state,
            '拉取源仓库失败',
            gitErrorText(setUrl, auth.secrets, '更新 origin 地址失败'),
          );
        }
      }

      log.add('从源仓库更新镜像（remote update --prune）...');
      const update = await exec.git(
        ['--git-dir', mirrorDir, 'remote', 'update', '--prune'],
        { cwd: repoDir, auth },
      );
      if (!update.ok) {
        log.add(`镜像更新失败：${gitErrorText(update, auth.secrets)}`);
        return backupFailure(
          log,
          state,
          '拉取源仓库失败',
          gitErrorText(update, auth.secrets, 'git remote update 失败'),
        );
      }
      if (update.stderr.trim().length > 0) log.add(tailLines(update.stderr, 6));
      const afterSnapshot = await snapshotMirror();
      state.sourceChanged = beforeSnapshot !== afterSnapshot;
    }

    // Collect backup information from the mirror.
    const refsRes = await exec.git(
      ['--git-dir', mirrorDir, 'for-each-ref', '--format=%(objectname) %(refname)'],
      { cwd: repoDir, auth },
    );
    const refsSnapshotText = refsRes.ok ? refsRes.stdout : '';
    const refCount = countLines(refsSnapshotText);

    const tagsRes = await exec.git(
      [
        '--git-dir',
        mirrorDir,
        'for-each-ref',
        '--format=%(objectname) %(refname)',
        'refs/tags',
      ],
      { cwd: repoDir, auth },
    );
    const tags = tagsRes.ok ? parseTagsRef(tagsRes.stdout) : [];
    state.tags = { pushed: 0, total: tags.length };

    const headRes = await exec.git(['--git-dir', mirrorDir, 'rev-parse', 'HEAD'], {
      cwd: repoDir,
      auth,
    });
    const headSha = headRes.ok ? (firstLine(headRes.stdout) ?? null) : null;
    const branchRes = await exec.git(
      ['--git-dir', mirrorDir, 'symbolic-ref', '--short', 'HEAD'],
      { cwd: repoDir, auth },
    );
    const headBranch = branchRes.ok ? (firstLine(branchRes.stdout) ?? null) : null;
    state.backup = { headSha, headBranch, refCount };

    // Opportunistic housekeeping; failures are not interesting.
    const gc = await exec.git(['--git-dir', mirrorDir, 'gc', '--auto'], {
      cwd: repoDir,
      auth,
    });
    if (!gc.ok) log.add('提示：git gc --auto 失败（已忽略）');

    const label = headSha ? `${headBranch ?? 'HEAD'}@${shortSha(headSha)}` : '空仓库';
    const refreshed = existed;
    let summary: string;
    if (!refreshed) summary = `镜像备份已创建：${label}（${refCount} 个引用）`;
    else if (state.sourceChanged) summary = `镜像备份已更新：${label}（${refCount} 个引用）`;
    else summary = '镜像无变更';

    if (existed) {
      log.add(
        state.sourceChanged
          ? `源仓库有更新：${label}（${refCount} 个引用，${tags.length} 个标签）`
          : '源仓库无更新',
      );
    } else {
      log.add(`镜像备份完成：${label}（${refCount} 个引用，${tags.length} 个标签）`);
    }

    return {
      status: 'success',
      summary,
      mode: 'backup',
      sourceChanged: state.sourceChanged,
      branches: [],
      tags: state.tags,
      backup: state.backup,
      log: log.text(),
    };
  } catch (error) {
    const message = redactForLog(errorMessage(error));
    log.add(`执行异常：${message}`);
    return backupFailure(log, state, '镜像备份执行失败', message);
  } finally {
    await cleanupAuth(auth);
  }
}

/* ------------------------------------------------------------------ */
/* sync mode                                                           */
/* ------------------------------------------------------------------ */

async function syncTags(
  exec: Executor,
  log: RunLog,
  workDir: string,
  targetAuth: PreparedGitAuth,
  enabled: boolean,
): Promise<{ pushed: number; total: number }> {
  const tagsRes = await exec.git(
    ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/tags'],
    { cwd: workDir },
  );
  if (!tagsRes.ok) {
    log.add(`读取源标签失败，跳过标签同步：${gitErrorText(tagsRes)}`);
    return { pushed: 0, total: 0 };
  }
  const tags = parseTagsRef(tagsRes.stdout);
  const total = tags.length;
  if (!enabled) {
    if (total > 0) log.add(`标签同步已关闭（源仓库有 ${total} 个标签，未同步）`);
    return { pushed: 0, total: 0 };
  }
  if (total === 0) {
    log.add('源仓库没有标签');
    return { pushed: 0, total: 0 };
  }

  const targetTags = new Map<string, string>();
  const lsRemote = await exec.git(['ls-remote', '--tags', 'target'], {
    cwd: workDir,
    auth: targetAuth,
  });
  if (lsRemote.ok) {
    for (const line of lsRemote.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      const match = /^([0-9a-fA-F]{7,64})\trefs\/tags\/(.+)$/.exec(trimmed);
      if (!match?.[1] || !match[2] || match[2].endsWith('^{}')) continue;
      targetTags.set(match[2], match[1]);
    }
  } else {
    log.add(`读取目标标签失败，仍尝试推送：${gitErrorText(lsRemote, targetAuth.secrets)}`);
  }

  let pushed = 0;
  let skipped = 0;
  for (const tag of tags) {
    const existing = targetTags.get(tag.name);
    if (existing === tag.sha) continue;
    const push = await exec.git(
      ['push', 'target', `refs/tags/${tag.name}:refs/tags/${tag.name}`],
      { cwd: workDir, auth: targetAuth },
    );
    if (push.ok) {
      pushed += 1;
      log.add(`标签 ${tag.name}：已推送`);
    } else {
      skipped += 1;
      const reason = existing
        ? '目标仓库已存在同名但内容不同的标签，已跳过'
        : '推送失败，已跳过';
      log.add(`标签 ${tag.name}：${reason}（${gitErrorText(push, targetAuth.secrets)}）`);
    }
  }
  log.add(`标签同步完成：推送 ${pushed} 个，跳过 ${skipped} 个（源仓库共 ${total} 个）`);
  return { pushed, total };
}

async function runSyncCycle(ctx: SyncEngineContext, gitBinary: string): Promise<SyncEngineResult> {
  const log = new RunLog(ctx.onLog);
  const timeoutMs = normalizeTimeout(ctx.timeoutMs);
  const exec = createExecutor(gitBinary, timeoutMs, log);
  const state: SyncState = { sourceChanged: false, branches: [], tags: { pushed: 0, total: 0 } };
  let sourceAuth: PreparedGitAuth | null = null;
  let targetAuth: PreparedGitAuth | null = null;

  try {
    const targetUrl = resolveLocalRepoUrl(ctx.targetUrl?.trim() ?? '');
    if (targetUrl.length === 0) {
      return syncFailure(log, state, '同步失败：未配置目标仓库地址', 'targetUrl 为空');
    }
    const sourceUrl = resolveLocalRepoUrl(ctx.sourceUrl);

    const repoDir = path.resolve(ctx.repoDir);
    const workDir = path.join(repoDir, 'work');
    await mkdir(repoDir, { recursive: true });

    const knownHostsDir = path.dirname(repoDir);
    sourceAuth = await prepareGitAuth(ctx.sourceAuth, { url: sourceUrl, knownHostsDir });
    targetAuth = await prepareGitAuth(ctx.targetAuth, { url: targetUrl, knownHostsDir });
    log.setSecrets([...sourceAuth.secrets, ...targetAuth.secrets]);
    log.add(
      `开始同步（源：${redactUrlUserInfo(sourceUrl)}，目标：${redactUrlUserInfo(targetUrl)}）`,
    );

    // 1. Ensure the work repository exists.
    let initialized = await isGitDirectory(workDir);
    if (!initialized && (await pathExists(workDir))) {
      log.add('检测到不完整的工作目录，重新创建');
      await rm(workDir, { recursive: true, force: true });
    }
    if (!initialized) {
      await mkdir(workDir, { recursive: true });
      const init = await exec.git(['init'], { cwd: workDir });
      if (!init.ok) {
        return syncFailure(
          log,
          state,
          '初始化本地工作仓库失败',
          gitErrorText(init, [], 'git init 失败'),
        );
      }
      log.add('已初始化本地工作仓库');
    }

    // 2. Keep remotes in sync with the configured urls.
    const sourceRemote = await ensureRemote(exec, log, workDir, 'source', sourceUrl);
    if (sourceRemote.error) {
      return syncFailure(log, state, '更新源仓库配置失败', sourceRemote.error);
    }
    if (sourceRemote.urlChanged) {
      // Tags in the work repository belong to the previous source; drop them so
      // they cannot be pushed to the target as if they still existed.
      await clearLocalTags(exec, log, workDir);
    }
    const targetRemote = await ensureRemote(exec, log, workDir, 'target', targetUrl);
    if (targetRemote.error) {
      return syncFailure(log, state, '更新目标仓库配置失败', targetRemote.error);
    }

    // 3. Local identity / housekeeping so merges can be created.
    const configs: [string, string][] = [
      ['user.name', 'git-sync'],
      ['user.email', 'git-sync@localhost'],
      ['commit.gpgsign', 'false'],
      ['gc.auto', '0'],
    ];
    for (const [key, value] of configs) {
      const res = await exec.git(['config', '--local', key, value], { cwd: workDir });
      if (!res.ok) log.add(`提示：设置 git config ${key} 失败（已忽略）`);
    }

    // 4. Fetch source, tracking whether anything actually changed.
    const beforeSnapshot = await refsSnapshot(exec, workDir, [
      'refs/remotes/source',
      'refs/tags',
    ]);
    log.add('拉取源仓库更新...');
    const fetchSource = await exec.git(
      ['fetch', '--prune', '--tags', 'source', '+refs/heads/*:refs/remotes/source/*'],
      { cwd: workDir, auth: sourceAuth },
    );
    if (!fetchSource.ok) {
      log.add(`拉取源仓库失败：${gitErrorText(fetchSource, sourceAuth.secrets)}`);
      return syncFailure(
        log,
        state,
        '拉取源仓库失败',
        gitErrorText(fetchSource, sourceAuth.secrets, 'git fetch source 失败'),
      );
    }
    if (fetchSource.stderr.trim().length > 0) log.add(tailLines(fetchSource.stderr, 6));
    const afterSnapshot = await refsSnapshot(exec, workDir, ['refs/remotes/source', 'refs/tags']);
    state.sourceChanged = beforeSnapshot !== afterSnapshot;
    log.add(state.sourceChanged ? '检测到源仓库有更新' : '源仓库无更新');

    // 5. Fetch target tracking refs.
    log.add('拉取目标仓库更新...');
    const fetchTarget = await exec.git(
      ['fetch', '--prune', '--no-tags', 'target', '+refs/heads/*:refs/remotes/target/*'],
      { cwd: workDir, auth: targetAuth },
    );
    if (!fetchTarget.ok) {
      log.add(`拉取目标仓库失败：${gitErrorText(fetchTarget, targetAuth.secrets)}`);
      return syncFailure(
        log,
        state,
        '拉取目标仓库失败',
        gitErrorText(fetchTarget, targetAuth.secrets, 'git fetch target 失败'),
      );
    }

    // 6. Determine which branches to sync.
    const listRes = await exec.git(
      ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/source'],
      { cwd: workDir },
    );
    if (!listRes.ok) {
      return syncFailure(
        log,
        state,
        '读取源分支列表失败',
        gitErrorText(listRes, [], 'git for-each-ref 失败'),
      );
    }
    const allBranches = listRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((ref) => (ref.startsWith('source/') ? ref.slice('source/'.length) : ref))
      .filter((branch) => branch.length > 0 && branch !== 'HEAD');
    const filter = compileBranchFilter(ctx.branches);
    const branches = allBranches.filter(filter);
    log.add(
      `源分支共 ${allBranches.length} 个，按规则「${ctx.branches || '*'}]」匹配 ${branches.length} 个` +
        (branches.length > 0 ? `：${branches.join('、')}` : ''),
    );

    // 7. Sync each branch.
    const pushFailures: { branch: string; error: string }[] = [];
    const conflictBranches: { branch: string; files: string[] }[] = [];

    for (const branch of branches) {
      const sourceRef = `refs/remotes/source/${branch}`;
      const targetRef = `refs/remotes/target/${branch}`;
      const sourceSha = await readRefSha(exec, workDir, sourceRef);
      if (!sourceSha) {
        log.add(`分支 ${branch}：无法读取源分支提交，跳过`);
        state.branches.push({ branch, action: 'skipped', detail: '无法读取源分支提交' });
        continue;
      }
      const targetSha = await readRefSha(exec, workDir, targetRef);

      if (!targetSha) {
        log.add(`分支 ${branch}：目标仓库中不存在，创建新分支`);
        const push = await exec.git(['push', 'target', `${sourceRef}:refs/heads/${branch}`], {
          cwd: workDir,
          auth: targetAuth,
        });
        if (!push.ok) {
          const error = gitErrorText(push, targetAuth.secrets, '推送失败');
          pushFailures.push({ branch, error });
          state.branches.push({
            branch,
            action: 'skipped',
            sourceSha,
            detail: `推送失败：${tailLines(error, 3)}`,
          });
          log.add(`分支 ${branch}：推送失败（${tailLines(error, 3)}）`);
          continue;
        }
        state.branches.push({ branch, action: 'created', sourceSha });
        log.add(`分支 ${branch}：已创建（${shortSha(sourceSha)}）`);
        continue;
      }

      if (sourceSha === targetSha) {
        state.branches.push({ branch, action: 'up_to_date', sourceSha, targetSha });
        continue;
      }

      const targetIsAncestor = await isAncestor(exec, workDir, targetSha, sourceSha);
      if (targetIsAncestor === true) {
        log.add(`分支 ${branch}：可快进 ${shortSha(targetSha)} -> ${shortSha(sourceSha)}`);
        const push = await exec.git(['push', 'target', `${sourceRef}:refs/heads/${branch}`], {
          cwd: workDir,
          auth: targetAuth,
        });
        if (!push.ok) {
          const error = gitErrorText(push, targetAuth.secrets, '推送失败');
          pushFailures.push({ branch, error });
          state.branches.push({
            branch,
            action: 'skipped',
            sourceSha,
            targetSha,
            detail: `推送失败：${tailLines(error, 3)}`,
          });
          log.add(`分支 ${branch}：快进推送失败（${tailLines(error, 3)}）`);
          continue;
        }
        state.branches.push({ branch, action: 'fast_forward', sourceSha, targetSha });
        log.add(`分支 ${branch}：已快进到 ${shortSha(sourceSha)}`);
        continue;
      }

      const sourceIsAncestor = await isAncestor(exec, workDir, sourceSha, targetSha);
      if (sourceIsAncestor === true) {
        state.branches.push({
          branch,
          action: 'target_ahead',
          sourceSha,
          targetSha,
          detail: '目标仓库领先，已跳过（不回退目标分支）',
        });
        log.add(`分支 ${branch}：目标仓库领先（${shortSha(targetSha)}），跳过`);
        continue;
      }

      // Diverged histories: create a merge commit on top of the source.
      const mergeBase = await exec.git(['merge-base', sourceSha, targetSha], { cwd: workDir });
      if (!mergeBase.ok || firstLine(mergeBase.stdout) === null) {
        log.add(`分支 ${branch}：源与目标没有共同祖先，无法自动合并`);
        state.branches.push({
          branch,
          action: 'conflict',
          sourceSha,
          targetSha,
          conflicts: [],
          detail: '源与目标没有共同祖先，无法自动合并',
        });
        conflictBranches.push({ branch, files: [] });
        continue;
      }

      log.add(`分支 ${branch}：检测到分叉，自动合并目标分支（${shortSha(targetSha)}）`);
      const checkout = await exec.git(['checkout', '-q', '--force', '--detach', sourceSha], {
        cwd: workDir,
      });
      if (!checkout.ok) {
        log.add(`分支 ${branch}：切换工作区失败：${gitErrorText(checkout)}`);
        return syncFailure(
          log,
          state,
          '同步失败：切换工作区失败',
          gitErrorText(checkout, [], 'git checkout 失败'),
        );
      }
      const merge = await exec.git(
        [
          'merge',
          '--no-ff',
          '-m',
          `Merge target branch '${branch}' for git-sync`,
          targetSha,
        ],
        { cwd: workDir },
      );
      if (!merge.ok) {
        const diff = await exec.git(['diff', '--name-only', '--diff-filter=U'], { cwd: workDir });
        const files = diff.ok
          ? diff.stdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line.length > 0)
          : [];
        await exec.git(['merge', '--abort'], { cwd: workDir });
        state.branches.push({
          branch,
          action: 'conflict',
          sourceSha,
          targetSha,
          conflicts: files,
          detail: files.length > 0 ? `合并冲突（${files.length} 个文件）` : '自动合并失败',
        });
        conflictBranches.push({ branch, files });
        log.add(
          `分支 ${branch}：合并冲突` +
            (files.length > 0 ? `，冲突文件：${files.join('、')}` : '（无法自动合并）'),
        );
        continue;
      }

      const mergeSha = await readRefSha(exec, workDir, 'HEAD');
      log.add(`分支 ${branch}：合并成功，生成合并提交 ${shortSha(mergeSha)}`);
      const push = await exec.git(['push', 'target', `HEAD:refs/heads/${branch}`], {
        cwd: workDir,
        auth: targetAuth,
      });
      if (!push.ok) {
        const error = gitErrorText(push, targetAuth.secrets, '推送失败');
        pushFailures.push({ branch, error });
        state.branches.push({
          branch,
          action: 'skipped',
          sourceSha,
          targetSha,
          mergeSha: mergeSha ?? undefined,
          detail: `合并提交推送失败：${tailLines(error, 3)}`,
        });
        log.add(`分支 ${branch}：合并提交推送失败（${tailLines(error, 3)}）`);
        continue;
      }
      state.branches.push({
        branch,
        action: 'merged',
        sourceSha,
        targetSha,
        mergeSha: mergeSha ?? undefined,
      });
      log.add(`分支 ${branch}：合并提交已推送到目标仓库`);
    }

    // 8. Sync tags.
    state.tags = await syncTags(exec, log, workDir, targetAuth, ctx.syncTags);

    // 9. Build the result.
    if (pushFailures.length > 0) {
      const names = pushFailures.map((failure) => failure.branch).join('、');
      const summary = `同步失败：${pushFailures.length} 个分支推送失败（${names}）`;
      const error = pushFailures[0]?.error ?? '推送失败';
      log.add(summary);
      return syncFailure(log, state, summary, error);
    }
    if (conflictBranches.length > 0) {
      const parts = conflictBranches
        .map((conflict) => `${conflict.branch}（${conflict.files.length} 个文件）`)
        .join('、');
      const summary = `合并冲突：${parts}`;
      log.add(summary);
      return {
        status: 'conflict',
        summary,
        mode: 'sync',
        sourceChanged: state.sourceChanged,
        branches: state.branches,
        tags: state.tags,
        log: log.text(),
      };
    }

    // An empty source has nothing to synchronise: make that explicit instead of
    // reporting a bland "no changes" (which reads like a successful comparison).
    let summary: string;
    if (allBranches.length === 0) {
      log.add('源仓库没有分支');
      summary =
        state.tags.pushed > 0
          ? `源仓库没有分支，已同步 ${state.tags.pushed} 个标签`
          : '源仓库没有分支，无变更';
    } else {
      summary = buildSuccessSummary(state.branches, state.tags);
    }
    log.add(`同步完成：${summary}`);
    return {
      status: 'success',
      summary,
      mode: 'sync',
      sourceChanged: state.sourceChanged,
      branches: state.branches,
      tags: state.tags,
      log: log.text(),
    };
  } catch (error) {
    let message = errorMessage(error);
    if (error instanceof GitCommandError) message = error.message;
    message = redactForLog(message);
    log.add(`执行异常：${message}`);
    return syncFailure(log, state, '同步执行失败', message);
  } finally {
    await cleanupAuth(sourceAuth);
    await cleanupAuth(targetAuth);
  }
}

/* ------------------------------------------------------------------ */
/* connection test                                                     */
/* ------------------------------------------------------------------ */

interface ProbeResult {
  ok: boolean;
  message: string;
  branches?: string[];
}

async function probeRepository(
  gitBinary: string,
  workDir: string,
  url: string,
  auth: PreparedGitAuth,
  timeoutMs: number,
  kind: 'source' | 'target',
): Promise<ProbeResult> {
  const result = await runGit(['ls-remote', '--heads', url], {
    cwd: workDir,
    env: auth.env,
    timeoutMs,
    gitBinary,
    secrets: auth.secrets,
    ...(auth.args.length > 0 ? { globalArgs: auth.args } : {}),
  });

  if (result.ok) {
    const branches = parseLsRemoteHeads(result.stdout);
    if (branches.length === 0) {
      return {
        ok: true,
        message:
          kind === 'target' ? '目标仓库为空，将作为新仓库推送' : '连接成功，仓库暂无分支',
        branches,
      };
    }
    return { ok: true, message: `连接成功，发现 ${branches.length} 个分支`, branches };
  }

  const raw = result.stderr.trim().length > 0 ? result.stderr : result.stdout;
  const reason = classifyProbeFailure(raw);
  const detail = redactForLog(tailLines(raw, 5), auth.secrets);
  return {
    ok: false,
    message: detail.length > 0 ? `${reason}：${detail}` : reason,
  };
}

async function runTestConnection(
  ctx: TestConnectionContext,
  gitBinary: string,
): Promise<TestConnectionResult> {
  const timeoutMs = normalizeTimeout(ctx.timeoutMs);
  const workDir = path.resolve(ctx.workDir);
  let sourceAuth: PreparedGitAuth | null = null;
  let targetAuth: PreparedGitAuth | null = null;

  try {
    await mkdir(workDir, { recursive: true });
    const knownHostsDir = path.dirname(workDir);
    const sourceUrl = resolveLocalRepoUrl(ctx.sourceUrl);
    const targetUrl = resolveLocalRepoUrl(ctx.targetUrl?.trim() ?? '');

    sourceAuth = await prepareGitAuth(ctx.sourceAuth, {
      url: sourceUrl,
      knownHostsDir,
    });
    const source = await probeRepository(
      gitBinary,
      workDir,
      sourceUrl,
      sourceAuth,
      timeoutMs,
      'source',
    );

    let target: TestConnectionResult['target'];
    if (targetUrl.length > 0) {
      targetAuth = await prepareGitAuth(ctx.targetAuth, { url: targetUrl, knownHostsDir });
      const probe = await probeRepository(
        gitBinary,
        workDir,
        targetUrl,
        targetAuth,
        timeoutMs,
        'target',
      );
      target = { ok: probe.ok, message: probe.message };
    }

    return target ? { source, target } : { source };
  } catch (error) {
    const message = redactForLog(errorMessage(error));
    return {
      source: { ok: false, message: `连接测试失败：${message}` },
    };
  } finally {
    await cleanupAuth(sourceAuth);
    await cleanupAuth(targetAuth);
  }
}

/* ------------------------------------------------------------------ */
/* public factory                                                      */
/* ------------------------------------------------------------------ */

/**
 * Create the git sync engine.
 *
 * @param options.gitBinary optional git executable (defaults to `git`)
 */
export function createGitEngine(options: GitEngineOptions = {}): GitEngine {
  const gitBinary = options.gitBinary?.trim() || 'git';
  return {
    async run(ctx: SyncEngineContext): Promise<SyncEngineResult> {
      try {
        // Guard rail: an empty/missing repoDir would resolve to the process cwd
        // and the engine would start adding remotes to an unrelated checkout.
        const repoDirProblem = validateRepoDir(ctx.repoDir);
        if (repoDirProblem) {
          return {
            status: 'failed',
            summary: ctx.mode === 'backup' ? '镜像备份配置错误' : '同步配置错误',
            error: repoDirProblem,
            mode: ctx.mode,
            sourceChanged: false,
            branches: [],
            tags: { pushed: 0, total: 0 },
            log: `[error] ${repoDirProblem}`,
          };
        }
        return ctx.mode === 'backup'
          ? await runBackupCycle(ctx, gitBinary)
          : await runSyncCycle(ctx, gitBinary);
      } catch (error) {
        // Defensive belt-and-braces: the cycles already catch their own errors.
        const message = redactForLog(errorMessage(error));
        return {
          status: 'failed',
          summary: ctx.mode === 'backup' ? '镜像备份执行失败' : '同步执行失败',
          error: message,
          mode: ctx.mode,
          sourceChanged: false,
          branches: [],
          tags: { pushed: 0, total: 0 },
          log: `执行异常：${message}`,
        };
      }
    },
    async testConnection(ctx: TestConnectionContext): Promise<TestConnectionResult> {
      return runTestConnection(ctx, gitBinary);
    },
  };
}

/* Re-exported helpers that other server modules may find useful. */
export { knownHostsPathFor, isLocalRepoUrl, resolveLocalRepoUrl };
