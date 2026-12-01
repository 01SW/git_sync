import type { DatabaseSync } from 'node:sqlite';
import { nowIso } from '../util.js';
import type {
  GiteaEventRecord,
  GiteaInstanceInputPayload,
  GiteaInstanceRecord,
  GiteaInstanceRunResult,
  GiteaRepoCounts,
  GiteaRepoCreatePayload,
  GiteaRepoListQuery,
  GiteaRepoMetadataPatch,
  GiteaRepoRecord,
  GiteaRepoSyncPatch,
  GiteaRunCreatePayload,
  GiteaRunFinishPayload,
  GiteaRunRecord,
} from './types.js';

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

function boolOrNull(value: unknown): boolean | null {
  return value === null || value === undefined ? null : num(value) !== 0;
}

/* ------------------------------------------------------------------ */
/* Instances                                                           */
/* ------------------------------------------------------------------ */

const INSTANCE_COLS = `id, name, base_url, token_credential_id, enabled, daily_at, retention_days,
  concurrency, include_archived, include_forks, include_wikis, fetch_lfs, exclude_pattern,
  timeout_seconds, guard_percent, guard_min, confirm_scans, alert_emails, is_admin, deletion_hold,
  last_run_at, last_status, last_message, last_success_at, last_alert_at, consecutive_failures,
  created_at, updated_at`;

function mapInstance(row: Row): GiteaInstanceRecord {
  return {
    id: num(row.id),
    name: str(row.name),
    baseUrl: str(row.base_url),
    tokenCredentialId: num(row.token_credential_id),
    enabled: bool(row.enabled),
    dailyAt: str(row.daily_at),
    retentionDays: num(row.retention_days),
    concurrency: num(row.concurrency),
    includeArchived: bool(row.include_archived),
    includeForks: bool(row.include_forks),
    includeWikis: bool(row.include_wikis),
    fetchLfs: bool(row.fetch_lfs),
    excludePattern: strOrNull(row.exclude_pattern),
    timeoutSeconds: num(row.timeout_seconds),
    guardPercent: num(row.guard_percent),
    guardMin: num(row.guard_min),
    confirmScans: num(row.confirm_scans),
    alertEmails: strOrNull(row.alert_emails),
    isAdmin: boolOrNull(row.is_admin),
    deletionHold: bool(row.deletion_hold),
    lastRunAt: strOrNull(row.last_run_at),
    lastStatus: str(row.last_status) as GiteaInstanceRecord['lastStatus'],
    lastMessage: strOrNull(row.last_message),
    lastSuccessAt: strOrNull(row.last_success_at),
    lastAlertAt: strOrNull(row.last_alert_at),
    consecutiveFailures: num(row.consecutive_failures),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

export class GiteaInstanceStore {
  constructor(private readonly db: DatabaseSync) {}

  list(): GiteaInstanceRecord[] {
    const rows = this.db
      .prepare(`SELECT ${INSTANCE_COLS} FROM gitea_instances ORDER BY id ASC`)
      .all() as Row[];
    return rows.map(mapInstance);
  }

  listEnabled(): GiteaInstanceRecord[] {
    const rows = this.db
      .prepare(`SELECT ${INSTANCE_COLS} FROM gitea_instances WHERE enabled = 1 ORDER BY id ASC`)
      .all() as Row[];
    return rows.map(mapInstance);
  }

  get(id: number): GiteaInstanceRecord | null {
    const row = this.db
      .prepare(`SELECT ${INSTANCE_COLS} FROM gitea_instances WHERE id = ?`)
      .get(id) as Row | undefined;
    return row ? mapInstance(row) : null;
  }

  create(input: GiteaInstanceInputPayload): GiteaInstanceRecord {
    const ts = nowIso();
    const result = this.db
      .prepare(
        `INSERT INTO gitea_instances (
           name, base_url, token_credential_id, enabled, daily_at, retention_days, concurrency,
           include_archived, include_forks, include_wikis, fetch_lfs, exclude_pattern,
           timeout_seconds, guard_percent, guard_min, confirm_scans, alert_emails,
           last_status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'never', ?, ?)`,
      )
      .run(
        input.name,
        input.baseUrl,
        input.tokenCredentialId,
        input.enabled ? 1 : 0,
        input.dailyAt,
        input.retentionDays,
        input.concurrency,
        input.includeArchived ? 1 : 0,
        input.includeForks ? 1 : 0,
        input.includeWikis ? 1 : 0,
        input.fetchLfs ? 1 : 0,
        input.excludePattern,
        input.timeoutSeconds,
        input.guardPercent,
        input.guardMin,
        input.confirmScans,
        input.alertEmails,
        ts,
        ts,
      );
    return this.get(Number(result.lastInsertRowid))!;
  }

  update(id: number, input: GiteaInstanceInputPayload): GiteaInstanceRecord | null {
    const result = this.db
      .prepare(
        `UPDATE gitea_instances SET
           name = ?, base_url = ?, token_credential_id = ?, enabled = ?, daily_at = ?,
           retention_days = ?, concurrency = ?, include_archived = ?, include_forks = ?,
           include_wikis = ?, fetch_lfs = ?, exclude_pattern = ?, timeout_seconds = ?,
           guard_percent = ?, guard_min = ?, confirm_scans = ?, alert_emails = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.name,
        input.baseUrl,
        input.tokenCredentialId,
        input.enabled ? 1 : 0,
        input.dailyAt,
        input.retentionDays,
        input.concurrency,
        input.includeArchived ? 1 : 0,
        input.includeForks ? 1 : 0,
        input.includeWikis ? 1 : 0,
        input.fetchLfs ? 1 : 0,
        input.excludePattern,
        input.timeoutSeconds,
        input.guardPercent,
        input.guardMin,
        input.confirmScans,
        input.alertEmails,
        nowIso(),
        id,
      );
    if (Number(result.changes) === 0) return null;
    return this.get(id);
  }

  toggleEnabled(id: number): GiteaInstanceRecord | null {
    const current = this.get(id);
    if (!current) return null;
    this.db
      .prepare('UPDATE gitea_instances SET enabled = ?, updated_at = ? WHERE id = ?')
      .run(current.enabled ? 0 : 1, nowIso(), id);
    return this.get(id);
  }

  delete(id: number): boolean {
    const result = this.db.prepare('DELETE FROM gitea_instances WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  markRunning(id: number): void {
    this.db
      .prepare(
        `UPDATE gitea_instances SET last_status = 'running', last_message = ?, updated_at = ? WHERE id = ?`,
      )
      .run('正在运行...', nowIso(), id);
  }

  applyRunResult(id: number, result: GiteaInstanceRunResult): void {
    this.db
      .prepare(
        `UPDATE gitea_instances SET
           last_run_at = ?,
           last_status = ?,
           last_message = ?,
           last_success_at = CASE WHEN ? = 1 THEN ? ELSE last_success_at END,
           consecutive_failures = CASE WHEN ? = 1 THEN 0 ELSE consecutive_failures + 1 END,
           last_alert_at = COALESCE(?, last_alert_at),
           is_admin = COALESCE(?, is_admin),
           deletion_hold = COALESCE(?, deletion_hold),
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
        result.isAdmin === undefined ? null : result.isAdmin === null ? null : result.isAdmin ? 1 : 0,
        result.deletionHold === undefined ? null : result.deletionHold ? 1 : 0,
        nowIso(),
        id,
      );
  }

  setDeletionHold(id: number, hold: boolean): void {
    this.db
      .prepare('UPDATE gitea_instances SET deletion_hold = ?, updated_at = ? WHERE id = ?')
      .run(hold ? 1 : 0, nowIso(), id);
  }

  setAdmin(id: number, isAdmin: boolean | null): void {
    this.db
      .prepare('UPDATE gitea_instances SET is_admin = ?, updated_at = ? WHERE id = ?')
      .run(isAdmin === null ? null : isAdmin ? 1 : 0, nowIso(), id);
  }

  countUsingCredential(credentialId: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM gitea_instances WHERE token_credential_id = ?')
      .get(credentialId) as Row | undefined;
    return num(row?.c);
  }

  resetInterruptedRuns(): number {
    const result = this.db
      .prepare(
        `UPDATE gitea_instances SET last_status = 'failed', last_message = ?, updated_at = ?
         WHERE last_status = 'running'`,
      )
      .run('服务重启，上次备份运行被中断', nowIso());
    return Number(result.changes);
  }
}

/* ------------------------------------------------------------------ */
/* Repositories                                                        */
/* ------------------------------------------------------------------ */

const REPO_COLS = `id, instance_id, remote_id, owner, name, full_name, clone_url, default_branch,
  is_private, is_archived, is_fork, is_empty, has_wiki, size_kb, state, refs_json, refs_hash,
  head_sha, head_branch, branch_count, tag_count, last_commit_at, last_commit_subject,
  last_commit_author, last_checked_at, last_synced_at, last_change_at, last_status, last_error,
  missing_count, first_missing_at, deleted_at, purge_after, trash_path, created_at, updated_at`;

function mapRepo(row: Row): GiteaRepoRecord {
  return {
    id: num(row.id),
    instanceId: num(row.instance_id),
    remoteId: num(row.remote_id),
    owner: str(row.owner),
    name: str(row.name),
    fullName: str(row.full_name),
    cloneUrl: strOrNull(row.clone_url),
    defaultBranch: strOrNull(row.default_branch),
    isPrivate: bool(row.is_private),
    isArchived: bool(row.is_archived),
    isFork: bool(row.is_fork),
    isEmpty: bool(row.is_empty),
    hasWiki: bool(row.has_wiki),
    sizeKb: num(row.size_kb),
    state: str(row.state) as GiteaRepoRecord['state'],
    refsJson: strOrNull(row.refs_json),
    refsHash: strOrNull(row.refs_hash),
    headSha: strOrNull(row.head_sha),
    headBranch: strOrNull(row.head_branch),
    branchCount: num(row.branch_count),
    tagCount: num(row.tag_count),
    lastCommitAt: strOrNull(row.last_commit_at),
    lastCommitSubject: strOrNull(row.last_commit_subject),
    lastCommitAuthor: strOrNull(row.last_commit_author),
    lastCheckedAt: strOrNull(row.last_checked_at),
    lastSyncedAt: strOrNull(row.last_synced_at),
    lastChangeAt: strOrNull(row.last_change_at),
    lastStatus: str(row.last_status) as GiteaRepoRecord['lastStatus'],
    lastError: strOrNull(row.last_error),
    missingCount: num(row.missing_count),
    firstMissingAt: strOrNull(row.first_missing_at),
    deletedAt: strOrNull(row.deleted_at),
    purgeAfter: strOrNull(row.purge_after),
    trashPath: strOrNull(row.trash_path),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export class GiteaRepoStore {
  constructor(private readonly db: DatabaseSync) {}

  listByInstance(
    instanceId: number,
    query: GiteaRepoListQuery,
  ): { total: number; repos: GiteaRepoRecord[] } {
    const where: string[] = ['instance_id = ?'];
    const params: Array<string | number> = [instanceId];
    if (query.state) {
      where.push('state = ?');
      params.push(query.state);
    }
    if (query.q && query.q.length > 0) {
      where.push(`full_name LIKE ? ESCAPE '\\'`);
      params.push(`%${escapeLike(query.q)}%`);
    }
    if (query.status) {
      where.push('last_status = ?');
      params.push(query.status);
    }
    if (query.kind === 'archived') {
      where.push('is_archived = 1');
    } else if (query.kind === 'fork') {
      where.push('is_fork = 1');
    } else if (query.kind === 'normal') {
      where.push('is_archived = 0 AND is_fork = 0');
    }
    const whereSql = `WHERE ${where.join(' AND ')}`;
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM gitea_repos ${whereSql}`)
      .get(...params) as Row | undefined;
    const rows = this.db
      .prepare(
        `SELECT ${REPO_COLS} FROM gitea_repos ${whereSql}
         ORDER BY CASE state WHEN 'active' THEN 0 WHEN 'trashed' THEN 1 ELSE 2 END,
                  full_name COLLATE NOCASE ASC, id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, query.limit, query.offset) as Row[];
    return { total: num(totalRow?.c), repos: rows.map(mapRepo) };
  }

  allByInstance(instanceId: number): GiteaRepoRecord[] {
    const rows = this.db
      .prepare(`SELECT ${REPO_COLS} FROM gitea_repos WHERE instance_id = ? ORDER BY id ASC`)
      .all(instanceId) as Row[];
    return rows.map(mapRepo);
  }

  get(id: number): GiteaRepoRecord | null {
    const row = this.db
      .prepare(`SELECT ${REPO_COLS} FROM gitea_repos WHERE id = ?`)
      .get(id) as Row | undefined;
    return row ? mapRepo(row) : null;
  }

  getByRemoteId(instanceId: number, remoteId: number): GiteaRepoRecord | null {
    const row = this.db
      .prepare(`SELECT ${REPO_COLS} FROM gitea_repos WHERE instance_id = ? AND remote_id = ?`)
      .get(instanceId, remoteId) as Row | undefined;
    return row ? mapRepo(row) : null;
  }

  create(payload: GiteaRepoCreatePayload): GiteaRepoRecord {
    const ts = nowIso();
    const result = this.db
      .prepare(
        `INSERT INTO gitea_repos (
           instance_id, remote_id, owner, name, full_name, clone_url, default_branch,
           is_private, is_archived, is_fork, is_empty, has_wiki, size_kb, state,
           last_status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'never', ?, ?)`,
      )
      .run(
        payload.instanceId,
        payload.remoteId,
        payload.owner,
        payload.name,
        payload.fullName,
        payload.cloneUrl,
        payload.defaultBranch,
        payload.isPrivate ? 1 : 0,
        payload.isArchived ? 1 : 0,
        payload.isFork ? 1 : 0,
        payload.isEmpty ? 1 : 0,
        payload.hasWiki ? 1 : 0,
        payload.sizeKb,
        payload.state ?? 'active',
        ts,
        ts,
      );
    return this.get(Number(result.lastInsertRowid))!;
  }

  updateMetadata(id: number, patch: GiteaRepoMetadataPatch): GiteaRepoRecord | null {
    this.db
      .prepare(
        `UPDATE gitea_repos SET
           owner = ?, name = ?, full_name = ?, clone_url = ?, default_branch = ?,
           is_private = ?, is_archived = ?, is_fork = ?, is_empty = ?, has_wiki = ?,
           size_kb = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.owner,
        patch.name,
        patch.fullName,
        patch.cloneUrl,
        patch.defaultBranch,
        patch.isPrivate ? 1 : 0,
        patch.isArchived ? 1 : 0,
        patch.isFork ? 1 : 0,
        patch.isEmpty ? 1 : 0,
        patch.hasWiki ? 1 : 0,
        patch.sizeKb,
        nowIso(),
        id,
      );
    return this.get(id);
  }

  updateSync(id: number, patch: GiteaRepoSyncPatch): GiteaRepoRecord | null {
    this.db
      .prepare(
        `UPDATE gitea_repos SET
           refs_json = ?, refs_hash = ?, head_sha = ?, head_branch = ?,
           branch_count = ?, tag_count = ?, last_commit_at = ?, last_commit_subject = ?,
           last_commit_author = ?, last_checked_at = ?, last_synced_at = ?, last_change_at = ?,
           last_status = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.refsJson,
        patch.refsHash,
        patch.headSha,
        patch.headBranch,
        patch.branchCount,
        patch.tagCount,
        patch.lastCommitAt,
        patch.lastCommitSubject,
        patch.lastCommitAuthor,
        patch.lastCheckedAt,
        patch.lastSyncedAt,
        patch.lastChangeAt,
        patch.lastStatus,
        patch.lastError,
        nowIso(),
        id,
      );
    return this.get(id);
  }

  setHead(id: number, headSha: string | null, headBranch: string | null): void {
    this.db
      .prepare('UPDATE gitea_repos SET head_sha = ?, head_branch = ?, updated_at = ? WHERE id = ?')
      .run(headSha, headBranch, nowIso(), id);
  }

  markChecked(id: number, checkedAt: string, status: GiteaRepoRecord['lastStatus']): void {
    this.db
      .prepare(
        `UPDATE gitea_repos SET last_checked_at = ?, last_status = ?, last_error = NULL,
           updated_at = ? WHERE id = ?`,
      )
      .run(checkedAt, status, nowIso(), id);
  }

  markError(id: number, message: string): void {
    this.db
      .prepare(
        `UPDATE gitea_repos SET last_status = 'error', last_error = ?, updated_at = ? WHERE id = ?`,
      )
      .run(message, nowIso(), id);
  }

  markSkipped(id: number, reason: string | null): void {
    this.db
      .prepare(
        `UPDATE gitea_repos SET last_status = 'skipped', last_error = ?, updated_at = ? WHERE id = ?`,
      )
      .run(reason, nowIso(), id);
  }

  markMissing(id: number, missingCount: number, firstMissingAt: string): void {
    this.db
      .prepare(
        `UPDATE gitea_repos SET missing_count = ?, first_missing_at = ?, last_status = 'missing',
           last_error = NULL, updated_at = ? WHERE id = ?`,
      )
      .run(missingCount, firstMissingAt, nowIso(), id);
  }

  clearMissing(id: number): void {
    this.db
      .prepare(
        `UPDATE gitea_repos SET missing_count = 0, first_missing_at = NULL,
           last_status = CASE WHEN last_status = 'missing' THEN 'active' ELSE last_status END,
           updated_at = ? WHERE id = ?`,
      )
      .run(nowIso(), id);
  }

  markTrashed(
    id: number,
    payload: { deletedAt: string; purgeAfter: string | null; trashPath: string | null },
  ): void {
    this.db
      .prepare(
        `UPDATE gitea_repos SET state = 'trashed', last_status = 'trashed', deleted_at = ?,
           purge_after = ?, trash_path = ?, missing_count = 0, first_missing_at = NULL,
           updated_at = ? WHERE id = ?`,
      )
      .run(payload.deletedAt, payload.purgeAfter, payload.trashPath, nowIso(), id);
  }

  restore(id: number): void {
    this.db
      .prepare(
        `UPDATE gitea_repos SET state = 'active', last_status = 'active', deleted_at = NULL,
           purge_after = NULL, trash_path = NULL, missing_count = 0, first_missing_at = NULL,
           updated_at = ? WHERE id = ?`,
      )
      .run(nowIso(), id);
  }

  markPurged(id: number): void {
    this.db
      .prepare(
        `UPDATE gitea_repos SET state = 'purged', last_status = 'purged', purge_after = NULL,
           trash_path = NULL, updated_at = ? WHERE id = ?`,
      )
      .run(nowIso(), id);
  }

  listDueForPurge(instanceId: number, atIso: string): GiteaRepoRecord[] {
    const rows = this.db
      .prepare(
        `SELECT ${REPO_COLS} FROM gitea_repos
         WHERE instance_id = ? AND state = 'trashed' AND purge_after IS NOT NULL AND purge_after <= ?
         ORDER BY purge_after ASC`,
      )
      .all(instanceId, atIso) as Row[];
    return rows.map(mapRepo);
  }

  listTrashed(instanceId: number): GiteaRepoRecord[] {
    const rows = this.db
      .prepare(
        `SELECT ${REPO_COLS} FROM gitea_repos WHERE instance_id = ? AND state = 'trashed'
         ORDER BY deleted_at ASC`,
      )
      .all(instanceId) as Row[];
    return rows.map(mapRepo);
  }

  counts(instanceId: number): GiteaRepoCounts {
    const row = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN state != 'purged' THEN 1 ELSE 0 END), 0) AS repo_count,
           COALESCE(SUM(CASE WHEN state = 'active' THEN 1 ELSE 0 END), 0) AS active_count,
           COALESCE(SUM(CASE WHEN state = 'trashed' THEN 1 ELSE 0 END), 0) AS trashed_count,
           COALESCE(SUM(CASE WHEN state = 'trashed' AND purge_after IS NOT NULL THEN 1 ELSE 0 END), 0) AS pending_purge_count,
           COALESCE(SUM(CASE WHEN state != 'purged' THEN size_kb ELSE 0 END), 0) AS total_size_kb
         FROM gitea_repos WHERE instance_id = ?`,
      )
      .get(instanceId) as Row | undefined;
    return {
      repoCount: num(row?.repo_count),
      activeCount: num(row?.active_count),
      trashedCount: num(row?.trashed_count),
      pendingPurgeCount: num(row?.pending_purge_count),
      totalSizeKb: num(row?.total_size_kb),
    };
  }

  /** Recompute purge_after after the retention policy changed. */
  recalcPurgeAfter(instanceId: number, retentionDays: number): number {
    const rows = this.db
      .prepare(
        `SELECT id, deleted_at FROM gitea_repos
         WHERE instance_id = ? AND state = 'trashed' AND deleted_at IS NOT NULL`,
      )
      .all(instanceId) as Row[];
    const update = this.db.prepare('UPDATE gitea_repos SET purge_after = ? WHERE id = ?');
    let changed = 0;
    for (const row of rows) {
      const deletedAt = str(row.deleted_at);
      const purgeAfter =
        retentionDays <= 0
          ? null
          : new Date(new Date(deletedAt).getTime() + retentionDays * 86_400_000).toISOString();
      update.run(purgeAfter, num(row.id));
      changed += 1;
    }
    return changed;
  }
}

/* ------------------------------------------------------------------ */
/* Runs                                                                */
/* ------------------------------------------------------------------ */

const RUN_COLS = `r.id, r.instance_id, i.name AS instance_name, r.trigger, r.status, r.started_at,
  r.finished_at, r.duration_ms, r.summary, r.error, r.stats_json, r.detail_json, r.log_path,
  r.log_bytes, r.alert_sent, r.created_at`;

function mapRun(row: Row): GiteaRunRecord {
  return {
    id: num(row.id),
    instanceId: num(row.instance_id),
    instanceName: strOrNull(row.instance_name),
    trigger: str(row.trigger) as GiteaRunRecord['trigger'],
    status: str(row.status) as GiteaRunRecord['status'],
    startedAt: str(row.started_at),
    finishedAt: strOrNull(row.finished_at),
    durationMs: numOrNull(row.duration_ms),
    summary: str(row.summary),
    error: strOrNull(row.error),
    statsJson: strOrNull(row.stats_json),
    detailJson: strOrNull(row.detail_json),
    logPath: strOrNull(row.log_path),
    logBytes: numOrNull(row.log_bytes),
    alertSent: bool(row.alert_sent),
    createdAt: str(row.created_at),
  };
}

export class GiteaRunStore {
  constructor(private readonly db: DatabaseSync) {}

  get(id: number): GiteaRunRecord | null {
    const row = this.db
      .prepare(
        `SELECT ${RUN_COLS} FROM gitea_runs r
         LEFT JOIN gitea_instances i ON i.id = r.instance_id WHERE r.id = ?`,
      )
      .get(id) as Row | undefined;
    return row ? mapRun(row) : null;
  }

  latestForInstance(instanceId: number): GiteaRunRecord | null {
    const row = this.db
      .prepare(
        `SELECT ${RUN_COLS} FROM gitea_runs r
         LEFT JOIN gitea_instances i ON i.id = r.instance_id
         WHERE r.instance_id = ? ORDER BY r.id DESC LIMIT 1`,
      )
      .get(instanceId) as Row | undefined;
    return row ? mapRun(row) : null;
  }

  create(payload: GiteaRunCreatePayload): GiteaRunRecord {
    const ts = nowIso();
    const result = this.db
      .prepare(
        `INSERT INTO gitea_runs (instance_id, trigger, status, started_at, summary, created_at)
         VALUES (?, ?, 'running', ?, '', ?)`,
      )
      .run(payload.instanceId, payload.trigger, payload.startedAt, ts);
    return this.get(Number(result.lastInsertRowid))!;
  }

  markStarted(id: number, startedAt: string): void {
    this.db
      .prepare(`UPDATE gitea_runs SET started_at = ? WHERE id = ? AND status = 'running'`)
      .run(startedAt, id);
  }

  finish(id: number, payload: GiteaRunFinishPayload): void {
    this.db
      .prepare(
        `UPDATE gitea_runs SET status = ?, finished_at = ?, duration_ms = ?, summary = ?,
           error = ?, stats_json = ?, detail_json = ?, log_path = ?, log_bytes = ?, alert_sent = ?
         WHERE id = ?`,
      )
      .run(
        payload.status,
        payload.finishedAt,
        payload.durationMs,
        payload.summary,
        payload.error,
        payload.statsJson,
        payload.detailJson,
        payload.logPath,
        payload.logBytes,
        payload.alertSent ? 1 : 0,
        id,
      );
  }

  markAlertSent(id: number): void {
    this.db.prepare('UPDATE gitea_runs SET alert_sent = 1 WHERE id = ?').run(id);
  }

  list(
    instanceId: number | undefined,
    limit: number,
    offset: number,
  ): { total: number; runs: GiteaRunRecord[] } {
    const where = instanceId === undefined ? '' : 'WHERE r.instance_id = ?';
    const params: number[] = instanceId === undefined ? [] : [instanceId];
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM gitea_runs r ${where}`)
      .get(...params) as Row | undefined;
    const rows = this.db
      .prepare(
        `SELECT ${RUN_COLS} FROM gitea_runs r
         LEFT JOIN gitea_instances i ON i.id = r.instance_id
         ${where} ORDER BY r.started_at DESC, r.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Row[];
    return { total: num(totalRow?.c), runs: rows.map(mapRun) };
  }

  deleteOlderThan(cutoffIso: string): { count: number; logPaths: string[] } {
    const rows = this.db
      .prepare(
        "SELECT log_path FROM gitea_runs WHERE started_at < ? AND status != 'running' AND log_path IS NOT NULL",
      )
      .all(cutoffIso) as Row[];
    const result = this.db
      .prepare("DELETE FROM gitea_runs WHERE started_at < ? AND status != 'running'")
      .run(cutoffIso);
    return {
      count: Number(result.changes),
      logPaths: rows.map((row) => str(row.log_path)).filter((value) => value.length > 0),
    };
  }

  resetInterruptedRuns(): number {
    const result = this.db
      .prepare(
        `UPDATE gitea_runs SET status = 'failed', finished_at = ?, summary = ?, error = ?
         WHERE status = 'running'`,
      )
      .run(nowIso(), '服务重启，备份运行被中断', '服务重启，备份运行被中断');
    return Number(result.changes);
  }
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

export class GiteaEventStore {
  constructor(private readonly db: DatabaseSync) {}

  add(payload: {
    instanceId: number;
    repoId?: number | null;
    runId?: number | null;
    kind: GiteaEventRecord['kind'];
    detail?: unknown;
  }): void {
    this.db
      .prepare(
        `INSERT INTO gitea_events (instance_id, repo_id, run_id, kind, detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        payload.instanceId,
        payload.repoId ?? null,
        payload.runId ?? null,
        payload.kind,
        payload.detail === undefined ? null : JSON.stringify(payload.detail),
        nowIso(),
      );
  }

  listByInstance(instanceId: number, limit = 50): GiteaEventRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, instance_id, repo_id, run_id, kind, detail_json, created_at
         FROM gitea_events WHERE instance_id = ? ORDER BY id DESC LIMIT ?`,
      )
      .all(instanceId, limit) as Row[];
    return rows.map((row) => ({
      id: num(row.id),
      instanceId: num(row.instance_id),
      repoId: numOrNull(row.repo_id),
      runId: numOrNull(row.run_id),
      kind: str(row.kind) as GiteaEventRecord['kind'],
      detailJson: strOrNull(row.detail_json),
      createdAt: str(row.created_at),
    }));
  }
}

/* ------------------------------------------------------------------ */
/* Container                                                           */
/* ------------------------------------------------------------------ */

export interface GiteaStores {
  giteaInstances: GiteaInstanceStore;
  giteaRepos: GiteaRepoStore;
  giteaRuns: GiteaRunStore;
  giteaEvents: GiteaEventStore;
}

export function createGiteaStores(db: DatabaseSync): GiteaStores {
  return {
    giteaInstances: new GiteaInstanceStore(db),
    giteaRepos: new GiteaRepoStore(db),
    giteaRuns: new GiteaRunStore(db),
    giteaEvents: new GiteaEventStore(db),
  };
}
