import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';

/**
 * AES-256-GCM box used to encrypt credential material and the SMTP password
 * at rest. Key material comes from GIT_SYNC_SECRET or a generated key file.
 */
export class SecretBox {
  private readonly key: Buffer;

  constructor(key: Buffer) {
    if (key.length !== 32) {
      throw new Error('SecretBox key must be 32 bytes');
    }
    this.key = key;
  }

  static async fromConfig(secret: string | null, keyFile: string): Promise<SecretBox> {
    if (secret && secret.length > 0) {
      // Derive a fixed 32-byte key from the configured passphrase.
      return new SecretBox(createHash('sha256').update(secret).digest());
    }
    await fs.promises.mkdir(path.dirname(keyFile), { recursive: true });
    try {
      const raw = (await fs.promises.readFile(keyFile, 'utf8')).trim();
      const decoded = Buffer.from(raw, 'base64');
      if (decoded.length !== 32) throw new Error('invalid key file');
      return new SecretBox(decoded);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        throw new Error(`无法读取密钥文件 ${keyFile}: ${(err as Error).message}`);
      }
      const generated = randomBytes(32);
      await fs.promises.writeFile(keyFile, generated.toString('base64'), { mode: 0o600 });
      return new SecretBox(generated);
    }
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv(ALGORITHM, this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [VERSION, iv.toString('base64'), tag.toString('base64'), ciphertext.toString('base64')].join(':');
  }

  decrypt(payload: string): string {
    const parts = payload.split(':');
    if (parts.length !== 4 || parts[0] !== VERSION) {
      throw new Error('无法解密的密文格式');
    }
    const [, ivB64, tagB64, dataB64] = parts;
    const iv = Buffer.from(ivB64!, 'base64');
    const tag = Buffer.from(tagB64!, 'base64');
    const data = Buffer.from(dataB64!, 'base64');
    const decipher = createDecipheriv(ALGORITHM, this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  }
}
