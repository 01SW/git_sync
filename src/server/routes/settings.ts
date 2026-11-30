import type { FastifyPluginAsync } from 'fastify';
import {
  isValidEmail,
  settingsInputSchema,
  testEmailSchema,
  type SettingsDto,
} from '../../shared/types.js';
import type { GeneralSettings, SmtpConfig } from '../db/types.js';
import type { AppContext } from '../services/context.js';
import { splitList } from '../util.js';
import { ApiError } from './helpers.js';

export interface SettingsRoutesOptions {
  ctx: AppContext;
}

export function buildSettingsDto(ctx: AppContext): SettingsDto {
  const smtp = ctx.stores.settings.getSmtp();
  const general = ctx.stores.settings.getGeneral();
  const stats = ctx.syncService.getStats();
  return {
    smtp: {
      host: smtp.host,
      port: smtp.port,
      secure: smtp.secure,
      user: smtp.user,
      from: smtp.from,
      hasPassword: smtp.passwordEnc !== null,
    },
    defaultAlertEmails: general.defaultAlertEmails,
    alertCooldownMinutes: general.alertCooldownMinutes,
    recoveryEmailEnabled: general.recoveryEmailEnabled,
    maxConcurrentRuns: general.maxConcurrentRuns,
    runRetentionDays: general.runRetentionDays,
    gitTimeoutSeconds: general.gitTimeoutSeconds,
    dataDir: ctx.config.dataDir,
    version: ctx.config.version,
    uptimeSeconds: Math.floor(process.uptime()),
    schedulerRunning: ctx.scheduler.isRunning(),
    queueSize: stats.queueSize,
    runningCount: stats.runningCount,
  };
}

export const settingsRoutes: FastifyPluginAsync<SettingsRoutesOptions> = async (app, opts) => {
  const { ctx } = opts;
  const { stores, secretBox } = ctx;

  app.get('/settings', async () => buildSettingsDto(ctx));

  app.put('/settings', async (request) => {
    const input = settingsInputSchema.parse(request.body ?? {});

    if (input.smtp) {
      const patch: Partial<SmtpConfig> = {};
      const smtp = input.smtp;
      if (smtp.host !== undefined) patch.host = smtp.host;
      if (smtp.port !== undefined) patch.port = smtp.port;
      if (smtp.secure !== undefined) patch.secure = smtp.secure;
      if (smtp.user !== undefined) patch.user = smtp.user;
      if (smtp.from !== undefined) patch.from = smtp.from;
      if (smtp.clearPassword === true) {
        patch.passwordEnc = null;
      } else if (smtp.password !== undefined && smtp.password.length > 0) {
        patch.passwordEnc = secretBox.encrypt(smtp.password);
      }
      if (Object.keys(patch).length > 0) stores.settings.updateSmtp(patch);
    }

    const generalPatch: Partial<GeneralSettings> = {};
    if (input.defaultAlertEmails !== undefined) {
      generalPatch.defaultAlertEmails = input.defaultAlertEmails ?? '';
    }
    if (input.alertCooldownMinutes !== undefined) {
      generalPatch.alertCooldownMinutes = input.alertCooldownMinutes;
    }
    if (input.recoveryEmailEnabled !== undefined) {
      generalPatch.recoveryEmailEnabled = input.recoveryEmailEnabled;
    }
    if (input.maxConcurrentRuns !== undefined) {
      generalPatch.maxConcurrentRuns = input.maxConcurrentRuns;
    }
    if (input.runRetentionDays !== undefined) {
      generalPatch.runRetentionDays = input.runRetentionDays;
    }
    if (input.gitTimeoutSeconds !== undefined) {
      generalPatch.gitTimeoutSeconds = input.gitTimeoutSeconds;
    }
    if (Object.keys(generalPatch).length > 0) {
      stores.settings.updateGeneral(generalPatch);
      // A raised maxConcurrentRuns should start queued runs immediately.
      if (generalPatch.maxConcurrentRuns !== undefined) ctx.syncService.wake();
    }

    return buildSettingsDto(ctx);
  });

  app.post('/settings/test-email', async (request, reply) => {
    const body = testEmailSchema.parse(request.body ?? {});
    const general = stores.settings.getGeneral();
    const smtp = stores.settings.getSmtp();
    const to = splitList(body.to);
    const recipients = to.length > 0 ? to : splitList(general.defaultAlertEmails);

    if (!smtp.host) {
      return reply.code(400).send({ error: 'smtp_not_configured', message: '请先配置 SMTP 服务器' });
    }
    if (recipients.length === 0) {
      throw new ApiError(400, 'validation_error', '请先填写收件人或配置默认告警邮箱');
    }
    const invalid = recipients.filter((email) => !isValidEmail(email));
    if (invalid.length > 0) {
      throw new ApiError(400, 'validation_error', `邮箱地址格式不正确：${invalid.join(', ')}`);
    }

    const result = await ctx.mailer.sendTest(recipients);
    if (!result.ok) {
      return reply
        .code(502)
        .send({ error: 'smtp_send_failed', message: result.error || '测试邮件发送失败' });
    }
    return { ok: true, message: `测试邮件已发送至 ${recipients.join(', ')}` };
  });
};
