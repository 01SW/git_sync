import type { CredentialType, ItemLastStatus, RunStatus, RunTrigger } from '../../shared/types.js';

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
