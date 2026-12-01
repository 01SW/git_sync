/** Per-run log sink: capped text for SQLite + a larger on-disk log file. */
import { createWriteStream } from 'node:fs';
import type { WriteStream } from 'node:fs';
import fs from 'node:fs';
import path from 'node:path';
import { redactForLog } from '../git/util.js';

export interface GiteaRunLog {
  readonly filePath: string | null;
  readonly fileBytes: number;
  add(line: string): void;
  setSecrets(secrets: readonly (string | null | undefined)[]): void;
  text(): string;
  close(): Promise<void>;
}

export interface GiteaRunLogOptions {
  /** Absolute path; null disables file logging (tests). */
  filePath: string | null;
  maxDbBytes?: number;
  maxFileBytes?: number;
}

const DEFAULT_MAX_DB_BYTES = 200 * 1024;
const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;

export function createGiteaRunLog(options: GiteaRunLogOptions): GiteaRunLog {
  const maxDbBytes = options.maxDbBytes ?? DEFAULT_MAX_DB_BYTES;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const lines: string[] = [];
  let dbBytes = 0;
  let dbTruncated = false;
  let secrets: (string | null | undefined)[] = [];

  let stream: WriteStream | null = null;
  let streamFailed = false;
  let fileTruncated = false;
  let fileBytes = 0;
  const filePath = options.filePath;

  if (filePath) {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      stream = createWriteStream(filePath, { flags: 'a', mode: 0o600 });
      stream.on('error', () => {
        streamFailed = true;
      });
    } catch {
      streamFailed = true;
      stream = null;
    }
  }

  function writeFile(text: string): void {
    if (!stream || streamFailed || fileTruncated) return;
    const size = Buffer.byteLength(text, 'utf8');
    if (fileBytes + size > maxFileBytes) {
      fileTruncated = true;
      stream.write('\n...[日志文件超过大小上限，后续输出已省略]...\n');
      return;
    }
    fileBytes += size;
    stream.write(text);
  }

  function addLine(raw: string): void {
    const text = redactForLog(raw, secrets);
    const line = text.endsWith('\n') ? text : `${text}\n`;
    if (!dbTruncated) {
      const size = Buffer.byteLength(line, 'utf8');
      if (dbBytes + size > maxDbBytes) {
        dbTruncated = true;
        lines.push('...[日志已超过 200KB，后续输出已省略]...\n');
      } else {
        dbBytes += size;
        lines.push(line);
      }
    }
    writeFile(line);
  }

  return {
    get filePath() {
      return stream ? filePath : null;
    },
    get fileBytes() {
      return fileBytes;
    },
    add(line: string): void {
      for (const part of line.split(/\r?\n/)) addLine(part);
    },
    setSecrets(next): void {
      secrets = [...next];
    },
    text(): string {
      return lines.join('');
    },
    close(): Promise<void> {
      if (!stream) return Promise.resolve();
      const current = stream;
      stream = null;
      return new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          resolve();
        };
        current.once('finish', finish);
        current.once('close', finish);
        current.once('error', finish);
        current.end(finish);
        // A stuck file stream must never block the run forever.
        const timer = setTimeout(finish, 5000);
        timer.unref?.();
      });
    },
  };
}
