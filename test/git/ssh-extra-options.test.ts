import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { prepareGitAuth } from '../../src/server/git/auth.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.GIT_SYNC_SSH_EXTRA_OPTIONS;
});

describe('GIT_SYNC_SSH_EXTRA_OPTIONS', () => {
  it('appends the configured extra ssh arguments to GIT_SSH_COMMAND', async () => {
    process.env.GIT_SYNC_SSH_EXTRA_OPTIONS = '-F /dev/null';
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-ssh-extra-'));
    dirs.push(tempRoot);
    const prepared = await prepareGitAuth(
      {
        type: 'ssh_key',
        privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----',
        passphrase: null,
      },
      {
        url: 'ssh://git@example.com/repo.git',
        knownHostsDir: path.join(tempRoot, 'ssh'),
        tempRoot,
      },
    );
    try {
      const command = prepared.env.GIT_SSH_COMMAND ?? '';
      expect(command).toContain('-F /dev/null');
      expect(command).toContain('-o IdentitiesOnly=yes');
      expect(command).toContain('-o BatchMode=yes');
    } finally {
      await prepared.cleanup();
    }
  });

  it('does not add extra arguments when the variable is unset', async () => {
    delete process.env.GIT_SYNC_SSH_EXTRA_OPTIONS;
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-ssh-extra-'));
    dirs.push(tempRoot);
    const prepared = await prepareGitAuth(
      {
        type: 'ssh_key',
        privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----',
        passphrase: null,
      },
      {
        url: 'ssh://git@example.com/repo.git',
        knownHostsDir: path.join(tempRoot, 'ssh'),
        tempRoot,
      },
    );
    try {
      expect(prepared.env.GIT_SSH_COMMAND ?? '').not.toContain('/dev/null');
    } finally {
      await prepared.cleanup();
    }
  });
});
