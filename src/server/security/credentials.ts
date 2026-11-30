import type { CredentialRecord } from '../db/types.js';
import type { GitAuth } from '../git/types.js';
import { SecretBox } from './crypto.js';

/**
 * Credential storage format. The ciphertext stored in `credentials.secret_enc`
 * decrypts to JSON matching one of these shapes.
 */
export interface SshKeySecretData {
  kind: 'ssh_key';
  privateKey: string;
  passphrase: string | null;
}

export interface HttpsTokenSecretData {
  kind: 'https_token';
  username: string;
  password: string;
}

export type CredentialSecretData = SshKeySecretData | HttpsTokenSecretData;

export function buildSecretData(input: {
  type: 'ssh_key' | 'https_token';
  secret: string;
  passphrase?: string | null;
  username?: string | null;
}): CredentialSecretData {
  if (input.type === 'ssh_key') {
    return {
      kind: 'ssh_key',
      privateKey: input.secret.trimEnd() + '\n',
      passphrase: input.passphrase && input.passphrase.length > 0 ? input.passphrase : null,
    };
  }
  return {
    kind: 'https_token',
    username: input.username && input.username.length > 0 ? input.username : 'oauth2',
    password: input.secret,
  };
}

export function encryptCredentialSecret(box: SecretBox, data: CredentialSecretData): string {
  return box.encrypt(JSON.stringify(data));
}

export function decryptCredentialSecret(box: SecretBox, ciphertext: string): CredentialSecretData {
  const parsed = JSON.parse(box.decrypt(ciphertext)) as CredentialSecretData;
  if (parsed.kind !== 'ssh_key' && parsed.kind !== 'https_token') {
    throw new Error('凭据数据格式无法识别');
  }
  return parsed;
}

/** Convert a stored credential into engine auth material. */
export function resolveGitAuth(credential: CredentialRecord, box: SecretBox): GitAuth {
  const data = decryptCredentialSecret(box, credential.secretEnc);
  if (data.kind === 'ssh_key') {
    return { type: 'ssh_key', privateKey: data.privateKey, passphrase: data.passphrase };
  }
  return {
    type: 'https_token',
    username: credential.username ?? data.username,
    password: data.password,
  };
}
