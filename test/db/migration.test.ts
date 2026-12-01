import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/server/db/index.js';

/** Minimal v1 schema (before public_key / fingerprint were added in v2). */
const SCHEMA_V1 = `
CREATE TABLE credentials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('ssh_key','https_token')),
  username TEXT,
  secret_enc TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  source_url TEXT NOT NULL,
  target_url TEXT,
  branches TEXT NOT NULL DEFAULT '*',
  sync_tags INTEGER NOT NULL DEFAULT 1,
  interval_seconds INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  source_credential_id INTEGER REFERENCES credentials(id) ON DELETE SET NULL,
  target_credential_id INTEGER REFERENCES credentials(id) ON DELETE SET NULL,
  alert_emails TEXT,
  last_run_at TEXT,
  last_status TEXT NOT NULL DEFAULT 'never',
  last_message TEXT,
  last_success_at TEXT,
  last_alert_at TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  summary TEXT NOT NULL DEFAULT '',
  error TEXT,
  detail_json TEXT,
  log TEXT NOT NULL DEFAULT '',
  alert_sent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
PRAGMA user_version = 1;
`;

describe('database migration v1 → v3', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-migrate-'));
    dbPath = path.join(dir, 'app.db');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function createV1Database(): void {
    const db = new DatabaseSync(dbPath);
    db.exec(SCHEMA_V1);
    db.prepare(
      `INSERT INTO credentials (name, type, username, secret_enc, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('legacy-key', 'ssh_key', null, 'v1:iv:tag:data', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    db.prepare(
      `INSERT INTO items (name, source_url, interval_seconds, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run('legacy-item', '/srv/legacy.git', 300, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    db.prepare(
      `INSERT INTO runs (item_id, trigger, status, started_at, summary, log, created_at)
       VALUES (1, 'schedule', 'success', '2026-01-01T00:00:00.000Z', 'ok', 'log', '2026-01-01T00:00:00.000Z')`,
    ).run();
    db.close();
  }

  it('adds the v2/v3 tables, preserves existing rows and is idempotent', () => {
    createV1Database();
    const first = openDatabase(dbPath);
    expect(first.stores.credentials.list()).toHaveLength(1);
    const legacy = first.stores.credentials.get(1)!;
    expect(legacy.name).toBe('legacy-key');
    expect(legacy.secretEnc).toBe('v1:iv:tag:data');
    expect(legacy.publicKey).toBeNull();
    expect(legacy.fingerprint).toBeNull();
    expect(first.stores.items.get(1)?.name).toBe('legacy-item');
    expect(first.stores.runs.list({ limit: 10, offset: 0 }).total).toBe(1);

    const version = first.db.prepare('PRAGMA user_version').get() as { user_version: number };
    expect(version.user_version).toBe(3);
    first.close();

    // Re-opening must not run the migration twice (would fail on duplicate column).
    const second = openDatabase(dbPath);
    expect(second.stores.credentials.list()).toHaveLength(1);
    second.close();
  });

  it('accepts new public key data after migration', () => {
    createV1Database();
    const database = openDatabase(dbPath);
    const created = database.stores.credentials.create({
      name: 'new-key',
      type: 'ssh_key',
      username: null,
      secretEnc: 'enc',
      publicKey: 'ssh-ed25519 AAAA test',
      fingerprint: 'SHA256:abc',
    });
    expect(created.publicKey).toBe('ssh-ed25519 AAAA test');
    expect(created.fingerprint).toBe('SHA256:abc');

    const updated = database.stores.credentials.update(created.id, {
      publicKey: null,
      fingerprint: null,
    });
    expect(updated?.publicKey).toBeNull();
    expect(updated?.fingerprint).toBeNull();

    // Partial update keeps unspecified fields untouched (legacy row keeps nulls).
    const renamed = database.stores.credentials.update(1, { name: 'legacy-renamed' });
    expect(renamed?.name).toBe('legacy-renamed');
    expect(renamed?.publicKey).toBeNull();
    database.close();
  });

  it('creates a fresh database at the current schema version', () => {
    const database = openDatabase(dbPath);
    const version = database.db.prepare('PRAGMA user_version').get() as { user_version: number };
    expect(version.user_version).toBeGreaterThanOrEqual(2);
    const columns = database.db.prepare('PRAGMA table_info(credentials)').all() as Array<{ name: string }>;
    const names = columns.map((column) => column.name);
    expect(names).toContain('public_key');
    expect(names).toContain('fingerprint');

    const tables = database.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const tableNames = tables.map((table) => table.name);
    for (const table of ['gitea_instances', 'gitea_repos', 'gitea_runs', 'gitea_events']) {
      expect(tableNames).toContain(table);
    }
    database.close();
  });
});
