import type { FastifyPluginAsync } from 'fastify';
import {
  changePasswordSchema,
  loginSchema,
  setupSchema,
} from '../../shared/types.js';
import { hashPassword, verifyPassword } from '../security/password.js';
import { clearSession, startSession, type LoginRateLimiter } from '../plugins/auth.js';
import type { AppContext } from '../services/context.js';
import { nowIso } from '../util.js';

export interface AuthRoutesOptions {
  ctx: AppContext;
  limiter: LoginRateLimiter;
}

export const authRoutes: FastifyPluginAsync<AuthRoutesOptions> = async (app, opts) => {
  const { ctx, limiter } = opts;

  app.get('/auth/status', async (request) => ({
    needsSetup: ctx.stores.settings.getAdminPasswordHash() === null,
    authenticated: request.auth.authenticated,
    version: ctx.config.version,
  }));

  app.post('/auth/setup', async (request, reply) => {
    if (ctx.stores.settings.getAdminPasswordHash() !== null) {
      return reply.code(409).send({ error: 'conflict', message: '管理员密码已设置，无需重复初始化' });
    }
    const body = setupSchema.parse(request.body ?? {});
    const hash = await hashPassword(body.password);
    ctx.stores.settings.setAdminPasswordHash(hash);
    startSession(reply, ctx);
    return reply.code(200).send({ ok: true });
  });

  app.post('/auth/login', async (request, reply) => {
    const rateKey = request.ip || 'unknown';
    if (limiter.isBlocked(rateKey)) {
      return reply
        .code(429)
        .send({ error: 'rate_limited', message: '尝试次数过多，请稍后再试' });
    }
    const body = loginSchema.parse(request.body ?? {});
    const hash = ctx.stores.settings.getAdminPasswordHash();
    if (!hash) {
      return reply.code(409).send({ error: 'conflict', message: '尚未初始化管理员密码，请先完成初始化' });
    }
    const valid = await verifyPassword(hash, body.password);
    if (!valid) {
      limiter.recordFailure(rateKey);
      return reply.code(401).send({ error: 'invalid_credentials', message: '密码错误' });
    }
    limiter.reset(rateKey);
    startSession(reply, ctx);
    return { ok: true, needsSetup: false };
  });

  app.post('/auth/logout', async (request, reply) => {
    clearSession(request, reply, ctx);
    return { ok: true };
  });

  app.post('/auth/password', async (request, reply) => {
    const body = changePasswordSchema.parse(request.body ?? {});
    const hash = ctx.stores.settings.getAdminPasswordHash();
    if (!hash || !(await verifyPassword(hash, body.currentPassword))) {
      return reply.code(401).send({ error: 'invalid_credentials', message: '当前密码错误' });
    }
    ctx.stores.settings.setAdminPasswordHash(await hashPassword(body.newPassword));
    // Invalidate every existing session, then issue a fresh one for this client.
    ctx.stores.sessions.deleteAll();
    startSession(reply, ctx);
    request.log.info(`[auth] 管理员密码已于 ${nowIso()} 修改，所有会话已失效`);
    return { ok: true };
  });
};
