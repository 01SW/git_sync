import fs from 'node:fs';
import path from 'node:path';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { installAuth, LoginRateLimiter } from './plugins/auth.js';
import { authRoutes } from './routes/auth.js';
import { credentialsRoutes } from './routes/credentials.js';
import { giteaRoutes } from './routes/gitea.js';
import { healthRoutes } from './routes/health.js';
import { ApiError } from './routes/helpers.js';
import { itemsRoutes } from './routes/items.js';
import { runsRoutes } from './routes/runs.js';
import { settingsRoutes } from './routes/settings.js';
import type { AppContext } from './services/context.js';

export interface BuildAppOptions {
  /** Disable request logging (used by tests). */
  logger?: boolean;
}

/**
 * Build the Fastify application: security hooks, JSON error handling, the
 * `/api` routes and (in production) the static web UI with SPA fallback.
 */
export async function buildApp(
  ctx: AppContext,
  options: BuildAppOptions = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger === false ? false : { level: ctx.config.logLevel },
    trustProxy: ctx.config.trustProxy,
    bodyLimit: 1024 * 1024,
  });

  await app.register(fastifyCookie);
  installAuth(app, ctx);

  /* ---------------------------------------------------------------- */
  /* Security response headers (API + static web UI)                    */
  /* ---------------------------------------------------------------- */
  // A single Content-Security-Policy for both the JSON API and the built SPA.
  // The policy keeps `data:` for inline images in styles.css (e.g. the select
  // chevron) and `'unsafe-inline'` for styles (Vite emits the CSS as a file, but
  // React may set inline styles), while forbidding framing, object embeds and
  // cross-origin connections.
  const CSP =
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; " +
    "form-action 'self'; frame-ancestors 'none'; object-src 'none'";

  const SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
    ['X-Content-Type-Options', 'nosniff'],
    ['X-Frame-Options', 'DENY'],
    ['Referrer-Policy', 'no-referrer'],
    ['Permissions-Policy', 'camera=(), microphone=(), geolocation=()'],
    ['Content-Security-Policy', CSP],
    ['Cross-Origin-Opener-Policy', 'same-origin'],
  ];

  app.addHook('onSend', async (_request, reply, payload) => {
    for (const [name, value] of SECURITY_HEADERS) reply.header(name, value);
    return payload;
  });

  /* ---------------------------------------------------------------- */
  /* Unified JSON errors                                                */
  /* ---------------------------------------------------------------- */
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      const issues = error.issues.map((issue) => ({
        path: issue.path.map((part) => String(part)).join('.'),
        message: issue.message,
      }));
      return reply.code(400).send({
        error: 'validation_error',
        message: issues[0]?.message ?? '请求参数不正确',
        issues,
      });
    }
    if (error instanceof ApiError) {
      return reply.code(error.status).send({ error: error.code, message: error.message });
    }

    const errorCode = (error as { code?: string }).code;
    const statusCode = (error as { statusCode?: number }).statusCode;

    if (errorCode === 'FST_ERR_CTP_INVALID_JSON_BODY') {
      return reply
        .code(400)
        .send({ error: 'validation_error', message: '请求内容不是合法的 JSON' });
    }
    if (errorCode === 'FST_ERR_CTP_EMPTY_JSON_BODY') {
      return reply.code(400).send({ error: 'validation_error', message: '请求体不能为空' });
    }
    if (errorCode === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
      return reply
        .code(415)
        .send({ error: 'unsupported_media_type', message: '请求格式不受支持，请使用 application/json' });
    }
    if (statusCode === 413) {
      return reply.code(413).send({ error: 'payload_too_large', message: '请求体过大' });
    }
    if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({ error: 'validation_error', message: '请求参数不正确' });
    }

    request.log.error({ err: error }, '请求处理失败');
    return reply.code(500).send({ error: 'internal_error', message: '服务器内部错误' });
  });

  /* ---------------------------------------------------------------- */
  /* Routes                                                            */
  /* ---------------------------------------------------------------- */
  const limiter = new LoginRateLimiter();
  await app.register(healthRoutes, { prefix: '/api', ctx });
  await app.register(authRoutes, { prefix: '/api', ctx, limiter });
  await app.register(itemsRoutes, { prefix: '/api', ctx });
  await app.register(runsRoutes, { prefix: '/api', ctx });
  await app.register(credentialsRoutes, { prefix: '/api', ctx });
  await app.register(settingsRoutes, { prefix: '/api', ctx });
  await app.register(giteaRoutes, { prefix: '/api', ctx });

  /* ---------------------------------------------------------------- */
  /* Static web UI (production) + SPA fallback                         */
  /* ---------------------------------------------------------------- */
  const indexPath = path.join(ctx.config.webDistDir, 'index.html');
  const serveStatic = fs.existsSync(indexPath);
  if (serveStatic) {
    await app.register(fastifyStatic, {
      root: ctx.config.webDistDir,
      prefix: '/',
      index: ['index.html'],
    });
  }

  app.setNotFoundHandler((request, reply) => {
    const accept = request.headers.accept ?? '';
    if (
      serveStatic &&
      request.method === 'GET' &&
      !request.url.startsWith('/api') &&
      accept.includes('text/html')
    ) {
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({ error: 'not_found', message: '接口不存在' });
  });

  return app;
}
