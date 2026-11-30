/**
 * Contract for the git sync engine (implemented in src/server/git/engine.ts).
 * The engine is deliberately DB-free: the caller resolves credentials and
 * paths, the engine performs git operations and returns a structured result.
 */

export interface GitSshKeyAuth {
  type: 'ssh_key';
  /** PEM / OpenSSH private key material. */
  privateKey: string;
  passphrase?: string | null;
}

export interface GitHttpsTokenAuth {
  type: 'https_token';
  username: string;
  password: string;
}

export type GitAuth = GitSshKeyAuth | GitHttpsTokenAuth;

export interface SyncEngineContext {
  itemId: number;
  /** sync = push to target, backup = mirror to local storage only. */
  mode: 'sync' | 'backup';
  sourceUrl: string;
  targetUrl: string | null;
  /** '*' or comma separated branch names / simple globs. */
  branches: string;
  syncTags: boolean;
  /** Absolute per-item repository directory (engine creates it). */
  repoDir: string;
  sourceAuth: GitAuth | null;
  targetAuth: GitAuth | null;
  /** Per-command timeout. */
  timeoutMs: number;
  /** Receives human readable progress lines (also appended to the log). */
  onLog?: (line: string) => void;
}

export interface TestConnectionContext {
  sourceUrl: string;
  sourceAuth: GitAuth | null;
  targetUrl: string | null;
  targetAuth: GitAuth | null;
  /** Scratch directory for ls-remote style checks. */
  workDir: string;
  timeoutMs: number;
}

export interface GitEngine {
  /** Run a full sync/backup cycle for one item. Never throws: errors become status 'failed'. */
  run(ctx: SyncEngineContext): Promise<import('../../shared/types.js').SyncEngineResult>;
  /** Probe source/target connectivity and list source branches. */
  testConnection(
    ctx: TestConnectionContext,
  ): Promise<import('../../shared/types.js').TestConnectionResult>;
}

export interface GitExecOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** When true the stderr is allowed to contain non-zero exit status handled by caller. */
  allowFailure?: boolean;
}

export interface GitExecResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  /** Combined command line (secrets redacted) for logging. */
  command: string;
  durationMs: number;
}
