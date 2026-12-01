import type { FastifyPluginAsync } from 'fastify';
import {
  credentialInputSchema,
  credentialUpdateSchema,
  sshKeyGenerateSchema,
  type CredentialMutationResult,
  type GeneratedSshKeyResult,
} from '../../shared/types.js';
import type { CredentialRecord, CredentialUpdatePayload } from '../db/types.js';
import {
  buildSecretData,
  decryptCredentialSecret,
  encryptCredentialSecret,
} from '../security/credentials.js';
import { deriveSshPublicKey, generateSshKey, type GeneratedSshKey } from '../security/ssh-key.js';
import type { SecretBox } from '../security/crypto.js';
import type { AppContext } from '../services/context.js';
import { errorMessage } from '../util.js';
import { mapCredentialDto } from './dto.js';
import { ApiError, notFound, parseIdParam } from './helpers.js';

export interface CredentialsRoutesOptions {
  ctx: AppContext;
}

interface StoredSshKey {
  privateKey: string;
  passphrase: string | null;
}

/** Read back the decrypted SSH material of an existing credential (if any). */
function readStoredSshKey(record: CredentialRecord, secretBox: SecretBox): StoredSshKey | null {
  try {
    const data = decryptCredentialSecret(secretBox, record.secretEnc);
    return data.kind === 'ssh_key'
      ? { privateKey: data.privateKey, passphrase: data.passphrase }
      : null;
  } catch {
    return null;
  }
}

export const credentialsRoutes: FastifyPluginAsync<CredentialsRoutesOptions> = async (app, opts) => {
  const { ctx } = opts;
  const { stores, secretBox } = ctx;

  app.get('/credentials', async () => ({
    credentials: stores.credentials.list().map(mapCredentialDto),
  }));

  app.post('/credentials', async (request, reply) => {
    const input = credentialInputSchema.parse(request.body ?? {});

    // SSH private keys: derive the public key + fingerprint for display/copy.
    // A key that cannot be parsed (bad format / wrong passphrase) is still
    // stored, but we warn the caller instead of failing the request.
    let publicKey: string | null = null;
    let fingerprint: string | null = null;
    let publicKeyWarning: string | null = null;
    if (input.type === 'ssh_key') {
      try {
        const derived = await deriveSshPublicKey(input.secret, input.passphrase);
        publicKey = derived.publicKey;
        fingerprint = derived.fingerprint;
      } catch (err) {
        publicKeyWarning = errorMessage(err);
      }
    }

    const secretEnc = encryptCredentialSecret(
      secretBox,
      buildSecretData({
        type: input.type,
        secret: input.secret,
        passphrase: input.passphrase,
        username: input.username,
      }),
    );
    const record = stores.credentials.create({
      name: input.name,
      type: input.type,
      username: input.username ?? null,
      secretEnc,
      publicKey,
      fingerprint,
    });
    const result: CredentialMutationResult = {
      credential: mapCredentialDto(record),
      publicKeyWarning,
    };
    return reply.code(201).send(result);
  });

  app.post('/credentials/generate-ssh-key', async (request, reply) => {
    const input = sshKeyGenerateSchema.parse(request.body ?? {});

    let generated: GeneratedSshKey;
    try {
      generated = await generateSshKey({
        keyType: input.keyType,
        bits: input.bits,
        passphrase: input.passphrase,
        comment: input.comment,
      });
    } catch (err) {
      throw new ApiError(500, 'keygen_failed', `生成 SSH 密钥失败：${errorMessage(err)}`);
    }

    // The private key is encrypted at rest and never returned by the API.
    const secretEnc = encryptCredentialSecret(
      secretBox,
      buildSecretData({
        type: 'ssh_key',
        secret: generated.privateKey,
        passphrase: input.passphrase,
      }),
    );
    const record = stores.credentials.create({
      name: input.name,
      type: 'ssh_key',
      username: null,
      secretEnc,
      publicKey: generated.publicKey,
      fingerprint: generated.fingerprint,
    });
    const result: GeneratedSshKeyResult = {
      credential: mapCredentialDto(record),
      publicKey: generated.publicKey,
      fingerprint: generated.fingerprint,
      keyType: input.keyType,
    };
    return reply.code(201).send(result);
  });

  app.put<{ Params: { id: string } }>('/credentials/:id', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) return notFound(reply, '凭据不存在');
    const current = stores.credentials.get(id);
    if (!current) return notFound(reply, '凭据不存在');

    const input = credentialUpdateSchema.parse(request.body ?? {});
    const nextType = input.type ?? current.type;
    if (
      current.type === 'https_token' &&
      nextType !== 'https_token' &&
      stores.giteaInstances.countUsingCredential(id) > 0
    ) {
      throw new ApiError(409, 'conflict', '该凭据正在被 Gitea 全盘备份实例使用，不能改为 SSH 密钥');
    }
    const newSecret = input.secret;
    const replacingSecret = newSecret !== undefined && newSecret.length > 0;

    // Switching between ssh_key and https_token changes the shape of the
    // encrypted secret. Reusing the old ciphertext would leave e.g. an SSH
    // private key behind an "https_token" credential (or vice versa), so a
    // fresh secret is mandatory in that case.
    if (input.type !== undefined && input.type !== current.type && !replacingSecret) {
      throw new ApiError(400, 'validation_error', '切换凭据类型时需同时提供新的密钥或令牌');
    }

    const patch: CredentialUpdatePayload = {};
    if (input.name !== undefined) patch.name = input.name;
    if (input.type !== undefined) patch.type = input.type;
    if (input.username !== undefined) patch.username = input.username ?? null;

    let publicKeyWarning: string | null = null;

    if (replacingSecret && newSecret !== undefined) {
      // Keep the existing passphrase unless a new one is supplied.
      const stored = readStoredSshKey(current, secretBox);
      const passphrase =
        input.passphrase !== undefined ? input.passphrase : (stored?.passphrase ?? null);
      patch.secretEnc = encryptCredentialSecret(
        secretBox,
        buildSecretData({
          type: nextType,
          secret: newSecret,
          passphrase,
          username: input.username !== undefined ? input.username : current.username,
        }),
      );

      if (nextType === 'ssh_key') {
        try {
          const derived = await deriveSshPublicKey(newSecret, passphrase);
          patch.publicKey = derived.publicKey;
          patch.fingerprint = derived.fingerprint;
        } catch (err) {
          // The old public key no longer matches the replaced private key:
          // clear it and let the UI show the warning.
          patch.publicKey = null;
          patch.fingerprint = null;
          publicKeyWarning = errorMessage(err);
        }
      } else {
        patch.publicKey = null;
        patch.fingerprint = null;
      }
    } else if (input.passphrase !== undefined) {
      // Passphrase-only change: re-encrypt the stored private key with the new
      // passphrase. Public key / fingerprint do not depend on the passphrase.
      const stored = readStoredSshKey(current, secretBox);
      if (nextType === 'ssh_key' && stored) {
        patch.secretEnc = encryptCredentialSecret(
          secretBox,
          buildSecretData({
            type: 'ssh_key',
            secret: stored.privateKey,
            passphrase: input.passphrase,
            username: current.username,
          }),
        );
      }
      if (nextType === 'https_token') {
        patch.publicKey = null;
        patch.fingerprint = null;
      }
    } else if (input.type === 'https_token') {
      // HTTPS credentials have no public key material.
      patch.publicKey = null;
      patch.fingerprint = null;
    }

    const updated = stores.credentials.update(id, patch);
    if (!updated) return notFound(reply, '凭据不存在');
    const result: CredentialMutationResult = {
      credential: mapCredentialDto(updated),
      publicKeyWarning,
    };
    return result;
  });

  app.delete<{ Params: { id: string } }>('/credentials/:id', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) return notFound(reply, '凭据不存在');
    if (!stores.credentials.get(id)) return notFound(reply, '凭据不存在');
    const unlinkedItems = stores.credentials.countItemsUsing(id);
    if (stores.giteaInstances.countUsingCredential(id) > 0) {
      throw new ApiError(409, 'conflict', '该凭据正在被 Gitea 全盘备份实例使用，请先修改或删除对应实例');
    }
    stores.credentials.delete(id);
    return { ok: true, unlinkedItems };
  });
};
