import type { AppConfig } from '../config.js';
import type { Stores } from '../db/stores.js';
import { errorMessage, nowIso } from '../util.js';
import type { GiteaBackupService } from './giteaBackupService.js';
import type { SyncService } from './syncService.js';

const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface SchedulerDeps {
  config: AppConfig;
  stores: Stores;
  syncService: SyncService;
  giteaService?: GiteaBackupService;
  logger?: { error(message: string): void; info?(message: string): void };
}

export interface Scheduler {
  /** Start the periodic tick (also runs one immediate catch-up tick). */
  start(): void;
  stop(): void;
  isRunning(): boolean;
  /** Run a single scheduling pass (exposed for tests). */
  tick(): Promise<void>;
}

/**
 * Periodically enqueues due sync items and performs the daily cleanup of old
 * run records / expired sessions.
 */
export function createScheduler(deps: SchedulerDeps): Scheduler {
  const { config, stores, syncService } = deps;
  let timer: NodeJS.Timeout | null = null;
  let ticking = false;
  let lastCleanupAt: number | null = null;

  async function tick(): Promise<void> {
    if (ticking) return;
    ticking = true;
    try {
      const now = Date.now();
      for (const item of stores.items.listEnabled()) {
        if (syncService.isActive(item.id)) continue;
        const lastRunMs = item.lastRunAt ? new Date(item.lastRunAt).getTime() : null;
        const due = lastRunMs === null || now >= lastRunMs + item.intervalSeconds * 1000;
        if (!due) continue;
        syncService.enqueue(item.id, 'schedule');
      }

      if (deps.giteaService) {
        try {
          await deps.giteaService.tick(new Date(now));
        } catch (err) {
          deps.logger?.error(`[scheduler] Gitea 备份调度失败：${errorMessage(err)}`);
        }
      }

      if (lastCleanupAt === null || now - lastCleanupAt >= CLEANUP_INTERVAL_MS) {
        lastCleanupAt = now;
        const general = stores.settings.getGeneral();
        try {
          const cutoff = new Date(now - general.runRetentionDays * 24 * 60 * 60 * 1000).toISOString();
          stores.runs.deleteOlderThan(cutoff);
          stores.sessions.deleteExpired(nowIso());
        } catch (err) {
          deps.logger?.error(`[scheduler] 清理历史数据失败：${errorMessage(err)}`);
        }
      }
    } catch (err) {
      deps.logger?.error(`[scheduler] 调度轮询失败：${errorMessage(err)}`);
    } finally {
      ticking = false;
    }
  }

  function start(): void {
    if (timer) return;
    void tick();
    timer = setInterval(() => {
      void tick();
    }, config.schedulerTickMs);
    // Never keep the process alive just for the scheduler.
    timer.unref?.();
    deps.logger?.info?.(`[scheduler] 已启动，轮询间隔 ${config.schedulerTickMs}ms`);
  }

  function stop(): void {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  function isRunning(): boolean {
    return timer !== null;
  }

  return { start, stop, isRunning, tick };
}
