import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SettingsDto } from '../../src/shared/types.js';
import {
  authHeaders,
  createSession,
  createTestHarness,
  TEST_PASSWORD,
  type TestHarness,
} from './helpers.js';

describe('设置 API', () => {
  let h: TestHarness;
  let cookie: string;

  beforeEach(async () => {
    h = await createTestHarness({ adminPassword: TEST_PASSWORD });
    cookie = await createSession(h);
  });

  afterEach(async () => {
    await h.cleanup();
  });

  async function getSettings(): Promise<SettingsDto> {
    const response = await h.app.inject({
      method: 'GET',
      url: '/api/settings',
      headers: authHeaders(cookie),
    });
    expect(response.statusCode).toBe(200);
    return response.json() as SettingsDto;
  }

  async function updateSettings(payload: Record<string, unknown>): Promise<SettingsDto> {
    const response = await h.app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: authHeaders(cookie),
      payload,
    });
    expect(response.statusCode).toBe(200);
    return response.json() as SettingsDto;
  }

  it('GET 返回默认设置与运行时字段', async () => {
    const settings = await getSettings();
    expect(settings.smtp).toEqual({
      host: '',
      port: 587,
      secure: false,
      user: '',
      from: '',
      hasPassword: false,
    });
    expect(settings.defaultAlertEmails).toBe('');
    expect(settings.alertCooldownMinutes).toBe(30);
    expect(settings.recoveryEmailEnabled).toBe(true);
    expect(settings.maxConcurrentRuns).toBe(2);
    expect(settings.runRetentionDays).toBe(30);
    expect(settings.gitTimeoutSeconds).toBe(600);
    expect(settings.dataDir).toBe(h.config.dataDir);
    expect(settings.version).toBe('0.1.0');
    expect(settings.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(settings.schedulerRunning).toBe(false);
    expect(settings.queueSize).toBe(0);
    expect(settings.runningCount).toBe(0);
  });

  it('更新 SMTP：密码只写不回显，可保留与清除', async () => {
    const updated = await updateSettings({
      smtp: {
        host: 'smtp.example.com',
        port: 465,
        secure: true,
        user: 'alert@example.com',
        from: 'git-sync <alert@example.com>',
        password: 'super-secret-smtp',
      },
    });
    expect(updated.smtp.host).toBe('smtp.example.com');
    expect(updated.smtp.port).toBe(465);
    expect(updated.smtp.secure).toBe(true);
    expect(updated.smtp.user).toBe('alert@example.com');
    expect(updated.smtp.hasPassword).toBe(true);

    const raw = await h.app.inject({
      method: 'GET',
      url: '/api/settings',
      headers: authHeaders(cookie),
    });
    expect(raw.body).not.toContain('super-secret-smtp');

    const stored = h.ctx.stores.settings.getSmtp();
    expect(stored.passwordEnc).toBeTruthy();
    expect(h.ctx.secretBox.decrypt(stored.passwordEnc!)).toBe('super-secret-smtp');

    // Omitting the password keeps it.
    const kept = await updateSettings({ smtp: { host: 'smtp2.example.com' } });
    expect(kept.smtp.host).toBe('smtp2.example.com');
    expect(kept.smtp.hasPassword).toBe(true);

    // clearPassword removes it.
    const cleared = await updateSettings({ smtp: { clearPassword: true } });
    expect(cleared.smtp.hasPassword).toBe(false);
  });

  it('更新常规设置并允许清空默认告警邮箱', async () => {
    const updated = await updateSettings({
      defaultAlertEmails: 'ops@example.com, dev@example.com',
      alertCooldownMinutes: 10,
      recoveryEmailEnabled: false,
      maxConcurrentRuns: 3,
      runRetentionDays: 7,
      gitTimeoutSeconds: 120,
    });
    expect(updated.defaultAlertEmails).toBe('ops@example.com, dev@example.com');
    expect(updated.alertCooldownMinutes).toBe(10);
    expect(updated.recoveryEmailEnabled).toBe(false);
    expect(updated.maxConcurrentRuns).toBe(3);
    expect(updated.runRetentionDays).toBe(7);
    expect(updated.gitTimeoutSeconds).toBe(120);

    const cleared = await updateSettings({ defaultAlertEmails: '' });
    expect(cleared.defaultAlertEmails).toBe('');
  });

  it('设置校验失败返回 400', async () => {
    const response = await h.app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: authHeaders(cookie),
      payload: { maxConcurrentRuns: 99 },
    });
    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe('validation_error');
  });

  it('SMTP 未配置时测试邮件返回 400 smtp_not_configured', async () => {
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/settings/test-email',
      headers: authHeaders(cookie),
      payload: { to: 'ops@example.com' },
    });
    expect(response.statusCode).toBe(400);
    const body = response.json() as { error: string; message: string };
    expect(body.error).toBe('smtp_not_configured');
    expect(body.message).toBe('请先配置 SMTP 服务器');
  });

  it('测试邮件发送成功返回收件人信息', async () => {
    await updateSettings({
      smtp: { host: 'smtp.example.com', port: 587, user: 'alert@example.com' },
    });
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/settings/test-email',
      headers: authHeaders(cookie),
      payload: { to: 'ops@example.com' },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { ok: boolean; message: string };
    expect(body.ok).toBe(true);
    expect(body.message).toContain('ops@example.com');
    expect(h.mailer.sent).toHaveLength(1);
    expect(h.mailer.sent[0]!.to).toEqual(['ops@example.com']);
  });

  it('测试邮件缺省使用默认告警邮箱', async () => {
    await updateSettings({
      smtp: { host: 'smtp.example.com' },
      defaultAlertEmails: 'a@example.com, b@example.com',
    });
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/settings/test-email',
      headers: authHeaders(cookie),
      payload: {},
    });
    expect(response.statusCode).toBe(200);
    expect(h.mailer.sent[0]!.to).toEqual(['a@example.com', 'b@example.com']);
  });

  it('测试邮件发送失败返回 502 smtp_send_failed', async () => {
    await updateSettings({ smtp: { host: 'smtp.example.com' } });
    h.mailer.setResult({ ok: false, error: '认证失败：535 Authentication failed' });

    const response = await h.app.inject({
      method: 'POST',
      url: '/api/settings/test-email',
      headers: authHeaders(cookie),
      payload: { to: 'ops@example.com' },
    });
    expect(response.statusCode).toBe(502);
    const body = response.json() as { error: string; message: string };
    expect(body.error).toBe('smtp_send_failed');
    expect(body.message).toContain('认证失败');
  });
});
