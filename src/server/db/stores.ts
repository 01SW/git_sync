import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SETTINGS, DEFAULT_SMTP } from '../../shared/types.js';
import { nowIso } from '../util.js';
import { createGiteaStores, type GiteaStores } from './giteaStores.js';
import type {
  CredentialCreatePayload,
  CredentialRecord,
  CredentialUpdatePayload,
  GeneralSettings,
  ItemInputPayload,
  ItemRecord,
  ItemRunResult,
  RunCreatePayload,
  RunFinishPayload,
  RunListQuery,
  RunRecord,
  SessionRecord,
  SmtpConfig,
} from './types.js';

/* ------------------------------------------------------------------ */
/* Row mapping helpers                                                 */
/* ------------------------------------------------------------------ */

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === 'string' ? value : String(value ?? '');
}

function strOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function num(value: unknown): number {
  return typeof value === 'number' ? value : Number(value ?? 0);
}

function numOrNull(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function bool(value: unknown): boolean {
  return num(value) !== 0;
}

const ITEM_COLS = `id, name, source_url, target_url, branches, sync_tags, interval_seconds, enabled,
  source_credential_id, target_credential_id, alert_emails, last_run_at, last_status, last_message,
  last_success_at, last_alert_at, consecutive_failures, created_at, updated_at`;

function mapItem(row: Row): ItemRecord {
  return {
    id: num(row.id),
    name: str(row.name),
    sourceUrl: str(row.source_url),
    targetUrl: strOrNull(row.target_url),
    branches: str(row.branches),
    syncTags: bool(row.sync_tags),
    intervalSeconds: num(row.interval_seconds),
    enabled: bool(row.enabled),
    sourceCredentialId: numOrNull(row.source_credential_id),
    targetCredentialId: numOrNull(row.target_credential_id),
    alertEmails: strOrNull(row.alert_emails),
    lastRunAt: strOrNull(row.last_run_at),
    lastStatus: str(row.last_status) as ItemRecord['lastStatus'],
    lastMessage: strOrNull(row.last_message),
    lastSuccessAt: strOrNull(row.last_success_at),
    lastAlertAt: strOrNull(row.last_alert_at),
    consecutiveFailures: num(row.consecutive_failures),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

const CREDENTIAL_COLS =
  'id, name, type, username, secret_enc, public_key, fingerprint, created_at, updated_at';

function mapCredential(row: Row): CredentialRecord {
  return {
    id: num(row.id),
    name: str(row.name),
    type: str(row.type) as CredentialRecord['type'],
    username: strOrNull(row.username),
    secretEnc: str(row.secret_enc),
    publicKey: strOrNull(row.public_key),
    fingerprint: strOrNull(row.fingerprint),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

const RUN_COLS = `r.id, r.item_id, i.name AS item_name, r.trigger, r.status, r.started_at, r.finished_at,
  r.duration_ms, r.summary, r.error, r.detail_json, r.log, r.alert_sent, r.created_at`;

function mapRun(row: Row): RunRecord {
  return {
    id: num(row.id),
    itemId: num(row.item_id),
    itemName: strOrNull(row.item_name),
    trigger: str(row.trigger) as RunRecord['trigger'],
    status: str(row.status) as RunRecord['status'],
    startedAt: str(row.started_at),
    finishedAt: strOrNull(row.finished_at),
    durationMs: numOrNull(row.duration_ms),
    summary: str(row.summary),
    error: strOrNull(row.error),
    detailJson: strOrNull(row.detail_json),
    log: str(row.log),
    alertSent: bool(row.alert_sent),
    createdAt: str(row.created_at),
  };
}

function mapSession(row: Row): SessionRecord {
  return {
    tokenHash: str(row.token_hash),
    createdAt: str(row.created_at),
    expiresAt: str(row.expires_at),
    lastSeenAt: str(row.last_seen_at),
  };
}

/* ------------------------------------------------------------------ */
/* Items                                                               */
/* ------------------------------------------------------------------ */

export class ItemStore {
  constructor(private readonly db: DatabaseSync) {}

  list(): ItemRecord[] {
    const rows = this.db.prepare(`SELECT ${ITEM_COLS} FROM items ORDER BY id ASC`).all() as Row[];
    return rows.map(mapItem);
  }

  listEnabled(): ItemRecord[] {
    const rows = this.db
      .prepare(`SELECT ${ITEM_COLS} FROM items WHERE enabled = 1 ORDER BY id ASC`)
      .all() as Row[];
    return rows.map(mapItem);
  }

  get(id: number): ItemRecord | null {
    const row = this.db.prepare(`SELECT ${ITEM_COLS} FROM items WHERE id = ?`).get(id) as Row | undefined;
    return row ? mapItem(row) : null;
  }

  create(input: ItemInputPayload): ItemRecord {
    const ts = nowIso();
    const result = this.db
      .prepare(
        `INSERT INTO items (name, source_url, target_url, branches, sync_tags, interval_seconds, enabled,
          source_credential_id, target_credential_id, alert_emails, last_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'never', ?, ?)`,
      )
      .run(
        input.name,
        input.sourceUrl,
        input.targetUrl,
        input.branches,
        input.syncTags ? 1 : 0,
        input.intervalSeconds,
        input.enabled ? 1 : 0,
        input.sourceCredentialId,
        input.targetCredentialId,
        input.alertEmails,
        ts,
        ts,
      );
    return this.get(Number(result.lastInsertRowid))!;
  }

  update(id: number, input: ItemInputPayload): ItemRecord | null {
    const result = this.db
      .prepare(
        `UPDATE items SET name = ?, source_url = ?, target_url = ?, branches = ?, sync_tags = ?,
          interval_seconds = ?, enabled = ?, source_credential_id = ?, target_credential_id = ?,
          alert_emails = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.name,
        input.sourceUrl,
        input.targetUrl,
        input.branches,
        input.syncTags ? 1 : 0,
        input.intervalSeconds,
        input.enabled ? 1 : 0,
        input.sourceCredentialId,
        input.targetCredentialId,
        input.alertEmails,
        nowIso(),
        id,
      );
    if (Number(result.changes) === 0) return null;
    return this.get(id);
  }

  toggleEnabled(id: number): ItemRecord | null {
    const current = this.get(id);
    if (!current) return null;
    this.db
      .prepare('UPDATE items SET enabled = ?, updated_at = ? WHERE id = ?')
      .run(current.enabled ? 0 : 1, nowIso(), id);
    return this.get(id);
  }

  delete(id: number): boolean {
    const result = this.db.prepare('DELETE FROM items WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  /** Mark an item as running (called right before a run starts). */
  markRunning(id: number): void {
    this.db
      .prepare(`UPDATE items SET last_status = 'running', last_message = ?, updated_at = ? WHERE id = ?`)
      .run('正在运行...', nowIso(), id);
  }

  /** Persist the result of a finished run. */
  applyRunResult(id: number, result: ItemRunResult): void {
    this.db
      .prepare(
        `UPDATE items SET
           last_run_at = ?,
           last_status = ?,
           last_message = ?,
           last_success_at = CASE WHEN ? = 1 THEN ? ELSE last_success_at END,
           consecutive_failures = CASE WHEN ? = 1 THEN 0 ELSE consecutive_failures + 1 END,
           last_alert_at = COALESCE(?, last_alert_at),
           updated_at = ?
         WHERE id = ?`,
      )
      .run(
        result.lastRunAt,
        result.status,
        result.message,
        result.success ? 1 : 0,
        result.lastRunAt,
        result.success ? 1 : 0,
        result.alertAt ?? null,
        nowIso(),
        id,
      );
  }

  /** Boot recovery: runs interrupted by a restart are marked failed. */
  resetInterruptedRuns(): number {
    const result = this.db
      .prepare(
        `UPDATE items SET last_status = 'failed', last_message = ?, updated_at = ? WHERE last_status = 'running'`,
      )
      .run('服务重启，上次运行被中断', nowIso());
    return Number(result.changes);
  }
}

/* ------------------------------------------------------------------ */
/* Runs                                                                */
/* ------------------------------------------------------------------ */

export class RunStore {
  constructor(private readonly db: DatabaseSync) {}

  get(id: number): RunRecord | null {
    const row = this.db
      .prepare(`SELECT ${RUN_COLS} FROM runs r LEFT JOIN items i ON i.id = r.item_id WHERE r.id = ?`)
      .get(id) as Row | undefined;
    return row ? mapRun(row) : null;
  }

  latestForItem(itemId: number): RunRecord | null {
    const row = this.db
      .prepare(
        `SELECT ${RUN_COLS} FROM runs r LEFT JOIN items i ON i.id = r.item_id
         WHERE r.item_id = ? ORDER BY r.id DESC LIMIT 1`,
      )
      .get(itemId) as Row | undefined;
    return row ? mapRun(row) : null;
  }

  create(payload: RunCreatePayload): RunRecord {
    const ts = nowIso();
    const result = this.db
      .prepare(
        `INSERT INTO runs (item_id, trigger, status, started_at, summary, created_at)
         VALUES (?, ?, 'running', ?, '', ?)`,
      )
      .run(payload.itemId, payload.trigger, payload.startedAt, ts);
    return this.get(Number(result.lastInsertRowid))!;
  }

  finish(id: number, payload: RunFinishPayload): void {
    this.db
      .prepare(
        `UPDATE runs SET status = ?, finished_at = ?, duration_ms = ?, summary = ?, error = ?,
           detail_json = ?, log = ?, alert_sent = ?
         WHERE id = ?`,
      )
      .run(
        payload.status,
        payload.finishedAt,
        payload.durationMs,
        payload.summary,
        payload.error,
        payload.detailJson,
        payload.log,
        payload.alertSent ? 1 : 0,
        id,
      );
  }

  markAlertSent(id: number): void {
    this.db.prepare('UPDATE runs SET alert_sent = 1 WHERE id = ?').run(id);
  }

  /**
   * Record the moment a queued run actually starts executing. The row is
   * created when the run is enqueued, so `started_at` is refreshed here to
   * keep `started_at + duration` consistent with `finished_at`.
   */
  markStarted(id: number, startedAt: string): void {
    this.db
      .prepare(`UPDATE runs SET started_at = ? WHERE id = ? AND status = 'running'`)
      .run(startedAt, id);
  }

  /**
   * Boot recovery: runs left in `running` state by a previous process are
   * marked failed, otherwise the UI would show them as running forever.
   */
  resetInterruptedRuns(now: string = nowIso()): number {
    const result = this.db
      .prepare(
        `UPDATE runs SET status = 'failed', finished_at = ?, summary = ?, error = ?
         WHERE status = 'running'`,
      )
      .run(now, '服务重启，运行被中断', '服务重启，运行被中断');
    return Number(result.changes);
  }

  list(query: RunListQuery): { total: number; runs: RunRecord[] } {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (query.itemId !== undefined) {
      where.push('r.item_id = ?');
      params.push(query.itemId);
    }
    if (query.status !== undefined) {
      where.push('r.status = ?');
      params.push(query.status);
    }
    if (query.since) {
      where.push('r.started_at >= ?');
      params.push(query.since);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM runs r ${whereSql}`)
      .get(...params) as Row | undefined;
    const rows = this.db
      .prepare(
        `SELECT ${RUN_COLS} FROM runs r LEFT JOIN items i ON i.id = r.item_id
         ${whereSql} ORDER BY r.started_at DESC, r.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, query.limit, query.offset) as Row[];
    return { total: num(totalRow?.c), runs: rows.map(mapRun) };
  }

  /** 按服务器本地日期聚合运行次数与失败次数，用于仪表盘趋势条。 */
  dailyActivity(fromIso: string, toIso: string): Array<{ day: string; total: number; failed: number }> {
    const rows = this.db
      .prepare(
        `SELECT date(started_at, 'localtime') AS day,
                COUNT(*) AS total,
                SUM(CASE WHEN status IN ('failed', 'conflict') THEN 1 ELSE 0 END) AS failed
         FROM runs WHERE started_at >= ? AND started_at < ?
         GROUP BY day ORDER BY day ASC`,
      )
      .all(fromIso, toIso) as Row[];
    return rows.map((row) => ({
      day: str(row.day),
      total: num(row.total),
      failed: num(row.failed),
    }));
  }

  /**
   * 失败原因排行：按摘要里「：」之前的短句归并（例如「合并冲突：main（1 个文件）」
   * 归到「合并冲突」），只统计失败与冲突。
   */
  failureReasons(
    fromIso: string,
    limit: number,
  ): {
    reasons: Array<{ reason: string; count: number }>;
    totalFailed: number;
    reasonCount: number;
  } {
    const normalized = `CASE
      WHEN instr(summary, '：') > 0 THEN substr(summary, 1, instr(summary, '：') - 1)
      ELSE substr(summary, 1, 40)
    END`;
    const rows = this.db
      .prepare(
        `SELECT ${normalized} AS reason, COUNT(*) AS count
         FROM runs
         WHERE started_at >= ? AND status IN ('failed', 'conflict')
         GROUP BY reason
         ORDER BY count DESC, reason ASC
         LIMIT ?`,
      )
      .all(fromIso, limit) as Row[];
    const summary = this.db
      .prepare(
        `SELECT COUNT(*) AS total, COUNT(DISTINCT ${normalized}) AS kinds
         FROM runs
         WHERE started_at >= ? AND status IN ('failed', 'conflict')`,
      )
      .get(fromIso) as Row | undefined;
    return {
      reasons: rows.map((row) => ({
        reason: str(row.reason) || '未知原因',
        count: num(row.count),
      })),
      totalFailed: num(summary?.total),
      reasonCount: num(summary?.kinds),
    };
  }

  /** 统计某个时刻之后的运行总数与失败数（失败含冲突），用于仪表盘 24 小时卡。 */
  countSince(fromIso: string): { total: number; failed: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status IN ('failed', 'conflict') THEN 1 ELSE 0 END) AS failed
         FROM runs WHERE started_at >= ?`,
      )
      .get(fromIso) as Row | undefined;
    return { total: num(row?.total), failed: num(row?.failed) };
  }

  deleteOlderThan(cutoffIso: string): number {
    const result = this.db.prepare('DELETE FROM runs WHERE started_at < ?').run(cutoffIso);
    return Number(result.changes);
  }

  deleteByItem(itemId: number): void {
    this.db.prepare('DELETE FROM runs WHERE item_id = ?').run(itemId);
  }
}

/* ------------------------------------------------------------------ */
/* Credentials                                                         */
/* ------------------------------------------------------------------ */

export class CredentialStore {
  constructor(private readonly db: DatabaseSync) {}

  list(): CredentialRecord[] {
    const rows = this.db
      .prepare(`SELECT ${CREDENTIAL_COLS} FROM credentials ORDER BY name ASC, id ASC`)
      .all() as Row[];
    return rows.map(mapCredential);
  }

  get(id: number): CredentialRecord | null {
    const row = this.db.prepare(`SELECT ${CREDENTIAL_COLS} FROM credentials WHERE id = ?`).get(id) as
      | Row
      | undefined;
    return row ? mapCredential(row) : null;
  }

  create(payload: CredentialCreatePayload): CredentialRecord {
    const ts = nowIso();
    const result = this.db
      .prepare(
        `INSERT INTO credentials (name, type, username, secret_enc, public_key, fingerprint, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        payload.name,
        payload.type,
        payload.username,
        payload.secretEnc,
        payload.publicKey ?? null,
        payload.fingerprint ?? null,
        ts,
        ts,
      );
    return this.get(Number(result.lastInsertRowid))!;
  }

  update(id: number, payload: CredentialUpdatePayload): CredentialRecord | null {
    const current = this.get(id);
    if (!current) return null;
    this.db
      .prepare(
        `UPDATE credentials SET name = ?, type = ?, username = ?, secret_enc = ?, public_key = ?,
           fingerprint = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        payload.name ?? current.name,
        payload.type ?? current.type,
        payload.username !== undefined ? payload.username : current.username,
        payload.secretEnc ?? current.secretEnc,
        payload.publicKey !== undefined ? payload.publicKey : current.publicKey,
        payload.fingerprint !== undefined ? payload.fingerprint : current.fingerprint,
        nowIso(),
        id,
      );
    return this.get(id);
  }

  countItemsUsing(id: number): number {
    const row = this.db
      .prepare(
        'SELECT COUNT(*) AS c FROM items WHERE source_credential_id = ? OR target_credential_id = ?',
      )
      .get(id, id) as Row | undefined;
    return num(row?.c);
  }

  delete(id: number): boolean {
    const result = this.db.prepare('DELETE FROM credentials WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }
}

/* ------------------------------------------------------------------ */
/* Sessions                                                            */
/* ------------------------------------------------------------------ */

export class SessionStore {
  constructor(private readonly db: DatabaseSync) {}

  create(tokenHash: string, expiresAt: string): void {
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO sessions (token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(token_hash) DO UPDATE SET expires_at = excluded.expires_at`,
      )
      .run(tokenHash, ts, expiresAt, ts);
  }

  findValid(tokenHash: string, atIso: string): SessionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE token_hash = ? AND expires_at > ?')
      .get(tokenHash, atIso) as Row | undefined;
    return row ? mapSession(row) : null;
  }

  touch(tokenHash: string, atIso: string): void {
    this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(atIso, tokenHash);
  }

  delete(tokenHash: string): void {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  }

  deleteExpired(atIso: string): number {
    const result = this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(atIso);
    return Number(result.changes);
  }

  /** Invalidate every session (e.g. after a password change). */
  deleteAll(): number {
    const result = this.db.prepare('DELETE FROM sessions').run();
    return Number(result.changes);
  }
}

/* ------------------------------------------------------------------ */
/* Settings (key/value JSON)                                           */
/* ------------------------------------------------------------------ */

const KEY_SMTP = 'smtp';
const KEY_GENERAL = 'general';
const KEY_ADMIN_PASSWORD = 'admin_password_hash';

export class SettingsStore {
  constructor(private readonly db: DatabaseSync) {}

  private readJson<T>(key: string): T | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as Row | undefined;
    if (!row) return null;
    try {
      return JSON.parse(str(row.value)) as T;
    } catch {
      return null;
    }
  }

  private writeJson(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), nowIso());
  }

  getSmtp(): SmtpConfig {
    const stored = this.readJson<Partial<SmtpConfig>>(KEY_SMTP) ?? {};
    return {
      host: stored.host ?? DEFAULT_SMTP.host,
      port: stored.port ?? DEFAULT_SMTP.port,
      secure: stored.secure ?? DEFAULT_SMTP.secure,
      user: stored.user ?? DEFAULT_SMTP.user,
      from: stored.from ?? DEFAULT_SMTP.from,
      passwordEnc: stored.passwordEnc ?? null,
    };
  }

  updateSmtp(patch: Partial<SmtpConfig>): SmtpConfig {
    const next: SmtpConfig = { ...this.getSmtp(), ...patch };
    this.writeJson(KEY_SMTP, next);
    return next;
  }

  getGeneral(): GeneralSettings {
    const stored = this.readJson<Partial<GeneralSettings>>(KEY_GENERAL) ?? {};
    return {
      defaultAlertEmails: stored.defaultAlertEmails ?? DEFAULT_SETTINGS.defaultAlertEmails,
      alertCooldownMinutes: stored.alertCooldownMinutes ?? DEFAULT_SETTINGS.alertCooldownMinutes,
      recoveryEmailEnabled: stored.recoveryEmailEnabled ?? DEFAULT_SETTINGS.recoveryEmailEnabled,
      maxConcurrentRuns: stored.maxConcurrentRuns ?? DEFAULT_SETTINGS.maxConcurrentRuns,
      runRetentionDays: stored.runRetentionDays ?? DEFAULT_SETTINGS.runRetentionDays,
      gitTimeoutSeconds: stored.gitTimeoutSeconds ?? DEFAULT_SETTINGS.gitTimeoutSeconds,
    };
  }

  updateGeneral(patch: Partial<GeneralSettings>): GeneralSettings {
    const next: GeneralSettings = { ...this.getGeneral(), ...patch };
    this.writeJson(KEY_GENERAL, next);
    return next;
  }

  getAdminPasswordHash(): string | null {
    const stored = this.readJson<{ hash?: string }>(KEY_ADMIN_PASSWORD);
    return stored?.hash ?? null;
  }

  setAdminPasswordHash(hash: string): void {
    this.writeJson(KEY_ADMIN_PASSWORD, { hash });
  }
}

/* ------------------------------------------------------------------ */
/* Container                                                           */
/* ------------------------------------------------------------------ */

export interface Stores extends GiteaStores {
  items: ItemStore;
  runs: RunStore;
  credentials: CredentialStore;
  sessions: SessionStore;
  settings: SettingsStore;
}

export function createStores(db: DatabaseSync): Stores {
  return {
    items: new ItemStore(db),
    runs: new RunStore(db),
    credentials: new CredentialStore(db),
    sessions: new SessionStore(db),
    settings: new SettingsStore(db),
    ...createGiteaStores(db),
  };
}
