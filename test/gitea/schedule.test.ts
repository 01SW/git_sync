import { describe, expect, it } from 'vitest';
import {
  compactUtcStamp,
  computePurgeAfter,
  isDailyDue,
  nextDailyRunAt,
  nextDailyRunAtIso,
  parseDailyAt,
} from '../../src/server/gitea/schedule.js';

describe('Gitea daily schedule helpers', () => {
  it('parses HH:MM and falls back to 03:00', () => {
    expect(parseDailyAt('03:15')).toEqual({ hour: 3, minute: 15 });
    expect(parseDailyAt('23:59')).toEqual({ hour: 23, minute: 59 });
    expect(parseDailyAt('bad')).toEqual({ hour: 3, minute: 0 });
  });

  it('returns the next local occurrence strictly after now', () => {
    const before = new Date(2026, 11, 1, 2, 30, 0);
    expect(nextDailyRunAt('03:00', before).getHours()).toBe(3);
    const after = new Date(2026, 11, 1, 4, 0, 0);
    const next = nextDailyRunAt('03:00', after);
    expect(next.getDate()).toBe(2);
    expect(next.getHours()).toBe(3);
  });

  it('computes the next ISO timestamp and due state', () => {
    const now = new Date(2026, 11, 1, 4, 0, 0);
    const next = nextDailyRunAtIso('03:00', now.toISOString(), now);
    expect(next).not.toBeNull();
    expect(new Date(next!).getDate()).toBe(2);
    expect(new Date(next!).getHours()).toBe(3);
    const lastRunToday = new Date(2026, 11, 1, 3, 0, 0).toISOString();
    expect(isDailyDue('03:00', lastRunToday, '2026-11-01T00:00:00.000Z', now)).toBe(false);
    const lastRunYesterday = new Date(2026, 10, 30, 3, 0, 0).toISOString();
    expect(isDailyDue('03:00', lastRunYesterday, '2026-11-01T00:00:00.000Z', now)).toBe(true);
  });

  it('computes purge_after and supports "never"', () => {
    expect(computePurgeAfter('2026-12-01T00:00:00.000Z', 7)).toBe('2026-12-08T00:00:00.000Z');
    expect(computePurgeAfter('2026-12-01T00:00:00.000Z', 0)).toBeNull();
    expect(compactUtcStamp(new Date('2026-12-01T03:04:05.678Z'))).toBe('20261201T030405Z');
  });
});
