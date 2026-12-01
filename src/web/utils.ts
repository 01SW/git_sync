/**
 * 通用纯函数工具：时间 / 间隔 / 邮箱 / 分页等格式化与校验。
 * 刻意不依赖 React，也不从 shared/types.ts 引入运行时代码（避免把 zod 打进前端包）。
 */

export function cn(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(' ');
}

/* ------------------------------------------------------------------ */
/* 邮箱                                                                */
/* ------------------------------------------------------------------ */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidEmail(value: string): boolean {
  return EMAIL_RE.test(value);
}

/** 按逗号 / 分号 / 空白拆分并去重（与后端 parseEmails 行为一致）。 */
export function parseEmails(input: string | null | undefined): string[] {
  if (!input) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const part of input.split(/[,;\s]+/)) {
    const email = part.trim();
    if (email.length > 0 && !seen.has(email)) {
      seen.add(email);
      result.push(email);
    }
  }
  return result;
}

/** 校验邮箱列表，返回中文错误信息；合法时返回 null。 */
export function validateEmailList(input: string | null | undefined): string | null {
  const emails = parseEmails(input);
  if (emails.length > 20) return '邮箱地址数量不能超过 20 个';
  const invalid = emails.filter((email) => !isValidEmail(email));
  if (invalid.length > 0) return `邮箱地址格式不正确：${invalid.join(', ')}`;
  return null;
}

/* ------------------------------------------------------------------ */
/* 时间                                                                */
/* ------------------------------------------------------------------ */

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

export function toDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatDateTime(value: string | null | undefined): string {
  const date = toDate(value);
  if (!date) return '—';
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

export function formatDateTimeShort(value: string | null | undefined): string {
  const date = toDate(value);
  if (!date) return '—';
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatDate(value: string | null | undefined): string {
  const date = toDate(value);
  if (!date) return '—';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 过去时间 → 中文相对时间（刚刚 / N 分钟前 / N 天前 / 日期）。 */
export function formatRelativeTime(value: string | null | undefined): string {
  const date = toDate(value);
  if (!date) return '—';
  const diff = Date.now() - date.getTime();
  if (diff < 0) return formatRelativeFuture(value);
  const seconds = Math.floor(diff / 1000);
  if (seconds < 10) return '刚刚';
  if (seconds < 60) return `${seconds} 秒前`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return formatDate(value);
}

/** 未来时间 → 中文相对时间（N 分钟后 / 即将执行）。 */
export function formatRelativeFuture(value: string | null | undefined): string {
  const date = toDate(value);
  if (!date) return '—';
  const diff = date.getTime() - Date.now();
  if (diff <= 0) return '即将执行';
  const seconds = Math.ceil(diff / 1000);
  if (seconds < 60) return `${seconds} 秒后`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟后`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时后`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天后`;
  return formatDate(value);
}

/** 毫秒耗时 → 中文（1.2 秒 / 3 分 12 秒 / 1 小时 5 分）。 */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} 毫秒`;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) {
    const text = totalSeconds >= 10 ? Math.round(totalSeconds).toString() : totalSeconds.toFixed(1);
    return `${text} 秒`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds % 60);
  if (totalMinutes < 60) return seconds > 0 ? `${totalMinutes} 分 ${seconds} 秒` : `${totalMinutes} 分钟`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
}

/** 秒数 → 人类可读间隔（每 5 分钟 / 每 90 秒）。 */
export function formatInterval(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return '—';
  if (seconds % 86400 === 0) return `每 ${seconds / 86400} 天`;
  if (seconds % 3600 === 0) return `每 ${seconds / 3600} 小时`;
  if (seconds % 60 === 0) return `每 ${seconds / 60} 分钟`;
  return `每 ${seconds} 秒`;
}

/** 秒数 → 运行时长（2 天 3 小时 12 分）。 */
export function formatUptime(totalSeconds: number | null | undefined): string {
  if (totalSeconds === null || totalSeconds === undefined || !Number.isFinite(totalSeconds)) return '—';
  const seconds = Math.max(0, Math.floor(totalSeconds));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  if (hours < 24) return restMinutes > 0 ? `${hours} 小时 ${restMinutes} 分` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours > 0 ? `${days} 天 ${restHours} 小时` : `${days} 天`;
}

/* ------------------------------------------------------------------ */
/* 间隔编辑                                                            */
/* ------------------------------------------------------------------ */

export type IntervalUnit = 'seconds' | 'minutes' | 'hours';

export const INTERVAL_UNIT_FACTORS: Record<IntervalUnit, number> = {
  seconds: 1,
  minutes: 60,
  hours: 3600,
};

export const INTERVAL_UNIT_LABELS: Record<IntervalUnit, string> = {
  seconds: '秒',
  minutes: '分钟',
  hours: '小时',
};

export const INTERVAL_PRESETS: ReadonlyArray<{ label: string; seconds: number }> = [
  { label: '每分钟', seconds: 60 },
  { label: '每 5 分钟', seconds: 300 },
  { label: '每 15 分钟', seconds: 900 },
  { label: '每小时', seconds: 3600 },
  { label: '每 6 小时', seconds: 21600 },
  { label: '每天', seconds: 86400 },
];

export const MIN_INTERVAL_SECONDS = 10;
export const MAX_INTERVAL_SECONDS = 30 * 24 * 3600;

/** 把总秒数拆成最合适的「数值 + 单位」。 */
export function splitInterval(totalSeconds: number): { amount: number; unit: IntervalUnit } {
  const seconds = Math.max(MIN_INTERVAL_SECONDS, Math.round(totalSeconds || MIN_INTERVAL_SECONDS));
  if (seconds % 3600 === 0) return { amount: seconds / 3600, unit: 'hours' };
  if (seconds % 60 === 0) return { amount: seconds / 60, unit: 'minutes' };
  return { amount: seconds, unit: 'seconds' };
}

export function joinInterval(amount: number, unit: IntervalUnit): number {
  const factor = INTERVAL_UNIT_FACTORS[unit];
  return Math.round(amount * factor);
}

/* ------------------------------------------------------------------ */
/* 文本 / 数字                                                         */
/* ------------------------------------------------------------------ */

export function shortSha(sha: string | null | undefined): string {
  if (!sha) return '—';
  return sha.length > 10 ? sha.slice(0, 7) : sha;
}

export function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function formatVersion(version: string | null | undefined): string {
  if (!version) return 'v0.0.0';
  return version.startsWith('v') ? version : `v${version}`;
}

/** KB → 人类可读大小（Gitea API 的 size 单位是 KB）。 */
export function formatSizeKb(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return '—';
  return formatBytes(value * 1024);
}

/** HH:MM → 每天 HH:MM。 */
export function formatDailyAt(value: string | null | undefined): string {
  return value && /^\d{2}:\d{2}$/.test(value) ? `每天 ${value}` : '—';
}

export function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '0';
  if (value >= 100000) return `${(value / 10000).toFixed(0)} 万`;
  if (value >= 10000) return `${(value / 1000).toFixed(1)}k`;
  return String(value);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/* ------------------------------------------------------------------ */
/* 分页                                                                */
/* ------------------------------------------------------------------ */

export function totalPages(total: number, limit: number): number {
  if (!Number.isFinite(total) || !Number.isFinite(limit) || limit <= 0) return 1;
  return Math.max(1, Math.ceil(total / limit));
}

/** 生成页码列表，超出部分用 'gap' 省略。 */
export function buildPageItems(current: number, pages: number): Array<number | 'gap'> {
  if (pages <= 7) return Array.from({ length: pages }, (_, index) => index + 1);
  const items: Array<number | 'gap'> = [1];
  const start = Math.max(2, current - 1);
  const end = Math.min(pages - 1, current + 1);
  if (start > 2) items.push('gap');
  for (let page = start; page <= end; page += 1) items.push(page);
  if (end < pages - 1) items.push('gap');
  items.push(pages);
  return items;
}

/* ------------------------------------------------------------------ */
/* 其他                                                                */
/* ------------------------------------------------------------------ */

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return '发生未知错误，请稍后重试';
}

export function toNumberId(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/** 应用版本兜底值（实际版本来自 /api/auth/status 或 /api/settings）。 */

/* ------------------------------------------------------------------ */
/* 凭据 / 分支展示                                                      */
/* ------------------------------------------------------------------ */

/** 截断 OpenSSH 公钥用于列表展示：`ssh-ed25519 AAAAC3…xyz`。 */
export function shortPublicKey(publicKey: string | null | undefined): string {
  if (!publicKey) return '—';
  const parts = publicKey.trim().split(/\s+/);
  const type = parts[0] ?? '';
  const material = parts[1] ?? '';
  if (!material) return publicKey.length > 48 ? `${publicKey.slice(0, 48)}…` : publicKey;
  const preview =
    material.length > 18
      ? `${material.slice(0, 10)}…${material.slice(-6)}`
      : material;
  return `${type} ${preview}`;
}

export function credentialTypeLabel(type: 'ssh_key' | 'https_token'): string {
  return type === 'ssh_key' ? 'SSH 密钥' : 'HTTPS 令牌';
}

/** 分支规则的人类可读文案。 */
export function formatBranchSpec(spec: string | null | undefined): string {
  const value = (spec ?? '').trim();
  if (!value || value === '*') return '全部分支（*）';
  if (value === 'main') return '仅主分支（main）';
  return value;
}

/**
 * 复制文本到剪贴板。优先使用 Async Clipboard API，失败时降级到
 * `document.execCommand('copy')`；均失败返回 false（调用方可提示手动复制）。
 */
export async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 继续尝试旧接口
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '0';
    textarea.style.left = '0';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export const APP_VERSION_FALLBACK = '0.1.0';

/** 关键词匹配：忽略大小写，命中任意一个候选值即算匹配。 */
export function matchesQuery(
  query: string,
  values: Array<string | null | undefined>,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return values.some(
    (value) => typeof value === 'string' && value.toLowerCase().includes(needle),
  );
}

/** 按 key 保持首次出现顺序分组，用于列表按状态 / 凭据等聚合展示。 */
export function groupRows<T>(
  rows: T[],
  keyOf: (row: T) => string,
): Array<{ key: string; rows: T[] }> {
  const buckets = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(row);
    else buckets.set(key, [row]);
  }
  return Array.from(buckets, ([key, grouped]) => ({ key, rows: grouped }));
}
