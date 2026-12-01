import type {
  CredentialDto,
  GiteaInstanceDto,
  GiteaRepoDetailDto,
  GiteaRepoDto,
  GiteaRunDetail,
  GiteaRunDto,
  GiteaRunStats,
  ItemDto,
  RunDetail,
  RunDto,
} from '../../shared/types.js';
import type {
  CredentialRecord,
  GiteaInstanceRecord,
  GiteaRepoCounts,
  GiteaRepoRecord,
  GiteaRunRecord,
  ItemRecord,
  RunRecord,
} from '../db/types.js';
import { nextDailyRunAtIso } from '../gitea/schedule.js';
import { addSeconds, isPast, nowIso, parseJsonSafe } from '../util.js';

export function mapCredentialDto(record: CredentialRecord): CredentialDto {
  return {
    id: record.id,
    name: record.name,
    type: record.type,
    username: record.username,
    hasSecret: record.secretEnc.length > 0,
    publicKey: record.publicKey,
    fingerprint: record.fingerprint,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/** Build an id → name lookup so item lists do not perform N+1 queries. */
export function credentialNameMap(records: CredentialRecord[]): Map<number, string> {
  return new Map(records.map((record) => [record.id, record.name]));
}

function computeNextRunAt(record: ItemRecord, now: string): string | null {
  if (!record.enabled) return null;
  if (!record.lastRunAt) return now;
  const next = addSeconds(record.lastRunAt, record.intervalSeconds);
  // Overdue items run "soon"; report the current time so the UI shows 待执行.
  return isPast(next) ? now : next;
}

export function mapItemDto(
  record: ItemRecord,
  credentialNames: Map<number, string>,
  now: string = nowIso(),
): ItemDto {
  return {
    id: record.id,
    name: record.name,
    sourceUrl: record.sourceUrl,
    targetUrl: record.targetUrl,
    branches: record.branches,
    syncTags: record.syncTags,
    intervalSeconds: record.intervalSeconds,
    enabled: record.enabled,
    sourceCredentialId: record.sourceCredentialId,
    targetCredentialId: record.targetCredentialId,
    sourceCredentialName:
      record.sourceCredentialId !== null ? credentialNames.get(record.sourceCredentialId) ?? null : null,
    targetCredentialName:
      record.targetCredentialId !== null ? credentialNames.get(record.targetCredentialId) ?? null : null,
    alertEmails: record.alertEmails,
    lastRunAt: record.lastRunAt,
    lastStatus: record.lastStatus,
    lastMessage: record.lastMessage,
    lastSuccessAt: record.lastSuccessAt,
    nextRunAt: computeNextRunAt(record, now),
    consecutiveFailures: record.consecutiveFailures,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function mapRunDto(record: RunRecord, includeLog = false): RunDto {
  const dto: RunDto = {
    id: record.id,
    itemId: record.itemId,
    itemName: record.itemName,
    trigger: record.trigger,
    status: record.status,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    durationMs: record.durationMs,
    summary: record.summary,
    error: record.error,
    detail: parseJsonSafe<RunDetail>(record.detailJson),
    alertSent: record.alertSent,
  };
  if (includeLog) dto.log = record.log;
  return dto;
}

/* ------------------------------------------------------------------ */
/* Gitea full backup                                                   */
/* ------------------------------------------------------------------ */

export function mapGiteaInstanceDto(
  record: GiteaInstanceRecord,
  counts: GiteaRepoCounts,
  credentialNames: Map<number, string>,
  now: string = nowIso(),
): GiteaInstanceDto {
  let nextRunAt: string | null = null;
  if (record.enabled) {
    const computed = nextDailyRunAtIso(
      record.dailyAt,
      record.lastRunAt ?? record.createdAt,
      new Date(now),
    );
    nextRunAt = computed && computed <= now ? now : computed;
  }
  return {
    id: record.id,
    name: record.name,
    baseUrl: record.baseUrl,
    tokenCredentialId: record.tokenCredentialId,
    tokenCredentialName: credentialNames.get(record.tokenCredentialId) ?? null,
    enabled: record.enabled,
    dailyAt: record.dailyAt,
    retentionDays: record.retentionDays,
    concurrency: record.concurrency,
    includeArchived: record.includeArchived,
    includeForks: record.includeForks,
    includeWikis: record.includeWikis,
    fetchLfs: record.fetchLfs,
    excludePattern: record.excludePattern,
    timeoutSeconds: record.timeoutSeconds,
    guardPercent: record.guardPercent,
    guardMin: record.guardMin,
    confirmScans: record.confirmScans,
    alertEmails: record.alertEmails,
    isAdmin: record.isAdmin,
    deletionHold: record.deletionHold,
    repoCount: counts.repoCount,
    activeCount: counts.activeCount,
    trashedCount: counts.trashedCount,
    pendingPurgeCount: counts.pendingPurgeCount,
    totalSizeKb: counts.totalSizeKb,
    lastRunAt: record.lastRunAt,
    lastStatus: record.lastStatus,
    lastMessage: record.lastMessage,
    lastSuccessAt: record.lastSuccessAt,
    nextRunAt,
    consecutiveFailures: record.consecutiveFailures,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function mapGiteaRepoDto(record: GiteaRepoRecord): GiteaRepoDto {
  return {
    id: record.id,
    instanceId: record.instanceId,
    remoteId: record.remoteId,
    owner: record.owner,
    name: record.name,
    fullName: record.fullName,
    cloneUrl: record.cloneUrl,
    defaultBranch: record.defaultBranch,
    isPrivate: record.isPrivate,
    isArchived: record.isArchived,
    isFork: record.isFork,
    isEmpty: record.isEmpty,
    hasWiki: record.hasWiki,
    sizeKb: record.sizeKb,
    state: record.state,
    refCount: record.branchCount + record.tagCount,
    branchCount: record.branchCount,
    tagCount: record.tagCount,
    headSha: record.headSha,
    headBranch: record.headBranch,
    lastCommitAt: record.lastCommitAt,
    lastCommitSubject: record.lastCommitSubject,
    lastCommitAuthor: record.lastCommitAuthor,
    lastCheckedAt: record.lastCheckedAt,
    lastSyncedAt: record.lastSyncedAt,
    lastChangeAt: record.lastChangeAt,
    lastStatus: record.lastStatus,
    lastError: record.lastError,
    missingCount: record.missingCount,
    deletedAt: record.deletedAt,
    purgeAfter: record.purgeAfter,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function mapGiteaRepoDetailDto(record: GiteaRepoRecord): GiteaRepoDetailDto {
  const refs: Record<string, string> = {};
  if (record.refsJson) {
    try {
      const parsed = JSON.parse(record.refsJson) as unknown;
      if (typeof parsed === 'object' && parsed !== null) {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === 'string') refs[key] = value;
        }
      }
    } catch {
      // ignore corrupt snapshots; the UI still shows the rest
    }
  }
  return { ...mapGiteaRepoDto(record), refs };
}

export function mapGiteaRunDto(record: GiteaRunRecord): GiteaRunDto {
  return {
    id: record.id,
    instanceId: record.instanceId,
    instanceName: record.instanceName,
    trigger: record.trigger,
    status: record.status,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    durationMs: record.durationMs,
    summary: record.summary,
    error: record.error,
    stats: parseJsonSafe<GiteaRunStats>(record.statsJson),
    detail: parseJsonSafe<GiteaRunDetail>(record.detailJson),
    alertSent: record.alertSent,
    logPath: record.logPath,
    logBytes: record.logBytes,
  };
}
