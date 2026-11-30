import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prepareGitAuth } from '../../src/server/git/auth.js';
import { cleanupSuiteDir, fileUrl, makeRepo, makeSuiteDir, testGitEnv } from './helpers.js';

let suite: string;
let localRepo: string;

beforeAll(async () => {
  suite = await makeSuiteDir('auth');
  localRepo = makeRepo(path.join(suite, 'local-repo'));
});

afterAll(async () => {
  await cleanupSuiteDir(suite);
});

function findTempDir(root: string, prefix: string): string {
  const entry = readdirSync(root, { withFileTypes: true }).find(
    (item) => item.isDirectory() && item.name.startsWith(prefix),
  );
  if (!entry) throw new Error(`找不到临时目录 ${prefix}`);
  return path.join(root, entry.name);
}

function runScript(
  script: string,
  prompt: string,
  env: NodeJS.ProcessEnv = testGitEnv(),
): string {
  const result = spawnSync('sh', [script, prompt], {
    encoding: 'utf8',
    env: { ...testGitEnv(), ...env },
  });
  return (result.stdout ?? '').trim();
}

describe('prepareGitAuth', () => {
  it('returns a no-op for missing credentials', async () => {
    const auth = await prepareGitAuth(null, { url: 'https://example.com/group/repo.git' });
    expect(auth.kind).toBe('none');
    expect(auth.args).toEqual([]);
    expect(auth.secrets).toEqual([]);
    await auth.cleanup();
  });

  it('skips materialisation for local repositories', async () => {
    const credential = { type: 'https_token' as const, username: 'user', password: 'p@ssword' };
    const absolute = await prepareGitAuth(credential, {
      url: localRepo,
      tempRoot: path.join(suite, 'auth-local-abs'),
    });
    expect(absolute.kind).toBe('none');
    expect(absolute.env.GIT_ASKPASS).toBeUndefined();

    const file = await prepareGitAuth(credential, {
      url: fileUrl(localRepo),
      tempRoot: path.join(suite, 'auth-local-file'),
    });
    expect(file.kind).toBe('none');
  });

  it('materialises HTTPS token auth through an askpass helper', async () => {
    const tempRoot = path.join(suite, 'auth-https');
    const auth = await prepareGitAuth(
      { type: 'https_token', username: 'oauth2', password: 'token-value-123' },
      { url: 'https://example.com/group/repo.git', tempRoot },
    );

    expect(auth.kind).toBe('https_token');
    // Never read system credential helpers, never prompt on the terminal.
    expect(auth.args).toEqual(['-c', 'credential.helper=']);
    expect(auth.env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(auth.env.GIT_ASKPASS_REQUIRE).toBe('force');
    expect(auth.secrets).toEqual(['token-value-123']);

    const askpass = auth.env.GIT_ASKPASS;
    expect(askpass).toBeTruthy();
    if (!askpass) throw new Error('GIT_ASKPASS 未设置');
    expect(existsSync(askpass)).toBe(true);
    expect(statSync(askpass).mode & 0o777).toBe(0o700);
    // Secrets must not be baked into the script itself.
    const script = readFileSync(askpass, 'utf8');
    expect(script).not.toContain('token-value-123');
    expect(script).not.toContain('oauth2');

    expect(runScript(askpass, 'Username for https://example.com: ', auth.env)).toBe('oauth2');
    expect(runScript(askpass, 'Password for https://oauth2@example.com: ', auth.env)).toBe(
      'token-value-123',
    );

    const tempDir = findTempDir(tempRoot, 'git-sync-https-');
    await auth.cleanup();
    expect(existsSync(tempDir)).toBe(false);
  });

  it('materialises an SSH private key with strict host checking options', async () => {
    const tempRoot = path.join(suite, 'auth-ssh');
    const knownHostsDir = path.join(suite, 'ssh-known-hosts');
    const privateKey = '-----BEGIN OPENSSH PRIVATE KEY-----\nfake-key-material\n-----END OPENSSH PRIVATE KEY-----';
    const auth = await prepareGitAuth(
      { type: 'ssh_key', privateKey },
      { url: 'git@example.com:group/repo.git', tempRoot, knownHostsDir },
    );

    expect(auth.kind).toBe('ssh_key');
    expect(auth.args).toEqual([]);
    const sshCommand = auth.env.GIT_SSH_COMMAND ?? '';
    expect(sshCommand).toContain('IdentitiesOnly=yes');
    expect(sshCommand).toContain('StrictHostKeyChecking=accept-new');
    expect(sshCommand).toContain('UserKnownHostsFile=');
    expect(sshCommand).toContain('BatchMode=yes');

    const keyPathMatch = /-i '([^']+)'/.exec(sshCommand);
    expect(keyPathMatch).toBeTruthy();
    const keyPath = keyPathMatch?.[1];
    if (!keyPath) throw new Error('无法解析私钥路径');
    expect(existsSync(keyPath)).toBe(true);
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(keyPath, 'utf8')).toContain('fake-key-material');

    // known_hosts is persisted next to the repository (not in the temp dir).
    const knownHosts = path.join(knownHostsDir, 'known_hosts');
    expect(existsSync(knownHosts)).toBe(true);

    const tempDir = findTempDir(tempRoot, 'git-sync-ssh-');
    await auth.cleanup();
    expect(existsSync(tempDir)).toBe(false);
    expect(existsSync(keyPath)).toBe(false);
    expect(existsSync(knownHosts)).toBe(true);
  });

  it('uses an askpass helper for passphrase protected SSH keys', async () => {
    const tempRoot = path.join(suite, 'auth-ssh-pass');
    const passphrase = 'my-secret-passphrase';
    const auth = await prepareGitAuth(
      {
        type: 'ssh_key',
        privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nwith-passphrase\n-----END OPENSSH PRIVATE KEY-----',
        passphrase,
      },
      { url: 'git@example.com:group/repo.git', tempRoot, knownHostsDir: path.join(suite, 'kh2') },
    );

    const sshCommand = auth.env.GIT_SSH_COMMAND ?? '';
    expect(sshCommand).toContain('BatchMode=no');
    expect(auth.env.SSH_ASKPASS_REQUIRE).toBe('force');
    expect(auth.env.SSH_ASKPASS).toBeTruthy();
    expect(auth.env.DISPLAY).toBeTruthy();
    expect(auth.env.GIT_SYNC_SSH_PASSPHRASE).toBe(passphrase);
    expect(auth.secrets).toContain(passphrase);

    const askpass = auth.env.SSH_ASKPASS;
    if (!askpass) throw new Error('SSH_ASKPASS 未设置');
    expect(runScript(askpass, 'Enter passphrase for key:', auth.env)).toBe(passphrase);

    await auth.cleanup();
    expect(existsSync(askpass)).toBe(false);
  });

  it('keeps known_hosts content across runs', async () => {
    const tempRoot = path.join(suite, 'auth-ssh-kh');
    const knownHostsDir = path.join(suite, 'kh3');
    const first = await prepareGitAuth(
      { type: 'ssh_key', privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nfirst\n-----END OPENSSH PRIVATE KEY-----' },
      { url: 'git@example.com:group/repo.git', tempRoot, knownHostsDir },
    );
    const knownHosts = path.join(knownHostsDir, 'known_hosts');
    writeFileSync(knownHosts, 'example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA\n');
    await first.cleanup();

    const second = await prepareGitAuth(
      { type: 'ssh_key', privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nsecond\n-----END OPENSSH PRIVATE KEY-----' },
      { url: 'git@example.com:group/repo.git', tempRoot, knownHostsDir },
    );
    expect(readFileSync(knownHosts, 'utf8')).toContain('ssh-ed25519');
    await second.cleanup();
  });
});
