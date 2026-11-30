import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const KEYGEN_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 1024 * 1024;

export type SshKeyType = 'ed25519' | 'rsa';

export interface GeneratedSshKey {
  /** Private key in OpenSSH format (never returned by the API). */
  privateKey: string;
  /** OpenSSH public key line, e.g. `ssh-ed25519 AAAA... comment`. */
  publicKey: string;
  /** SHA256 fingerprint as printed by ssh-keygen, e.g. `SHA256:xxxx`. */
  fingerprint: string;
}

export interface SshPublicKeyInfo {
  publicKey: string;
  fingerprint: string;
}

async function runSshKeygen(args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('ssh-keygen', args, {
      timeout: KEYGEN_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      env: { ...process.env, SSH_ASKPASS: '', DISPLAY: '' },
    });
    return stdout;
  } catch (err) {
    const error = err as NodeJS.ErrnoException & { stderr?: string; stdout?: string; killed?: boolean };
    if (error.code === 'ENOENT') {
      throw new Error('服务器缺少 ssh-keygen（请安装 openssh-client），无法生成或校验 SSH 密钥');
    }
    if (error.killed) {
      throw new Error('ssh-keygen 执行超时');
    }
    const detail =
      (error.stderr || error.stdout || error.message || '')
        .toString()
        .trim()
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .slice(-2)
        .join(' ') || '未知错误';
    throw new Error(`ssh-keygen 执行失败：${detail}`);
  }
}

function parseFingerprint(output: string): string {
  const token = output
    .trim()
    .split(/\s+/)
    .find((part) => part.startsWith('SHA256:'));
  return token ?? output.trim();
}

function sanitizeKeygenError(error: unknown, dir: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  // Do not leak server temp paths into API responses / UI warnings.
  return new Error(message.split(dir).join('<临时目录>'));
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'git-sync-ssh-'));
  try {
    return await fn(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

/**
 * Generate a fresh SSH key pair with `ssh-keygen`. The private key is returned
 * to the caller so it can be encrypted and stored; it is never persisted here.
 */
export async function generateSshKey(options: {
  keyType: SshKeyType;
  bits?: number;
  passphrase?: string | null;
  comment?: string | null;
}): Promise<GeneratedSshKey> {
  return withTempDir(async (dir) => {
    try {
      return await generateInDir(dir, options);
    } catch (err) {
      throw sanitizeKeygenError(err, dir);
    }
  });
}

async function generateInDir(
  dir: string,
  options: { keyType: SshKeyType; bits?: number; passphrase?: string | null; comment?: string | null },
): Promise<GeneratedSshKey> {
  {
    const keyPath = path.join(dir, 'id_key');
    const args = [
      '-q',
      '-t',
      options.keyType,
      '-f',
      keyPath,
      '-N',
      options.passphrase ?? '',
      '-C',
      options.comment ?? 'git-sync',
    ];
    if (options.keyType === 'rsa') {
      args.push('-b', String(options.bits ?? 4096));
    }
    await runSshKeygen(args);

    const privateKey = await fs.promises.readFile(keyPath, 'utf8');
    const publicKey = (await fs.promises.readFile(`${keyPath}.pub`, 'utf8')).trim();
    const fingerprint = parseFingerprint(
      await runSshKeygen(['-l', '-E', 'sha256', '-f', `${keyPath}.pub`]),
    );
    return { privateKey: `${privateKey.trimEnd()}\n`, publicKey, fingerprint };
  }
}

/**
 * Derive the public key + fingerprint from an existing private key.
 * Throws when the key cannot be parsed (bad format or wrong passphrase).
 */
export async function deriveSshPublicKey(
  privateKey: string,
  passphrase?: string | null,
): Promise<SshPublicKeyInfo> {
  return withTempDir(async (dir) => {
    try {
      return await deriveInDir(dir, privateKey, passphrase);
    } catch (err) {
      throw sanitizeKeygenError(err, dir);
    }
  });
}

async function deriveInDir(
  dir: string,
  privateKey: string,
  passphrase?: string | null,
): Promise<SshPublicKeyInfo> {
  {
    const keyPath = path.join(dir, 'id_key');
    await fs.promises.writeFile(keyPath, `${privateKey.trimEnd()}\n`, { mode: 0o600 });
    const publicKey = (await runSshKeygen(['-y', '-P', passphrase ?? '', '-f', keyPath])).trim();
    const pubPath = path.join(dir, 'id_key.pub');
    await fs.promises.writeFile(pubPath, `${publicKey}\n`, { mode: 0o600 });
    const fingerprint = parseFingerprint(await runSshKeygen(['-l', '-E', 'sha256', '-f', pubPath]));
    return { publicKey, fingerprint };
  }
}
