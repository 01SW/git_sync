/**
 * git sub-process executor.
 *
 * Runs git with an explicit argv array (never through a shell), enforces a
 * timeout (SIGTERM, then SIGKILL after a grace period), caps captured output
 * and keeps credentials out of the command string.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { GitExecOptions, GitExecResult } from './types.js';
import { quoteShellArg, redactForLog, redactSecrets, redactUrlUserInfo, tailLines } from './util.js';

export const DEFAULT_GIT_TIMEOUT_MS = 600_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const KILL_GRACE_MS = 3_000;
const MIN_OUTPUT_BYTES = 1024;

export interface RunGitOptions extends GitExecOptions {
  /** git executable (defaults to `git`). */
  gitBinary?: string;
  /** Extra git global options inserted before the subcommand, e.g. `['-c', 'credential.helper=']`. */
  globalArgs?: readonly string[];
  /** Receives one readable, secret-free line per command (and nothing else). */
  onLog?: (line: string) => void;
  /** Output cap per stream in bytes (defaults to 2 MiB). */
  maxOutputBytes?: number;
  /** Extra secret values to redact from stderr. */
  secrets?: readonly (string | null | undefined)[];
}

/** Error thrown by {@link runGitOk} when a command exits with a non-zero code. */
export class GitCommandError extends Error {
  readonly args: readonly string[];
  readonly command: string;
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;

  constructor(result: GitExecResult, args: readonly string[] = []) {
    const detail = tailLines(result.stderr || result.stdout, 6, 1500);
    super(
      `git 命令执行失败（退出码 ${result.code ?? '未知'}）：${result.command}` +
        (detail ? `\n${detail}` : ''),
    );
    this.name = 'GitCommandError';
    this.args = args;
    this.command = result.command;
    this.code = result.code;
    this.stdout = result.stdout;
    this.stderr = result.stderr;
    this.durationMs = result.durationMs;
  }
}

/** Format `git <args...>` for display; secrets in urls are already redacted. */
export function formatGitCommand(args: readonly string[]): string {
  return ['git', ...args].map((arg) => quoteShellArg(arg)).join(' ');
}

/**
 * Build the environment used by every git invocation:
 * - merges `process.env`
 * - forces `GIT_TERMINAL_PROMPT=0` so git never waits on a terminal
 * - ignores system/global git config so credential helpers cannot leak in
 * - applies caller `extra` (auth materialisation) last
 */
export function buildGitEnv(extra?: NodeJS.ProcessEnv | null): NodeJS.ProcessEnv {
  const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
  return {
    ...process.env,
    ...(extra ?? {}),
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: nullDevice,
  };
}

/** Byte-capped output buffer. */
class OutputCapture {
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  truncated = false;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    if (this.bytes >= this.limit) {
      this.truncated = true;
      return;
    }
    const remaining = this.limit - this.bytes;
    if (chunk.length > remaining) {
      this.chunks.push(chunk.subarray(0, remaining));
      this.bytes = this.limit;
      this.truncated = true;
      return;
    }
    this.chunks.push(chunk);
    this.bytes += chunk.length;
  }

  text(): string {
    const body = Buffer.concat(this.chunks).toString('utf8');
    return this.truncated ? `${body}\n...[输出过长已截断]` : body;
  }
}

/**
 * Terminate the whole git process tree.
 *
 * `git fetch/push` spawn subcommands (`git-remote-http`, `git-remote-https`,
 * `git-upload-pack`, ...) that inherit stdout/stderr. Killing only the direct
 * child would leave those grandchildren alive holding the pipes open, so the
 * Node `close` event - and therefore the whole command promise - could hang
 * forever. On POSIX the child is spawned detached (own process group) and the
 * group is signalled; on Windows we fall back to killing the direct child.
 */
function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    try {
      child.kill(signal);
    } catch {
      // ignore: process may already be gone
    }
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // ignore: process may already be gone
    }
  }
}

/**
 * Run git. Never rejects: spawn failures and timeouts are reported as
 * `{ ok: false }` results so callers can decide how to surface them.
 */
export function runGit(args: readonly string[], opts: RunGitOptions): Promise<GitExecResult> {
  const cwd = opts.cwd;
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_GIT_TIMEOUT_MS;
  const maxOutputBytes = Math.max(
    MIN_OUTPUT_BYTES,
    opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
  );
  const gitBinary = opts.gitBinary ?? 'git';
  const fullArgs = [...(opts.globalArgs ?? []), ...args];
  const command = redactUrlUserInfo(formatGitCommand(fullArgs));
  const startedAt = Date.now();
  const env = buildGitEnv(opts.env);

  opts.onLog?.(`$ ${command}`);

  return new Promise<GitExecResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | null = null;
    let killTimer: NodeJS.Timeout | null = null;
    let forceTimer: NodeJS.Timeout | null = null;
    const stdout = new OutputCapture(maxOutputBytes);
    const stderr = new OutputCapture(maxOutputBytes);

    const finish = (code: number | null, spawnError?: Error, signal?: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (forceTimer) clearTimeout(forceTimer);

      let stderrText = stderr.text();
      if (spawnError) {
        const message = spawnError.message;
        stderrText = stderrText.length > 0 ? `${stderrText}\n${message}` : message;
      }
      if (signal && !timedOut) {
        stderrText = stderrText.length > 0 ? `${stderrText}\n命令被信号 ${signal} 终止` : `命令被信号 ${signal} 终止`;
      }
      if (timedOut) {
        const message = `命令超时（${timeoutMs}ms），已终止`;
        stderrText = stderrText.length > 0 ? `${stderrText}\n${message}` : message;
      }
      stderrText = redactSecrets(redactUrlUserInfo(stderrText), opts.secrets ?? []);
      const ok = !spawnError && !timedOut && code === 0;

      resolve({
        ok,
        code: spawnError ? null : code,
        stdout: stdout.text(),
        stderr: stderrText,
        command,
        durationMs: Date.now() - startedAt,
      });
    };

    let child;
    try {
      child = spawn(gitBinary, fullArgs, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        // Own process group on POSIX so a timeout can kill subcommands too.
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      finish(null, error as Error);
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, 'SIGTERM');
      killTimer = setTimeout(() => {
        killProcessTree(child, 'SIGKILL');
        // Last resort: a stubborn grandchild may keep the pipes open even after
        // SIGKILL. Never leave the caller waiting forever in that case.
        forceTimer = setTimeout(() => {
          try {
            child.stdout?.destroy();
            child.stderr?.destroy();
          } catch {
            // ignore
          }
          finish(null, undefined, 'SIGKILL');
        }, KILL_GRACE_MS);
        if (typeof forceTimer.unref === 'function') forceTimer.unref();
      }, KILL_GRACE_MS);
      if (typeof killTimer.unref === 'function') killTimer.unref();
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error) => finish(null, error));
    child.on('close', (code, signal) => finish(code, undefined, signal));
  });
}

/** Like {@link runGit} but throws {@link GitCommandError} on non-zero exit. */
export async function runGitOk(args: readonly string[], opts: RunGitOptions): Promise<GitExecResult> {
  const result = await runGit(args, opts);
  if (!result.ok) throw new GitCommandError(result, args);
  return result;
}

/** Best human readable error text of a failed command (secrets redacted). */
export function gitErrorText(
  result: GitExecResult,
  secrets: readonly (string | null | undefined)[] = [],
  fallback = '命令执行失败',
): string {
  const raw = result.stderr.trim().length > 0 ? result.stderr : result.stdout;
  const detail = redactForLog(tailLines(raw, 8), secrets);
  if (detail.length > 0) return detail;
  return `${fallback}（${result.command}）`;
}
