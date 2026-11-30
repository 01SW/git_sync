/**
 * Credential materialisation for git.
 *
 * The engine never puts secrets on the command line. Instead every run gets an
 * isolated temporary directory containing:
 *  - SSH private keys (0600) and an optional askpass helper for passphrases
 *  - an askpass helper for HTTPS username/token auth
 *
 * The returned env/args are passed to the git sub-process and the temporary
 * directory is removed by `cleanup()` when the run finishes.
 */
import { chmod, mkdir, mkdtemp, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { GitAuth } from './types.js';
import { isLocalRepoUrl, quoteForSshCommand } from './util.js';

export interface PrepareGitAuthOptions {
  /** Repository url this auth material is used for. */
  url: string;
  /**
   * Directory where `known_hosts` may be persisted across runs.
   * The engine passes `path.dirname(repoDir)` so host keys survive restarts.
   */
  knownHostsDir?: string | null;
  /** Base directory for temporary material (defaults to `os.tmpdir()`; tests may override). */
  tempRoot?: string;
}

export interface PreparedGitAuth {
  kind: 'none' | 'ssh_key' | 'https_token';
  /** Environment variables to merge into the git sub-process env. */
  env: NodeJS.ProcessEnv;
  /** Git global options (e.g. `-c credential.helper=`) to insert before the subcommand. */
  args: string[];
  /** Secret values that must be redacted from logs. */
  secrets: string[];
  /** Remove the temporary credential directory. Never throws. */
  cleanup(): Promise<void>;
}

/** Path of the persistent known_hosts file for a per-item repository dir. */
export function knownHostsPathFor(repoDir: string): string {
  return path.join(path.dirname(path.resolve(repoDir)), 'known_hosts');
}

const NO_AUTH: Omit<PreparedGitAuth, 'cleanup'> = {
  kind: 'none',
  env: {},
  args: [],
  secrets: [],
};

function noAuth(): PreparedGitAuth {
  return { ...NO_AUTH, args: [], env: {}, secrets: [], cleanup: async () => {} };
}

async function ensureFile(file: string): Promise<void> {
  let exists = false;
  try {
    const info = await stat(file);
    exists = info.isFile();
  } catch {
    exists = false;
  }
  if (!exists) {
    await writeFile(file, '', { mode: 0o600 });
  }
  try {
    await chmod(file, 0o600);
  } catch {
    // Best effort: some file systems ignore chmod.
  }
}

async function writeExecutable(file: string, content: string): Promise<void> {
  await writeFile(file, content, { mode: 0o700 });
  try {
    await chmod(file, 0o700);
  } catch {
    // ignore
  }
}

function ensureTrailingNewline(value: string): string {
  return value.endsWith('\n') ? value : `${value}\n`;
}

async function removeDir(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}

async function prepareSshKeyAuth(
  auth: Extract<GitAuth, { type: 'ssh_key' }>,
  opts: PrepareGitAuthOptions,
  tempRoot: string,
): Promise<PreparedGitAuth> {
  const dir = await mkdtemp(path.join(tempRoot, 'git-sync-ssh-'));
  await chmod(dir, 0o700).catch(() => {});
  try {
    const keyPath = path.join(dir, 'id_key');
    await writeFile(keyPath, ensureTrailingNewline(auth.privateKey), { mode: 0o600 });
    await chmod(keyPath, 0o600);

    let knownHostsPath: string;
    if (opts.knownHostsDir) {
      await mkdir(opts.knownHostsDir, { recursive: true });
      knownHostsPath = path.join(opts.knownHostsDir, 'known_hosts');
    } else {
      knownHostsPath = path.join(dir, 'known_hosts');
    }
    await ensureFile(knownHostsPath);

    // Admin-controlled extra SSH options (e.g. "-F /dev/null" for hosts with a
    // broken system ssh_config, or a ProxyJump). Space separated, trusted input.
    const extraSshOptions = (process.env.GIT_SYNC_SSH_EXTRA_OPTIONS ?? '')
      .trim()
      .split(/\s+/)
      .filter((part) => part.length > 0);

    const sshParts = [
      'ssh',
      ...extraSshOptions,
      '-i',
      quoteForSshCommand(keyPath),
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      `UserKnownHostsFile=${quoteForSshCommand(knownHostsPath)}`,
      '-o',
      'BatchMode=yes',
    ];
    const env: NodeJS.ProcessEnv = {};
    const secrets: string[] = [];

    const passphrase = auth.passphrase ?? null;
    if (passphrase !== null && passphrase.length > 0) {
      // BatchMode=no so ssh is allowed to invoke the askpass helper; the
      // passphrase itself is only present in the environment.
      const askpassPath = path.join(dir, 'askpass-ssh.sh');
      env.GIT_TERMINAL_PROMPT = '0';
      env.SSH_ASKPASS = askpassPath;
      env.SSH_ASKPASS_REQUIRE = 'force';
      env.DISPLAY = process.env.DISPLAY && process.env.DISPLAY.length > 0 ? process.env.DISPLAY : ':0';
      env.GIT_SYNC_SSH_PASSPHRASE = passphrase;
      await writeExecutable(
        askpassPath,
        '#!/bin/sh\nprintf \'%s\\n\' "$GIT_SYNC_SSH_PASSPHRASE"\n',
      );
      env.GIT_SSH_COMMAND = sshParts.join(' ').replace('-o BatchMode=yes', '-o BatchMode=no');
      secrets.push(passphrase);
    } else {
      env.GIT_SSH_COMMAND = sshParts.join(' ');
    }

    const keyFile = keyPath;
    return {
      kind: 'ssh_key',
      env,
      args: [],
      secrets,
      cleanup: async () => {
        // Remove the private key before deleting the directory (defence in depth).
        // A persistent known_hosts file lives outside `dir` and is kept.
        await unlink(keyFile).catch(() => {});
        await removeDir(dir);
      },
    };
  } catch (error) {
    await removeDir(dir);
    throw error;
  }
}

async function prepareHttpsTokenAuth(
  auth: Extract<GitAuth, { type: 'https_token' }>,
  tempRoot: string,
): Promise<PreparedGitAuth> {
  const dir = await mkdtemp(path.join(tempRoot, 'git-sync-https-'));
  await chmod(dir, 0o700).catch(() => {});
  try {
    const askpassPath = path.join(dir, 'askpass-https.sh');
    const script = [
      '#!/bin/sh',
      'case "$1" in',
      '  *sername*) printf \'%s\\n\' "$GIT_SYNC_HTTPS_USERNAME" ;;',
      '  *) printf \'%s\\n\' "$GIT_SYNC_HTTPS_PASSWORD" ;;',
      'esac',
      '',
    ].join('\n');
    await writeExecutable(askpassPath, script);

    const env: NodeJS.ProcessEnv = {
      GIT_ASKPASS: askpassPath,
      GIT_ASKPASS_REQUIRE: 'force',
      GIT_TERMINAL_PROMPT: '0',
      GIT_SYNC_HTTPS_USERNAME: auth.username,
      GIT_SYNC_HTTPS_PASSWORD: auth.password,
    };

    return {
      kind: 'https_token',
      env,
      // Never read credential helpers (system keychain, ~/.git-credentials, ...).
      args: ['-c', 'credential.helper='],
      secrets: [auth.password],
      cleanup: async () => {
        await removeDir(dir);
      },
    };
  } catch (error) {
    await removeDir(dir);
    throw error;
  }
}

/**
 * Materialise credentials for one git run.
 *
 * Local repositories (`file://`, absolute/auth-free paths) need no auth and
 * return a no-op result even when a credential was configured.
 */
export async function prepareGitAuth(
  auth: GitAuth | null | undefined,
  opts: PrepareGitAuthOptions,
): Promise<PreparedGitAuth> {
  if (!auth) return noAuth();
  if (await isLocalRepoUrl(opts.url)) return noAuth();

  const tempRoot = opts.tempRoot ?? tmpdir();
  await mkdir(tempRoot, { recursive: true });
  if (auth.type === 'ssh_key') return prepareSshKeyAuth(auth, opts, tempRoot);
  if (auth.type === 'https_token') return prepareHttpsTokenAuth(auth, tempRoot);
  return noAuth();
}
