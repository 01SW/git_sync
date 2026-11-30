import path from 'node:path';
import { APP_VERSION } from '../shared/types.js';

export interface AppConfig {
  version: string;
  host: string;
  port: number;
  /** Absolute path of the data directory. */
  dataDir: string;
  dbPath: string;
  /** Directory holding cloned repositories. */
  reposDir: string;
  /** Directory for persisted SSH known_hosts files. */
  sshDir: string;
  /** Built web assets; served by the API in production. */
  webDistDir: string;
  sessionTtlHours: number;
  cookieSecure: boolean;
  trustProxy: boolean;
  schedulerTickMs: number;
  logLevel: string;
  /** Optional password seed from the environment. */
  adminPassword: string | null;
  /** Optional master key material for credential encryption. */
  secret: string | null;
  isProduction: boolean;
  gitBinary: string;
}

function envString(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const value = env[name];
  return value !== undefined && value.trim() !== '' ? value.trim() : fallback;
}

function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : fallback;
}

function envBool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (!raw) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const dataDir = path.resolve(envString(env, 'DATA_DIR', './data'));
  const port = envInt(env, 'PORT', 8080);
  const sessionTtlHours = Math.max(1, envInt(env, 'SESSION_TTL_HOURS', 168));
  return {
    version: APP_VERSION,
    host: envString(env, 'HOST', '0.0.0.0'),
    port,
    dataDir,
    dbPath: path.join(dataDir, 'app.db'),
    reposDir: path.join(dataDir, 'repos'),
    sshDir: path.join(dataDir, 'ssh'),
    webDistDir: path.resolve(envString(env, 'WEB_DIST_DIR', './dist/web')),
    sessionTtlHours,
    cookieSecure: envBool(env, 'COOKIE_SECURE', false),
    trustProxy: envBool(env, 'TRUST_PROXY', false),
    schedulerTickMs: Math.max(1000, envInt(env, 'SCHEDULER_TICK_MS', 5000)),
    logLevel: envString(env, 'LOG_LEVEL', 'info'),
    adminPassword: env.ADMIN_PASSWORD && env.ADMIN_PASSWORD.length > 0 ? env.ADMIN_PASSWORD : null,
    secret: env.GIT_SYNC_SECRET && env.GIT_SYNC_SECRET.length > 0 ? env.GIT_SYNC_SECRET : null,
    isProduction: envString(env, 'NODE_ENV', 'development') === 'production',
    gitBinary: envString(env, 'GIT_BINARY', 'git'),
  };
}
