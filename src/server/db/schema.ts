import type { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = 3;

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

/** v3: Gitea full-instance repository backup (independent from sync items). */
const SCHEMA_V3 = `
CREATE TABLE IF NOT EXISTS gitea_instances (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  token_credential_id INTEGER NOT NULL REFERENCES credentials(id) ON DELETE RESTRICT,
  enabled INTEGER NOT NULL DEFAULT 1,
  daily_at TEXT NOT NULL DEFAULT '03:00',
  retention_days INTEGER NOT NULL DEFAULT 7,
  concurrency INTEGER NOT NULL DEFAULT 2,
  include_archived INTEGER NOT NULL DEFAULT 1,
  include_forks INTEGER NOT NULL DEFAULT 1,
  include_wikis INTEGER NOT NULL DEFAULT 0,
  fetch_lfs INTEGER NOT NULL DEFAULT 0,
  exclude_pattern TEXT,
  timeout_seconds INTEGER NOT NULL DEFAULT 3600,
  guard_percent INTEGER NOT NULL DEFAULT 20,
  guard_min INTEGER NOT NULL DEFAULT 5,
  confirm_scans INTEGER NOT NULL DEFAULT 2,
  alert_emails TEXT,
  is_admin INTEGER,
  deletion_hold INTEGER NOT NULL DEFAULT 0,
  last_run_at TEXT,
  last_status TEXT NOT NULL DEFAULT 'never',
  last_message TEXT,
  last_success_at TEXT,
  last_alert_at TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS gitea_repos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instance_id INTEGER NOT NULL REFERENCES gitea_instances(id) ON DELETE CASCADE,
  remote_id INTEGER NOT NULL,
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  full_name TEXT NOT NULL,
  clone_url TEXT,
  default_branch TEXT,
  is_private INTEGER NOT NULL DEFAULT 0,
  is_archived INTEGER NOT NULL DEFAULT 0,
  is_fork INTEGER NOT NULL DEFAULT 0,
  is_empty INTEGER NOT NULL DEFAULT 0,
  has_wiki INTEGER NOT NULL DEFAULT 0,
  size_kb INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'active',
  refs_json TEXT,
  refs_hash TEXT,
  head_sha TEXT,
  head_branch TEXT,
  branch_count INTEGER NOT NULL DEFAULT 0,
  tag_count INTEGER NOT NULL DEFAULT 0,
  last_commit_at TEXT,
  last_commit_subject TEXT,
  last_commit_author TEXT,
  last_checked_at TEXT,
  last_synced_at TEXT,
  last_change_at TEXT,
  last_status TEXT NOT NULL DEFAULT 'never',
  last_error TEXT,
  missing_count INTEGER NOT NULL DEFAULT 0,
  first_missing_at TEXT,
  deleted_at TEXT,
  purge_after TEXT,
  trash_path TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(instance_id, remote_id)
);
CREATE INDEX IF NOT EXISTS idx_gitea_repos_state ON gitea_repos(instance_id, state);
CREATE INDEX IF NOT EXISTS idx_gitea_repos_name ON gitea_repos(instance_id, full_name);
CREATE INDEX IF NOT EXISTS idx_gitea_repos_purge ON gitea_repos(state, purge_after);

CREATE TABLE IF NOT EXISTS gitea_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instance_id INTEGER NOT NULL REFERENCES gitea_instances(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  summary TEXT NOT NULL DEFAULT '',
  error TEXT,
  stats_json TEXT,
  detail_json TEXT,
  log_path TEXT,
  log_bytes INTEGER,
  alert_sent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gitea_runs_instance ON gitea_runs(instance_id, started_at DESC);

CREATE TABLE IF NOT EXISTS gitea_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instance_id INTEGER NOT NULL REFERENCES gitea_instances(id) ON DELETE CASCADE,
  repo_id INTEGER,
  run_id INTEGER,
  kind TEXT NOT NULL,
  detail_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gitea_events_instance ON gitea_events(instance_id, created_at DESC);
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
    if (current < 3) db.exec(SCHEMA_V3);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
