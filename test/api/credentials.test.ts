import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  CredentialDto,
  CredentialMutationResult,
  GeneratedSshKeyResult,
  ItemDto,
} from '../../src/shared/types.js';
import { decryptCredentialSecret } from '../../src/server/security/credentials.js';
import { generateSshKey } from '../../src/server/security/ssh-key.js';
import {
  authHeaders,
  createSession,
  createTestHarness,
  TEST_PASSWORD,
  type TestHarness,
} from './helpers.js';

/** Deliberately invalid OpenSSH key material. */
const INVALID_PRIVATE_KEY =
  '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3NzaC1yc2E\n-----END OPENSSH PRIVATE KEY-----';

/** Compare only the key type + base64 body (comments differ between tools). */
function keyBody(publicKey: string | null | undefined): string {
  return (publicKey ?? '').trim().split(/\s+/).slice(0, 2).join(' ');
}

describe('凭据 API', () => {
  let h: TestHarness;
  let cookie: string;

  beforeEach(async () => {
    h = await createTestHarness({ adminPassword: TEST_PASSWORD });
    cookie = await createSession(h);
  });

  afterEach(async () => {
    await h.cleanup();
  });

  async function createCredential(
    payload: Record<string, unknown> = {},
  ): Promise<CredentialMutationResult> {
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/credentials',
      headers: authHeaders(cookie),
      payload: {
        name: 'github-key',
        type: 'ssh_key',
        username: null,
        secret: INVALID_PRIVATE_KEY,
        passphrase: 'secret-pass',
        ...payload,
      },
    });
    expect(response.statusCode).toBe(201);
    return response.json() as CredentialMutationResult;
  }

  async function listCredentials(): Promise<CredentialDto[]> {
    const response = await h.app.inject({
      method: 'GET',
      url: '/api/credentials',
      headers: authHeaders(cookie),
    });
    expect(response.statusCode).toBe(200);
    return (response.json() as { credentials: CredentialDto[] }).credentials;
  }

  async function generateCredential(payload: Record<string, unknown>): Promise<GeneratedSshKeyResult> {
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/credentials/generate-ssh-key',
      headers: authHeaders(cookie),
      payload,
    });
    expect(response.statusCode).toBe(201);
    return response.json() as GeneratedSshKeyResult;
  }

  /* ---------------------------------------------------------------- */
  /* POST /api/credentials                                             */
  /* ---------------------------------------------------------------- */

  it('无法解析的 SSH 私钥仍会保存，但只返回警告且 publicKey 为 null', async () => {
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/credentials',
      headers: authHeaders(cookie),
      payload: { name: 'github-key', type: 'ssh_key', secret: INVALID_PRIVATE_KEY },
    });
    expect(response.statusCode).toBe(201);
    expect(response.body).not.toContain('BEGIN OPENSSH PRIVATE KEY');
    const result = response.json() as CredentialMutationResult;
    expect(result.credential.name).toBe('github-key');
    expect(result.credential.type).toBe('ssh_key');
    expect(result.credential.hasSecret).toBe(true);
    expect(result.credential.publicKey).toBeNull();
    expect(result.credential.fingerprint).toBeNull();
    expect(result.publicKeyWarning).toBeTruthy();
    expect(typeof result.publicKeyWarning).toBe('string');
    expect(result.credential.username).toBeNull();
    expect('secret' in result.credential).toBe(false);
    expect('secretEnc' in result.credential).toBe(false);

    // Persisted record also has no public key material.
    const record = h.ctx.stores.credentials.get(result.credential.id);
    expect(record?.publicKey).toBeNull();
    expect(record?.fingerprint).toBeNull();
  });

  it('合法 SSH 私钥会自动推导公钥与指纹', async () => {
    const generated = await generateSshKey({ keyType: 'ed25519', comment: 'git-sync-test' });
    const result = await createCredential({
      secret: generated.privateKey,
      passphrase: null,
    });
    expect(result.publicKeyWarning).toBeNull();
    expect(result.credential.publicKey).not.toBeNull();
    expect(result.credential.publicKey!.startsWith('ssh-ed25519 ')).toBe(true);
    expect(keyBody(result.credential.publicKey)).toBe(keyBody(generated.publicKey));
    expect(result.credential.fingerprint).toBe(generated.fingerprint);
    expect(result.credential.fingerprint!.startsWith('SHA256:')).toBe(true);

    // Stored record + list endpoint expose the same public material.
    const record = h.ctx.stores.credentials.get(result.credential.id);
    expect(keyBody(record?.publicKey)).toBe(keyBody(generated.publicKey));
    expect(record?.fingerprint).toBe(generated.fingerprint);

    const listed = (await listCredentials()).find((entry) => entry.id === result.credential.id);
    expect(keyBody(listed?.publicKey)).toBe(keyBody(generated.publicKey));
    expect(listed?.fingerprint).toBe(generated.fingerprint);

    // The encrypted secret still round-trips.
    const data = decryptCredentialSecret(h.ctx.secretBox, record!.secretEnc);
    expect(data.kind).toBe('ssh_key');
    if (data.kind === 'ssh_key') {
      expect(data.privateKey).toContain('BEGIN OPENSSH PRIVATE KEY');
      expect(data.passphrase).toBeNull();
    }
  });

  it('SSH 私钥口令错误时仍保存，但返回警告且无公钥', async () => {
    const generated = await generateSshKey({ keyType: 'ed25519', passphrase: 'right-pass' });
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/credentials',
      headers: authHeaders(cookie),
      payload: { name: 'wrong-pass-key', type: 'ssh_key', secret: generated.privateKey, passphrase: 'wrong-pass' },
    });
    expect(response.statusCode).toBe(201);
    const result = response.json() as CredentialMutationResult;
    expect(result.publicKeyWarning).toBeTruthy();
    expect(result.credential.publicKey).toBeNull();
    expect(result.credential.fingerprint).toBeNull();
    expect(result.credential.hasSecret).toBe(true);
    expect(h.ctx.stores.credentials.get(result.credential.id)?.publicKey).toBeNull();
  });

  it('https_token 凭据保存用户名，publicKey/fingerprint 为 null', async () => {
    const result = await createCredential({
      name: 'gitlab-token',
      type: 'https_token',
      username: 'oauth2',
      secret: 'glpat-xxxx',
      passphrase: null,
    });
    expect(result.credential.type).toBe('https_token');
    expect(result.credential.username).toBe('oauth2');
    expect(result.credential.publicKey).toBeNull();
    expect(result.credential.fingerprint).toBeNull();
    expect(result.publicKeyWarning).toBeNull();

    const listed = (await listCredentials()).find((entry) => entry.id === result.credential.id);
    expect(listed?.username).toBe('oauth2');
    expect(listed?.hasSecret).toBe(true);
    expect(listed?.publicKey).toBeNull();
  });

  /* ---------------------------------------------------------------- */
  /* PUT /api/credentials/:id                                          */
  /* ---------------------------------------------------------------- */

  it('更新时不传 secret 保留原密文与公钥', async () => {
    const generated = await generateSshKey({ keyType: 'ed25519' });
    const created = await createCredential({ secret: generated.privateKey, passphrase: 'pp' });

    const renamed = await h.app.inject({
      method: 'PUT',
      url: `/api/credentials/${created.credential.id}`,
      headers: authHeaders(cookie),
      payload: { name: 'github-key-2' },
    });
    expect(renamed.statusCode).toBe(200);
    const renamedResult = renamed.json() as CredentialMutationResult;
    expect(renamedResult.credential.name).toBe('github-key-2');
    expect(renamedResult.credential.hasSecret).toBe(true);
    expect(renamedResult.publicKeyWarning).toBeNull();
    expect(keyBody(renamedResult.credential.publicKey)).toBe(keyBody(generated.publicKey));

    const original = h.ctx.stores.credentials.get(created.credential.id)!;
    const originalData = decryptCredentialSecret(h.ctx.secretBox, original.secretEnc);
    expect(originalData.kind).toBe('ssh_key');
    if (originalData.kind === 'ssh_key') {
      expect(originalData.passphrase).toBe('pp');
    }
  });

  it('替换 SSH 私钥时重新推导公钥；非法私钥清空公钥并警告', async () => {
    const first = await generateSshKey({ keyType: 'ed25519' });
    const created = await createCredential({ secret: first.privateKey, passphrase: 'keep-me' });
    const second = await generateSshKey({ keyType: 'ed25519' });

    const replaced = await h.app.inject({
      method: 'PUT',
      url: `/api/credentials/${created.credential.id}`,
      headers: authHeaders(cookie),
      payload: { secret: second.privateKey },
    });
    expect(replaced.statusCode).toBe(200);
    const replacedResult = replaced.json() as CredentialMutationResult;
    expect(replacedResult.publicKeyWarning).toBeNull();
    expect(keyBody(replacedResult.credential.publicKey)).toBe(keyBody(second.publicKey));
    expect(replacedResult.credential.fingerprint).toBe(second.fingerprint);

    const record = h.ctx.stores.credentials.get(created.credential.id)!;
    const data = decryptCredentialSecret(h.ctx.secretBox, record.secretEnc);
    expect(data.kind).toBe('ssh_key');
    if (data.kind === 'ssh_key') {
      expect(data.privateKey).toContain('BEGIN OPENSSH PRIVATE KEY');
      // Passphrase from the previous version is kept when not supplied.
      expect(data.passphrase).toBe('keep-me');
    }

    const invalid = await h.app.inject({
      method: 'PUT',
      url: `/api/credentials/${created.credential.id}`,
      headers: authHeaders(cookie),
      payload: { secret: INVALID_PRIVATE_KEY },
    });
    expect(invalid.statusCode).toBe(200);
    const invalidResult = invalid.json() as CredentialMutationResult;
    expect(invalidResult.publicKeyWarning).toBeTruthy();
    expect(invalidResult.credential.publicKey).toBeNull();
    expect(invalidResult.credential.fingerprint).toBeNull();
    expect(h.ctx.stores.credentials.get(created.credential.id)?.publicKey).toBeNull();
  });

  it('仅更新 passphrase 时保留私钥与公钥', async () => {
    const generated = await generateSshKey({ keyType: 'ed25519', passphrase: 'old-pass' });
    const created = await createCredential({
      secret: generated.privateKey,
      passphrase: 'old-pass',
    });
    expect(created.publicKeyWarning).toBeNull();

    const updated = await h.app.inject({
      method: 'PUT',
      url: `/api/credentials/${created.credential.id}`,
      headers: authHeaders(cookie),
      payload: { passphrase: 'new-pass' },
    });
    expect(updated.statusCode).toBe(200);
    const updatedResult = updated.json() as CredentialMutationResult;
    expect(updatedResult.publicKeyWarning).toBeNull();
    expect(keyBody(updatedResult.credential.publicKey)).toBe(keyBody(generated.publicKey));

    const record = h.ctx.stores.credentials.get(created.credential.id)!;
    const data = decryptCredentialSecret(h.ctx.secretBox, record.secretEnc);
    expect(data.kind).toBe('ssh_key');
    if (data.kind === 'ssh_key') {
      expect(data.passphrase).toBe('new-pass');
      expect(data.privateKey).toContain('BEGIN OPENSSH PRIVATE KEY');
    }
  });

  it('改为 https_token 时清空 publicKey/fingerprint', async () => {
    const generated = await generateSshKey({ keyType: 'ed25519' });
    const created = await createCredential({ secret: generated.privateKey, passphrase: null });
    expect(created.credential.publicKey).not.toBeNull();

    const converted = await h.app.inject({
      method: 'PUT',
      url: `/api/credentials/${created.credential.id}`,
      headers: authHeaders(cookie),
      payload: { type: 'https_token', username: 'oauth2', secret: 'glpat-token' },
    });
    expect(converted.statusCode).toBe(200);
    const result = converted.json() as CredentialMutationResult;
    expect(result.publicKeyWarning).toBeNull();
    expect(result.credential.type).toBe('https_token');
    expect(result.credential.username).toBe('oauth2');
    expect(result.credential.publicKey).toBeNull();
    expect(result.credential.fingerprint).toBeNull();

    const record = h.ctx.stores.credentials.get(created.credential.id)!;
    expect(record.publicKey).toBeNull();
    expect(record.fingerprint).toBeNull();
    const data = decryptCredentialSecret(h.ctx.secretBox, record.secretEnc);
    expect(data.kind).toBe('https_token');
  });

  /* ---------------------------------------------------------------- */
  /* POST /api/credentials/generate-ssh-key                            */
  /* ---------------------------------------------------------------- */

  it('生成 ed25519 密钥：返回公钥/指纹且绝不返回私钥', async () => {
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/credentials/generate-ssh-key',
      headers: authHeaders(cookie),
      payload: { name: 'gitlab-deploy-key', keyType: 'ed25519', comment: 'git-sync@test' },
    });
    expect(response.statusCode).toBe(201);
    const result = response.json() as GeneratedSshKeyResult;

    expect(result.keyType).toBe('ed25519');
    expect(result.publicKey.startsWith('ssh-ed25519 ')).toBe(true);
    expect(result.publicKey).toContain('git-sync@test');
    expect(result.fingerprint.startsWith('SHA256:')).toBe(true);
    expect(result.credential.name).toBe('gitlab-deploy-key');
    expect(result.credential.type).toBe('ssh_key');
    expect(result.credential.hasSecret).toBe(true);
    expect(result.credential.publicKey).toBe(result.publicKey);
    expect(result.credential.fingerprint).toBe(result.fingerprint);

    // Never leak the private key in the response body.
    expect(response.body).not.toContain('PRIVATE KEY');
    expect(response.body).not.toContain('BEGIN OPENSSH');

    // The private key is stored encrypted and can be decrypted server-side.
    const record = h.ctx.stores.credentials.get(result.credential.id)!;
    expect(record.publicKey).toBe(result.publicKey);
    const data = decryptCredentialSecret(h.ctx.secretBox, record.secretEnc);
    expect(data.kind).toBe('ssh_key');
    if (data.kind === 'ssh_key') {
      expect(data.privateKey).toContain('BEGIN OPENSSH PRIVATE KEY');
      expect(data.passphrase).toBeNull();
    }

    // Listed for the UI (public key copyable, no secret).
    const listed = (await listCredentials()).find((entry) => entry.id === result.credential.id);
    expect(listed?.publicKey).toBe(result.publicKey);
    expect(listed?.fingerprint).toBe(result.fingerprint);
  });

  it('生成带口令的 rsa 2048 密钥', async () => {
    const result = await generateCredential({
      name: 'rsa-deploy-key',
      keyType: 'rsa',
      bits: 2048,
      passphrase: 'rsa-pass',
    });
    expect(result.keyType).toBe('rsa');
    expect(result.publicKey.startsWith('ssh-rsa ')).toBe(true);
    expect(result.fingerprint.startsWith('SHA256:')).toBe(true);

    const record = h.ctx.stores.credentials.get(result.credential.id)!;
    const data = decryptCredentialSecret(h.ctx.secretBox, record.secretEnc);
    expect(data.kind).toBe('ssh_key');
    if (data.kind === 'ssh_key') {
      expect(data.passphrase).toBe('rsa-pass');
      expect(data.privateKey).toContain('BEGIN OPENSSH PRIVATE KEY');
    }
  });

  it('generate-ssh-key 校验失败返回 400、未登录返回 401', async () => {
    const invalidType = await h.app.inject({
      method: 'POST',
      url: '/api/credentials/generate-ssh-key',
      headers: authHeaders(cookie),
      payload: { name: 'bad', keyType: 'dsa' },
    });
    expect(invalidType.statusCode).toBe(400);
    expect((invalidType.json() as { error: string }).error).toBe('validation_error');

    const invalidBits = await h.app.inject({
      method: 'POST',
      url: '/api/credentials/generate-ssh-key',
      headers: authHeaders(cookie),
      payload: { name: 'bad', keyType: 'rsa', bits: 1024 },
    });
    expect(invalidBits.statusCode).toBe(400);

    const unauthenticated = await h.app.inject({
      method: 'POST',
      url: '/api/credentials/generate-ssh-key',
      payload: { name: 'bad', keyType: 'ed25519' },
    });
    expect(unauthenticated.statusCode).toBe(401);
  });

  it('ssh-keygen 不可用时返回 500 keygen_failed', async () => {
    const originalPath = process.env.PATH;
    process.env.PATH = '/nonexistent-path-for-keygen-test';
    try {
      const response = await h.app.inject({
        method: 'POST',
        url: '/api/credentials/generate-ssh-key',
        headers: authHeaders(cookie),
        payload: { name: 'no-keygen', keyType: 'ed25519' },
      });
      expect(response.statusCode).toBe(500);
      const body = response.json() as { error: string; message: string };
      expect(body.error).toBe('keygen_failed');
      expect(body.message).toContain('ssh-keygen');
    } finally {
      process.env.PATH = originalPath;
    }
  });

  /* ---------------------------------------------------------------- */
  /* Delete / validation                                               */
  /* ---------------------------------------------------------------- */

  it('删除被引用的凭据会解除同步项引用', async () => {
    const created = await createCredential({ secret: INVALID_PRIVATE_KEY });
    const itemResponse = await h.app.inject({
      method: 'POST',
      url: '/api/items',
      headers: authHeaders(cookie),
      payload: {
        name: 'blog-sync',
        sourceUrl: 'git@github.com:me/blog.git',
        targetUrl: null,
        branches: '*',
        intervalSeconds: 300,
        sourceCredentialId: created.credential.id,
        targetCredentialId: null,
      },
    });
    expect(itemResponse.statusCode).toBe(201);
    const item = (itemResponse.json() as { item: ItemDto }).item;
    expect(item.sourceCredentialId).toBe(created.credential.id);
    expect(item.sourceCredentialName).toBe('github-key');

    const deleted = await h.app.inject({
      method: 'DELETE',
      url: `/api/credentials/${created.credential.id}`,
      headers: authHeaders(cookie),
    });
    expect(deleted.statusCode).toBe(200);
    const deletedBody = deleted.json() as { ok: boolean; unlinkedItems: number };
    expect(deletedBody.ok).toBe(true);
    expect(deletedBody.unlinkedItems).toBe(1);

    const refreshed = await h.app.inject({
      method: 'GET',
      url: `/api/items/${item.id}`,
      headers: authHeaders(cookie),
    });
    const refreshedItem = (refreshed.json() as { item: ItemDto }).item;
    expect(refreshedItem.sourceCredentialId).toBeNull();
    expect(refreshedItem.sourceCredentialName).toBeNull();
  });

  it('校验失败与 404', async () => {
    const invalid = await h.app.inject({
      method: 'POST',
      url: '/api/credentials',
      headers: authHeaders(cookie),
      payload: { name: 'x', type: 'invalid', secret: 'abc' },
    });
    expect(invalid.statusCode).toBe(400);
    expect((invalid.json() as { error: string }).error).toBe('validation_error');

    const emptySecret = await h.app.inject({
      method: 'POST',
      url: '/api/credentials',
      headers: authHeaders(cookie),
      payload: { name: 'x', type: 'ssh_key', secret: '' },
    });
    expect(emptySecret.statusCode).toBe(400);

    const missingUpdate = await h.app.inject({
      method: 'PUT',
      url: '/api/credentials/9999',
      headers: authHeaders(cookie),
      payload: { name: 'nope' },
    });
    expect(missingUpdate.statusCode).toBe(404);

    const missingDelete = await h.app.inject({
      method: 'DELETE',
      url: '/api/credentials/9999',
      headers: authHeaders(cookie),
    });
    expect(missingDelete.statusCode).toBe(404);
  });
});
