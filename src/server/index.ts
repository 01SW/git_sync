import fs from 'node:fs';
import path from 'node:path';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { openDatabase } from './db/index.js';
import { createGitEngine } from './git/engine.js';
import { SecretBox } from './security/crypto.js';
import { hashPassword, verifyPassword } from './security/password.js';
import { createMailer } from './services/mailer.js';
import { createGiteaBackupService } from './services/giteaBackupService.js';
import { createScheduler } from './services/scheduler.js';
import { createSyncService } from './services/syncService.js';
import { errorMessage } from './util.js';

const SHUTDOWN_TIMEOUT_MS = 30_000;

async function main(): Promise<void> {
  const config = loadConfig();

  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(config.reposDir, { recursive: true });

  const database = openDatabase(config.dbPath);
  const { stores } = database;
  const secretBox = await SecretBox.fromConfig(
    config.secret,
    path.join(config.dataDir, 'secret.key'),
  );

  // ADMIN_PASSWORD, when set, overrides the stored admin password on every boot.
  if (config.adminPassword) {
    const current = stores.settings.getAdminPasswordHash();
    const unchanged = current !== null && (await verifyPassword(current, config.adminPassword));
    if (!unchanged) {
      stores.settings.setAdminPasswordHash(await hashPassword(config.adminPassword));
      console.log('[init] 已根据环境变量 ADMIN_PASSWORD 设置管理员密码');
    }
  }

  const interrupted = stores.items.resetInterruptedRuns();
  const orphanRuns = stores.runs.resetInterruptedRuns();
  const giteaInterrupted = stores.giteaInstances.resetInterruptedRuns();
  const giteaRuns = stores.giteaRuns.resetInterruptedRuns();
  if (interrupted > 0 || orphanRuns > 0 || giteaInterrupted > 0 || giteaRuns > 0) {
    console.log(
      `[init] 服务重启恢复：${interrupted} 个同步项状态、${orphanRuns} 条运行记录、` +
        `${giteaInterrupted} 个 Gitea 备份实例、${giteaRuns} 条 Gitea 备份运行已标记为失败`,
    );
  }

  const engine = createGitEngine({ gitBinary: config.gitBinary });
  const mailer = createMailer({ config, stores, secretBox });
  const syncService = createSyncService({
    config,
    stores,
    secretBox,
    engine,
    mailer,
    logger: { error: (message) => console.error(message) },
  });
  const giteaService = createGiteaBackupService({
    config,
    stores,
    secretBox,
    mailer,
    logger: { error: (message) => console.error(message), info: (message) => console.log(message) },
  });
  const scheduler = createScheduler({
    config,
    stores,
    syncService,
    giteaService,
    logger: {
      error: (message) => console.error(message),
      info: (message) => console.log(message),
    },
  });

  const app = await buildApp({
    config,
    stores,
    secretBox,
    engine,
    mailer,
    syncService,
    giteaService,
    scheduler,
  });

  let shuttingDown = false;
  async function shutdown(reason: string, exitCode = 0): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shutdown] 收到 ${reason}，开始优雅退出...`);
    try {
      scheduler.stop();
    } catch (err) {
      console.error(`[shutdown] 停止调度器失败：${errorMessage(err)}`);
    }
    try {
      const idle = await syncService.waitForIdle(SHUTDOWN_TIMEOUT_MS);
      const giteaIdle = await giteaService.waitForIdle(SHUTDOWN_TIMEOUT_MS);
      if (!idle || !giteaIdle) console.warn('[shutdown] 仍有备份/同步任务未结束，超时退出');
    } catch (err) {
      console.error(`[shutdown] 等待同步任务结束失败：${errorMessage(err)}`);
    }
    try {
      await app.close();
    } catch (err) {
      console.error(`[shutdown] 关闭 HTTP 服务失败：${errorMessage(err)}`);
    }
    try {
      database.close();
    } catch (err) {
      console.error(`[shutdown] 关闭数据库失败：${errorMessage(err)}`);
    }
    process.exit(exitCode);
  }

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('uncaughtException', (err) => {
    console.error('[fatal] 未捕获异常：', err);
    void shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[fatal] 未处理的 Promise 拒绝：', reason);
  });

  await app.listen({ host: config.host, port: config.port });
  scheduler.start();

  const needsSetup = stores.settings.getAdminPasswordHash() === null;
  console.log(`[start] Git Sync v${config.version} 已启动`);
  console.log(`[start] 监听地址: http://${config.host}:${config.port}`);
  console.log(`[start] 数据目录: ${config.dataDir}`);
  console.log(`[start] 管理员密码: ${needsSetup ? '未初始化（请访问 Web 界面完成初始化）' : '已设置'}`);
  if (!config.isProduction) {
    console.log('[start] 开发模式下前端由 Vite (5173) 提供，/api 会代理到本服务');
  }
}

void main().catch((err: unknown) => {
  console.error(`[fatal] 服务启动失败：${errorMessage(err)}`);
  process.exit(1);
});
