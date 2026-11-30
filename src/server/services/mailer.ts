import nodemailer from 'nodemailer';
import type { AppConfig } from '../config.js';
import type { Stores } from '../db/stores.js';
import type { SecretBox } from '../security/crypto.js';
import { errorMessage } from '../util.js';

/** A plain text e-mail to be delivered through the configured SMTP server. */
export interface MailMessage {
  to: string[];
  subject: string;
  text: string;
}

export interface MailResult {
  ok: boolean;
  error?: string;
}

export interface Mailer {
  /** Send a plain text e-mail using the current SMTP settings. */
  send(message: MailMessage): Promise<MailResult>;
  /** Send the "测试邮件" used by the settings page. */
  sendTest(to: string[]): Promise<MailResult>;
}

export interface MailerDeps {
  config: AppConfig;
  stores: Stores;
  secretBox: SecretBox;
}

const CONNECT_TIMEOUT_MS = 15_000;
const GREETING_TIMEOUT_MS = 15_000;
const SOCKET_TIMEOUT_MS = 20_000;

/**
 * Create the SMTP mailer. Settings are read on every send so changes made in
 * the UI take effect immediately, without a restart.
 */
export function createMailer(deps: MailerDeps): Mailer {
  const { stores, secretBox } = deps;

  async function deliver(message: MailMessage): Promise<MailResult> {
    const smtp = stores.settings.getSmtp();
    if (!smtp.host) {
      return { ok: false, error: 'SMTP 未配置' };
    }
    const recipients = Array.from(
      new Set(
        message.to
          .map((value) => value.trim())
          .filter((value) => value.length > 0),
      ),
    );
    if (recipients.length === 0) {
      return { ok: false, error: '收件人为空' };
    }

    let password = '';
    if (smtp.passwordEnc) {
      try {
        password = secretBox.decrypt(smtp.passwordEnc);
      } catch (err) {
        return { ok: false, error: `SMTP 密码解密失败：${errorMessage(err)}` };
      }
    }

    const transport = nodemailer.createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: smtp.secure,
      auth: smtp.user ? { user: smtp.user, pass: password } : undefined,
      connectionTimeout: CONNECT_TIMEOUT_MS,
      greetingTimeout: GREETING_TIMEOUT_MS,
      socketTimeout: SOCKET_TIMEOUT_MS,
    });

    try {
      await transport.sendMail({
        // Prefer configured sender/user; fall back to a valid local address so
        // SMTP servers do not reject the message with "No sender".
        from: smtp.from || smtp.user || 'git-sync@localhost',
        to: recipients.join(', '),
        subject: message.subject,
        text: message.text,
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    } finally {
      transport.close();
    }
  }

  return {
    send: deliver,
    sendTest(to: string[]): Promise<MailResult> {
      return deliver({
        to,
        subject: '[Git Sync] 测试邮件',
        text: [
          '这是一封来自 Git Sync 的测试邮件。',
          '',
          '如果你收到了这封邮件，说明 SMTP 配置正确，失败告警与恢复通知可以正常发送。',
          '',
          '—— 本邮件由 Git Sync 自动发送，请勿直接回复。',
        ].join('\n'),
      });
    },
  };
}
