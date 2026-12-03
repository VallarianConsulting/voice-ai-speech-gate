import { describe, expect, it } from 'vitest';
import { DailyCap, InMemoryQuotaStore, QuotaExceededError } from '../src/quota.js';

const clock = (dayKey: string) => ({ dayKey: () => dayKey });
const quiet = { log: () => {} };

describe('the daily cap', () => {
  it('allows up to the limit, then refuses', async () => {
    const cap = new DailyCap(new InMemoryQuotaStore(), { limit: 2, clock: clock('2026-12-03'), ...quiet });
    await cap.reserve('user-a');
    await cap.reserve('user-a');
    await expect(cap.reserve('user-a')).rejects.toBeInstanceOf(QuotaExceededError);
    expect(await cap.usage('user-a')).toBe(2);
  });

  it('counts users separately', async () => {
    const cap = new DailyCap(new InMemoryQuotaStore(), { limit: 1, clock: clock('2026-12-03'), ...quiet });
    await cap.reserve('user-a');
    await expect(cap.reserve('user-b')).resolves.toBeUndefined();
    expect(await cap.usage('user-b')).toBe(1);
  });

  it('gives a unit back when a call produced no result', async () => {
    const cap = new DailyCap(new InMemoryQuotaStore(), { limit: 2, clock: clock('2026-12-03'), ...quiet });
    await cap.reserve('user-a');
    await cap.reserve('user-a');
    await cap.refund('user-a');
    await expect(cap.reserve('user-a')).resolves.toBeUndefined();
    expect(await cap.usage('user-a')).toBe(2);
  });

  it('a refund cannot create allowance out of nothing', async () => {
    const store = new InMemoryQuotaStore();
    const cap = new DailyCap(store, { limit: 1, clock: clock('2026-12-03'), ...quiet });
    await cap.refund('user-a');
    expect(await cap.usage('user-a')).toBe(0);
    await cap.reserve('user-a');
    await expect(cap.reserve('user-a')).rejects.toBeInstanceOf(QuotaExceededError);
  });

  it('a new day starts fresh; the old day is left alone', async () => {
    let day = '2026-12-03';
    const store = new InMemoryQuotaStore();
    const cap = new DailyCap(store, { limit: 1, clock: { dayKey: () => day }, ...quiet });
    await cap.reserve('user-a');
    await expect(cap.reserve('user-a')).rejects.toBeInstanceOf(QuotaExceededError);
    day = '2026-12-04'; // rolled over at UTC midnight
    await expect(cap.reserve('user-a')).resolves.toBeUndefined();
    expect(await cap.usage('user-a')).toBe(1);
    expect(await store.usage('user-a', '2026-12-03')).toBe(1);
  });

  it('fails CLOSED when the counter cannot be read', async () => {
    const broken = {
      reserve: async () => { throw new Error('connection refused'); },
      refund: async () => {},
      usage: async () => 0,
    };
    const cap = new DailyCap(broken, { limit: 1, clock: clock('2026-12-03'), ...quiet });
    await expect(cap.reserve('user-a')).rejects.toThrow('connection refused');
  });

  it('fails OPEN when configured, and says so', async () => {
    const seen: string[] = [];
    const broken = {
      reserve: async () => { throw new Error('connection refused'); },
      refund: async () => {},
      usage: async () => 0,
    };
    const cap = new DailyCap(broken, {
      limit: 1,
      clock: clock('2026-12-03'),
      failOpen: true,
      log: (m) => seen.push(m),
    });
    await expect(cap.reserve('user-a')).resolves.toBeUndefined();
    expect(seen.some((m) => m.includes('failing open'))).toBe(true);
  });

  it('a refund failure never replaces the error the caller is reporting', async () => {
    const broken = {
      reserve: async () => true,
      refund: async () => { throw new Error('redis down'); },
      usage: async () => 0,
    };
    const seen: string[] = [];
    const cap = new DailyCap(broken, { limit: 1, clock: clock('2026-12-03'), log: (m) => seen.push(m) });
    await cap.reserve('user-a');
    await expect(cap.refund('user-a')).resolves.toBeUndefined();
    expect(seen.some((m) => m.includes('refund failed'))).toBe(true);
  });

  it('pruneToDay keeps the day in use and drops the rest', async () => {
    const store = new InMemoryQuotaStore();
    await store.reserve('user-a', '2026-12-01', 10);
    await store.reserve('user-a', '2026-12-02', 10);
    await store.reserve('user-a', '2026-12-03', 10);
    expect(store.pruneToDay('2026-12-03')).toBe(2);
    expect(await store.usage('user-a', '2026-12-03')).toBe(1);
    expect(await store.usage('user-a', '2026-12-02')).toBe(0);
  });
});
