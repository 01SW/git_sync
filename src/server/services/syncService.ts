import path from 'node:path';
import type { BranchSyncResult, RunDetail, RunTrigger, SyncEngineResult } from '../../shared/types.js';
import type { AppConfig } from '../config.js';
import type { ItemRecord } from '../db/types.js';
import type { Stores } from '../db/stores.js';
import { redactUrlUserInfo } from '../git/util.js';
import type { GitAuth, GitEngine } from '../git/types.js';
import { resolveGitAuth } from '../security/credentials.js';
import type { SecretBox } from '../security/crypto.js';
import { errorMessage, nowIso, splitList, truncate } from '../util.js';
import type { Mailer } from './mailer.js';

/** Hard cap for the persisted git log (bytes of UTF-8 text). */
const MAX_LOG_BYTES = 200 * 1024;
/** Lines of log included in alert e-mails. */
const ALERT_LOG_LINES = 40;
/** Upper bound for `items.last_message`. */
const MAX_ITEM_MESSAGE = 200;

export interface SyncServiceDeps {
  config: AppConfig;
  stores: Stores;
  secretBox: SecretBox;
  engine: GitEngine;
  mailer: Mailer;
  /** Optional sink for unexpected background errors (never receives secrets). */
  logger?: { error(message: string): void };
}

export type EnqueueFailureReason = 'not_found' | 'already_running';

export interface EnqueueResult {
  queued: boolean;
  runId?: number;
  reason?: EnqueueFailureReason;
}

export interface SyncStats {
  queueSize: number;
  runningCount: number;
}

export interface SyncService {
  /**
   * Create a run record and append the item to the execution queue. Returns
   * immediately; the worker executes the sync asynchronously.
   */
  enqueue(itemId: number, trigger: RunTrigger): EnqueueResult;
  getStats(): SyncStats;
  /** True when the item is queued or currently running. */
  isActive(itemId: number): boolean;
  /** Drop a queued (not yet started) run, e.g. when the item is deleted. */
  removeQueued(itemId: number): boolean;
  /** Resolve once the queue is drained and no run is active (or on timeout). */
  waitForIdle(timeoutMs: number): Promise<boolean>;
  /** Kick the worker loop, e.g. after maxConcurrentRuns was increased. */
  wake(): void;
}

interface QueueEntry {
  itemId: number;
  runId: number;
  trigger: RunTrigger;
}

interface ItemResult {
  status: 'success' | 'failed' | 'conflict';
  summary: string;
  error: string | null;
  detailJson: string | null;
  log: string;
  alertSent: boolean;
}

export function createSyncService(deps: SyncServiceDeps): SyncService {
  const { config, stores, secretBox, engine, mailer } = deps;
  const log = {
    error(message: string): void {
      deps.logger?.error(message);
    },
  };

  const queue: QueueEntry[] = [];
  const activeIds = new Set<number>();
  const idleWaiters: Array<() => void> = [];
  let runningCount = 0;
  let pumping = false;

  /* ---------------------------------------------------------------- */
  /* Queue plumbing                                                     */
  /* ---------------------------------------------------------------- */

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
    if (pumping) return;
    pumping = true;
    try {
      for (;;) {
        const maxConcurrent = Math.max(1, stores.settings.getGeneral().maxConcurrentRuns);
        if (runningCount >= maxConcurrent) break;
        const entry = queue.shift();
        if (!entry) break;
        runningCount += 1;
        void execute(entry)
          .catch((err: unknown) => {
            log.error(`[sync] 同步项 #${entry.itemId} 执行时发生未处理异常：${errorMessage(err)}`);
          })
          .finally(() => {
            runningCount -= 1;
            activeIds.delete(entry.itemId);
            notifyIdle();
            pump();
          });
      }
    } finally {
      pumping = false;
    }
  }

  function enqueue(itemId: number, trigger: RunTrigger): EnqueueResult {
    const item = stores.items.get(itemId);
    if (!item) return { queued: false, reason: 'not_found' };
    if (activeIds.has(itemId)) return { queued: false, reason: 'already_running' };

    const run = stores.runs.create({ itemId, trigger, startedAt: nowIso() });
    stores.items.markRunning(itemId);
    activeIds.add(itemId);
    queue.push({ itemId, runId: run.id, trigger });
    pump();
    return { queued: true, runId: run.id };
  }

  function getStats(): SyncStats {
    return { queueSize: queue.length, runningCount };
  }

  function isActive(itemId: number): boolean {
    return activeIds.has(itemId);
  }

  function removeQueued(itemId: number): boolean {
    const index = queue.findIndex((entry) => entry.itemId === itemId);
    if (index < 0) return false;
    const [entry] = queue.splice(index, 1);
    if (entry) {
      activeIds.delete(entry.itemId);
      notifyIdle();
    }
    return true;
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

  /* ---------------------------------------------------------------- */
  /* Execution                                                          */
  /* ---------------------------------------------------------------- */

  function resolveAuthFor(
    credentialId: number | null,
    appendLog: (line: string) => void,
  ): GitAuth | null {
    if (!credentialId) return null;
    const record = stores.credentials.get(credentialId);
    if (!record) {
      appendLog(`[warn] 凭据 #${credentialId} 不存在，按无认证方式访问`);
      return null;
    }
    try {
      return resolveGitAuth(record, secretBox);
    } catch (err) {
      appendLog(`[warn] 凭据 #${credentialId} 无法解密（${errorMessage(err)}），按无认证方式访问`);
      return null;
    }
  }

  function recordResult(entry: QueueEntry, result: ItemResult, startedMs: number): void {
    const finishedAt = nowIso();
    try {
      stores.runs.finish(entry.runId, {
        status: result.status,
        finishedAt,
        durationMs: Math.max(0, Date.now() - startedMs),
        summary: result.summary,
        error: result.error,
        detailJson: result.detailJson,
        log: result.log,
        alertSent: result.alertSent,
      });
      if (result.alertSent) stores.runs.markAlertSent(entry.runId);
    } catch (err) {
      log.error(`[sync] 写入运行记录 #${entry.runId} 失败：${errorMessage(err)}`);
    }
  }

  async function execute(entry: QueueEntry): Promise<void> {
    const startedMs = Date.now();
    const startedAt = nowIso();
    try {
      // The run row was created at enqueue time; refresh it with the real start.
      stores.runs.markStarted(entry.runId, startedAt);
    } catch (err) {
      log.error(`[sync] 更新运行 #${entry.runId} 开始时间失败：${errorMessage(err)}`);
    }
    let logBytes = 0;
    let logTruncated = false;
    const lines: string[] = [];
    let engineSection = '';

    const appendLog = (line: string): void => {
      if (logTruncated) return;
      const text = line.endsWith('\n') ? line : `${line}\n`;
      logBytes += Buffer.byteLength(text, 'utf8');
      if (logBytes > MAX_LOG_BYTES) {
        logTruncated = true;
        lines.push('... [日志已超过 200KB，后续输出已省略]');
        return;
      }
      lines.push(text);
    };
    const buildLog = (): string =>
      truncate(`${lines.join('')}${engineSection}`, MAX_LOG_BYTES);

    const item = stores.items.get(entry.itemId);
    if (!item) {
      recordResult(
        entry,
        {
          status: 'failed',
          summary: '同步项已被删除',
          error: '同步项已被删除',
          detailJson: null,
          log: '',
          alertSent: false,
        },
        startedMs,
      );
      return;
    }

    appendLog(`[start] ${formatTrigger(entry.trigger)}开始：${item.name}（${formatLocalTime(startedAt)}）`);
    // Never print credential userinfo embedded in URLs (logs are persisted).
    const displayItem: ItemRecord = {
      ...item,
      sourceUrl: redactUrlUserInfo(item.sourceUrl),
      targetUrl: item.targetUrl ? redactUrlUserInfo(item.targetUrl) : null,
    };
    appendLog(`[start] 源地址：${displayItem.sourceUrl}`);
    appendLog(`[start] 目标地址：${displayItem.targetUrl ?? '本地备份'}`);

    let result: SyncEngineResult;
    try {
      const sourceAuth = resolveAuthFor(item.sourceCredentialId, appendLog);
      const targetAuth = resolveAuthFor(item.targetCredentialId, appendLog);
      const general = stores.settings.getGeneral();
      result = await engine.run({
        itemId: item.id,
        mode: item.targetUrl ? 'sync' : 'backup',
        sourceUrl: item.sourceUrl,
        targetUrl: item.targetUrl,
        branches: item.branches,
        syncTags: item.syncTags,
        repoDir: path.join(config.reposDir, String(item.id)),
        sourceAuth,
        targetAuth,
        timeoutMs: Math.max(1000, general.gitTimeoutSeconds * 1000),
        onLog: (line: string) => appendLog(line),
      });
    } catch (err) {
      const message = errorMessage(err);
      appendLog(`[error] 同步引擎异常：${message}`);
      result = {
        status: 'failed',
        summary: '同步执行失败',
        error: message,
        mode: item.targetUrl ? 'sync' : 'backup',
        sourceChanged: false,
        branches: [],
        tags: { pushed: 0, total: 0 },
        log: '',
      };
    }

    const branches: BranchSyncResult[] = Array.isArray(result.branches) ? result.branches : [];
    const mode = result.mode === 'backup' || result.mode === 'sync' ? result.mode : item.targetUrl ? 'sync' : 'backup';
    const detail: RunDetail = {
      mode,
      sourceChanged: Boolean(result.sourceChanged),
      branches,
      tags: result.tags ?? { pushed: 0, total: 0 },
      backup: result.backup,
      conflicts: branches
        .filter((branch) => branch.action === 'conflict')
        .map((branch) => ({ branch: branch.branch, files: branch.conflicts ?? [] })),
    };
    const detailJson = JSON.stringify(detail);

    appendLog(
      `[end] 状态：${result.status}，摘要：${result.summary}，耗时 ${Math.max(0, Date.now() - startedMs)}ms`,
    );
    if (typeof result.log === 'string' && result.log.trim().length > 0) {
      engineSection = `\n----- git 输出 -----\n${result.log}\n`;
    }

    /* ----- alerts / recovery (uses the item state *before* this run) --- */
    const general = stores.settings.getGeneral();
    const itemRecipients = splitList(item.alertEmails);
    const recipients =
      itemRecipients.length > 0 ? itemRecipients : splitList(general.defaultAlertEmails);

    let alertSent = false;
    let alertAt: string | null = null;
    let alertText = '';

    const stillExists = stores.items.get(item.id) !== null;
    if ((result.status === 'failed' || result.status === 'conflict') && stillExists) {
      alertText = buildAlertText({
        item: displayItem,
        result,
        detail,
        trigger: entry.trigger,
        finishedAt: nowIso(),
        logText: buildLog(),
      });
      const cooldownMs = Math.max(0, general.alertCooldownMinutes) * 60_000;
      const cooledDown =
        !item.lastAlertAt ||
        cooldownMs === 0 ||
        Date.now() - new Date(item.lastAlertAt).getTime() >= cooldownMs;
      if (recipients.length === 0) {
        appendLog('[alert] 未配置告警收件人，本次不发送告警邮件');
      } else if (!cooledDown) {
        appendLog('[alert] 告警仍在冷却期内，本次不发送告警邮件');
      } else {
        const mail = await mailer.send({
          to: recipients,
          subject: buildAlertSubject(item, result),
          text: alertText,
        });
        if (mail.ok) {
          alertSent = true;
          alertAt = nowIso();
          appendLog(`[alert] 告警邮件已发送至 ${recipients.join(', ')}`);
        } else {
          appendLog(`[alert] 告警邮件发送失败：${mail.error ?? '未知错误'}`);
        }
      }
    } else if (
      stillExists &&
      result.status === 'success' &&
      item.consecutiveFailures > 0 &&
      general.recoveryEmailEnabled &&
      recipients.length > 0
    ) {
      const mail = await mailer.send({
        to: recipients,
        subject: `[Git Sync] 已恢复：${item.name}`,
        text: buildRecoveryText({ item: displayItem, result, detail, trigger: entry.trigger, logText: buildLog() }),
      });
      if (mail.ok) {
        alertSent = true;
        appendLog(`[alert] 恢复邮件已发送至 ${recipients.join(', ')}`);
      } else {
        appendLog(`[alert] 恢复邮件发送失败：${mail.error ?? '未知错误'}`);
      }
    }

    recordResult(entry, {
      status: result.status,
      summary: result.summary,
      error: result.error ?? null,
      detailJson,
      log: buildLog(),
      alertSent,
    }, startedMs);

    let message = result.summary || '';
    if (result.status !== 'success' && result.error) {
      message = `${message}（${result.error}）`;
    }
    if (message.length > MAX_ITEM_MESSAGE) message = `${message.slice(0, MAX_ITEM_MESSAGE)}…`;

    try {
      stores.items.applyRunResult(item.id, {
        lastRunAt: nowIso(),
        status: result.status === 'success' ? 'success' : result.status === 'conflict' ? 'conflict' : 'failed',
        message,
        success: result.status === 'success',
        alertAt,
      });
    } catch (err) {
      log.error(`[sync] 更新同步项 #${item.id} 状态失败：${errorMessage(err)}`);
    }
  }

  return { enqueue, getStats, isActive, removeQueued, waitForIdle, wake: pump };
}

/* ------------------------------------------------------------------ */
/* E-mail text                                                        */
/* ------------------------------------------------------------------ */

function formatTrigger(trigger: RunTrigger): string {
  return trigger === 'manual' ? '手动' : '调度';
}

function formatTriggerLabel(trigger: RunTrigger): string {
  return trigger === 'manual' ? '手动触发' : '定时调度';
}

function formatLocalTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', { hour12: false });
}

function formatStatus(status: 'success' | 'failed' | 'conflict'): string {
  if (status === 'success') return '成功';
  if (status === 'conflict') return '部分分支发生合并冲突';
  return '失败';
}

function buildAlertSubject(
  item: ItemRecord,
  result: SyncEngineResult,
): string {
  if (result.status === 'conflict') return `[Git Sync] 合并冲突：${item.name}`;
  if (result.mode === 'backup') return `[Git Sync] 运行失败：${item.name}`;
  return `[Git Sync] 同步失败：${item.name}`;
}

function logTail(logText: string, lines = ALERT_LOG_LINES): string[] {
  const parts = logText.split('\n').filter((line) => line.trim().length > 0);
  return parts.slice(-lines);
}

interface AlertTextContext {
  item: ItemRecord;
  result: SyncEngineResult;
  detail: RunDetail;
  trigger: RunTrigger;
  finishedAt: string;
  logText: string;
}

function buildAlertText(context: AlertTextContext): string {
  const { item, result, detail, trigger, finishedAt, logText } = context;
  const lines: string[] = [];
  lines.push('Git Sync 同步告警');
  lines.push('');
  lines.push(`同步项：${item.name}`);
  lines.push(`源地址：${item.sourceUrl}`);
  lines.push(`目标地址：${item.targetUrl ?? '本地备份'}`);
  lines.push(`触发方式：${formatTriggerLabel(trigger)}`);
  lines.push(`时间：${formatLocalTime(finishedAt)}`);
  lines.push(`状态：${formatStatus(result.status)}`);
  lines.push(`摘要：${result.summary}`);
  if (result.error) lines.push(`错误信息：${result.error}`);
  if (detail.conflicts.length > 0) {
    lines.push('');
    lines.push('冲突分支：');
    for (const conflict of detail.conflicts) {
      const files = conflict.files.length > 0 ? `（文件：${conflict.files.join(', ')}）` : '';
      lines.push(`  - ${conflict.branch}${files}`);
    }
  }
  lines.push('');
  lines.push(`最近日志（最后 ${ALERT_LOG_LINES} 行）：`);
  lines.push(...logTail(logText));
  lines.push('');
  lines.push('—— 本邮件由 Git Sync 自动发送，请勿直接回复。');
  return lines.join('\n');
}

interface RecoveryTextContext {
  item: ItemRecord;
  result: SyncEngineResult;
  detail: RunDetail;
  trigger: RunTrigger;
  logText: string;
}

function buildRecoveryText(context: RecoveryTextContext): string {
  const { item, result, detail, trigger, logText } = context;
  const lines: string[] = [];
  lines.push('Git Sync 恢复通知');
  lines.push('');
  lines.push(`同步项：${item.name}`);
  lines.push(`源地址：${item.sourceUrl}`);
  lines.push(`目标地址：${item.targetUrl ?? '本地备份'}`);
  lines.push(`触发方式：${formatTriggerLabel(trigger)}`);
  lines.push(`时间：${formatLocalTime(nowIso())}`);
  lines.push(`状态：已恢复（此前连续失败 ${item.consecutiveFailures} 次）`);
  lines.push(`摘要：${result.summary}`);
  lines.push(
    `分支结果：共 ${detail.branches.length} 个分支，冲突 ${detail.conflicts.length} 个`,
  );
  lines.push('');
  lines.push(`最近日志（最后 ${ALERT_LOG_LINES} 行）：`);
  lines.push(...logTail(logText));
  lines.push('');
  lines.push('—— 本邮件由 Git Sync 自动发送，请勿直接回复。');
  return lines.join('\n');
}
