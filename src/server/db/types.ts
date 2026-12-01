import type {
  CredentialType,
  GiteaChangeKind,
  GiteaInstanceLastStatus,
  GiteaRepoLastStatus,
  GiteaRepoState,
  GiteaRunStatus,
  ItemLastStatus,
  RunStatus,
  RunTrigger,
} from '../../shared/types.js';

/** Database row shapes (camelCased) and store input payloads. */

export interface ItemRecord {
  id: number;
  name: string;
  sourceUrl: string;
  targetUrl: string | null;
  branches: string;
  syncTags: boolean;
  intervalSeconds: number;
  enabled: boolean;
  sourceCredentialId: number | null;
  targetCredentialId: number | null;
  alertEmails: string | null;
  lastRunAt: string | null;
  lastStatus: ItemLastStatus;
  lastMessage: string | null;
  lastSuccessAt: string | null;
  lastAlertAt: string | null;
  consecutiveFailures: number;
  createdAt: string;
  updatedAt: string;
}

export interface ItemInputPayload {
  name: string;
  sourceUrl: string;
  targetUrl: string | null;
  branches: string;
  syncTags: boolean;
  intervalSeconds: number;
  enabled: boolean;
  sourceCredentialId: number | null;
  targetCredentialId: number | null;
  alertEmails: string | null;
}

export interface ItemRunResult {
  lastRunAt: string;
  status: ItemLastStatus;
  message: string | null;
  success: boolean;
  alertAt?: string | null;
}

export interface CredentialRecord {
  id: number;
  name: string;
  type: CredentialType;
  username: string | null;
  /** AES-256-GCM encrypted secret JSON (never returned to clients). */
  secretEnc: string;
  /** OpenSSH public key (safe to expose); null when unknown/non-SSH. */
  publicKey: string | null;
  /** SHA256 fingerprint reported by ssh-keygen. */
  fingerprint: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CredentialCreatePayload {
  name: string;
  type: CredentialType;
  username: string | null;
  secretEnc: string;
  publicKey?: string | null;
  fingerprint?: string | null;
}

export interface CredentialUpdatePayload {
  name?: string;
  type?: CredentialType;
  username?: string | null;
  secretEnc?: string;
  /** undefined = keep stored value, null = clear. */
  publicKey?: string | null;
  fingerprint?: string | null;
}

export interface RunRecord {
  id: number;
  itemId: number;
  itemName: string | null;
  trigger: RunTrigger;
  status: RunStatus;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  summary: string;
  error: string | null;
  detailJson: string | null;
  log: string;
  alertSent: boolean;
  createdAt: string;
}

export interface RunCreatePayload {
  itemId: number;
  trigger: RunTrigger;
  startedAt: string;
}

export interface RunFinishPayload {
  status: RunStatus;
  finishedAt: string;
  durationMs: number;
  summary: string;
  error: string | null;
  detailJson: string | null;
  log: string;
  alertSent?: boolean;
}

export interface RunListQuery {
  itemId?: number;
  status?: RunStatus;
  since?: string;
  limit: number;
  offset: number;
}

export interface SessionRecord {
  tokenHash: string;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string;
}

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  from: string;
  /** Encrypted SMTP password; null when not configured. */
  passwordEnc: string | null;
}

export interface GeneralSettings {
  defaultAlertEmails: string;
  alertCooldownMinutes: number;
  recoveryEmailEnabled: boolean;
  maxConcurrentRuns: number;
  runRetentionDays: number;
  gitTimeoutSeconds: number;
}

/* ------------------------------------------------------------------ */
/* Gitea full backup                                                   */
/* ------------------------------------------------------------------ */

export interface GiteaInstanceRecord {
  id: number;
  name: string;
  baseUrl: string;
  tokenCredentialId: number;
  enabled: boolean;
  dailyAt: string;
  retentionDays: number;
  concurrency: number;
  includeArchived: boolean;
  includeForks: boolean;
  includeWikis: boolean;
  fetchLfs: boolean;
  excludePattern: string | null;
  timeoutSeconds: number;
  guardPercent: number;
  guardMin: number;
  confirmScans: number;
  alertEmails: string | null;
  isAdmin: boolean | null;
  deletionHold: boolean;
  lastRunAt: string | null;
  lastStatus: GiteaInstanceLastStatus;
  lastMessage: string | null;
  lastSuccessAt: string | null;
  lastAlertAt: string | null;
  consecutiveFailures: number;
  createdAt: string;
  updatedAt: string;
}

export interface GiteaInstanceInputPayload {
  name: string;
  baseUrl: string;
  tokenCredentialId: number;
  enabled: boolean;
  dailyAt: string;
  retentionDays: number;
  concurrency: number;
  includeArchived: boolean;
  includeForks: boolean;
  includeWikis: boolean;
  fetchLfs: boolean;
  excludePattern: string | null;
  timeoutSeconds: number;
  guardPercent: number;
  guardMin: number;
  confirmScans: number;
  alertEmails: string | null;
}

export interface GiteaInstanceRunResult {
  lastRunAt: string;
  status: GiteaInstanceLastStatus;
  message: string | null;
  success: boolean;
  alertAt?: string | null;
  isAdmin?: boolean | null;
  deletionHold?: boolean;
}

export interface GiteaRepoRecord {
  id: number;
  instanceId: number;
  remoteId: number;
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
  state: GiteaRepoState;
  refsJson: string | null;
  refsHash: string | null;
  headSha: string | null;
  headBranch: string | null;
  branchCount: number;
  tagCount: number;
  lastCommitAt: string | null;
  lastCommitSubject: string | null;
  lastCommitAuthor: string | null;
  lastCheckedAt: string | null;
  lastSyncedAt: string | null;
  lastChangeAt: string | null;
  lastStatus: GiteaRepoLastStatus;
  lastError: string | null;
  missingCount: number;
  firstMissingAt: string | null;
  deletedAt: string | null;
  purgeAfter: string | null;
  trashPath: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GiteaRepoCreatePayload {
  instanceId: number;
  remoteId: number;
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
  state?: GiteaRepoState;
}

export interface GiteaRepoMetadataPatch {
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
}

export interface GiteaRepoSyncPatch {
  refsJson: string | null;
  refsHash: string | null;
  headSha: string | null;
  headBranch: string | null;
  branchCount: number;
  tagCount: number;
  lastCommitAt: string | null;
  lastCommitSubject: string | null;
  lastCommitAuthor: string | null;
  lastCheckedAt: string;
  lastSyncedAt: string;
  lastChangeAt: string | null;
  lastStatus: GiteaRepoLastStatus;
  lastError: string | null;
}

export interface GiteaRepoListQuery {
  state?: GiteaRepoState;
  q?: string;
  /** 按最近一次备份状态过滤（never / updated / error 等）。 */
  status?: GiteaRepoLastStatus;
  /** 仓库类型：普通 / 归档 / Fork。 */
  kind?: 'normal' | 'archived' | 'fork';
  limit: number;
  offset: number;
}

export interface GiteaRepoCounts {
  repoCount: number;
  activeCount: number;
  trashedCount: number;
  pendingPurgeCount: number;
  totalSizeKb: number;
}

export interface GiteaRunRecord {
  id: number;
  instanceId: number;
  instanceName: string | null;
  trigger: RunTrigger;
  status: GiteaRunStatus;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  summary: string;
  error: string | null;
  statsJson: string | null;
  detailJson: string | null;
  logPath: string | null;
  logBytes: number | null;
  alertSent: boolean;
  createdAt: string;
}

export interface GiteaRunCreatePayload {
  instanceId: number;
  trigger: RunTrigger;
  startedAt: string;
}

export interface GiteaRunFinishPayload {
  status: GiteaRunStatus;
  finishedAt: string;
  durationMs: number;
  summary: string;
  error: string | null;
  statsJson: string | null;
  detailJson: string | null;
  logPath: string | null;
  logBytes: number | null;
  alertSent?: boolean;
}

export interface GiteaEventRecord {
  id: number;
  instanceId: number;
  repoId: number | null;
  runId: number | null;
  kind: GiteaChangeKind;
  detailJson: string | null;
  createdAt: string;
}
