/** Daily schedule helpers (server local time, same timezone the UI displays). */

const DAILY_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseDailyAt(value: string): { hour: number; minute: number } {
  const match = DAILY_RE.exec(value.trim());
  if (!match) return { hour: 3, minute: 0 };
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

/** Next occurrence of HH:MM strictly after `from` (local time). */
export function nextDailyRunAt(dailyAt: string, from: Date = new Date()): Date {
  const { hour, minute } = parseDailyAt(dailyAt);
  const next = new Date(from.getTime());
  next.setHours(hour, minute, 0, 0);
  if (next.getTime() <= from.getTime()) {
    next.setDate(next.getDate() + 1);
  }
  return next;
}

export function nextDailyRunAtIso(
  dailyAt: string,
  fromIso: string | null | undefined,
  now: Date = new Date(),
): string | null {
  const from = fromIso ? new Date(fromIso) : now;
  if (Number.isNaN(from.getTime())) return nextDailyRunAt(dailyAt, now).toISOString();
  return nextDailyRunAt(dailyAt, from).toISOString();
}

export function isDailyDue(
  dailyAt: string,
  lastRunAt: string | null,
  createdAt: string,
  now: Date = new Date(),
): boolean {
  const baseline = lastRunAt ?? createdAt;
  const from = new Date(baseline);
  if (Number.isNaN(from.getTime())) return true;
  return now.getTime() >= nextDailyRunAt(dailyAt, from).getTime();
}

/** Purge timestamp for a repository moved to trash at `deletedAt`. */
export function computePurgeAfter(deletedAt: string, retentionDays: number): string | null {
  if (retentionDays <= 0) return null;
  const base = new Date(deletedAt).getTime();
  if (!Number.isFinite(base)) return null;
  return new Date(base + retentionDays * 86_400_000).toISOString();
}

export function compactUtcStamp(date: Date = new Date()): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}
