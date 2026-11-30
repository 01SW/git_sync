import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import { createSessionToken, hashToken } from '../security/password.js';
import { addSeconds, nowIso } from '../util.js';
import type { AppContext } from '../services/context.js';

export const SESSION_COOKIE = 'gs_session';

export interface RequestAuth {
  authenticated: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Populated by the auth hook on every request. */
    auth: RequestAuth;
  }
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Routes that may be called without a session (the session is still probed). */
const PUBLIC_ROUTES = new Set([
  'GET /api/health',
  'GET /api/auth/status',
  'POST /api/auth/login',
  'POST /api/auth/setup',
]);

type CookieOptions = NonNullable<Parameters<FastifyReply['setCookie']>[2]>;

export function sessionCookieOptions(config: AppConfig): CookieOptions {
  return {
    httpOnly: true,
    sameSite: 'strict',
    path: '/',
    maxAge: Math.max(0, config.sessionTtlHours) * 3600,
    secure: config.cookieSecure,
  };
}

/** Create a session row and set the session cookie on the reply. */
export function startSession(reply: FastifyReply, ctx: AppContext): string {
  const { token, hash } = createSessionToken();
  const now = nowIso();
  ctx.stores.sessions.create(hash, addSeconds(now, ctx.config.sessionTtlHours * 3600));
  reply.setCookie(SESSION_COOKIE, token, sessionCookieOptions(ctx.config));
  return token;
}

/** Remove the current session (if any) and clear the cookie. */
export function clearSession(
  request: FastifyRequest,
  reply: FastifyReply,
  ctx: AppContext,
): void {
  const token = request.cookies?.[SESSION_COOKIE];
  if (token) ctx.stores.sessions.delete(hashToken(token));
  const { httpOnly, sameSite, path, secure } = sessionCookieOptions(ctx.config);
  reply.clearCookie(SESSION_COOKIE, { httpOnly, sameSite, path, secure });
}

function originMatchesHost(origin: string, host: string): boolean {
  try {
    const originUrl = new URL(origin);
    // Normalise through URL so default ports are dropped consistently
    // (http://example.com:80 and Host: example.com are the same origin).
    const hostUrl = new URL(`${originUrl.protocol}//${host}`);
    return originUrl.host.toLowerCase() === hostUrl.host.toLowerCase();
  } catch {
    return false;
  }
}

/** Install request.auth + CSRF Origin + session authentication hooks. */
export function installAuth(app: FastifyInstance, ctx: AppContext): void {
  app.decorateRequest('auth', null as unknown as RequestAuth);

  app.addHook('onRequest', async (request, reply) => {
    request.auth = { authenticated: false };

    // CSRF: a browser Origin must match the Host it is talking to.
    if (WRITE_METHODS.has(request.method)) {
      const origin = request.headers.origin;
      const host = request.headers.host;
      if (origin && (!host || !originMatchesHost(origin, host))) {
        return reply.code(403).send({ error: 'invalid_origin', message: '请求来源不合法' });
      }
    }

    // Probe the session cookie (also for public routes such as auth/status).
    const token = request.cookies?.[SESSION_COOKIE];
    if (token) {
      const tokenHash = hashToken(token);
      const session = ctx.stores.sessions.findValid(tokenHash, nowIso());
      if (session) {
        ctx.stores.sessions.touch(tokenHash, nowIso());
        request.auth = { authenticated: true };
      }
    }

    const path = (request.url.split('?')[0] ?? '') || '/';
    // Non-API requests are static assets / SPA routes handled separately.
    if (!path.startsWith('/api')) return;
    if (PUBLIC_ROUTES.has(`${request.method} ${path}`)) return;
    if (!request.auth.authenticated) {
      return reply.code(401).send({ error: 'unauthorized', message: '请先登录' });
    }
    return;
  });
}

/* ------------------------------------------------------------------ */
/* Login rate limiting (in-memory, per client IP)                      */
/* ------------------------------------------------------------------ */

const DEFAULT_MAX_FAILURES = 10;
const DEFAULT_WINDOW_MS = 5 * 60 * 1000;

export class LoginRateLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly maxFailures: number;
  private readonly windowMs: number;

  constructor(maxFailures: number = DEFAULT_MAX_FAILURES, windowMs: number = DEFAULT_WINDOW_MS) {
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
  }

  private recentFailures(key: string): number[] {
    const cutoff = Date.now() - this.windowMs;
    const list = (this.failures.get(key) ?? []).filter((at) => at > cutoff);
    if (list.length === 0) this.failures.delete(key);
    else this.failures.set(key, list);
    return list;
  }

  isBlocked(key: string): boolean {
    return this.recentFailures(key).length >= this.maxFailures;
  }

  recordFailure(key: string): void {
    const list = this.recentFailures(key);
    list.push(Date.now());
    this.failures.set(key, list);
    if (this.failures.size > 5000) this.prune();
  }

  reset(key: string): void {
    this.failures.delete(key);
  }

  private prune(): void {
    const cutoff = Date.now() - this.windowMs;
    for (const [key, list] of this.failures) {
      const kept = list.filter((at) => at > cutoff);
      if (kept.length === 0) this.failures.delete(key);
      else this.failures.set(key, kept);
    }
  }
}
