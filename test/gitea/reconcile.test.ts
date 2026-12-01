import { describe, expect, it } from 'vitest';
import type { GiteaInstanceRecord, GiteaRepoRecord } from '../../src/server/db/types.js';
import type { GiteaApiRepo } from '../../src/server/gitea/api.js';
import {
  apiRepoFields,
  classifyRepo,
  deletionCandidates,
  deletionGuardThreshold,
  findMissingRepos,
  shouldHoldDeletion,
  skipReason,
} from '../../src/server/gitea/reconcile.js';

function instance(overrides: Partial<GiteaInstanceRecord> = {}): GiteaInstanceRecord {
  return {
    id: 1,
    name: 'gitea',
    baseUrl: 'https://gitea.test',
    tokenCredentialId: 1,
    enabled: true,
    dailyAt: '03:00',
    retentionDays: 7,
    concurrency: 2,
    includeArchived: true,
    includeForks: true,
    includeWikis: false,
    fetchLfs: false,
    excludePattern: null,
    timeoutSeconds: 3600,
    guardPercent: 20,
    guardMin: 5,
    confirmScans: 2,
    alertEmails: null,
    isAdmin: true,
    deletionHold: false,
    lastRunAt: null,
    lastStatus: 'never',
    lastMessage: null,
    lastSuccessAt: null,
    lastAlertAt: null,
    consecutiveFailures: 0,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

function repo(overrides: Partial<GiteaRepoRecord> = {}): GiteaRepoRecord {
  return {
    id: 1,
    instanceId: 1,
    remoteId: 10,
    owner: 'acme',
    name: 'app',
    fullName: 'acme/app',
    cloneUrl: 'https://gitea.test/acme/app.git',
    defaultBranch: 'main',
    isPrivate: true,
    isArchived: false,
    isFork: false,
    isEmpty: false,
    hasWiki: false,
    sizeKb: 10,
    state: 'active',
    refsJson: '{}',
    refsHash: null,
    headSha: null,
    headBranch: null,
    branchCount: 0,
    tagCount: 0,
    lastCommitAt: null,
    lastCommitSubject: null,
    lastCommitAuthor: null,
    lastCheckedAt: null,
    lastSyncedAt: null,
    lastChangeAt: null,
    lastStatus: 'never',
    lastError: null,
    missingCount: 0,
    firstMissingAt: null,
    deletedAt: null,
    purgeAfter: null,
    trashPath: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

function api(overrides: Partial<GiteaApiRepo> = {}): GiteaApiRepo {
  return {
    id: 10,
    name: 'app',
    full_name: 'acme/app',
    owner: { login: 'acme' },
    default_branch: 'main',
    private: true,
    archived: false,
    fork: false,
    empty: false,
    has_wiki: false,
    size: 10,
    ...overrides,
  };
}

describe('Gitea reconciliation', () => {
  it('skips excluded, archived and fork repositories according to config', () => {
    const config = { excludePattern: '^scratch/', includeArchived: false, includeForks: false };
    expect(skipReason(config, { fullName: 'scratch/x', isArchived: false, isFork: false })).toContain('排除');
    expect(skipReason(config, { fullName: 'acme/a', isArchived: true, isFork: false })).toContain('归档');
    expect(skipReason(config, { fullName: 'acme/a', isArchived: false, isFork: true })).toContain('Fork');
    expect(skipReason(config, { fullName: 'acme/a', isArchived: false, isFork: false })).toBeNull();
  });

  it('classifies new, renamed, revived and unchanged repositories', () => {
    expect(classifyRepo(api(), null, instance()).kind).toBe('new');
    expect(
      classifyRepo(api({ full_name: 'newowner/app', owner: { login: 'newowner' } }), repo(), instance()),
    ).toMatchObject({ kind: 'existing', renamed: true, oldFullName: 'acme/app' });
    expect(classifyRepo(api(), repo({ state: 'trashed' }), instance()).kind).toBe('revive');
    expect(classifyRepo(api(), repo(), instance()).metadataChanged).toBe(false);
  });

  it('normalises API fields and derives owner/name', () => {
    const fields = apiRepoFields(
      api({ full_name: 'org/team/app', owner: undefined, size: 42, has_wiki: true }),
    );
    expect(fields.owner).toBe('org');
    expect(fields.name).toBe('app');
    expect(fields.sizeKb).toBe(42);
    expect(fields.hasWiki).toBe(true);
  });

  it('finds only active, in-scope repositories that disappeared', () => {
    const current = [
      repo({ id: 1, remoteId: 10 }),
      repo({ id: 2, remoteId: 11, fullName: 'acme/old' }),
      repo({ id: 3, remoteId: 12, fullName: 'scratch/x' }),
      repo({ id: 4, remoteId: 13, state: 'trashed' }),
    ];
    const missing = findMissingRepos(
      current,
      [api({ id: 10 })],
      instance({ excludePattern: '^scratch/' }),
    );
    expect(missing.map((row) => row.id)).toEqual([2]);
  });

  it('computes guard thresholds and deletion candidates', () => {
    expect(deletionGuardThreshold(10, 20, 5)).toBe(5);
    expect(deletionGuardThreshold(100, 20, 5)).toBe(20);
    expect(deletionGuardThreshold(2, 20, 5)).toBe(5);
    expect(shouldHoldDeletion(1, 2, 20, 5)).toBe(false);
    expect(shouldHoldDeletion(2, 2, 20, 5)).toBe(true);
    expect(shouldHoldDeletion(1, 1, 20, 5)).toBe(true);
    expect(shouldHoldDeletion(5, 10, 20, 5)).toBe(true);
    expect(shouldHoldDeletion(0, 100, 20, 5)).toBe(false);

    const rows = [
      repo({ id: 1, missingCount: 1 }),
      repo({ id: 2, missingCount: 2 }),
      repo({ id: 3, missingCount: 2, state: 'trashed' }),
    ];
    expect(deletionCandidates(rows, 2).map((row) => row.id)).toEqual([2]);
  });
});
