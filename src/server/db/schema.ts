import type { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = 2;

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS credentials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('ssh_key','https_token')),
  username TEXT,
  secret_enc TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS items (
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
CREATE INDEX IF NOT EXISTS idx_items_enabled ON items(enabled);

CREATE TABLE IF NOT EXISTS runs (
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
CREATE INDEX IF NOT EXISTS idx_runs_item_started ON runs(item_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started_at DESC);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

/** Apply pending migrations. Safe to call on every boot. */
export function migrate(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  const current = Number(row?.user_version ?? 0);
  if (current >= SCHEMA_VERSION) return;

  db.exec('BEGIN');
  try {
    if (current < 1) db.exec(SCHEMA_V1);
    if (current < 2) {
      // v2: expose SSH public keys / fingerprints so the UI can display and copy them.
      db.exec('ALTER TABLE credentials ADD COLUMN public_key TEXT');
      db.exec('ALTER TABLE credentials ADD COLUMN fingerprint TEXT');
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
