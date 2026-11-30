/**
 * Shared helpers for the end-to-end suite.
 *
 * The suite runs the compiled server (`dist/server/index.js`) as a real child
 * process, drives it over HTTP, creates real local git repositories and
 * captures alert e-mails with an in-process SMTP server. Everything in this
 * module is reusable by the core scenarios (`e2e.ts`) and the extra scenario
 * groups (`scenarios-*.ts`).
 *
 * Every scenario gets its own temporary directory / DATA_DIR / git repos. The
 * whole suite shares one `ROOT` temp dir which is removed only when every
 * scenario passed.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { SMTPServer } from 'smtp-server';

export const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');
export const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-e2e-'));
export const DATA_DIR = path.join(ROOT, 'data');
export const GIT_DIR = path.join(ROOT, 'git');
export const ADMIN_PASSWORD = 'e2e-admin-pass';
export const ALERT_TO = 'ops@example.com';

/* ------------------------------------------------------------------ */
/* Test registry                                                       */
/* ------------------------------------------------------------------ */

export interface TestResult {
  name: string;
  ok: boolean;
  error?: string;
}

export const results: TestResult[] = [];

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function log(message: string): void {
  console.log(`  · ${message}`);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function test(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`✔ ${name}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    results.push({ name, ok: false, error: message });
    console.error(`✘ ${name}\n    ${message}`);
  }
}

/* ------------------------------------------------------------------ */
/* Ports                                                               */
/* ------------------------------------------------------------------ */

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      srv.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error('无法分配空闲端口'));
      });
    });
  });
}

/* Dynamic ports keep the suite runnable in parallel with other E2E runs. */
export const PORT = await freePort();
export const BASE = `http://127.0.0.1:${PORT}`;

/* ------------------------------------------------------------------ */
/* Git helpers                                                         */
/* ------------------------------------------------------------------ */

const GIT_ENV: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: 'e2e',
  GIT_AUTHOR_EMAIL: 'e2e@test.local',
  GIT_COMMITTER_NAME: 'e2e',
  GIT_COMMITTER_EMAIL: 'e2e@test.local',
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
};

function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, ...GIT_ENV };
}

export function git(args: string[], cwd?: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: gitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export interface GitResult {
  ok: boolean;
  status: number;
  stdout: string;
  stderr: string;
}

/** Run git without throwing on a non-zero exit code. */
export function tryGit(args: string[], cwd?: string): GitResult {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: gitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, status: 0, stdout: stdout.trim(), stderr: '' };
  } catch (err) {
    const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
    return {
      ok: false,
      status: typeof e.status === 'number' ? e.status : 1,
      stdout: String(e.stdout ?? '').trim(),
      stderr: String(e.stderr ?? '').trim(),
    };
  }
}

export function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

export function commitFile(repo: string, file: string, content: string, message: string): string {
  writeFile(path.join(repo, file), content);
  git(['add', '-A'], repo);
  git(['commit', '-m', message], repo);
  return git(['rev-parse', 'HEAD'], repo);
}

export function cloneRepo(url: string, dir: string): string {
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  git(['clone', '--quiet', url, dir]);
  git(['config', 'user.name', 'e2e'], dir);
  git(['config', 'user.email', 'e2e@test.local'], dir);
  return dir;
}

export function initBareRepo(dir: string, initialBranch = 'main'): string {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  git(['init', '--bare', `--initial-branch=${initialBranch}`, dir]);
  return dir;
}

/** Resolve a ref inside a (bare or work) repository. */
export function revParse(repo: string, ref: string): string {
  return git(['rev-parse', '--verify', ref], repo);
}

export function headSha(repo: string, branch = 'main'): string {
  return revParse(repo, `refs/heads/${branch}`);
}

export function listBranches(repo: string): string[] {
  return git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], repo)
    .split('\n')
    .filter(Boolean)
    .sort();
}

/** Map of `refname -> objectname` for every ref in the repository. */
export function refsMap(repo: string): Record<string, string> {
  const out = git(['for-each-ref', '--format=%(objectname) %(refname)'], repo);
  const map: Record<string, string> = {};
  for (const line of out.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const space = trimmed.indexOf(' ');
    if (space <= 0) continue;
    map[trimmed.slice(space + 1)] = trimmed.slice(0, space);
  }
  return map;
}

export function refsLines(repo: string): string[] {
  return git(['for-each-ref', '--format=%(objectname) %(refname)'], repo)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
}

export function commitCount(repo: string): number {
  return Number.parseInt(git(['rev-list', '--all', '--count'], repo), 10);
}

export function commits(repo: string): string[] {
  return git(['rev-list', '--all'], repo)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

export function objectExists(repo: string, object: string): boolean {
  return tryGit(['cat-file', '-e', object], repo).ok;
}

/** Assert that two repositories expose exactly the same refs. */
export function assertSameRefs(expectedRepo: string, actualRepo: string, label: string): void {
  const expected = refsLines(expectedRepo);
  const actual = refsLines(actualRepo);
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  const missing = expected.filter((line) => !actualSet.has(line));
  const extra = actual.filter((line) => !expectedSet.has(line));
  assert(
    missing.length === 0 && extra.length === 0,
    `${label}：refs 不一致\n  缺少: ${missing.join(' | ') || '无'}\n  多余: ${extra.join(' | ') || '无'}`,
  );
}

/* ------------------------------------------------------------------ */
/* Repository fixtures                                                 */
/* ------------------------------------------------------------------ */

export interface RepoPair {
  name: string;
  dir: string;
  sourceBare: string;
  targetBare: string;
  seed: string;
}

/**
 * Create an isolated source/target bare repository pair plus a seeded work
 * clone (`seed`) of the source. The seed contains:
 *   main        a.txt / shared.txt, tag v1.0.0
 *   dev         dev.txt
 *   release/1.0 release.txt
 */
export function createRepoPair(name: string): RepoPair {
  const dir = path.join(GIT_DIR, name);
  fs.mkdirSync(dir, { recursive: true });
  const sourceBare = path.join(dir, 'source.git');
  const targetBare = path.join(dir, 'target.git');
  initBareRepo(sourceBare);
  initBareRepo(targetBare);

  const seed = cloneRepo(sourceBare, path.join(dir, 'seed'));
  commitFile(seed, 'a.txt', 'one\n', 'init a');
  commitFile(seed, 'shared.txt', 'line1\nline2\nline3\n', 'init shared');
  git(['push', '-q', 'origin', 'main'], seed);
  git(['tag', 'v1.0.0'], seed);
  git(['push', '-q', 'origin', 'v1.0.0'], seed);

  git(['checkout', '-q', '-b', 'dev'], seed);
  commitFile(seed, 'dev.txt', 'dev branch\n', 'dev: add file');
  git(['push', '-q', 'origin', 'dev'], seed);
  git(['checkout', '-q', 'main'], seed);

  git(['checkout', '-q', '-b', 'release/1.0'], seed);
  commitFile(seed, 'release.txt', 'release branch\n', 'release: add file');
  git(['push', '-q', 'origin', 'release/1.0'], seed);
  git(['checkout', '-q', 'main'], seed);

  return { name, dir, sourceBare, targetBare, seed };
}

/** The shared fixture used by the original core scenarios. */
export function setupCoreRepos(): { sourceBare: string; targetBare: string; seed: string } {
  fs.mkdirSync(GIT_DIR, { recursive: true });
  const sourceBare = path.join(GIT_DIR, 'source.git');
  const targetBare = path.join(GIT_DIR, 'target.git');
  initBareRepo(sourceBare);
  initBareRepo(targetBare);

  const seed = cloneRepo(sourceBare, path.join(GIT_DIR, 'seed'));
  commitFile(seed, 'a.txt', 'one\n', 'init a');
  commitFile(seed, 'shared.txt', 'line1\nline2\nline3\n', 'init shared');
  git(['push', '-q', 'origin', 'main'], seed);
  git(['tag', 'v1.0.0'], seed);
  git(['push', '-q', 'origin', 'v1.0.0'], seed);

  git(['checkout', '-q', '-b', 'dev'], seed);
  commitFile(seed, 'dev.txt', 'dev branch\n', 'dev: add file');
  git(['push', '-q', 'origin', 'dev'], seed);
  git(['checkout', '-q', 'main'], seed);

  git(['checkout', '-q', '-b', 'release/1.0'], seed);
  commitFile(seed, 'release.txt', 'release branch\n', 'release: add file');
  git(['push', '-q', 'origin', 'release/1.0'], seed);
  git(['checkout', '-q', 'main'], seed);

  return { sourceBare, targetBare, seed };
}

/* ------------------------------------------------------------------ */
/* Git hooks (used to keep a sync run busy in a controlled way)         */
/* ------------------------------------------------------------------ */

/**
 * Install a `pre-receive` hook on a bare target repo. The hook blocks the first
 * push of a repository for `sleepSeconds` (after optionally touching
 * `markerFile`), which makes a sync run long enough to be inspected / killed
 * deterministically without slowing down every subsequent push in the same run.
 */
export function installPreReceiveHook(
  targetBare: string,
  options: { sleepSeconds: number; markerFile?: string },
): void {
  const hooksDir = path.join(targetBare, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
  const gateFile = options.markerFile ?? path.join(hooksDir, '.pre-receive-slept-once');
  const script = [
    '#!/bin/sh',
    'cat > /dev/null',
    `if [ -f ${quote(gateFile)} ]; then exit 0; fi`,
    `mkdir -p "$(dirname ${quote(gateFile)})"`,
    `touch ${quote(gateFile)}`,
    `sleep ${options.sleepSeconds}`,
    'exit 0',
    '',
  ].join('\n');
  const hookPath = path.join(hooksDir, 'pre-receive');
  fs.writeFileSync(hookPath, script, 'utf8');
  fs.chmodSync(hookPath, 0o755);
}

export function removePreReceiveHook(targetBare: string): void {
  fs.rmSync(path.join(targetBare, 'hooks', 'pre-receive'), { force: true });
}

/* ------------------------------------------------------------------ */
/* SMTP capture                                                        */
/* ------------------------------------------------------------------ */

export interface EmailMessage {
  subject: string;
  to: string;
  text: string;
  raw: string;
}

export const emails: EmailMessage[] = [];
let smtpServer: SMTPServer | null = null;
let smtpPort = 0;

export function getSmtpPort(): number {
  return smtpPort;
}

export async function startSmtp(): Promise<number> {
  smtpServer = new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS', 'AUTH'],
    onData(stream, _session, callback) {
      let raw = '';
      stream.on('data', (chunk) => {
        raw += chunk.toString('utf8');
      });
      stream.on('end', () => {
        emails.push(parseEmail(raw));
        callback();
      });
    },
  });
  smtpPort = await new Promise<number>((resolve, reject) => {
    smtpServer!.listen(0, '127.0.0.1', () => {
      const address = smtpServer!.server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      if (port > 0) resolve(port);
      else reject(new Error('SMTP 服务器未分配端口'));
    });
    smtpServer!.on('error', reject);
  });
  return smtpPort;
}

export async function stopSmtp(): Promise<void> {
  if (!smtpServer) return;
  const server = smtpServer;
  smtpServer = null;
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function decodeMimeHeader(value: string): string {
  // Decode RFC 2047 encoded words: =?UTF-8?B?...?= or =?UTF-8?Q?...?=
  // Whitespace between adjacent encoded words is not part of the text (RFC 2047 §6.2).
  const joined = value.replace(/(\?=)\s+(=\?)/g, '$1$2');
  return joined.replace(
    /=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g,
    (_all, _charset, encoding: string, text: string) => {
      if (encoding.toUpperCase() === 'B') return Buffer.from(text, 'base64').toString('utf8');
      const bytes = Buffer.alloc(text.length);
      let index = 0;
      const normalised = text.replace(/_/g, ' ');
      for (let i = 0; i < normalised.length; i += 1) {
        const char = normalised[i]!;
        if (char === '=' && /^[0-9A-Fa-f]{2}$/.test(normalised.slice(i + 1, i + 3))) {
          bytes[index] = Number.parseInt(normalised.slice(i + 1, i + 3), 16);
          i += 2;
        } else {
          bytes[index] = char.charCodeAt(0);
        }
        index += 1;
      }
      return bytes.subarray(0, index).toString('utf8');
    },
  );
}

function decodeQuotedPrintable(value: string): string {
  const bytes: number[] = [];
  const text = value.replace(/=\r?\n/g, '');
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (char === '=' && /^[0-9A-Fa-f]{2}$/.test(text.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(text.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(char.charCodeAt(0));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

export function parseEmail(raw: string): EmailMessage {
  const headerEnd = raw.search(/\r?\n\r?\n/);
  const headerBlock = headerEnd >= 0 ? raw.slice(0, headerEnd) : raw;
  const bodyBlock = headerEnd >= 0 ? raw.slice(headerEnd).replace(/^\r?\n\r?\n/, '') : '';
  const headers = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  const subject = decodeMimeHeader(/^Subject:[ \t]*(.*)$/m.exec(headers)?.[1]?.trim() ?? '');
  const to = decodeMimeHeader(/^To:[ \t]*(.*)$/m.exec(headers)?.[1]?.trim() ?? '');
  const encoding = (/^Content-Transfer-Encoding:[ \t]*([\w-]+)/im.exec(headers)?.[1] ?? '').toLowerCase();
  let text = bodyBlock;
  if (encoding === 'base64') {
    text = Buffer.from(bodyBlock.replace(/\s+/g, ''), 'base64').toString('utf8');
  } else if (encoding === 'quoted-printable') {
    text = decodeQuotedPrintable(bodyBlock);
  }
  return { subject, to, text, raw };
}

export async function waitForEmail(
  predicate: (email: EmailMessage) => boolean,
  timeoutMs = 20_000,
): Promise<EmailMessage> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = emails.find(predicate);
    if (found) return found;
    await sleep(200);
  }
  throw new Error(
    `等待告警邮件超时，已收到 ${emails.length} 封: ${emails.map((e) => e.subject).join(' | ')}`,
  );
}

/* ------------------------------------------------------------------ */
/* Server process management                                           */
/* ------------------------------------------------------------------ */

export interface StartServerOptions {
  dataDir: string;
  /** Defaults to a random free port. */
  port?: number;
  /** `null` removes ADMIN_PASSWORD from the environment (first-run setup flow). */
  adminPassword?: string | null;
  env?: Record<string, string>;
  label?: string;
}

export interface ServerHandle {
  readonly label: string;
  readonly dataDir: string;
  readonly port: number;
  readonly base: string;
  readonly proc: ChildProcess;
  output(): string;
  waitReady(timeoutMs?: number): Promise<void>;
  stop(): Promise<void>;
  /** Kill the whole process group (server + child git processes). */
  kill(signal?: NodeJS.Signals, timeoutMs?: number): Promise<void>;
  isRunning(): boolean;
}

const serverHandles: ServerHandle[] = [];

function waitForExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    proc.once('exit', () => finish(true));
  });
}

export async function startServer(options: StartServerOptions): Promise<ServerHandle> {
  const entry = path.join(PROJECT_ROOT, 'dist/server/index.js');
  assert(fs.existsSync(entry), `未找到构建产物 ${entry}，请先执行 pnpm build`);
  const port = options.port ?? (await freePort());
  const label = options.label ?? 'main';
  let outputText = '';

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production',
    DATA_DIR: options.dataDir,
    PORT: String(port),
    HOST: '127.0.0.1',
    LOG_LEVEL: 'warn',
    SCHEDULER_TICK_MS: '1000',
    TZ: 'Asia/Shanghai',
    ...options.env,
  };
  if (options.adminPassword === null) delete env.ADMIN_PASSWORD;
  else env.ADMIN_PASSWORD = options.adminPassword ?? ADMIN_PASSWORD;

  const proc = spawn(process.execPath, [entry], {
    cwd: PROJECT_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Give the server its own process group so a SIGKILL also kills child git
    // processes (important for the restart-recovery scenario).
    detached: true,
  });
  proc.stdout?.on('data', (chunk: Buffer) => {
    outputText += chunk.toString('utf8');
  });
  proc.stderr?.on('data', (chunk: Buffer) => {
    outputText += chunk.toString('utf8');
  });

  const handle: ServerHandle = {
    label,
    dataDir: options.dataDir,
    port,
    base: `http://127.0.0.1:${port}`,
    proc,
    output: () => outputText,
    isRunning: () => proc.exitCode === null && proc.signalCode === null,
    async waitReady(timeoutMs = 30_000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (!handle.isRunning()) {
          throw new Error(`服务进程提前退出（label=${label}）。\n${outputText}`);
        }
        try {
          const res = await fetch(`${handle.base}/api/health`);
          if (res.ok) return;
        } catch {
          /* not up yet */
        }
        await sleep(100);
      }
      throw new Error(`服务未在 ${timeoutMs}ms 内就绪（label=${label}）。\n${outputText}`);
    },
    async stop(): Promise<void> {
      if (!handle.isRunning()) return;
      proc.kill('SIGTERM');
      const exited = await waitForExit(proc, 10_000);
      if (!exited && handle.isRunning()) {
        try {
          process.kill(-proc.pid!, 'SIGKILL');
        } catch {
          proc.kill('SIGKILL');
        }
        await waitForExit(proc, 5_000);
      }
    },
    async kill(signal: NodeJS.Signals = 'SIGKILL', timeoutMs = 10_000): Promise<void> {
      if (!handle.isRunning()) return;
      const pid = proc.pid;
      assert(pid !== undefined, `服务进程无 pid（label=${label}）`);
      try {
        process.kill(-pid, signal);
      } catch {
        proc.kill(signal);
      }
      const exited = await waitForExit(proc, timeoutMs);
      if (!exited && handle.isRunning()) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          proc.kill('SIGKILL');
        }
        await waitForExit(proc, 5_000);
      }
    },
  };

  serverHandles.push(handle);
  await handle.waitReady();
  return handle;
}

let primary: ServerHandle | null = null;

export async function startPrimaryServer(): Promise<ServerHandle> {
  primary = await startServer({ dataDir: DATA_DIR, port: PORT, label: 'main' });
  return primary;
}

export function primaryServer(): ServerHandle {
  assert(primary !== null, '主服务尚未启动');
  return primary;
}

export async function stopPrimaryServer(): Promise<void> {
  if (!primary) return;
  const handle = primary;
  primary = null;
  await handle.stop();
}

/** SIGKILL the primary server (process group) and forget its handle. */
export async function killPrimaryServer(signal: NodeJS.Signals = 'SIGKILL'): Promise<void> {
  const handle = primaryServer();
  await handle.kill(signal);
  if (primary === handle) primary = null;
}

export async function stopAllServers(): Promise<void> {
  primary = null;
  for (const handle of serverHandles) {
    try {
      await handle.kill('SIGKILL', 5_000);
    } catch {
      /* already gone */
    }
  }
  serverHandles.length = 0;
}

/* ------------------------------------------------------------------ */
/* HTTP client                                                         */
/* ------------------------------------------------------------------ */

export interface ApiResponse {
  status: number;
  data: any;
  setCookie: string | null;
  text: string;
}

export interface RequestOptions {
  auth?: boolean;
  /** Explicit cookie override (used to prove a stale session was invalidated). */
  cookie?: string | null;
  headers?: Record<string, string>;
}

export interface HttpClient {
  base: string;
  cookie: string;
  request(method: string, apiPath: string, body?: unknown, options?: RequestOptions): Promise<ApiResponse>;
}

export function createClient(base: string): HttpClient {
  const client: HttpClient = {
    base,
    cookie: '',
    async request(method, apiPath, body, options = {}) {
      const headers: Record<string, string> = { Accept: 'application/json', ...options.headers };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const cookie = options.cookie !== undefined ? options.cookie : options.auth === false ? '' : client.cookie;
      if (cookie) headers.Cookie = cookie;
      const res = await fetch(`${client.base}${apiPath}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const setCookie = res.headers.get('set-cookie');
      const text = await res.text();
      let data: any = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      if (setCookie) {
        const match = /gs_session=([^;]+)/.exec(setCookie);
        if (match) client.cookie = `gs_session=${match[1]}`;
      }
      return { status: res.status, data, setCookie, text };
    },
  };
  return client;
}

export const primaryClient: HttpClient = createClient(BASE);

export async function api(
  method: string,
  apiPath: string,
  body?: unknown,
  options: RequestOptions = {},
): Promise<ApiResponse> {
  return primaryClient.request(method, apiPath, body, options);
}

export async function login(
  password: string = ADMIN_PASSWORD,
  client: HttpClient = primaryClient,
): Promise<void> {
  const status = await client.request('GET', '/api/auth/status', undefined, { auth: false });
  assert(status.status === 200, `auth/status 失败: ${status.status}`);
  assert(status.data.needsSetup === false, '设置了 ADMIN_PASSWORD 后 needsSetup 应为 false');
  const res = await client.request('POST', '/api/auth/login', { password }, { auth: false });
  assert(res.status === 200, `登录失败: ${res.status} ${JSON.stringify(res.data)}`);
  assert(client.cookie.length > 0, '登录未下发会话 Cookie');
}

/** Log in again if the current session is no longer valid (e.g. after a restart). */
export async function ensureLogin(): Promise<void> {
  const status = await api('GET', '/api/auth/status', undefined, { auth: false });
  assert(status.status === 200, `auth/status 失败: ${status.status}`);
  if (status.data?.authenticated !== true) await login();
}

/* ------------------------------------------------------------------ */
/* Polling helpers                                                     */
/* ------------------------------------------------------------------ */

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  message: string | (() => string),
  intervalMs = 200,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(typeof message === 'function' ? message() : message);
}

export async function waitForRun(
  runId: number,
  timeoutMs = 90_000,
  client: HttpClient = primaryClient,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await client.request('GET', `/api/runs/${runId}`);
    if (res.status === 200 && res.data?.run && res.data.run.status !== 'running') {
      return res.data.run;
    }
    await sleep(200);
  }
  throw new Error(`运行 #${runId} 超时未完成`);
}

export async function runItem(itemId: number, client: HttpClient = primaryClient): Promise<any> {
  const res = await client.request('POST', `/api/items/${itemId}/run`);
  assert(res.status === 202, `触发同步失败: ${res.status} ${JSON.stringify(res.data)}`);
  const runId = Number(res.data?.runId);
  assert(Number.isFinite(runId) && runId > 0, `未返回 runId: ${JSON.stringify(res.data)}`);
  return waitForRun(runId, 90_000, client);
}

/* ------------------------------------------------------------------ */
/* Item / settings API helpers                                         */
/* ------------------------------------------------------------------ */

export const DEFAULT_ITEM_SETTINGS = {
  branches: '*',
  syncTags: true,
  intervalSeconds: 3600,
  enabled: true,
  sourceCredentialId: null as number | null,
  targetCredentialId: null as number | null,
  alertEmails: ALERT_TO,
};

export interface ItemInput {
  name: string;
  sourceUrl: string;
  targetUrl?: string | null;
  branches?: string;
  syncTags?: boolean;
  intervalSeconds?: number;
  enabled?: boolean;
  alertEmails?: string | null;
}

export async function createItem(
  input: ItemInput,
  client: HttpClient = primaryClient,
): Promise<any> {
  const res = await client.request('POST', '/api/items', {
    ...DEFAULT_ITEM_SETTINGS,
    targetUrl: null,
    ...input,
  });
  assert(res.status === 201, `创建同步项失败: ${res.status} ${JSON.stringify(res.data)}`);
  return res.data.item;
}

export async function getItem(itemId: number, client: HttpClient = primaryClient): Promise<any> {
  const res = await client.request('GET', `/api/items/${itemId}`);
  assert(res.status === 200, `读取同步项 #${itemId} 失败: ${res.status}`);
  return res.data.item;
}

export async function updateItem(
  itemId: number,
  patch: Partial<ItemInput>,
  client: HttpClient = primaryClient,
): Promise<any> {
  const current = await getItem(itemId, client);
  const body = {
    name: current.name,
    sourceUrl: current.sourceUrl,
    targetUrl: current.targetUrl,
    branches: current.branches,
    syncTags: current.syncTags,
    intervalSeconds: current.intervalSeconds,
    enabled: current.enabled,
    sourceCredentialId: current.sourceCredentialId,
    targetCredentialId: current.targetCredentialId,
    alertEmails: current.alertEmails,
    ...patch,
  };
  const res = await client.request('PUT', `/api/items/${itemId}`, body);
  assert(res.status === 200, `更新同步项 #${itemId} 失败: ${res.status} ${JSON.stringify(res.data)}`);
  return res.data.item;
}

export async function deleteItem(itemId: number, client: HttpClient = primaryClient): Promise<void> {
  const res = await client.request('DELETE', `/api/items/${itemId}`);
  assert(res.status === 200, `删除同步项 #${itemId} 失败: ${res.status} ${JSON.stringify(res.data)}`);
}

export async function getSettings(client: HttpClient = primaryClient): Promise<any> {
  const res = await client.request('GET', '/api/settings');
  assert(res.status === 200, `读取设置失败: ${res.status}`);
  return res.data;
}

export async function updateSettings(
  patch: Record<string, unknown>,
  client: HttpClient = primaryClient,
): Promise<any> {
  const res = await client.request('PUT', '/api/settings', patch);
  assert(res.status === 200, `保存设置失败: ${res.status} ${JSON.stringify(res.data)}`);
  return res.data;
}

/* ------------------------------------------------------------------ */
/* Raw HTTP (path traversal probes)                                    */
/* ------------------------------------------------------------------ */

export interface RawHttpResponse {
  status: number;
  headers: string;
  body: string;
  raw: string;
}

/** Send a raw HTTP/1.1 GET request with the path exactly as given (no URL normalisation). */
export function rawHttpGet(port: number, rawPath: string): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(
        `GET ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAccept: */*\r\nConnection: close\r\n\r\n`,
      );
    });
    let raw = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      raw += chunk;
    });
    socket.on('end', () => {
      const statusMatch = /^HTTP\/1\.[01] (\d{3})/.exec(raw);
      const split = raw.indexOf('\r\n\r\n');
      resolve({
        status: statusMatch ? Number(statusMatch[1]) : 0,
        headers: split >= 0 ? raw.slice(0, split) : raw,
        body: split >= 0 ? raw.slice(split + 4) : '',
        raw,
      });
    });
    socket.on('error', reject);
    socket.setTimeout(10_000, () => {
      socket.destroy();
      reject(new Error(`原始 HTTP 请求超时: ${rawPath}`));
    });
  });
}
