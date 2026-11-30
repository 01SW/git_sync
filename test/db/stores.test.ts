import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../../src/server/db/index.js';
import type { ItemInputPayload } from '../../src/server/db/types.js';
import type { CredentialRecord } from '../../src/server/db/types.js';

function itemPayload(overrides: Partial<ItemInputPayload> = {}): ItemInputPayload {
  return {
    name: 'demo',
    sourceUrl: '/tmp/source.git',
    targetUrl: null,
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

describe('database stores', () => {
  let dir: string;
  let database: AppDatabase;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-db-'));
    database = openDatabase(path.join(dir, 'test.db'));
  });

  afterEach(() => {
    database.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('migrates idempotently', () => {
    const again = openDatabase(path.join(dir, 'test.db'));
    expect(again.stores.items.list()).toEqual([]);
    again.close();
  });

  it('creates, updates, toggles and deletes items', () => {
    const { items } = database.stores;
    const created = items.create(itemPayload({ name: 'repo-a', alertEmails: 'a@b.com' }));
    expect(created.id).toBeGreaterThan(0);
    expect(created.lastStatus).toBe('never');
    expect(created.syncTags).toBe(true);

    const updated = items.update(created.id, itemPayload({ name: 'repo-b', enabled: false, syncTags: false }));
    expect(updated?.name).toBe('repo-b');
    expect(updated?.enabled).toBe(false);
    expect(updated?.syncTags).toBe(false);

    const toggled = items.toggleEnabled(created.id);
    expect(toggled?.enabled).toBe(true);

    expect(items.listEnabled().map((i) => i.id)).toEqual([created.id]);
    items.applyRunResult(created.id, {
      lastRunAt: '2026-01-01T00:00:00.000Z',
      status: 'success',
      message: 'ok',
      success: true,
    });
    const afterRun = items.get(created.id)!;
    expect(afterRun.lastStatus).toBe('success');
    expect(afterRun.lastSuccessAt).toBe('2026-01-01T00:00:00.000Z');
    expect(afterRun.consecutiveFailures).toBe(0);

    items.applyRunResult(created.id, {
      lastRunAt: '2026-01-01T00:05:00.000Z',
      status: 'failed',
      message: 'boom',
      success: false,
      alertAt: '2026-01-01T00:05:10.000Z',
    });
    const failed = items.get(created.id)!;
    expect(failed.consecutiveFailures).toBe(1);
    expect(failed.lastAlertAt).toBe('2026-01-01T00:05:10.000Z');
    expect(failed.lastSuccessAt).toBe('2026-01-01T00:00:00.000Z');

    expect(items.delete(created.id)).toBe(true);
    expect(items.get(created.id)).toBeNull();
  });

  it('refreshes run.startedAt when a queued run actually starts', () => {
    const { items, runs } = database.stores;
    const item = items.create(itemPayload());
    const run = runs.create({ itemId: item.id, trigger: 'manual', startedAt: '2026-01-01T00:00:00.000Z' });
    runs.markStarted(run.id, '2026-01-01T00:05:00.000Z');
    expect(runs.get(run.id)!.startedAt).toBe('2026-01-01T00:05:00.000Z');
    // Finished runs are not touched.
    runs.finish(run.id, {
      status: 'success',
      finishedAt: '2026-01-01T00:05:01.000Z',
      durationMs: 1000,
      summary: 'ok',
      error: null,
      detailJson: null,
      log: '',
    });
    runs.markStarted(run.id, '2026-01-02T00:00:00.000Z');
    expect(runs.get(run.id)!.startedAt).toBe('2026-01-01T00:05:00.000Z');
  });

  it('marks runs left running by a previous process as failed on boot', () => {
    const { items, runs } = database.stores;
    const item = items.create(itemPayload());
    const running = runs.create({ itemId: item.id, trigger: 'schedule', startedAt: '2026-01-01T00:00:00.000Z' });
    const finished = runs.create({ itemId: item.id, trigger: 'manual', startedAt: '2026-01-01T01:00:00.000Z' });
    runs.finish(finished.id, {
      status: 'success',
      finishedAt: '2026-01-01T01:00:01.000Z',
      durationMs: 1000,
      summary: 'ok',
      error: null,
      detailJson: null,
      log: '',
    });

    expect(runs.resetInterruptedRuns('2026-01-02T00:00:00.000Z')).toBe(1);
    const recovered = runs.get(running.id)!;
    expect(recovered.status).toBe('failed');
    expect(recovered.finishedAt).toBe('2026-01-02T00:00:00.000Z');
    expect(recovered.error).toContain('服务重启');
    expect(runs.get(finished.id)!.status).toBe('success');
    // Idempotent: nothing left running.
    expect(runs.resetInterruptedRuns()).toBe(0);
  });

  it('resets interrupted running items on boot', () => {
    const { items } = database.stores;
    const item = items.create(itemPayload());
    items.markRunning(item.id);
    expect(items.get(item.id)?.lastStatus).toBe('running');
    expect(items.resetInterruptedRuns()).toBe(1);
    expect(items.get(item.id)?.lastStatus).toBe('failed');
  });

  it('creates runs, filters, paginates and cascades deletes', () => {
    const { items, runs } = database.stores;
    const item = items.create(itemPayload());
    const run1 = runs.create({ itemId: item.id, trigger: 'schedule', startedAt: '2026-01-01T00:00:00.000Z' });
    expect(run1.status).toBe('running');
    expect(run1.itemName).toBe('demo');
    runs.finish(run1.id, {
      status: 'success',
      finishedAt: '2026-01-01T00:00:02.000Z',
      durationMs: 2000,
      summary: '已同步',
      error: null,
      detailJson: null,
      log: 'log line',
      alertSent: false,
    });
    const run2 = runs.create({ itemId: item.id, trigger: 'manual', startedAt: '2026-01-02T00:00:00.000Z' });
    runs.finish(run2.id, {
      status: 'failed',
      finishedAt: '2026-01-02T00:00:01.000Z',
      durationMs: 1000,
      summary: '失败',
      error: 'boom',
      detailJson: null,
      log: '',
      alertSent: true,
    });

    const all = runs.list({ limit: 10, offset: 0 });
    expect(all.total).toBe(2);
    expect(all.runs[0]!.id).toBe(run2.id);
    expect(all.runs[0]!.alertSent).toBe(true);

    const failedOnly = runs.list({ limit: 10, offset: 0, status: 'failed' });
    expect(failedOnly.total).toBe(1);
    expect(failedOnly.runs[0]!.error).toBe('boom');

    const page = runs.list({ limit: 1, offset: 1 });
    expect(page.total).toBe(2);
    expect(page.runs).toHaveLength(1);
    expect(page.runs[0]!.id).toBe(run1.id);

    expect(runs.latestForItem(item.id)?.id).toBe(run2.id);

    items.delete(item.id);
    expect(runs.list({ limit: 10, offset: 0 }).total).toBe(0);
  });

  it('stores credentials and unlinks items on delete', () => {
    const { credentials, items } = database.stores;
    const cred: CredentialRecord = credentials.create({
      name: 'key',
      type: 'ssh_key',
      username: null,
      secretEnc: 'enc',
    });
    const item = items.create(itemPayload({ sourceCredentialId: cred.id }));
    expect(credentials.countItemsUsing(cred.id)).toBe(1);
    expect(items.get(item.id)?.sourceCredentialId).toBe(cred.id);

    expect(credentials.delete(cred.id)).toBe(true);
    expect(items.get(item.id)?.sourceCredentialId).toBeNull();
  });

  it('manages sessions', () => {
    const { sessions } = database.stores;
    sessions.create('hash1', '2026-01-01T01:00:00.000Z');
    expect(sessions.findValid('hash1', '2026-01-01T00:00:00.000Z')?.tokenHash).toBe('hash1');
    expect(sessions.findValid('hash1', '2026-01-02T00:00:00.000Z')).toBeNull();
    sessions.touch('hash1', '2026-01-01T00:10:00.000Z');
    expect(sessions.findValid('hash1', '2026-01-01T00:30:00.000Z')?.lastSeenAt).toBe(
      '2026-01-01T00:10:00.000Z',
    );
    expect(sessions.deleteExpired('2026-01-02T00:00:00.000Z')).toBe(1);
    sessions.create('hash2', '2026-01-01T01:00:00.000Z');
    expect(sessions.deleteAll()).toBe(1);
    expect(sessions.findValid('hash2', '2026-01-01T00:00:00.000Z')).toBeNull();
  });

  it('provides defaults and persists settings', () => {
    const { settings } = database.stores;
    expect(settings.getGeneral().maxConcurrentRuns).toBe(2);
    expect(settings.getSmtp().port).toBe(587);
    expect(settings.getAdminPasswordHash()).toBeNull();

    settings.updateSmtp({ host: 'smtp.example.com', secure: true, passwordEnc: 'enc' });
    settings.updateGeneral({ maxConcurrentRuns: 4, defaultAlertEmails: 'x@y.com' });
    settings.setAdminPasswordHash('scrypt$hash');

    expect(settings.getSmtp().host).toBe('smtp.example.com');
    expect(settings.getSmtp().passwordEnc).toBe('enc');
    expect(settings.getGeneral().maxConcurrentRuns).toBe(4);
    expect(settings.getGeneral().defaultAlertEmails).toBe('x@y.com');
    expect(settings.getAdminPasswordHash()).toBe('scrypt$hash');
  });
});
