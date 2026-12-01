/** Pure reconciliation helpers (no I/O) so the deletion rules are easy to test. */
import type { GiteaApiRepo } from './api.js';
import type { GiteaInstanceRecord, GiteaRepoRecord } from '../db/types.js';

export interface ScopeConfig {
  excludePattern: string | null;
  includeArchived: boolean;
  includeForks: boolean;
}

export function compileExcludePattern(pattern: string | null): RegExp | null {
  if (!pattern) return null;
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
}

export interface RepoScopeFields {
  fullName: string;
  isArchived: boolean;
  isFork: boolean;
}

/** Returns null when the repo should be mirrored, or a short reason to skip it. */
export function skipReason(config: ScopeConfig, repo: RepoScopeFields): string | null {
  const regex = compileExcludePattern(config.excludePattern);
  if (regex && regex.test(repo.fullName)) return '匹配排除规则';
  if (repo.isArchived && !config.includeArchived) return '已归档（配置为跳过）';
  if (repo.isFork && !config.includeForks) return 'Fork（配置为跳过）';
  return null;
}

export function skipReasonForInstance(instance: GiteaInstanceRecord, repo: RepoScopeFields): string | null {
  return skipReason(
    {
      excludePattern: instance.excludePattern,
      includeArchived: instance.includeArchived,
      includeForks: instance.includeForks,
    },
    repo,
  );
}

export interface RepoClassification {
  kind: 'new' | 'revive' | 'existing';
  renamed: boolean;
  oldFullName: string | null;
  metadataChanged: boolean;
  skipReason: string | null;
}

export function classifyRepo(
  api: GiteaApiRepo,
  existing: GiteaRepoRecord | null,
  instance: GiteaInstanceRecord,
): RepoClassification {
  const fields: RepoScopeFields = {
    fullName: api.full_name,
    isArchived: api.archived === true,
    isFork: api.fork === true,
  };
  const reason = skipReasonForInstance(instance, fields);
  if (!existing) {
    return {
      kind: 'new',
      renamed: false,
      oldFullName: null,
      metadataChanged: true,
      skipReason: reason,
    };
  }
  const kind = existing.state === 'active' ? 'existing' : 'revive';
  const renamed = existing.fullName !== api.full_name;
  const metadataChanged =
    renamed ||
    existing.owner !== (api.owner?.login ?? existing.owner) ||
    existing.name !== api.name ||
    existing.defaultBranch !== (api.default_branch ?? null) ||
    existing.isPrivate !== (api.private === true) ||
    existing.isArchived !== (api.archived === true) ||
    existing.isFork !== (api.fork === true) ||
    existing.isEmpty !== (api.empty === true) ||
    existing.hasWiki !== (api.has_wiki === true) ||
    existing.sizeKb !== (api.size ?? 0);
  return {
    kind,
    renamed,
    oldFullName: renamed ? existing.fullName : null,
    metadataChanged,
    skipReason: reason,
  };
}

export function apiRepoFields(api: GiteaApiRepo): {
  owner: string;
  name: string;
  fullName: string;
  cloneUrl: string | null;
  defaultBranch: string | null;
  isPrivate: boolean;
  isArchived: boolean;
  isFork: boolean;
  isEmpty: boolean;
  hasWiki: boolean;
  sizeKb: number;
} {
  const owner = api.owner?.login ?? (api.full_name.includes('/') ? api.full_name.split('/')[0]! : '');
  return {
    owner,
    name: api.name,
    fullName: api.full_name,
    cloneUrl: api.clone_url ?? null,
    defaultBranch: api.default_branch ?? null,
    isPrivate: api.private === true,
    isArchived: api.archived === true,
    isFork: api.fork === true,
    isEmpty: api.empty === true,
    hasWiki: api.has_wiki === true,
    sizeKb: api.size ?? 0,
  };
}

/** Active rows absent from a complete repository listing. */
export function findMissingRepos(
  existing: GiteaRepoRecord[],
  apiRepos: GiteaApiRepo[],
  instance: GiteaInstanceRecord,
): GiteaRepoRecord[] {
  const seen = new Set(apiRepos.map((repo) => repo.id));
  return existing.filter((repo) => {
    if (repo.state !== 'active') return false;
    if (seen.has(repo.remoteId)) return false;
    // Repositories intentionally out of scope must not be treated as deleted.
    if (
      skipReasonForInstance(instance, {
        fullName: repo.fullName,
        isArchived: repo.isArchived,
        isFork: repo.isFork,
      })
    ) {
      return false;
    }
    return true;
  });
}

export function deletionGuardThreshold(activeCount: number, guardPercent: number, guardMin: number): number {
  const percent = Math.min(100, Math.max(0, guardPercent));
  const min = Math.max(0, guardMin);
  return Math.max(1, min, Math.ceil((Math.max(0, activeCount) * percent) / 100));
}

/**
 * True when the number of confirmed-missing repositories in one run is large
 * enough to require a human. This is the main protection against a token scope
 * change or an API regression moving the whole instance into trash.
 */
export function shouldHoldDeletion(
  missingThisRun: number,
  activeCount: number,
  guardPercent: number,
  guardMin: number,
): boolean {
  if (missingThisRun <= 0) return false;
  // A full-instance disappearance must always require a human, even when the
  // instance is smaller than guard_min (the absolute threshold would otherwise
  // never be reached for 1–4 repositories).
  if (activeCount > 0 && missingThisRun >= activeCount) return true;
  return missingThisRun >= deletionGuardThreshold(activeCount, guardPercent, guardMin);
}

export function deletionCandidates(repos: GiteaRepoRecord[], confirmScans: number): GiteaRepoRecord[] {
  const needed = Math.max(1, confirmScans);
  return repos.filter((repo) => repo.state === 'active' && repo.missingCount >= needed);
}
