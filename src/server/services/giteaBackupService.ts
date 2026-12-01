/**
 * Gitea full-instance backup service.
 *
 * This is deliberately independent from the per-item sync service: it owns its
 * own queue, run records, retention and alerts. A repository can be backed up
 * here and also synchronised by an item; the two features do not share state.
 */
import { lstat, mkdir, mkdtemp, readdir, rename, rm, stat, statfs } from 'node:fs/promises';
import path from 'node:path';
import type {
  GiteaRepoChange,
  GiteaRunDetail,
  GiteaRunStats,
  GiteaTestResult,
  RunTrigger,
} from '../../shared/types.js';
import type { AppConfig } from '../config.js';
import type { Stores } from '../db/stores.js';
import type { GiteaInstanceRecord, GiteaRepoRecord } from '../db/types.js';
import { GitCommandError, gitErrorText, runGit } from '../git/exec.js';
import type { GitAuth } from '../git/types.js';
import { prepareGitAuth } from '../git/auth.js';
import type { PreparedGitAuth } from '../git/auth.js';
import { redactForLog } from '../git/util.js';
import { resolveGitAuth } from '../security/credentials.js';
import type { SecretBox } from '../security/crypto.js';
import { errorMessage, nowIso, splitList, truncate } from '../util.js';
import type { Mailer } from './mailer.js';
import { GiteaClient } from '../gitea/api.js';
import type { GiteaApiRepo } from '../gitea/api.js';
import {
  apiRepoFields,
  classifyRepo,
  deletionCandidates,
  findMissingRepos,
  shouldHoldDeletion,
  skipReasonForInstance,
} from '../gitea/reconcile.js';
import {
  cloneMirror,
  diffRefs,
  ensureOrigin,
  fetchLfs,
  gcMirror,
  hashRefs,
  isBareRepo,
  listLocalRefs,
  listRemoteRefs,
  parseRefsJson,
  readCommitInfo,
  readMirrorHead,
  serializeRefs,
  setMirrorHead,
  updateMirror,
} from '../gitea/mirror.js';
import { createGiteaRunLog } from '../gitea/log.js';
import type { GiteaRunLog } from '../gitea/log.js';
import {
  computePurgeAfter,
  compactUtcStamp,
  isDailyDue,
} from '../gitea/schedule.js';
import {
  assertTrashEntry,
  refreshNameIndex,
  writeManifest,
  writeRepoMeta,
} from '../gitea/manifest.js';
import { instancePaths, isInside, repoPaths } from '../gitea/paths.js';

export type GiteaEnqueueReason = 'not_found' | 'already_running' | 'disabled';

export interface GiteaEnqueueResult {
  queued: boolean;
  runId?: number;
  reason?: GiteaEnqueueReason;
}

export interface GiteaBackupStats {
  queueSize: number;
  runningCount: number;
  activeInstanceId: number | null;
}

export interface GiteaBackupService {
  enqueue(
    instanceId: number,
    trigger: RunTrigger,
    options?: { forceDeletion?: boolean },
  ): GiteaEnqueueResult;
  getStats(): GiteaBackupStats;
  isActive(instanceId: number): boolean;
  waitForIdle(timeoutMs: number): Promise<boolean>;
  wake(): void;
  tick(now?: Date): Promise<void>;
  maintenance(now?: Date): Promise<void>;
  testConnection(instanceId: number): Promise<GiteaTestResult>;
  dismissDeletionHold(instanceId: number): void;
  restoreRepo(instanceId: number, repoId: number): Promise<{ repo: GiteaRepoRecord }>;
  purgeRepo(instanceId: number, repoId: number): Promise<void>;
  deleteInstanceData(
    instanceId: number,
    purgeData: boolean,
  ): Promise<{ orphanedTo: string | null; purgeError?: string }>;
}

export interface GiteaBackupServiceDeps {
  config: AppConfig;
  stores: Stores;
  secretBox: SecretBox;
  mailer: Mailer;
  logger?: { error(message: string): void; info?(message: string): void };
  /** Test seam for Gitea HTTP calls. */
  fetchImpl?: typeof fetch;
  /** Test seam for the clock. */
  now?: () => Date;
}

interface QueueEntry {
  instanceId: number;
  runId: number;
  trigger: RunTrigger;
  forceDeletion: boolean;
}

interface ResolvedToken {
  auth: Extract<GitAuth, { type: 'https_token' }>;
  credentialName: string;
}

interface RunContext {
  instance: GiteaInstanceRecord;
  client: GiteaClient;
  auth: PreparedGitAuth;
  log: GiteaRunLog;
  runId: number;
  now: Date;
  paths: ReturnType<typeof instancePaths>;
  timeoutMs: number;
  lsTimeoutMs: number;
  stats: GiteaRunStats;
  changes: GiteaRepoChange[];
  errors: { remoteId: number; fullName: string; message: string }[];
  warnings: string[];
  secrets: string[];
  diskFull: boolean;
  lfsAvailable: boolean;
}

const MAX_DETAIL_CHANGES = 300;
const MAX_DETAIL_ERRORS = 200;
const MAX_WARNINGS = 500;
const MAX_REFS_PER_CHANGE = 50;
const MAX_ITEM_MESSAGE = 200;
const ALERT_LOG_LINES = 40;
const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MIN_FREE_BYTES = 512 * 1024 * 1024;
const WARN_FREE_BYTES = 2 * 1024 * 1024 * 1024;

function emptyStats(): GiteaRunStats {
  return {
    scanComplete: false,
    isAdmin: false,
    totalRepos: 0,
    activeRepos: 0,
    addedRepos: 0,
    renamedRepos: 0,
    changedRepos: 0,
    failedRepos: 0,
    skippedRepos: 0,
    trashedRepos: 0,
    restoredRepos: 0,
    purgedRepos: 0,
    missingRepos: 0,
    addedRefs: 0,
    updatedRefs: 0,
    deletedRefs: 0,
    totalSizeKb: 0,
    guardTriggered: false,
    deletionHold: false,
    diskFull: false,
  };
}

function isoNow(clock: () => Date): string {
  return clock().toISOString();
}

function refsEqual(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

function formatRefList(names: string[], limit = 6): string {
  if (names.length === 0) return '';
  const shown = names.slice(0, limit).join('、');
  return names.length > limit ? `${shown} 等 ${names.length} 个` : shown;
}

function shortError(error: unknown): string {
  const message = error instanceof GitCommandError ? error.message : errorMessage(error);
  return redactForLog(message).split(/\r?\n/).slice(0, 6).join(' ');
}

function pathExists(target: string): Promise<boolean> {
  return stat(target)
    .then(() => true)
    .catch(() => false);
}

/** Gitea returns a 404-style error for a repository whose wiki was never initialised. */
function isMissingWikiError(message: string | null | undefined): boolean {
  const text = (message ?? '').toLowerCase();
  return (
    text.includes("doesn't exist") ||
    text.includes('does not exist') ||
    text.includes('repository not found') ||
    text.includes('wiki not found') ||
    text.includes('not found') ||
    text.includes('未找到') ||
    text.includes('不存在') ||
    text.includes('404')
  );
}

async function findExistingTrashEntry(trashRoot: string, remoteId: number): Promise<string | null> {
  try {
    const entries = await readdir(trashRoot, { withFileTypes: true });
    const matches = entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(`${remoteId}-`))
      .map((entry) => path.join(trashRoot, entry.name))
      .sort();
    return matches.length > 0 ? matches[matches.length - 1]! : null;
  } catch {
    return null;
  }
}

async function diskFreeBytes(target: string): Promise<number | null> {
  try {
    const info = await statfs(target);
    const free = Number(info.bavail) * Number(info.bsize);
    return Number.isFinite(free) ? free : null;
  } catch {
    return null;
  }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

/**
 * Create the Gitea full backup service.
 *
 * Only one run is executed at a time globally: full scans are I/O heavy and
 * serialising them keeps the Gitea instance and the local disk predictable.
 */
export function createGiteaBackupService(deps: GiteaBackupServiceDeps): GiteaBackupService {
  const { config, stores, secretBox, mailer } = deps;
  const clock = deps.now ?? (() => new Date());
  const logger = deps.logger ?? { error: (message: string) => console.error(message) };
  const queue: QueueEntry[] = [];
  const activeIds = new Set<number>();
  const idleWaiters: Array<() => void> = [];
  let runningCount = 0;
  let activeInstanceId: number | null = null;
  let pumping = false;
  let lastMaintenanceAt = 0;

  /* ------------------------------------------------------------------ */
  /* Queue                                                              */
  /* ------------------------------------------------------------------ */

  function notifyIdle(): void {
    if (queue.length > 0 || runningCount > 0) return;
    const waiters = idleWaiters.splice(0, idleWaiters.length);
    for (const waiter of waiters) {
      try {
        waiter();
      } catch {
        /* ignore */
      }
    }
  }

  function pump(): void {
    if (pumping || runningCount > 0) return;
    const entry = queue.shift();
    if (!entry) return;
    pumping = true;
    runningCount = 1;
    activeInstanceId = entry.instanceId;
    void execute(entry)
      .catch((error: unknown) => {
        const message = errorMessage(error);
        logger.error(`[gitea] 实例 #${entry.instanceId} 运行异常：${message}`);
        // A thrown error outside the normal finalisation block would otherwise
        // leave the run/instance stuck in "running" until the next restart.
        try {
          const run = stores.giteaRuns.get(entry.runId);
          if (run?.status === 'running') {
            stores.giteaRuns.finish(entry.runId, {
              status: 'failed',
              finishedAt: isoNow(clock),
              durationMs: Math.max(0, Date.now() - new Date(run.startedAt).getTime()),
              summary: `Gitea 备份异常：${message}`,
              error: message,
              statsJson: null,
              detailJson: null,
              logPath: run.logPath,
              logBytes: run.logBytes,
              alertSent: false,
            });
          }
        } catch {
          /* best effort */
        }
        try {
          stores.giteaInstances.applyRunResult(entry.instanceId, {
            lastRunAt: isoNow(clock),
            status: 'failed',
            message: `Gitea 备份异常：${message}`,
            success: false,
          });
        } catch {
          /* best effort */
        }
      })
      .finally(() => {
        runningCount = 0;
        activeInstanceId = null;
        activeIds.delete(entry.instanceId);
        pumping = false;
        notifyIdle();
        pump();
      });
  }

  function enqueue(
    instanceId: number,
    trigger: RunTrigger,
    options: { forceDeletion?: boolean } = {},
  ): GiteaEnqueueResult {
    const instance = stores.giteaInstances.get(instanceId);
    if (!instance) return { queued: false, reason: 'not_found' };
    if (activeIds.has(instanceId)) return { queued: false, reason: 'already_running' };
    if (trigger === 'schedule' && !instance.enabled) return { queued: false, reason: 'disabled' };

    const run = stores.giteaRuns.create({
      instanceId,
      trigger,
      startedAt: isoNow(clock),
    });
    stores.giteaInstances.markRunning(instanceId);
    activeIds.add(instanceId);
    queue.push({
      instanceId,
      runId: run.id,
      trigger,
      forceDeletion: options.forceDeletion === true,
    });
    pump();
    return { queued: true, runId: run.id };
  }

  function getStats(): GiteaBackupStats {
    return { queueSize: queue.length, runningCount, activeInstanceId };
  }

  function isActive(instanceId: number): boolean {
    return activeIds.has(instanceId);
  }

  function waitForIdle(timeoutMs: number): Promise<boolean> {
    if (queue.length === 0 && runningCount === 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
      timer.unref?.();
      idleWaiters.push(() => finish(true));
    });
  }

  /* ------------------------------------------------------------------ */
  /* Scheduling / maintenance                                            */
  /* ------------------------------------------------------------------ */

  async function tick(now: Date = clock()): Promise<void> {
    try {
      for (const instance of stores.giteaInstances.listEnabled()) {
        if (activeIds.has(instance.id)) continue;
        if (!isDailyDue(instance.dailyAt, instance.lastRunAt, instance.createdAt, now)) continue;
        enqueue(instance.id, 'schedule');
      }
    } catch (error) {
      logger.error(`[gitea] 调度扫描失败：${errorMessage(error)}`);
    }

    if (now.getTime() - lastMaintenanceAt >= MAINTENANCE_INTERVAL_MS) {
      lastMaintenanceAt = now.getTime();
      void maintenance(now).catch((error: unknown) => {
        logger.error(`[gitea] 日常维护失败：${errorMessage(error)}`);
      });
    }
  }

  async function maintenance(now: Date = clock()): Promise<void> {
    for (const instance of stores.giteaInstances.list()) {
      if (activeIds.has(instance.id)) continue;
      // Hold the same per-instance lock as manual restore/purge/delete so a
      // maintenance sweep cannot race a user operation.
      activeIds.add(instance.id);
      try {
        const purged = await purgeDueTrash(
          instance,
          now,
          (line) => logger.info?.(`[gitea] ${line}`),
          undefined,
          (message) => logger.error(`[gitea] ${message}`),
        );
        if (purged > 0) {
          try {
            const all = stores.giteaRepos.allByInstance(instance.id);
            await writeManifest(config.dataDir, instance, all);
          } catch (error) {
            logger.error(`[gitea] 刷新实例 #${instance.id} manifest 失败：${errorMessage(error)}`);
          }
        }
      } finally {
        activeIds.delete(instance.id);
      }
    }
    const general = stores.settings.getGeneral();
    const cutoff = new Date(now.getTime() - general.runRetentionDays * 86_400_000).toISOString();
    const removed = stores.giteaRuns.deleteOlderThan(cutoff);
    for (const file of removed.logPaths) {
      if (!isInside(path.join(config.dataDir, 'gitea'), file)) continue;
      await rm(file, { force: true }).catch(() => {});
    }
    if (removed.count > 0) {
      logger.info?.(`[gitea] 已清理 ${removed.count} 条过期备份运行记录`);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Main run                                                            */
  /* ------------------------------------------------------------------ */

  async function execute(entry: QueueEntry): Promise<void> {
    const startedMs = Date.now();
    const startedAt = isoNow(clock);
    try {
      stores.giteaRuns.markStarted(entry.runId, startedAt);
    } catch (error) {
      logger.error(`[gitea] 更新运行 #${entry.runId} 开始时间失败：${errorMessage(error)}`);
    }

    const instance = stores.giteaInstances.get(entry.instanceId);
    if (!instance) {
      stores.giteaRuns.finish(entry.runId, {
        status: 'failed',
        finishedAt: isoNow(clock),
        durationMs: Date.now() - startedMs,
        summary: 'Gitea 备份实例已被删除',
        error: 'Gitea 备份实例已被删除',
        statsJson: null,
        detailJson: null,
        logPath: null,
        logBytes: null,
        alertSent: false,
      });
      return;
    }

    const paths = instancePaths(config.dataDir, instance.id);
    await mkdir(paths.logs, { recursive: true }).catch(() => {});
    const log = createGiteaRunLog({
      filePath: path.join(paths.logs, `${entry.runId}.log`),
    });

    const stats = emptyStats();
    const changes: GiteaRepoChange[] = [];
    const errors: { remoteId: number; fullName: string; message: string }[] = [];
    const warnings: string[] = [];
    let fatalError: string | null = null;
    let deletionHold = instance.deletionHold;
    let alertSent = false;
    let alertAt: string | null = null;
    let isAdmin: boolean | null = instance.isAdmin;
    const secrets: string[] = [];
    // `forceDeletion` is only honoured while the instance is actually in the
    // deletion-hold state; a stray API call cannot bypass the safety flow.
    const forceDeletion = entry.forceDeletion && instance.deletionHold;

    const pushChange = (change: GiteaRepoChange): void => {
      if (changes.length < MAX_DETAIL_CHANGES) changes.push(change);
    };
    const warn = (message: string): void => {
      if (warnings.length < MAX_WARNINGS) warnings.push(message);
      log.add(`[warn] ${message}`);
    };

    let ctx: RunContext | null = null;
    try {
      log.add(
        `[start] Gitea 全盘备份开始：${instance.name}（${instance.baseUrl}），触发方式：${
          entry.trigger === 'manual' ? '手动' : '定时'
        }`,
      );
      log.add(
        `[start] 保留 ${instance.retentionDays === 0 ? '永不自动清理' : `${instance.retentionDays} 天`}，并发 ${instance.concurrency}，超时 ${instance.timeoutSeconds}s`,
      );

      const token = resolveToken(instance);
      secrets.push(token.auth.password);
      log.setSecrets(secrets);
      log.add(`[start] 凭据：${token.credentialName}`);

      const client = new GiteaClient({
        baseUrl: instance.baseUrl,
        token: token.auth.password,
        timeoutMs: 30_000,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      });

      const version = await client.getVersion();
      if (version) log.add(`Gitea 版本：${version}`);

      const user = await client.getCurrentUser();
      isAdmin = user.is_admin === true;
      stores.giteaInstances.setAdmin(instance.id, isAdmin);
      log.add(`Gitea 用户：${user.login}${isAdmin ? '（管理员）' : '（非管理员，已禁用自动删除判定）'}`);

      log.add('正在枚举仓库列表...');
      const scan = await client.listAllRepos();
      stats.scanComplete = scan.complete;
      stats.totalRepos = scan.repos.length;
      stats.isAdmin = isAdmin;
      if (scan.total !== null) log.add(`仓库列表：${scan.repos.length} / ${scan.total}`);
      else log.add(`仓库列表：${scan.repos.length}`);
      if (!scan.complete) {
        warn('仓库列表不完整（分页结果与总数不一致），本轮不执行删除判定');
      }

      const freeBytes = await diskFreeBytes(config.dataDir);
      if (freeBytes !== null) {
        log.add(`本地可用空间：${formatBytes(freeBytes)}`);
        if (freeBytes < MIN_FREE_BYTES) {
          throw new Error(`本地磁盘剩余空间不足（${formatBytes(freeBytes)}），请清理后重试`);
        }
        const existingActive = stores.giteaRepos
          .allByInstance(instance.id)
          .filter((repo) => repo.state === 'active').length;
        const estimateBytes = scan.repos.reduce((sum, repo) => sum + (repo.size ?? 0) * 1024, 0);
        if (existingActive === 0 && estimateBytes > 0 && estimateBytes > freeBytes * 0.9) {
          throw new Error(
            `本地可用空间可能不足：首次备份预计需要 ${formatBytes(estimateBytes)}，当前可用 ${formatBytes(freeBytes)}`,
          );
        }
        if (freeBytes < WARN_FREE_BYTES) {
          warn(`本地可用空间偏低（${formatBytes(freeBytes)}），请关注磁盘占用`);
        }
      }

      const auth = await prepareGitAuth(token.auth, {
        url: client.rootUrl,
        knownHostsDir: paths.root,
      });
      secrets.push(...auth.secrets);
      log.setSecrets(secrets);

      let lfsAvailable = false;
      if (instance.fetchLfs) {
        const probe = await runGit(['lfs', 'version'], {
          cwd: config.dataDir,
          timeoutMs: 10_000,
        });
        lfsAvailable = probe.ok;
        if (!lfsAvailable) {
          warn('未安装或无法运行 git-lfs，本轮跳过 LFS 对象备份');
        }
      }

      const timeoutMs = Math.max(60_000, instance.timeoutSeconds * 1000);
      ctx = {
        instance,
        client,
        auth,
        log,
        runId: entry.runId,
        now: clock(),
        paths,
        timeoutMs,
        lsTimeoutMs: Math.min(60_000, timeoutMs),
        stats,
        changes,
        errors,
        warnings,
        secrets,
        diskFull: false,
        lfsAvailable,
      };

      try {
        const existing = stores.giteaRepos.allByInstance(instance.id);
        const byRemoteId = new Map(existing.map((repo) => [repo.remoteId, repo]));

        // 1. Reconcile the API listing with the local state.
        for (const api of scan.repos) {
          const previous = byRemoteId.get(api.id) ?? null;
          const classification = classifyRepo(api, previous, instance);
          const fields = {
            ...apiRepoFields(api),
            cloneUrl: client.cloneUrlFor(api),
          };

          if (!previous) {
            const created = stores.giteaRepos.create({
              instanceId: instance.id,
              remoteId: api.id,
              ...fields,
            });
            byRemoteId.set(api.id, created);
            stats.addedRepos += 1;
            pushChange({ remoteId: api.id, fullName: api.full_name, kind: 'discovered' });
            stores.giteaEvents.add({
              instanceId: instance.id,
              repoId: created.id,
              runId: entry.runId,
              kind: 'discovered',
              detail: { fullName: api.full_name },
            });
            log.add(`[新增] ${api.full_name}（id=${api.id}）`);
            continue;
          }

          let row = previous;
          if (row.state !== 'active') {
            // The repository reappeared with the same Gitea id: revive it. If the
            // data still sits in trash, move it back instead of re-cloning.
            if (row.state === 'trashed') {
              const target = repoPaths(paths, row.remoteId).repoDir;
              const trashPath = await resolveTrashEntry(instance.id, row);
              if (trashPath) {
                if (!(await pathExists(target))) {
                  try {
                    const info = await lstat(trashPath);
                    if (info.isSymbolicLink()) throw new Error('拒绝移动符号链接');
                    await mkdir(path.dirname(target), { recursive: true });
                    await rename(trashPath, target);
                  } catch (error) {
                    warn(`${row.fullName}：从回收站恢复失败（${shortError(error)}），将尝试重新克隆`);
                  }
                } else {
                  warn(
                    `${row.fullName}：回收站与目标目录同时存在，保留目标目录；回收站副本仍在 ${fieldRelative(
                      paths.root,
                      trashPath,
                    )}，可人工清理`,
                  );
                }
              }
            }
            stores.giteaRepos.restore(row.id);
            stores.giteaRepos.clearMissing(row.id);
            row = stores.giteaRepos.get(row.id)!;
            stats.restoredRepos += 1;
            pushChange({ remoteId: api.id, fullName: api.full_name, kind: 'restored' });
            stores.giteaEvents.add({
              instanceId: instance.id,
              repoId: row.id,
              runId: entry.runId,
              kind: 'restored',
              detail: { fullName: api.full_name },
            });
            log.add(`[恢复] ${api.full_name}（id=${api.id}）`);
          }

          if (classification.metadataChanged) {
            stores.giteaRepos.updateMetadata(row.id, fields);
            row = stores.giteaRepos.get(row.id)!;
            if (classification.renamed) {
              stats.renamedRepos += 1;
              pushChange({
                remoteId: api.id,
                fullName: api.full_name,
                oldFullName: classification.oldFullName,
                kind: 'renamed',
              });
              stores.giteaEvents.add({
                instanceId: instance.id,
                repoId: row.id,
                runId: entry.runId,
                kind: 'renamed',
                detail: { from: classification.oldFullName, to: api.full_name },
              });
              log.add(`[重命名] ${classification.oldFullName} -> ${api.full_name}`);
            }
          }
          if (row.missingCount > 0) {
            stores.giteaRepos.clearMissing(row.id);
            row = stores.giteaRepos.get(row.id)!;
          }
        }

        // 2. Deletion detection. Only a complete, admin-scoped listing may
        //    ever move data into trash.
        let confirmedMissing = 0;
        const confirmedMissingIds = new Set<number>();
        if (!isAdmin) {
          warn('Token 不是管理员，本轮跳过删除判定（避免因可见性不足误删）');
        } else if (!scan.complete) {
          // already warned
        } else {
          const reconciled = stores.giteaRepos.allByInstance(instance.id);
          const missing = findMissingRepos(reconciled, scan.repos, instance);
          if (missing.length > 0) log.add(`发现 ${missing.length} 个仓库不在当前列表中，逐个确认...`);
          for (const row of missing) {
            try {
              const stillThere = await client.getRepoById(row.remoteId);
              if (stillThere === null) {
                const missingCount = row.missingCount + 1;
                const firstMissingAt = row.firstMissingAt ?? isoNow(clock);
                stores.giteaRepos.markMissing(row.id, missingCount, firstMissingAt);
                confirmedMissing += 1;
                confirmedMissingIds.add(row.remoteId);
                stats.missingRepos += 1;
                pushChange({ remoteId: row.remoteId, fullName: row.fullName, kind: 'missing' });
                stores.giteaEvents.add({
                  instanceId: instance.id,
                  repoId: row.id,
                  runId: entry.runId,
                  kind: 'missing',
                  detail: { fullName: row.fullName, missingCount },
                });
                log.add(
                  `[缺失] ${row.fullName}（第 ${missingCount}/${instance.confirmScans} 轮确认）`,
                );
              } else {
                // The list was incomplete; refresh metadata and clear the counter.
                const fields = { ...apiRepoFields(stillThere), cloneUrl: client.cloneUrlFor(stillThere) };
                stores.giteaRepos.updateMetadata(row.id, fields);
                stores.giteaRepos.clearMissing(row.id);
                warn(`${row.fullName} 不在列表中但按 id 仍可访问，已忽略并刷新元数据`);
              }
            } catch (error) {
              const message = shortError(error);
              warn(`确认 ${row.fullName} 是否删除失败：${message}`);
              stores.giteaRepos.markError(row.id, `删除确认失败：${message}`);
            }
          }
        }

        const afterMissing = stores.giteaRepos.allByInstance(instance.id);
        const activeRows = afterMissing.filter((repo) => repo.state === 'active');
        const candidatePool = forceDeletion
          ? afterMissing.filter((repo) => repo.state === 'active' && repo.missingCount > 0)
          : deletionCandidates(afterMissing, instance.confirmScans);
        const candidates = candidatePool
          .filter((repo) => confirmedMissingIds.has(repo.remoteId))
          .filter(
            (repo) =>
              !skipReasonForInstance(instance, {
                fullName: repo.fullName,
                isArchived: repo.isArchived,
                isFork: repo.isFork,
              }),
          );
        const canDelete = isAdmin === true && scan.complete;

        if (!canDelete && candidates.length > 0) {
          log.add(`[安全] 本轮不具备删除条件（管理员=${isAdmin === true}，列表完整=${scan.complete}），保留 ${candidates.length} 个待删除仓库`);
        } else if (candidates.length > 0) {
          const activeInScope = activeRows.filter(
            (repo) =>
              !skipReasonForInstance(instance, {
                fullName: repo.fullName,
                isArchived: repo.isArchived,
                isFork: repo.isFork,
              }),
          ).length;
          const guard =
            !forceDeletion &&
            shouldHoldDeletion(
              confirmedMissing,
              activeInScope,
              instance.guardPercent,
              instance.guardMin,
            );

          if (forceDeletion) {
            log.add(`人工确认：将 ${candidates.length} 个已确认缺失的仓库移入回收站`);
            deletionHold = false;
            stores.giteaInstances.setDeletionHold(instance.id, false);
            for (const row of candidates) {
              if (await trashRepo(row, paths, instance, clock(), log, stats, changes)) {
                stores.giteaEvents.add({
                  instanceId: instance.id,
                  repoId: row.id,
                  runId: entry.runId,
                  kind: 'trashed',
                  detail: { fullName: row.fullName, forced: true },
                });
              }
            }
          } else if (guard) {
            stats.guardTriggered = true;
            deletionHold = true;
            stores.giteaInstances.setDeletionHold(instance.id, true);
            const message = `本轮有 ${confirmedMissing} 个仓库确认消失，达到安全阈值（${instance.guardPercent}% / 至少 ${instance.guardMin} 个），已暂停自动清理`;
            warn(message);
            log.add(`[安全阀] ${message}`);
            stores.giteaEvents.add({
              instanceId: instance.id,
              runId: entry.runId,
              kind: 'error',
              detail: { kind: 'deletion_guard', confirmedMissing, candidates: candidates.length },
            });
          } else if (deletionHold) {
            log.add(`[安全阀] 实例仍处于删除暂停状态，本轮不移动仓库（请人工确认或忽略）`);
          } else {
            for (const row of candidates) {
              if (await trashRepo(row, paths, instance, clock(), log, stats, changes)) {
                stores.giteaEvents.add({
                  instanceId: instance.id,
                  repoId: row.id,
                  runId: entry.runId,
                  kind: 'trashed',
                  detail: { fullName: row.fullName },
                });
              }
            }
          }
        } else if (deletionHold) {
          if (canDelete) {
            // Nothing is waiting for deletion any more: release the hold.
            deletionHold = false;
            stores.giteaInstances.setDeletionHold(instance.id, false);
            log.add('删除暂停已解除（已没有待确认的缺失仓库）');
          } else {
            // An incomplete scan or a non-admin token must never clear a hold.
            log.add('[安全阀] 本轮无法完成删除确认，保留删除暂停状态');
          }
        }

        // 3. Sync repositories with a small worker pool.
        const visibleIds = new Set(scan.repos.map((repo) => repo.id));
        const allActive = stores.giteaRepos
          .allByInstance(instance.id)
          .filter((repo) => repo.state === 'active');
        // Repositories already confirmed missing are waiting in the deletion
        // grace period; do not try to fetch them again (that would show up as a
        // pointless failure on every run). They re-enter this list only after
        // the API lists them again (clearMissing resets the status).
        //
        // A non-admin token cannot tell "deleted" from "no longer visible", so
        // rows outside its current listing are skipped (local data is kept)
        // instead of being retried and reported as failures every run.
        const rowsToSync = allActive.filter((repo) => {
          if (repo.missingCount > 0) return false;
          if (!isAdmin && !visibleIds.has(repo.remoteId)) {
            stores.giteaRepos.markSkipped(repo.id, '当前 Token 不可见（非管理员）');
            stats.skippedRepos += 1;
            return false;
          }
          return true;
        });
        if (!isAdmin) {
          const invisible = allActive.filter(
            (repo) => repo.missingCount === 0 && !visibleIds.has(repo.remoteId),
          ).length;
          if (invisible > 0) {
            log.add(`[跳过] ${invisible} 个仓库当前 Token 不可见，保留本地镜像但不更新`);
          }
        }
        stats.activeRepos = rowsToSync.length;
        stats.totalSizeKb = rowsToSync.reduce((sum, repo) => sum + repo.sizeKb, 0);
        log.add(`开始检查 ${rowsToSync.length} 个仓库（refs 无变化时不 fetch）...`);

        const pending = [...rowsToSync];
        const workerCount = Math.max(
          1,
          Math.min(instance.concurrency, pending.length || 1),
        );
        const workers = Array.from({ length: workerCount }, async () => {
          for (;;) {
            if (ctx!.diskFull) return;
            const row = pending.shift();
            if (!row) return;
            await syncRepo(row, ctx!);
          }
        });
        await Promise.all(workers);

        // 4. Retention sweep + metadata for disaster recovery.
        await purgeDueTrash(
          instance,
          clock(),
          (line) => log.add(line),
          stats,
          (message) => warn(message),
        );

        try {
          const all = stores.giteaRepos.allByInstance(instance.id);
          await writeManifest(config.dataDir, instance, all);
          await refreshNameIndex(config.dataDir, instance.id, all, (line) => log.add(line));
        } catch (error) {
          warn(`写入 manifest/索引失败：${shortError(error)}`);
        }
      } finally {
        await auth.cleanup().catch(() => {});
      }
    } catch (error) {
      fatalError = redactForLog(shortError(error), secrets);
      log.add(`[error] ${fatalError}`);
    }

    stats.deletionHold = deletionHold;
    const status: 'success' | 'partial' | 'failed' | 'blocked' = fatalError || stats.diskFull
      ? 'failed'
      : deletionHold
        ? 'blocked'
        : stats.failedRepos > 0 || !stats.scanComplete || warnings.some((warning) => warning.includes('失败'))
          ? 'partial'
          : 'success';

    let summary: string;
    if (status === 'failed') {
      summary = `Gitea 备份失败：${fatalError ?? (stats.diskFull ? '本地磁盘空间不足' : '未知错误')}`;
    } else if (status === 'blocked') {
      summary = `已检查 ${stats.activeRepos} 个仓库，但检测到仓库消失，自动清理已暂停，请人工确认`;
    } else {
      const parts = [
        `检查 ${stats.activeRepos} 个仓库`,
        `${stats.addedRepos} 新增`,
        `${stats.changedRepos} 更新`,
        `${stats.renamedRepos} 重命名`,
        `${stats.trashedRepos} 移入回收站`,
        ...(stats.missingRepos > 0 ? [`${stats.missingRepos} 个缺失确认`] : []),
        ...(stats.skippedRepos > 0 ? [`${stats.skippedRepos} 跳过`] : []),
        `${stats.failedRepos} 失败`,
      ];
      summary = `${status === 'partial' ? '备份部分完成' : '备份完成'}：${parts.join('，')}`;
    }
    if (summary.length > MAX_ITEM_MESSAGE) summary = `${summary.slice(0, MAX_ITEM_MESSAGE)}…`;

    log.add(`[end] ${summary}`);
    log.add(
      `[end] 新增 ${stats.addedRepos}，更新 ${stats.changedRepos}，重命名 ${stats.renamedRepos}，缺失 ${stats.missingRepos}，回收站 ${stats.trashedRepos}，清理 ${stats.purgedRepos}，失败 ${stats.failedRepos}`,
    );

    // Alerts: failure / blocked / partial with failures. Daily "success" noise is avoided.
    const general = stores.settings.getGeneral();
    const recipients =
      splitList(instance.alertEmails).length > 0
        ? splitList(instance.alertEmails)
        : splitList(general.defaultAlertEmails);
    const shouldAlert =
      status === 'failed' ||
      status === 'blocked' ||
      (status === 'partial' &&
        (stats.failedRepos > 0 ||
          !stats.scanComplete ||
          warnings.some((warning) => warning.includes('失败'))));
    if (shouldAlert) {
      const cooldownMs = Math.max(0, general.alertCooldownMinutes) * 60_000;
      const cooledDown =
        !instance.lastAlertAt ||
        cooldownMs === 0 ||
        Date.now() - new Date(instance.lastAlertAt).getTime() >= cooldownMs;
      if (recipients.length === 0) {
        log.add('[alert] 未配置告警收件人，本次不发送告警邮件');
      } else if (!cooledDown) {
        log.add('[alert] 告警仍在冷却期内，本次不发送告警邮件');
      } else {
        const mail = await sendMail({
          to: recipients,
          subject: `[Git Sync] Gitea 备份${
            status === 'blocked' ? '需要确认' : status === 'partial' ? '部分完成' : '失败'
          }：${instance.name}`,
          text: buildGiteaAlertText({
            instance,
            status,
            summary,
            stats,
            errors,
            warnings,
            logText: log.text(),
            finishedAt: isoNow(clock),
          }),
        });
        if (mail.ok) {
          alertSent = true;
          alertAt = isoNow(clock);
          log.add(`[alert] 告警邮件已发送至 ${recipients.join(', ')}`);
        } else {
          log.add(`[alert] 告警邮件发送失败：${mail.error ?? '未知错误'}`);
        }
      }
    } else if (
      status === 'success' &&
      instance.consecutiveFailures > 0 &&
      general.recoveryEmailEnabled &&
      recipients.length > 0
    ) {
      const mail = await sendMail({
        to: recipients,
        subject: `[Git Sync] Gitea 备份已恢复：${instance.name}`,
        text: buildGiteaRecoveryText({ instance, summary, stats, logText: log.text() }),
      });
      if (mail.ok) {
        alertSent = true;
        log.add(`[alert] 恢复邮件已发送至 ${recipients.join(', ')}`);
      } else {
        log.add(`[alert] 恢复邮件发送失败：${mail.error ?? '未知错误'}`);
      }
    }

    const detail: GiteaRunDetail = { changes, errors, warnings: warnings.slice(0, 50) };
    const finishedAt = isoNow(clock);
    const logPath = log.filePath;
    await log.close();
    const logBytes = log.fileBytes;

    try {
      stores.giteaRuns.finish(entry.runId, {
        status,
        finishedAt,
        durationMs: Math.max(0, Date.now() - startedMs),
        summary,
        error: fatalError,
        statsJson: JSON.stringify(stats),
        detailJson: JSON.stringify(detail),
        logPath,
        logBytes,
        alertSent,
      });
      if (alertSent) stores.giteaRuns.markAlertSent(entry.runId);
    } catch (error) {
      logger.error(`[gitea] 写入运行记录 #${entry.runId} 失败：${errorMessage(error)}`);
    }

    try {
      stores.giteaInstances.applyRunResult(instance.id, {
        lastRunAt: finishedAt,
        status: status === 'success' ? 'success' : status,
        message: summary,
        success: status === 'success',
        alertAt,
        isAdmin,
        deletionHold,
      });
    } catch (error) {
      logger.error(`[gitea] 更新实例 #${instance.id} 状态失败：${errorMessage(error)}`);
    }

    // Best effort: clean a run's log file if its DB row was deleted meanwhile.
    if (!logPath) {
      void rm(path.join(paths.logs, `${entry.runId}.log`), { force: true }).catch(() => {});
    }
  }

  /* ------------------------------------------------------------------ */
  /* Per-repository sync                                                 */
  /* ------------------------------------------------------------------ */

  async function syncRepo(row: GiteaRepoRecord, ctx: RunContext): Promise<void> {
    const { instance, client, auth, log, stats } = ctx;
    const skip = skipReasonForInstance(instance, {
      fullName: row.fullName,
      isArchived: row.isArchived,
      isFork: row.isFork,
    });
    if (skip) {
      if (row.lastStatus !== 'skipped') {
        addChange(ctx, {
          remoteId: row.remoteId,
          fullName: row.fullName,
          kind: 'skipped',
          detail: skip,
        });
      }
      stats.skippedRepos += 1;
      stores.giteaRepos.markSkipped(row.id, skip);
      log.add(`[跳过] ${row.fullName}：${skip}`);
      return;
    }

    const paths = repoPaths(ctx.paths, row.remoteId);
    const url = client.cloneUrlFor({
      id: row.remoteId,
      name: row.name,
      full_name: row.fullName,
      owner: { login: row.owner },
    });
    const mirrorOptions = {
      repoDir: paths.repoDir,
      mirrorDir: paths.mirrorDir,
      url,
      auth: ctx.auth,
      timeoutMs: ctx.timeoutMs,
      log: (line: string) => log.add(`[${row.fullName}] ${line}`),
    };

    try {
      const existed = await isBareRepo(paths.mirrorDir);
      if (!existed) {
        if (await pathExists(paths.mirrorDir)) {
          log.add(`[${row.fullName}] 镜像目录不完整，重新克隆`);
        }
        const clone = await cloneMirror(mirrorOptions);
        if (!clone.ok) {
          markSyncError(ctx, row, clone.error ?? '镜像克隆失败');
          return;
        }
        const local = await listLocalRefs({
          repoDir: paths.repoDir,
          mirrorDir: paths.mirrorDir,
          auth: ctx.auth,
          timeoutMs: ctx.timeoutMs,
          log: (line: string) => log.add(`[${row.fullName}] ${line}`),
        });
        if (!local.ok) {
          markSyncError(ctx, row, local.error ?? '克隆后读取本地引用失败');
          return;
        }
        const refs = local.refs;
        let head = await readMirrorHead({
          repoDir: paths.repoDir,
          mirrorDir: paths.mirrorDir,
          auth: ctx.auth,
          timeoutMs: ctx.timeoutMs,
          log: () => {},
        });
        if (row.defaultBranch && head.headBranch !== row.defaultBranch) {
          if (await setMirrorHead(mirrorOptions, row.defaultBranch)) {
            head = await readMirrorHead({
              repoDir: paths.repoDir,
              mirrorDir: paths.mirrorDir,
              auth: ctx.auth,
              timeoutMs: ctx.timeoutMs,
              log: () => {},
            });
          }
        }
        const commit = await readCommitInfo(
          {
            repoDir: paths.repoDir,
            mirrorDir: paths.mirrorDir,
            auth: ctx.auth,
            timeoutMs: ctx.timeoutMs,
            log: () => {},
          },
          head.headSha,
        );
        const now = isoNow(clock);
        stores.giteaRepos.updateSync(row.id, {
          refsJson: serializeRefs(refs),
          refsHash: hashRefs(refs),
          headSha: head.headSha,
          headBranch: head.headBranch,
          branchCount: countByPrefix(refs, 'refs/heads/'),
          tagCount: countByPrefix(refs, 'refs/tags/'),
          lastCommitAt: commit?.at ?? null,
          lastCommitSubject: commit?.subject ?? null,
          lastCommitAuthor: commit?.author ?? null,
          lastCheckedAt: now,
          lastSyncedAt: now,
          lastChangeAt: now,
          lastStatus: 'active',
          lastError: null,
        });
        stats.addedRefs += refs.size;
        if (row.lastStatus !== 'never') {
          addChange(ctx, {
            remoteId: row.remoteId,
            fullName: row.fullName,
            kind: 'discovered',
            refs: {
            added: [...refs.keys()].sort().slice(0, MAX_REFS_PER_CHANGE),
            updated: [],
            deleted: [],
          },
          });
        }
        log.add(`[${row.fullName}] 克隆完成，${refs.size} 个引用`);
        await gcMirror({
          repoDir: paths.repoDir,
          mirrorDir: paths.mirrorDir,
          auth: ctx.auth,
          timeoutMs: ctx.timeoutMs,
          log: () => {},
        });
      } else {
        const remote = await listRemoteRefs({
          repoDir: paths.repoDir,
          mirrorDir: paths.mirrorDir,
          url,
          auth: ctx.auth,
          timeoutMs: ctx.lsTimeoutMs,
          log: () => {},
        });
        if (!remote.ok) {
          markSyncError(ctx, row, remote.error ?? '读取远端引用失败');
          return;
        }

        const previousRefs = parseRefsJson(row.refsJson);
        const diff = diffRefs(previousRefs, remote.refs);
        let unchanged = !diff.hasChanges && row.refsJson !== null;
        if (unchanged) {
          // The DB refs can match while the local mirror has been damaged or
          // partially deleted. Verify the local refs before declaring success;
          // otherwise a broken mirror would be reported as unchanged forever.
          const local = await listLocalRefs({
            repoDir: paths.repoDir,
            mirrorDir: paths.mirrorDir,
            auth: ctx.auth,
            timeoutMs: ctx.timeoutMs,
            log: () => {},
          });
          if (!local.ok || !refsEqual(local.refs, remote.refs)) {
            unchanged = false;
            log.add(`[${row.fullName}] 本地镜像与远端快照不一致，重新拉取`);
          }
        }
        if (unchanged) {
          // Rename/transfer/base-url changes do not alter refs, but the mirror's
          // origin must still follow the current clone URL. Otherwise a later
          // fetch could read the old (possibly reused) repository name.
          const origin = await ensureOrigin(mirrorOptions);
          if (!origin.ok) {
            markSyncError(ctx, row, origin.error ?? '更新 origin 地址失败');
            return;
          }
          // Gitea's default branch can change without any ref change; keep the
          // mirror HEAD aligned so a restore checks out the right branch.
          if (row.defaultBranch && row.headBranch !== row.defaultBranch) {
            if (await setMirrorHead(mirrorOptions, row.defaultBranch)) {
              const aligned = await readMirrorHead({
                repoDir: paths.repoDir,
                mirrorDir: paths.mirrorDir,
                auth: ctx.auth,
                timeoutMs: ctx.timeoutMs,
                log: () => {},
              });
              stores.giteaRepos.setHead(row.id, aligned.headSha, aligned.headBranch);
            }
          }
          const now = isoNow(clock);
          stores.giteaRepos.markChecked(row.id, now, 'unchanged');
          log.add(`[${row.fullName}] 无变化（${remote.refs.size} 个引用）`);
        } else {
          log.add(
            `[${row.fullName}] 检测到变化：新增 ${diff.added.length}，更新 ${diff.updated.length}，删除 ${diff.deleted.length}`,
          );
          const update = await updateMirror(mirrorOptions);
          if (!update.ok) {
            markSyncError(ctx, row, update.error ?? '镜像更新失败');
            return;
          }
            let local = await listLocalRefs({
            repoDir: paths.repoDir,
            mirrorDir: paths.mirrorDir,
            auth: ctx.auth,
            timeoutMs: ctx.timeoutMs,
            log: () => {},
          });
          if (local.ok && !refsEqual(local.refs, remote.refs)) {
            // A push landed between ls-remote and fetch; retry once.
            log.add(`[${row.fullName}] fetch 后引用与远端不一致，重试一次`);
            await updateMirror(mirrorOptions);
            local = await listLocalRefs({
              repoDir: paths.repoDir,
              mirrorDir: paths.mirrorDir,
              auth: ctx.auth,
              timeoutMs: ctx.timeoutMs,
              log: () => {},
            });
          }
          if (!local.ok) {
            // Never persist the remote snapshot as "already synced" when the
            // local refs could not be read: that would make the next run think
            // there is nothing to fetch and silently keep a broken mirror.
            markSyncError(ctx, row, local.error ?? '读取本地引用失败');
            return;
          }
          const refs = local.refs;
          if (!refsEqual(refs, remote.refs)) {
            log.add(`[${row.fullName}] 提示：本地引用与远端快照不一致，下轮继续收敛`);
          }
          let head = await readMirrorHead({
            repoDir: paths.repoDir,
            mirrorDir: paths.mirrorDir,
            auth: ctx.auth,
            timeoutMs: ctx.timeoutMs,
            log: () => {},
          });
          if (row.defaultBranch && head.headBranch !== row.defaultBranch) {
            if (await setMirrorHead(mirrorOptions, row.defaultBranch)) {
              head = await readMirrorHead({
                repoDir: paths.repoDir,
                mirrorDir: paths.mirrorDir,
                auth: ctx.auth,
                timeoutMs: ctx.timeoutMs,
                log: () => {},
              });
            }
          }
          const commit = await readCommitInfo(
            {
              repoDir: paths.repoDir,
              mirrorDir: paths.mirrorDir,
              auth: ctx.auth,
              timeoutMs: ctx.timeoutMs,
              log: () => {},
            },
            head.headSha,
          );
          const now = isoNow(clock);
          stores.giteaRepos.updateSync(row.id, {
            refsJson: serializeRefs(refs),
            refsHash: hashRefs(refs),
            headSha: head.headSha,
            headBranch: head.headBranch,
            branchCount: countByPrefix(refs, 'refs/heads/'),
            tagCount: countByPrefix(refs, 'refs/tags/'),
            lastCommitAt: commit?.at ?? null,
            lastCommitSubject: commit?.subject ?? null,
            lastCommitAuthor: commit?.author ?? null,
            lastCheckedAt: now,
            lastSyncedAt: now,
            lastChangeAt: now,
            lastStatus: 'updated',
            lastError: null,
          });
          stats.changedRepos += 1;
          stats.addedRefs += diff.added.length;
          stats.updatedRefs += diff.updated.length;
          stats.deletedRefs += diff.deleted.length;
          addChange(ctx, {
            remoteId: row.remoteId,
            fullName: row.fullName,
            kind: 'updated',
            refs: {
              added: diff.added.slice(0, MAX_REFS_PER_CHANGE),
              updated: diff.updated.slice(0, MAX_REFS_PER_CHANGE),
              deleted: diff.deleted.slice(0, MAX_REFS_PER_CHANGE),
            },
          });
          log.add(
            `[${row.fullName}] 更新完成（新增：${formatRefList(diff.added) || '无'}；更新：${
              formatRefList(diff.updated) || '无'
            }；删除：${formatRefList(diff.deleted) || '无'}）`,
          );
          await gcMirror({
            repoDir: paths.repoDir,
            mirrorDir: paths.mirrorDir,
            auth: ctx.auth,
            timeoutMs: ctx.timeoutMs,
            log: () => {},
          });
        }
      }

      // Optional extras: wiki and LFS. Failures are warnings, never repo failures.
      if (instance.includeWikis && row.hasWiki) {
        await syncWiki(row, ctx);
      }
      // LFS is retried on every run (not only when refs changed): a previous
      // network failure must not leave LFS objects permanently missing.
      if (instance.fetchLfs && ctx.lfsAvailable) {
        const lfs = await fetchLfs(mirrorOptions);
        if (!lfs.ok) {
          warnOnce(ctx, `LFS 拉取失败（${row.fullName}）：${lfs.error ?? '未知错误'}`);
        }
      }

      // Keep the sidecar metadata in sync with the DB (best effort).
      const latest = stores.giteaRepos.get(row.id);
      if (latest) {
        await writeRepoMeta(paths.repoDir, {
          instanceId: instance.id,
          remoteId: latest.remoteId,
          owner: latest.owner,
          name: latest.name,
          fullName: latest.fullName,
          defaultBranch: latest.defaultBranch,
          state: latest.state,
          headSha: latest.headSha,
          headBranch: latest.headBranch,
          branchCount: latest.branchCount,
          tagCount: latest.tagCount,
          sizeKb: latest.sizeKb,
          lastSyncedAt: latest.lastSyncedAt,
          updatedAt: latest.updatedAt,
        }).catch(() => {});
      }
    } catch (error) {
      const message = shortError(error);
      if (/no space left|enospc|磁盘空间/i.test(message)) {
        ctx.diskFull = true;
        stats.diskFull = true;
        log.add(`[error] 磁盘空间不足，本轮停止继续拉取：${message}`);
      }
      markSyncError(ctx, row, message);
    }
  }

  async function syncWiki(row: GiteaRepoRecord, ctx: RunContext): Promise<void> {
    const paths = repoPaths(ctx.paths, row.remoteId);
    const wikiDir = path.join(paths.repoDir, 'wiki.git');
    const url = `${ctx.client.rootUrl}/${encodeURIComponent(row.owner)}/${encodeURIComponent(
      `${row.name}.wiki`,
    )}.git`;
    const options = {
      repoDir: paths.repoDir,
      mirrorDir: wikiDir,
      url,
      auth: ctx.auth,
      timeoutMs: ctx.timeoutMs,
      log: (line: string) => ctx.log.add(`[${row.fullName}/wiki] ${line}`),
    };
    try {
      if (!(await isBareRepo(wikiDir))) {
        await rm(wikiDir, { recursive: true, force: true }).catch(() => {});
        const clone = await cloneMirror(options);
        if (!clone.ok) {
          if (isMissingWikiError(clone.error)) {
            ctx.log.add(`[${row.fullName}/wiki] 云端尚未初始化 Wiki，跳过`);
            return;
          }
          warnOnce(ctx, `Wiki 镜像失败（${row.fullName}）：${clone.error ?? '未知错误'}`);
          return;
        }
      } else {
        const update = await updateMirror(options);
        if (!update.ok) {
          if (isMissingWikiError(update.error)) {
            ctx.log.add(`[${row.fullName}/wiki] 云端 Wiki 不存在，跳过`);
            return;
          }
          warnOnce(ctx, `Wiki 更新失败（${row.fullName}）：${update.error ?? '未知错误'}`);
        }
      }
    } catch (error) {
      warnOnce(ctx, `Wiki 同步失败（${row.fullName}）：${shortError(error)}`);
    }
  }

  function countByPrefix(refs: Map<string, string>, prefix: string): number {
    let count = 0;
    for (const name of refs.keys()) if (name.startsWith(prefix)) count += 1;
    return count;
  }

  function addChange(ctx: RunContext, change: GiteaRepoChange): void {
    if (ctx.changes.length < MAX_DETAIL_CHANGES) ctx.changes.push(change);
  }

  function warnOnce(ctx: RunContext, message: string): void {
    if (ctx.warnings.includes(message)) return;
    if (ctx.warnings.length < MAX_WARNINGS) ctx.warnings.push(message);
    ctx.log.add(`[warn] ${message}`);
  }

  function markSyncError(ctx: RunContext, row: GiteaRepoRecord, message: string): void {
    stores.giteaRepos.markError(row.id, message);
    ctx.stats.failedRepos += 1;
    if (ctx.errors.length < MAX_DETAIL_ERRORS) {
      ctx.errors.push({ remoteId: row.remoteId, fullName: row.fullName, message });
    }
    ctx.log.add(`[error] ${row.fullName}：${message}`);
    addChange(ctx, {
      remoteId: row.remoteId,
      fullName: row.fullName,
      kind: 'error',
      detail: message,
    });
  }

  /* ------------------------------------------------------------------ */
  /* Trash / restore / purge                                             */
  /* ------------------------------------------------------------------ */

  /**
   * Serialize destructive manual operations with runs for the same instance.
   * `activeIds` is also checked by `enqueue`, so a run cannot slip in while a
   * restore/purge/delete is awaiting filesystem or DB work.
   */
  async function runExclusive<T>(instanceId: number, task: () => Promise<T>): Promise<T> {
    if (activeIds.has(instanceId)) {
      throw new Error('该实例正在运行，请等待结束后再操作');
    }
    activeIds.add(instanceId);
    try {
      return await task();
    } finally {
      activeIds.delete(instanceId);
    }
  }

  /**
   * Resolve a trash path from the DB and/or an orphaned `trash/<id>-*` entry.
   * Every candidate is validated to be a direct child of this instance's trash
   * directory before it is moved, deleted or restored.
   */
  async function resolveTrashEntry(
    instanceId: number,
    row: GiteaRepoRecord,
  ): Promise<string | null> {
    const trashRoot = instancePaths(config.dataDir, instanceId).trash;
    const candidates: string[] = [];
    if (row.trashPath) candidates.push(row.trashPath);
    const existing = await findExistingTrashEntry(trashRoot, row.remoteId);
    if (existing && !candidates.includes(existing)) candidates.push(existing);
    for (const candidate of candidates) {
      try {
        assertTrashEntry(config.dataDir, instanceId, candidate, row.remoteId);
      } catch {
        continue;
      }
      if (await pathExists(candidate)) return candidate;
    }
    return null;
  }

  /**
   * Remove all local data belonging to a trashed row: the trash entry, plus a
   * leftover `repos/<id>` directory from a crashed restore. Both paths are
   * instance-scoped; symlinks are refused.
   */
  async function purgeRepoData(instanceId: number, row: GiteaRepoRecord): Promise<void> {
    const trashPath = await resolveTrashEntry(instanceId, row);
    if (trashPath) {
      const info = await lstat(trashPath).catch(() => null);
      if (info) {
        if (info.isSymbolicLink()) throw new Error('拒绝删除符号链接');
        await rm(trashPath, { recursive: true, force: true });
      }
    }
    const target = repoPaths(instancePaths(config.dataDir, instanceId), row.remoteId).repoDir;
    const targetInfo = await lstat(target).catch(() => null);
    if (targetInfo) {
      if (targetInfo.isSymbolicLink()) throw new Error('拒绝删除符号链接');
      await rm(target, { recursive: true, force: true });
    }
  }

  async function trashRepo(
    row: GiteaRepoRecord,
    paths: ReturnType<typeof instancePaths>,
    instance: GiteaInstanceRecord,
    now: Date,
    log: GiteaRunLog,
    stats: GiteaRunStats,
    changes: GiteaRepoChange[],
  ): Promise<boolean> {
    const { repoDir } = repoPaths(paths, row.remoteId);
    let trashPath: string | null = null;
    const deletedAt = now.toISOString();
    const purgeAfter = computePurgeAfter(deletedAt, instance.retentionDays);
    try {
      if (await pathExists(repoDir)) {
        const info = await lstat(repoDir);
        if (info.isSymbolicLink()) throw new Error('拒绝移动符号链接');
        await mkdir(paths.trash, { recursive: true });
        const candidate = path.join(
          paths.trash,
          `${row.remoteId}-${compactUtcStamp(now)}-${Math.random().toString(36).slice(2, 8)}`,
        );
        if (!isInside(paths.trash, candidate)) throw new Error('回收站路径不在预期目录内');
        await writeRepoMeta(repoDir, {
          instanceId: instance.id,
          remoteId: row.remoteId,
          owner: row.owner,
          name: row.name,
          fullName: row.fullName,
          defaultBranch: row.defaultBranch,
          state: 'trashed',
          headSha: row.headSha,
          headBranch: row.headBranch,
          branchCount: row.branchCount,
          tagCount: row.tagCount,
          sizeKb: row.sizeKb,
          lastSyncedAt: row.lastSyncedAt,
          deletedAt,
          purgeAfter,
          updatedAt: nowIso(),
        }).catch(() => {});
        await rename(repoDir, candidate);
        trashPath = candidate;
        log.add(`[回收站] ${row.fullName} -> ${fieldRelative(paths.root, candidate)}`);
      } else {
        // Crash recovery: a previous run may have moved the directory but failed
        // before recording it. Adopt that entry instead of leaving it orphaned.
        const existing = await findExistingTrashEntry(paths.trash, row.remoteId);
        if (existing) {
          trashPath = existing;
          log.add(`[回收站] ${row.fullName} 复用已有回收站条目 ${fieldRelative(paths.root, existing)}`);
        } else {
          log.add(`[回收站] ${row.fullName} 本地没有镜像目录，仅记录状态`);
        }
      }
      stores.giteaRepos.markTrashed(row.id, { deletedAt, purgeAfter, trashPath });
      stats.trashedRepos += 1;
      if (changes.length < MAX_DETAIL_CHANGES) {
        changes.push({ remoteId: row.remoteId, fullName: row.fullName, kind: 'trashed' });
      }
      return true;
    } catch (error) {
      const message = shortError(error);
      stores.giteaRepos.markError(row.id, `移入回收站失败：${message}`);
      stats.failedRepos += 1;
      log.add(`[error] ${row.fullName} 移入回收站失败：${message}`);
      return false;
    }
  }

  function fieldRelative(root: string, target: string): string {
    return path.relative(root, target).split(path.sep).join('/');
  }

  async function purgeDueTrash(
    instance: GiteaInstanceRecord,
    now: Date,
    log: (line: string) => void,
    stats?: GiteaRunStats,
    onError: (message: string) => void = log,
  ): Promise<number> {
    const due = stores.giteaRepos.listDueForPurge(instance.id, now.toISOString());
    let purged = 0;
    for (const row of due) {
      try {
        await purgeRepoData(instance.id, row);
        stores.giteaRepos.markPurged(row.id);
        stores.giteaEvents.add({
          instanceId: instance.id,
          repoId: row.id,
          kind: 'purged',
          detail: { fullName: row.fullName, trashPath: row.trashPath },
        });
        if (stats) stats.purgedRepos += 1;
        purged += 1;
        log(`[清理] ${row.fullName} 回收站已到期，已彻底删除`);
      } catch (error) {
        const message = `清理 ${row.fullName} 回收站失败：${shortError(error)}`;
        log(`[error] ${message}`);
        onError(message);
      }
    }
    return purged;
  }

  async function restoreRepo(
    instanceId: number,
    repoId: number,
  ): Promise<{ repo: GiteaRepoRecord }> {
    return runExclusive(instanceId, async () => {
    const instance = stores.giteaInstances.get(instanceId);
    if (!instance) throw new Error('Gitea 备份实例不存在');
    const row = stores.giteaRepos.get(repoId);
    if (!row || row.instanceId !== instanceId) throw new Error('仓库记录不存在');
    if (row.state !== 'trashed') throw new Error('只有回收站中的仓库可以恢复');
    const paths = instancePaths(config.dataDir, instanceId);
    const target = repoPaths(paths, row.remoteId).repoDir;
    // Idempotent restore: if a previous attempt already moved the data but
    // crashed before updating the DB, accept the target and just fix the row.
    if (!(await pathExists(target))) {
      const trashPath = await resolveTrashEntry(instanceId, row);
      if (trashPath) {
        const info = await lstat(trashPath);
        if (info.isSymbolicLink()) throw new Error('拒绝恢复符号链接');
        await mkdir(path.dirname(target), { recursive: true });
        await rename(trashPath, target);
      }
    }
    stores.giteaRepos.restore(row.id);
    const restored = stores.giteaRepos.get(row.id)!;
    stores.giteaEvents.add({
      instanceId,
      repoId: row.id,
      kind: 'restored',
      detail: { fullName: row.fullName, manual: true },
    });
    const all = stores.giteaRepos.allByInstance(instanceId);
    await refreshNameIndex(config.dataDir, instanceId, all, () => {}).catch(() => {});
    await writeManifest(config.dataDir, instance, all).catch(() => {});
    return { repo: restored };
    });
  }

  async function purgeRepo(instanceId: number, repoId: number): Promise<void> {
    await runExclusive(instanceId, async () => {
    const instance = stores.giteaInstances.get(instanceId);
    if (!instance) throw new Error('Gitea 备份实例不存在');
    const row = stores.giteaRepos.get(repoId);
    if (!row || row.instanceId !== instanceId) throw new Error('仓库记录不存在');
    if (row.state !== 'trashed') throw new Error('只有回收站中的仓库可以彻底删除');
    await purgeRepoData(instanceId, row);
    stores.giteaRepos.markPurged(row.id);
    stores.giteaEvents.add({
      instanceId,
      repoId: row.id,
      kind: 'purged',
      detail: { fullName: row.fullName, manual: true },
    });
    const all = stores.giteaRepos.allByInstance(instanceId);
    await refreshNameIndex(config.dataDir, instanceId, all, () => {}).catch(() => {});
    await writeManifest(config.dataDir, instance, all).catch(() => {});
    });
  }

  async function deleteInstanceData(
    instanceId: number,
    purgeData: boolean,
  ): Promise<{ orphanedTo: string | null; purgeError?: string }> {
    return runExclusive(instanceId, async () => {
    const instance = stores.giteaInstances.get(instanceId);
    if (!instance) throw new Error('Gitea 备份实例不存在');

    const root = instancePaths(config.dataDir, instanceId).root;
    const orphanRoot = path.join(config.dataDir, 'gitea', '_orphaned');
    const target = path.join(
      orphanRoot,
      `${instanceId}-${compactUtcStamp(clock())}-${Math.random().toString(36).slice(2, 8)}`,
    );
    let movedTo: string | null = null;
    if (await pathExists(root)) {
      await mkdir(orphanRoot, { recursive: true });
      if (!isInside(path.join(config.dataDir, 'gitea'), target)) {
        throw new Error('归档路径不在预期目录内');
      }
      // Always move the directory aside first. The DB row is only removed after
      // the move succeeded, and the move is rolled back if the delete fails.
      await rename(root, target);
      movedTo = target;
    }
    const deleted = stores.giteaInstances.delete(instanceId);
    if (!deleted) {
      if (movedTo) await rename(movedTo, root).catch(() => {});
      throw new Error('删除实例记录失败');
    }
    if (purgeData && movedTo) {
      try {
        await rm(movedTo, { recursive: true, force: true });
      } catch (error) {
        // The instance row is already gone; keep the archived path so the
        // caller can tell the operator where the remaining data lives.
        return { orphanedTo: movedTo, purgeError: shortError(error) };
      }
    }
    return { orphanedTo: purgeData ? null : movedTo };
    });
  }

  function dismissDeletionHold(instanceId: number): void {
    const instance = stores.giteaInstances.get(instanceId);
    if (!instance) throw new Error('Gitea 备份实例不存在');
    if (activeIds.has(instanceId)) throw new Error('该实例正在运行，请等待结束后再操作');
    stores.giteaInstances.setDeletionHold(instanceId, false);
    for (const row of stores.giteaRepos.allByInstance(instanceId)) {
      if (row.state === 'active' && row.missingCount > 0) {
        stores.giteaRepos.clearMissing(row.id);
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Connection test                                                     */
  /* ------------------------------------------------------------------ */

  async function testConnection(instanceId: number): Promise<GiteaTestResult> {
    const instance = stores.giteaInstances.get(instanceId);
    if (!instance) {
      return {
        ok: false,
        message: 'Gitea 备份实例不存在',
        version: null,
        user: null,
        isAdmin: null,
        repoCount: null,
        totalSizeKb: null,
        gitProbe: null,
      };
    }
    let auth: PreparedGitAuth | null = null;
    let workDir: string | null = null;
    try {
      const token = resolveToken(instance);
      const client = new GiteaClient({
        baseUrl: instance.baseUrl,
        token: token.auth.password,
        timeoutMs: 30_000,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      });
      const version = await client.getVersion();
      const user = await client.getCurrentUser();
      const scan = await client.listAllRepos();
      const totalSizeKb = scan.repos.reduce((sum, repo) => sum + (repo.size ?? 0), 0);

      let gitProbe: string | null = null;
      if (scan.repos.length > 0) {
        await mkdir(path.join(config.dataDir, 'tmp'), { recursive: true });
        workDir = await mkdtemp(path.join(config.dataDir, 'tmp', 'gitea-probe-'));
        auth = await prepareGitAuth(token.auth, {
          url: client.rootUrl,
          knownHostsDir: path.join(config.dataDir, 'tmp'),
        });
        const sample = scan.repos[0]!;
        const result = await runGit(['ls-remote', '--heads', client.cloneUrlFor(sample)], {
          cwd: workDir,
          timeoutMs: 30_000,
          ...(auth.env ? { env: auth.env } : {}),
          ...(auth.args.length > 0 ? { globalArgs: auth.args } : {}),
          secrets: auth.secrets,
        });
        if (!result.ok) {
          return {
            ok: false,
            message: `Git 访问失败：${gitErrorText(result, auth.secrets)}`,
            version,
            user: user.login,
            isAdmin: user.is_admin === true,
            repoCount: scan.total ?? scan.repos.length,
            totalSizeKb,
            gitProbe: null,
          };
        }
        const heads = result.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0).length;
        gitProbe = `Git 访问成功（${sample.full_name}：${heads} 个分支）`;
      } else {
        gitProbe = '实例中没有仓库，跳过 Git 访问探测';
      }

      return {
        // A partial listing means the backup cannot be guaranteed complete, so
        // do not present the connection test as a green success.
        ok: scan.complete,
        message: scan.complete
          ? `连接成功：${scan.total ?? scan.repos.length} 个仓库${
              user.is_admin === true ? '（管理员）' : '（非管理员，仅能备份可见仓库）'
            }`
          : `连接成功，但仓库列表不完整（只获取到 ${scan.repos.length} 个，服务端报告 ${
              scan.total ?? '未知'
            } 个），请检查分页、反代或 Token 权限`,
        version,
        user: user.login,
        isAdmin: user.is_admin === true,
        repoCount: scan.total ?? scan.repos.length,
        totalSizeKb,
        gitProbe,
      };
    } catch (error) {
      return {
        ok: false,
        message: shortError(error),
        version: null,
        user: null,
        isAdmin: null,
        repoCount: null,
        totalSizeKb: null,
        gitProbe: null,
      };
    } finally {
      await auth?.cleanup().catch(() => {});
      if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /* ------------------------------------------------------------------ */
  /* Credentials / alert text                                            */
  /* ------------------------------------------------------------------ */

  async function sendMail(
    message: Parameters<Mailer['send']>[0],
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      return await mailer.send(message);
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  }

  function resolveToken(instance: GiteaInstanceRecord): ResolvedToken {
    const record = stores.credentials.get(instance.tokenCredentialId);
    if (!record) throw new Error('访问令牌凭据不存在，请重新选择');
    if (record.type !== 'https_token') {
      throw new Error('Gitea 全盘备份需要 HTTPS Token 凭据（不是 SSH 密钥）');
    }
    const auth = resolveGitAuth(record, secretBox);
    if (auth.type !== 'https_token') {
      throw new Error('凭据类型不正确，请选择 HTTPS Token');
    }
    return { auth, credentialName: record.name };
  }

  return {
    enqueue,
    getStats,
    isActive,
    waitForIdle,
    wake: pump,
    tick,
    maintenance,
    testConnection,
    dismissDeletionHold,
    restoreRepo,
    purgeRepo,
    deleteInstanceData,
  };
}

/* ------------------------------------------------------------------ */
/* Alert text (kept outside the factory so it is easy to review)       */
/* ------------------------------------------------------------------ */

function buildGiteaAlertText(context: {
  instance: GiteaInstanceRecord;
  status: string;
  summary: string;
  stats: GiteaRunStats;
  errors: { remoteId: number; fullName: string; message: string }[];
  warnings: string[];
  logText: string;
  finishedAt: string;
}): string {
  const { instance, status, summary, stats, errors, warnings, logText, finishedAt } = context;
  const lines = [
    'Gitea 全盘备份告警',
    '',
    `实例：${instance.name}`,
    `地址：${instance.baseUrl}`,
    `时间：${new Date(finishedAt).toLocaleString('zh-CN', { hour12: false })}`,
    `状态：${status === 'blocked' ? '需要人工确认（自动清理已暂停）' : status === 'partial' ? '部分完成' : '失败'}`,
    `摘要：${summary}`,
    `仓库：检查 ${stats.activeRepos}，更新 ${stats.changedRepos}，失败 ${stats.failedRepos}，回收站 ${stats.trashedRepos}`,
  ];
  if (errors.length > 0) {
    lines.push('', `失败仓库（前 ${Math.min(errors.length, 15)} 个）：`);
    for (const error of errors.slice(0, 15)) {
      lines.push(`  - ${error.fullName}: ${truncate(error.message, 300)}`);
    }
  }
  if (warnings.length > 0) {
    lines.push('', '警告：');
    for (const warning of warnings.slice(0, 10)) lines.push(`  - ${warning}`);
  }
  lines.push('', `最近日志（最后 ${ALERT_LOG_LINES} 行）：`);
  const logLines = logText
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  lines.push(...logLines.slice(-ALERT_LOG_LINES));
  lines.push('', '—— 本邮件由 Git Sync 自动发送，请勿直接回复。');
  return lines.join('\n');
}

function buildGiteaRecoveryText(context: {
  instance: GiteaInstanceRecord;
  summary: string;
  stats: GiteaRunStats;
  logText: string;
}): string {
  const { instance, summary, stats, logText } = context;
  const lines = [
    'Gitea 全盘备份已恢复',
    '',
    `实例：${instance.name}`,
    `地址：${instance.baseUrl}`,
    `摘要：${summary}`,
    `仓库：检查 ${stats.activeRepos}，更新 ${stats.changedRepos}，失败 ${stats.failedRepos}`,
    '',
    `最近日志（最后 ${ALERT_LOG_LINES} 行）：`,
    ...logText
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .slice(-ALERT_LOG_LINES),
    '',
    '—— 本邮件由 Git Sync 自动发送，请勿直接回复。',
  ];
  return lines.join('\n');
}
