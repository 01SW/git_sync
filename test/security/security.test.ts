import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSecretData,
  decryptCredentialSecret,
  encryptCredentialSecret,
  resolveGitAuth,
} from '../../src/server/security/credentials.js';
import { SecretBox } from '../../src/server/security/crypto.js';
import { createSessionToken, hashPassword, hashToken, verifyPassword } from '../../src/server/security/password.js';

const boxes: string[] = [];

async function makeBox(): Promise<SecretBox> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-sec-'));
  boxes.push(dir);
  return SecretBox.fromConfig('test-secret-material', path.join(dir, 'secret.key'));
}

afterEach(() => {
  for (const dir of boxes.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('SecretBox', () => {
  it('round-trips values and produces unique ciphertexts', async () => {
    const box = await makeBox();
    const one = box.encrypt('hello 世界');
    const two = box.encrypt('hello 世界');
    expect(one).not.toBe(two);
    expect(box.decrypt(one)).toBe('hello 世界');
    expect(box.decrypt(two)).toBe('hello 世界');
  });

  it('rejects tampered ciphertext', async () => {
    const box = await makeBox();
    const enc = box.encrypt('secret');
    const parts = enc.split(':');
    const data = Buffer.from(parts[3]!, 'base64');
    data[0] = data[0]! ^ 0xff;
    parts[3] = data.toString('base64');
    expect(() => box.decrypt(parts.join(':'))).toThrow();
  });

  it('persists a generated key file and reuses it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-sec-'));
    boxes.push(dir);
    const keyFile = path.join(dir, 'secret.key');
    const a = await SecretBox.fromConfig(null, keyFile);
    const b = await SecretBox.fromConfig(null, keyFile);
    expect(b.decrypt(a.encrypt('value'))).toBe('value');
    const stat = fs.statSync(keyFile);
    expect(stat.mode & 0o777).toBe(0o600);
  });
});

describe('credential secrets', () => {
  it('encrypts and resolves SSH key auth', async () => {
    const box = await makeBox();
    const data = buildSecretData({ type: 'ssh_key', secret: '-----BEGIN KEY-----', passphrase: 'pw' });
    const enc = encryptCredentialSecret(box, data);
    expect(enc).not.toContain('BEGIN KEY');
    expect(decryptCredentialSecret(box, enc)).toEqual({
      kind: 'ssh_key',
      privateKey: '-----BEGIN KEY-----\n',
      passphrase: 'pw',
    });
    const auth = resolveGitAuth(
      {
        id: 1,
        name: 'k',
        type: 'ssh_key',
        username: null,
        secretEnc: enc,
        publicKey: null,
        fingerprint: null,
        createdAt: '',
        updatedAt: '',
      },
      box,
    );
    expect(auth).toEqual({ type: 'ssh_key', privateKey: '-----BEGIN KEY-----\n', passphrase: 'pw' });
  });

  it('resolves HTTPS token auth with default username', async () => {
    const box = await makeBox();
    const enc = encryptCredentialSecret(box, buildSecretData({ type: 'https_token', secret: 'tok' }));
    const auth = resolveGitAuth(
      {
        id: 2,
        name: 't',
        type: 'https_token',
        username: null,
        secretEnc: enc,
        publicKey: null,
        fingerprint: null,
        createdAt: '',
        updatedAt: '',
      },
      box,
    );
    expect(auth).toEqual({ type: 'https_token', username: 'oauth2', password: 'tok' });
  });
});

describe('password hashing', () => {
  it('verifies correct passwords and rejects wrong ones', async () => {
    const hash = await hashPassword('correct horse battery');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(hash).not.toContain('correct horse battery');
    await expect(verifyPassword(hash, 'correct horse battery')).resolves.toBe(true);
    await expect(verifyPassword(hash, 'wrong')).resolves.toBe(false);
    await expect(verifyPassword('garbage', 'wrong')).resolves.toBe(false);
  });

  it('creates session tokens with stable hashes', () => {
    const { token, hash } = createSessionToken();
    expect(token.length).toBeGreaterThan(20);
    expect(hash).toBe(hashToken(token));
    expect(hash).not.toBe(token);
  });
});
