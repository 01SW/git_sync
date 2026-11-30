import { homedir } from 'node:os';
import path from 'node:path';

/**
 * Small, dependency-free helpers shared by the git engine modules.
 *
 * Everything in here is pure: no file system, no child processes. The helpers
 * focus on (a) keeping credentials out of logs, (b) branch glob matching and
 * (c) formatting command/error output for humans.
 */

const REGEX_SPECIALS = /[.*+?^${}()|[\]\\]/g;

/** Escape every regex metacharacter of `text`. */
export function escapeRegExp(text: string): string {
  return text.replace(REGEX_SPECIALS, '\\$&');
}

/**
 * Strip the userinfo part of any URL embedded in `text`.
 * `https://user:token@host/x.git` -> `https://***@host/x.git`
 * `ssh://git@host/x.git`        -> `ssh://***@host/x.git`
 */
export function redactUrlUserInfo(text: string): string {
  return text.replace(/\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@]+)@/g, '$1***@');
}

/**
 * Replace literal secret values with `***`. Very short values (< 4 chars) are
 * ignored so that they cannot mangle log output (they are also not meaningful
 * credentials in practice).
 */
export function redactSecrets(text: string, secrets: readonly (string | null | undefined)[]): string {
  let out = text;
  const list = secrets
    .filter((s): s is string => typeof s === 'string' && s.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of list) {
    out = out.split(secret).join('***');
  }
  return out;
}

/** Redact both URL userinfo and any known secret values. */
export function redactForLog(
  text: string,
  secrets: readonly (string | null | undefined)[] = [],
): string {
  return redactSecrets(redactUrlUserInfo(text), secrets);
}

/**
 * Last few non-empty lines of a command output, trimmed and length-capped.
 * Used for compact error messages instead of dumping the full stderr.
 */
export function tailLines(text: string, maxLines = 8, maxChars = 4000): string {
  if (!text) return '';
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return '';
  const tail = lines.slice(-Math.max(1, maxLines)).join('\n');
  return tail.length > maxChars ? tail.slice(-maxChars) : tail;
}

/** First non-empty line (trimmed), or null. */
export function firstLine(text: string): string | null {
  if (!text) return null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return null;
}

/** Number of non-empty lines. */
export function countLines(text: string): number {
  if (!text) return 0;
  let count = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length > 0) count += 1;
  }
  return count;
}

/** Shorten a git object id for display. */
export function shortSha(sha: string | null | undefined, length = 8): string {
  if (!sha) return '';
  return sha.slice(0, length);
}

/** Quote one argv element for a human readable (and copy/paste-able) command line. */
export function quoteShellArg(arg: string): string {
  if (arg.length > 0 && /^[A-Za-z0-9_@%+=:,./*^{}~-]+$/.test(arg)) return arg;
  if (process.platform === 'win32') return `"${arg.replace(/"/g, '\\"')}"`;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** Quote one argv element for use inside `GIT_SSH_COMMAND` (parsed by a shell). */
export function quoteForSshCommand(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Compile a simple git branch glob to a RegExp. `*` matches any run of
 * characters (including `/`), `?` matches a single character, everything else
 * is matched literally.
 */
export function globToRegExp(pattern: string): RegExp {
  let out = '';
  for (const ch of pattern) {
    if (ch === '*') out += '.*';
    else if (ch === '?') out += '.';
    else out += escapeRegExp(ch);
  }
  return new RegExp(`^${out}$`);
}

/**
 * Normalise the `branches` item field into a list of glob patterns.
 * Returns `null` when every branch is selected (`*`, empty or whitespace).
 */
export function parseBranchSpec(spec: string | null | undefined): string[] | null {
  if (!spec) return null;
  const trimmed = spec.trim();
  if (trimmed.length === 0 || trimmed === '*') return null;
  const parts = trimmed
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0 || parts.includes('*')) return null;
  return parts;
}

/** Returns a predicate telling whether a branch is selected by `branches`. */
export function compileBranchFilter(spec: string | null | undefined): (branch: string) => boolean {
  const patterns = parseBranchSpec(spec);
  if (patterns === null) return () => true;
  const regexes = patterns.map(globToRegExp);
  return (branch: string) => regexes.some((re) => re.test(branch));
}

/** Sync heuristic: does the url look like a local path / file url? */
export function looksLikeLocalRepoUrl(url: string): boolean {
  const value = url.trim();
  if (value.length === 0) return false;
  if (value.startsWith('file://')) return true;
  if (value.startsWith('/') || value.startsWith('./') || value.startsWith('../') || value.startsWith('~/')) {
    return true;
  }
  if (/^[A-Za-z]:[\\/]/.test(value)) return true; // Windows drive path
  return false;
}

/** SCP-like remote (`git@host:path`, `host:path`), not a local relative path. */
export function looksLikeScpRemote(url: string): boolean {
  return /^[^/\\@\s]+@[^/\\\s:]+:/.test(url) || /^[A-Za-z0-9_.-]+\.[A-Za-z]{2,}:[^/\\]/.test(url);
}

/**
 * Resolve a local repository path to an absolute path.
 *
 * git commands are spawned with `cwd` set to the per-item work repository, so a
 * relative local path passed by the caller would be resolved against the wrong
 * directory. URLs (`scheme://`), scp-like remotes (`git@host:path`) and Windows
 * drive paths are returned unchanged; `~` is expanded.
 */
export function resolveLocalRepoUrl(url: string): string {
  const value = url.trim();
  if (value.length === 0) return value;
  if (value.includes('://')) return value;
  if (looksLikeScpRemote(value)) return value;
  if (/^[A-Za-z]:[\\/]/.test(value)) return value;
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return path.join(homedir(), value.slice(2));
  return path.isAbsolute(value) ? value : path.resolve(value);
}

/**
 * Async check whether `url` points at a local repository/path (and therefore
 * needs no credentials). Relative paths are checked against the process cwd;
 * the engine resolves relative source urls before calling this where needed.
 */
export async function isLocalRepoUrl(url: string): Promise<boolean> {
  if (looksLikeLocalRepoUrl(url)) return true;
  if (url.includes('://')) return false;
  if (looksLikeScpRemote(url)) return false;
  try {
    const { access } = await import('node:fs/promises');
    await access(url);
    return true;
  } catch {
    return false;
  }
}

/** Turn an unknown thrown value into a readable message. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
