import type { CredentialDto, ItemDto, RunDetail, RunDto } from '../../shared/types.js';
import type { CredentialRecord, ItemRecord, RunRecord } from '../db/types.js';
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
