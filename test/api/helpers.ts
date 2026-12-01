/**
 * Shared helpers for the HTTP API tests: an isolated DATA_DIR, a real SQLite
 * database + SecretBox, a fake git engine and a fake mailer.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/server/app.js';
import { loadConfig, type AppConfig } from '../../src/server/config.js';
import { openDatabase, type AppDatabase } from '../../src/server/db/index.js';
import type { GitEngine, SyncEngineContext, TestConnectionContext } from '../../src/server/git/types.js';
import { SecretBox } from '../../src/server/security/crypto.js';
import { hashPassword } from '../../src/server/security/password.js';
import type { AppContext } from '../../src/server/services/context.js';
import type { Mailer, MailMessage, MailResult } from '../../src/server/services/mailer.js';
import { createGiteaBackupService, type GiteaBackupService } from '../../src/server/services/giteaBackupService.js';
import { createScheduler, type Scheduler } from '../../src/server/services/scheduler.js';
import { createSyncService, type SyncService } from '../../src/server/services/syncService.js';
import type { SyncEngineResult, TestConnectionResult, ItemDto, SettingsDto } from '../../src/shared/types.js';

/* ------------------------------------------------------------------ */
/* Fake git engine                                                     */
/* ------------------------------------------------------------------ */

export const SUCCESS_RESULT: SyncEngineResult = {
  status: 'success',
  summary: '已同步 1 个分支（main）',
  mode: 'sync',
  sourceChanged: true,
  branches: [{ branch: 'main', action: 'fast_forward', sourceSha: 'abc1234' }],
  tags: { pushed: 0, total: 0 },
  log: 'git fetch origin\ngit push origin main',
};

export interface FakeEngine {
  engine: GitEngine;
  runCalls: SyncEngineContext[];
  testCalls: TestConnectionContext[];
  setResult(result: SyncEngineResult | ((ctx: SyncEngineContext) => SyncEngineResult)): void;
  setTestResult(result: TestConnectionResult): void;
  /** Block engine.run until the returned release function is called. */
  hold(): () => void;
  /** Delay every engine.run call by `ms` (used to observe queue concurrency). */
  setDelay(ms: number): void;
  /** Instrumentation of overlapping run calls and their start order (item ids). */
  getRunStats(): { peakConcurrency: number; activeRuns: number; startOrder: number[] };
  resetRunStats(): void;
}

export function createFakeEngine(initial: SyncEngineResult = SUCCESS_RESULT): FakeEngine {
  let result: SyncEngineResult | ((ctx: SyncEngineContext) => SyncEngineResult) = initial;
  let testResult: TestConnectionResult = {
    source: { ok: true, message: '连接成功，发现 2 个分支', branches: ['main', 'dev'] },
    target: { ok: true, message: '连接成功' },
  };
  let gate: Promise<void> | null = null;
  let delayMs = 0;
  const runCalls: SyncEngineContext[] = [];
  const testCalls: TestConnectionContext[] = [];
  let activeRuns = 0;
  let peakConcurrency = 0;
  let startOrder: number[] = [];

  const engine: GitEngine = {
    async run(ctx: SyncEngineContext): Promise<SyncEngineResult> {
      runCalls.push(ctx);
      activeRuns += 1;
      peakConcurrency = Math.max(peakConcurrency, activeRuns);
      startOrder.push(ctx.itemId);
      try {
        if (gate) await gate;
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        const value = typeof result === 'function' ? result(ctx) : result;
        return { ...value };
      } finally {
        activeRuns -= 1;
      }
    },
    async testConnection(ctx: TestConnectionContext): Promise<TestConnectionResult> {
      testCalls.push(ctx);
      return testResult;
    },
  };

  return {
    engine,
    runCalls,
    testCalls,
    setResult(next) {
      result = next;
    },
    setTestResult(next) {
      testResult = next;
    },
    hold() {
      let release!: () => void;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        gate = null;
        release();
      };
    },
    setDelay(ms) {
      delayMs = ms;
    },
    getRunStats() {
      return { peakConcurrency, activeRuns, startOrder: [...startOrder] };
    },
    resetRunStats() {
      peakConcurrency = 0;
      startOrder = [];
    },
  };
}

/* ------------------------------------------------------------------ */
/* Fake mailer                                                         */
/* ------------------------------------------------------------------ */

export interface FakeMailer {
  mailer: Mailer;
  sent: MailMessage[];
  setResult(result: MailResult): void;
}

export function createFakeMailer(): FakeMailer {
  const sent: MailMessage[] = [];
  let result: MailResult = { ok: true };

  const mailer: Mailer = {
    async send(message: MailMessage): Promise<MailResult> {
      sent.push(message);
      return result;
    },
    async sendTest(to: string[]): Promise<MailResult> {
      sent.push({ to, subject: '[Git Sync] 测试邮件', text: '测试邮件' });
      return result;
    },
  };

  return {
    mailer,
    sent,
    setResult(next) {
      result = next;
    },
  };
}

/* ------------------------------------------------------------------ */
/* Harness                                                             */
/* ------------------------------------------------------------------ */

export interface TestHarnessOptions {
  /** Seed the admin password hash before buildApp. */
  adminPassword?: string;
  config?: Partial<AppConfig>;
  /** Test seam for Gitea API calls (the service uses global fetch otherwise). */
  giteaFetch?: typeof fetch;
}

export interface TestHarness {
  ctx: AppContext;
  app: FastifyInstance;
  db: AppDatabase;
  engine: FakeEngine;
  mailer: FakeMailer;
  syncService: SyncService;
  giteaService: GiteaBackupService;
  scheduler: Scheduler;
  config: AppConfig;
  dataDir: string;
  cleanup(): Promise<void>;
}

export async function createTestHarness(options: TestHarnessOptions = {}): Promise<TestHarness> {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'git-sync-api-test-'));
  const config: AppConfig = {
    ...loadConfig({
      DATA_DIR: dataDir,
      WEB_DIST_DIR: path.join(dataDir, 'missing-web-dist'),
      LOG_LEVEL: 'silent',
      NODE_ENV: 'test',
    } as NodeJS.ProcessEnv),
    ...options.config,
  };

  const db = openDatabase(config.dbPath);
  const { stores } = db;
  const secretBox = await SecretBox.fromConfig(null, path.join(dataDir, 'secret.key'));
  if (options.adminPassword) {
    stores.settings.setAdminPasswordHash(await hashPassword(options.adminPassword));
  }

  const engine = createFakeEngine();
  const mailer = createFakeMailer();
  const syncService = createSyncService({
    config,
    stores,
    secretBox,
    engine: engine.engine,
    mailer: mailer.mailer,
  });
  const giteaService = createGiteaBackupService({
    config,
    stores,
    secretBox,
    mailer: mailer.mailer,
    ...(options.giteaFetch ? { fetchImpl: options.giteaFetch } : {}),
  });
  const scheduler = createScheduler({ config, stores, syncService, giteaService });
  const ctx: AppContext = {
    config,
    stores,
    secretBox,
    engine: engine.engine,
    mailer: mailer.mailer,
    syncService,
    giteaService,
    scheduler,
  };
  const app = await buildApp(ctx, { logger: false });

  return {
    ctx,
    app,
    db,
    engine,
    mailer,
    syncService,
    giteaService,
    scheduler,
    config,
    dataDir,
    async cleanup() {
      await app.close();
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/* ------------------------------------------------------------------ */
/* Auth helpers                                                        */
/* ------------------------------------------------------------------ */

export const TEST_PASSWORD = 'password123';

export function extractSessionCookie(setCookieHeader: string | string[] | undefined): string {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  if (!raw) return '';
  const first = raw.split(';')[0] ?? '';
  return first.startsWith('gs_session=') ? first : '';
}

function assertOk(statusCode: number, body: unknown): void {
  if (statusCode !== 200) {
    throw new Error(`认证请求失败：HTTP ${statusCode} ${JSON.stringify(body)}`);
  }
}

/** Create the admin password (setup) or login, returning the session cookie pair. */
export async function createSession(
  harness: TestHarness,
  password: string = TEST_PASSWORD,
): Promise<string> {
  const needsSetup = harness.ctx.stores.settings.getAdminPasswordHash() === null;
  const response = needsSetup
    ? await harness.app.inject({
        method: 'POST',
        url: '/api/auth/setup',
        payload: { password },
      })
    : await harness.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { password },
      });
  assertOk(response.statusCode, response.json());
  const cookie = extractSessionCookie(response.headers['set-cookie']);
  if (!cookie) throw new Error('认证响应缺少会话 Cookie');
  return cookie;
}

/** Cookie header value for authenticated inject calls. */
export function authHeaders(cookie: string): Record<string, string> {
  return { cookie };
}

/** Wait until `predicate` stops throwing (background worker assertions). */
export async function waitFor(
  predicate: () => void | Promise<void>,
  timeout = 10_000,
): Promise<void> {
  const { vi } = await import('vitest');
  await vi.waitFor(predicate, { timeout, interval: 25 });
}

/* ------------------------------------------------------------------ */
/* Common API payloads                                                 */
/* ------------------------------------------------------------------ */

/** A valid POST/PUT /api/items body; override fields per test. */
export function itemPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'blog-sync',
    sourceUrl: 'git@github.com:me/blog.git',
    targetUrl: 'git@gitlab.example.com:mirror/blog.git',
    branches: '*',
    syncTags: true,
    intervalSeconds: 300,
    enabled: true,
    sourceCredentialId: null,
    targetCredentialId: null,
    alertEmails: null,
    ...overrides,
  };
}

/** Create an item through the API (asserts 201) and return the DTO. */
export async function createItem(
  harness: TestHarness,
  cookie: string,
  overrides: Record<string, unknown> = {},
): Promise<ItemDto> {
  const response = await harness.app.inject({
    method: 'POST',
    url: '/api/items',
    headers: authHeaders(cookie),
    payload: itemPayload(overrides),
  });
  if (response.statusCode !== 201) {
    throw new Error(`创建同步项失败：HTTP ${response.statusCode} ${response.body}`);
  }
  return (response.json() as { item: ItemDto }).item;
}

/** Trigger a manual run through the API (asserts 202) and return its run id. */
export async function triggerRun(
  harness: TestHarness,
  cookie: string,
  itemId: number,
): Promise<number> {
  const response = await harness.app.inject({
    method: 'POST',
    url: `/api/items/${itemId}/run`,
    headers: authHeaders(cookie),
  });
  if (response.statusCode !== 202) {
    throw new Error(`触发运行失败：HTTP ${response.statusCode} ${response.body}`);
  }
  return (response.json() as { runId: number }).runId;
}

/** PUT /api/settings (asserts 200) and return the updated settings DTO. */
export async function updateSettings(
  harness: TestHarness,
  cookie: string,
  payload: Record<string, unknown>,
): Promise<SettingsDto> {
  const response = await harness.app.inject({
    method: 'PUT',
    url: '/api/settings',
    headers: authHeaders(cookie),
    payload,
  });
  if (response.statusCode !== 200) {
    throw new Error(`更新设置失败：HTTP ${response.statusCode} ${response.body}`);
  }
  return response.json() as SettingsDto;
}
