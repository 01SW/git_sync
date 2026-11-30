/**
 * Shared contract between the server and the web UI.
 * This file is the single source of truth for API DTOs, validation and
 * sync-engine result types. Keep it dependency-free apart from zod.
 */
import { z } from 'zod';

export const APP_VERSION = '0.1.0';

/* ------------------------------------------------------------------ */
/* Enums & primitives                                                  */
/* ------------------------------------------------------------------ */

export type CredentialType = 'ssh_key' | 'https_token';

/** Last persisted state of an item (persisted in DB). */
export type ItemLastStatus = 'never' | 'running' | 'success' | 'failed' | 'conflict';

/** Status of one completed sync run. */
export type RunStatus = 'running' | 'success' | 'failed' | 'conflict';

export type RunTrigger = 'schedule' | 'manual';

export type SyncMode = 'sync' | 'backup';

export type BranchAction =
  | 'created'
  | 'fast_forward'
  | 'up_to_date'
  | 'merged'
  | 'target_ahead'
  | 'conflict'
  | 'skipped';

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Parse a comma/semicolon/whitespace separated list of e-mail addresses. */
export function parseEmails(input: string | null | undefined): string[] {
  if (!input) return [];
  return Array.from(
    new Set(
      input
        .split(/[,;\s]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    ),
  );
}

export function isValidEmail(value: string): boolean {
  return EMAIL_RE.test(value);
}

/** Validate and normalise an e-mail list, throwing on invalid addresses. */
export function normaliseEmailList(input: string | null | undefined): string | null {
  const emails = parseEmails(input);
  const invalid = emails.filter((e) => !isValidEmail(e));
  if (invalid.length > 0) {
    throw new Error(`邮箱地址格式不正确: ${invalid.join(', ')}`);
  }
  if (emails.length > 20) {
    throw new Error('告警邮箱数量不能超过 20 个');
  }
  return emails.length > 0 ? emails.join(', ') : null;
}

/* ------------------------------------------------------------------ */
/* DTOs                                                                */
/* ------------------------------------------------------------------ */

export interface CredentialDto {
  id: number;
  name: string;
  type: CredentialType;
  username: string | null;
  /** Secret material is never returned by the API. */
  hasSecret: boolean;
  /** OpenSSH public key (safe to display/copy); null for HTTPS credentials. */
  publicKey: string | null;
  /** SHA256 fingerprint, e.g. "SHA256:xxxx"; null when unknown. */
  fingerprint: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ItemDto {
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
  sourceCredentialName: string | null;
  targetCredentialName: string | null;
  alertEmails: string | null;
  lastRunAt: string | null;
  lastStatus: ItemLastStatus;
  lastMessage: string | null;
  lastSuccessAt: string | null;
  /** ISO timestamp of the next planned run, null when disabled. */
  nextRunAt: string | null;
  consecutiveFailures: number;
  createdAt: string;
  updatedAt: string;
}

export interface BranchSyncResult {
  branch: string;
  action: BranchAction;
  sourceSha?: string;
  targetSha?: string;
  mergeSha?: string;
  conflicts?: string[];
  detail?: string;
}

export interface RunDetail {
  mode: SyncMode;
  /** Whether the source had new commits compared to the previous run. */
  sourceChanged: boolean;
  branches: BranchSyncResult[];
  tags: { pushed: number; total: number };
  backup?: {
    headSha: string | null;
    headBranch: string | null;
    refCount: number;
  };
  /** Flattened list of conflicts (branch + conflicting paths). */
  conflicts: { branch: string; files: string[] }[];
}

export interface RunDto {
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
  detail: RunDetail | null;
  alertSent: boolean;
  /** Full git log output; only included on GET /api/runs/:id. */
  log?: string;
}

export interface RunListDto {
  total: number;
  runs: RunDto[];
}

export interface SmtpSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  from: string;
  /** Whether a password is stored; the password itself is never returned. */
  hasPassword: boolean;
}

export interface SettingsDto {
  smtp: SmtpSettings;
  defaultAlertEmails: string;
  alertCooldownMinutes: number;
  recoveryEmailEnabled: boolean;
  maxConcurrentRuns: number;
  runRetentionDays: number;
  gitTimeoutSeconds: number;
  dataDir: string;
  version: string;
  /** Runtime info shown in the UI. */
  uptimeSeconds: number;
  schedulerRunning: boolean;
  queueSize: number;
  runningCount: number;
}

export interface SettingsInput {
  smtp?: Partial<{
    host: string;
    port: number;
    secure: boolean;
    user: string;
    from: string;
    password: string;
    clearPassword: boolean;
  }>;
  defaultAlertEmails?: string;
  alertCooldownMinutes?: number;
  recoveryEmailEnabled?: boolean;
  maxConcurrentRuns?: number;
  runRetentionDays?: number;
  gitTimeoutSeconds?: number;
}

export interface AuthStatusDto {
  needsSetup: boolean;
  authenticated: boolean;
  version: string;
}

export interface TestConnectionResult {
  source: { ok: boolean; message: string; branches?: string[] };
  target?: { ok: boolean; message: string };
}

/* ------------------------------------------------------------------ */
/* Sync engine result (produced by src/server/git, persisted as run)   */
/* ------------------------------------------------------------------ */

export interface SyncEngineResult {
  status: 'success' | 'failed' | 'conflict';
  /** One-line human readable summary (Chinese). */
  summary: string;
  error?: string;
  mode: SyncMode;
  sourceChanged: boolean;
  branches: BranchSyncResult[];
  tags: { pushed: number; total: number };
  backup?: RunDetail['backup'];
  /** Full git command log (may contain URLs but never secrets). */
  log: string;
}

/* ------------------------------------------------------------------ */
/* Zod validation schemas (server-side; also usable for client hints)  */
/* ------------------------------------------------------------------ */

const gitUrlSchema = z
  .string()
  .trim()
  .min(1, '地址不能为空')
  .max(2000, '地址过长')
  .refine((v) => !/\s/.test(v) || v.startsWith('/'), 'Git 地址不能包含空白字符');

const branchSpecSchema = z
  .string()
  .trim()
  .max(1000)
  .default('*')
  .refine(
    (v) =>
      v === '*' ||
      v.split(',').every((part) => {
        const p = part.trim();
        return p.length > 0 && /^[A-Za-z0-9._/*-]+$/.test(p) && !p.includes('..');
      }),
    '分支格式不正确，使用 * 或逗号分隔的分支名/通配符，例如 main,dev,release/*',
  );

export const itemInputSchema = z
  .object({
    name: z.string().trim().min(1, '名称不能为空').max(100, '名称过长'),
    sourceUrl: gitUrlSchema,
    targetUrl: z
      .string()
      .trim()
      .max(2000)
      .nullable()
      .optional()
      .transform((v) => (v && v.length > 0 ? v : null))
      // Local absolute paths may contain spaces; anything else must not.
      .refine((v) => v === null || !/\s/.test(v) || v.startsWith('/'), '目标地址不能包含空白字符'),
    branches: branchSpecSchema,
    syncTags: z.boolean().default(true),
    intervalSeconds: z
      .number()
      .int()
      .min(10, '间隔不能小于 10 秒')
      .max(30 * 24 * 3600, '间隔不能超过 30 天')
      .default(300),
    enabled: z.boolean().default(true),
    sourceCredentialId: z.number().int().positive().nullable().optional().transform((v) => v ?? null),
    targetCredentialId: z.number().int().positive().nullable().optional().transform((v) => v ?? null),
    alertEmails: z
      .string()
      .max(1000)
      .nullable()
      .optional()
      .transform((v, ctx) => {
        try {
          return normaliseEmailList(v);
        } catch (err) {
          ctx.addIssue({ code: 'custom', message: (err as Error).message });
          return z.NEVER;
        }
      }),
  })
  .strict();

export type ItemInput = z.input<typeof itemInputSchema>;
export type ItemInputParsed = z.output<typeof itemInputSchema>;

export const credentialInputSchema = z
  .object({
    name: z.string().trim().min(1, '名称不能为空').max(100, '名称过长'),
    type: z.enum(['ssh_key', 'https_token'], { message: '凭据类型不正确' }),
    username: z
      .string()
      .trim()
      .max(255)
      .nullable()
      .optional()
      .transform((v) => (v && v.length > 0 ? v : null)),
    secret: z.string().min(1, '密钥/令牌不能为空').max(20000, '内容过长'),
    passphrase: z
      .string()
      .max(500)
      .nullable()
      .optional()
      .transform((v) => (v && v.length > 0 ? v : null)),
  })
  .strict();

export type CredentialInput = z.input<typeof credentialInputSchema>;
export type CredentialInputParsed = z.output<typeof credentialInputSchema>;

export const credentialUpdateSchema = credentialInputSchema.partial().extend({
  name: z.string().trim().min(1, '名称不能为空').max(100, '名称过长').optional(),
  type: z.enum(['ssh_key', 'https_token']).optional(),
  secret: z.string().min(1).max(20000).optional(),
});

export type CredentialUpdate = z.input<typeof credentialUpdateSchema>;

/** Server-generated SSH key pair. The private key is stored encrypted and never returned. */
export const sshKeyGenerateSchema = z
  .object({
    name: z.string().trim().min(1, '名称不能为空').max(100, '名称过长'),
    keyType: z.enum(['ed25519', 'rsa'], { message: '密钥类型只支持 ed25519 或 rsa' }).default('ed25519'),
    /** RSA key size; ignored for ed25519. Defaults to 4096 for RSA. */
    bits: z.number().int().min(2048, 'RSA 密钥至少 2048 位').max(8192, 'RSA 密钥最多 8192 位').optional(),
    passphrase: z
      .string()
      .max(500)
      .nullable()
      .optional()
      .transform((v) => (v && v.length > 0 ? v : null)),
    comment: z
      .string()
      .trim()
      .max(200, '备注过长')
      .nullable()
      .optional()
      .transform((v) => (v && v.length > 0 ? v : null)),
  })
  .strict();

export type SshKeyGenerateInput = z.input<typeof sshKeyGenerateSchema>;
export type SshKeyGenerateInputParsed = z.output<typeof sshKeyGenerateSchema>;

/** Response of POST /api/credentials and PUT /api/credentials/:id. */
export interface CredentialMutationResult {
  credential: CredentialDto;
  /**
   * Present when an SSH private key could not be parsed (e.g. wrong format or
   * passphrase) so no public key / fingerprint could be derived. The credential
   * is still saved, but the UI should warn the user.
   */
  publicKeyWarning?: string | null;
}

/** Response of POST /api/credentials/generate-ssh-key. */
export interface GeneratedSshKeyResult {
  credential: CredentialDto;
  /** OpenSSH public key to add to the remote (GitHub/GitLab deploy key, etc.). */
  publicKey: string;
  fingerprint: string;
  keyType: 'ed25519' | 'rsa';
}

export const settingsInputSchema = z
  .object({
    smtp: z
      .object({
        host: z.string().trim().max(255).optional(),
        port: z.number().int().min(1).max(65535).optional(),
        secure: z.boolean().optional(),
        user: z.string().trim().max(255).optional(),
        from: z.string().trim().max(255).optional(),
        password: z.string().max(500).optional(),
        clearPassword: z.boolean().optional(),
      })
      .strict()
      .optional(),
    defaultAlertEmails: z
      .string()
      .max(1000)
      .nullable()
      .optional()
      .transform((v, ctx) => {
        if (v === null || v === undefined) return v ?? null;
        try {
          return normaliseEmailList(v);
        } catch (err) {
          ctx.addIssue({ code: 'custom', message: (err as Error).message });
          return z.NEVER;
        }
      }),
    alertCooldownMinutes: z.number().int().min(0).max(10080).optional(),
    recoveryEmailEnabled: z.boolean().optional(),
    maxConcurrentRuns: z.number().int().min(1).max(8).optional(),
    runRetentionDays: z.number().int().min(1).max(365).optional(),
    gitTimeoutSeconds: z.number().int().min(30).max(7200).optional(),
  })
  .strict();

export const loginSchema = z
  .object({
    password: z.string().min(1, '请输入密码').max(200),
  })
  .strict();

export const setupSchema = z
  .object({
    password: z.string().min(8, '密码至少 8 位').max(200, '密码过长'),
    confirmPassword: z.string().min(1, '请确认密码').max(200).optional(),
  })
  .strict()
  .refine((v) => !v.confirmPassword || v.confirmPassword === v.password, {
    message: '两次输入的密码不一致',
    path: ['confirmPassword'],
  });

export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, '请输入当前密码').max(200),
    newPassword: z.string().min(8, '新密码至少 8 位').max(200, '密码过长'),
  })
  .strict();

export const testEmailSchema = z
  .object({
    to: z.string().trim().max(1000).optional(),
  })
  .strict();

export const testConnectionSchema = z
  .object({
    sourceUrl: gitUrlSchema,
    sourceCredentialId: z.number().int().positive().nullable().optional(),
    targetUrl: z
      .string()
      .trim()
      .max(2000)
      .nullable()
      .optional()
      .transform((v) => (v && v.length > 0 ? v : null)),
    targetCredentialId: z.number().int().positive().nullable().optional(),
  })
  .strict();

export const runListQuerySchema = z.object({
  itemId: z.coerce.number().int().positive().optional(),
  status: z.enum(['running', 'success', 'failed', 'conflict']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

/* ------------------------------------------------------------------ */
/* Defaults                                                            */
/* ------------------------------------------------------------------ */

export const DEFAULT_SETTINGS = {
  defaultAlertEmails: '',
  alertCooldownMinutes: 30,
  recoveryEmailEnabled: true,
  maxConcurrentRuns: 2,
  runRetentionDays: 30,
  gitTimeoutSeconds: 600,
} as const;

export const DEFAULT_SMTP = {
  host: '',
  port: 587,
  secure: false,
  user: '',
  from: '',
} as const;

export const ITEM_INTERVAL_PRESETS = [
  { label: '每分钟', seconds: 60 },
  { label: '每 5 分钟', seconds: 300 },
  { label: '每 15 分钟', seconds: 900 },
  { label: '每小时', seconds: 3600 },
  { label: '每 6 小时', seconds: 21600 },
  { label: '每天', seconds: 86400 },
] as const;
