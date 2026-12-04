import { describe, it } from 'node:test';
import assert from 'node:assert';
import { DailyCap, InMemoryQuotaStore, QuotaExceededError } from '../src/quota.ts';

const clock = (dayKey: string) => ({ dayKey: () => dayKey });
const quiet = { log: () => {} };

describe('the daily cap', () => {
  it('allows up to the limit, then refuses', async () => {
    const cap = new DailyCap(new InMemoryQuotaStore(), { limit: 2, clock: clock('2026-12-03'), ...quiet });
    await cap.reserve('user-a');
    await cap.reserve('user-a');
    await assert.rejects(cap.reserve('user-a'), QuotaExceededError);
    assert.strictEqual(await cap.usage('user-a'), 2);
  });

  it('counts users separately', async () => {
    const cap = new DailyCap(new InMemoryQuotaStore(), { limit: 1, clock: clock('2026-12-03'), ...quiet });
    await cap.reserve('user-a');
    assert.partialDeepStrictEqual(await cap.reserve('user-b'), { counted: true });
    assert.strictEqual(await cap.usage('user-b'), 1);
  });

  it('gives a unit back when a call produced no result', async () => {
    const cap = new DailyCap(new InMemoryQuotaStore(), { limit: 2, clock: clock('2026-12-03'), ...quiet });
    await cap.reserve('user-a');
    await cap.reserve('user-a');
    await cap.refund('user-a', '2026-12-03');
    assert.partialDeepStrictEqual(await cap.reserve('user-a'), { counted: true });
    assert.strictEqual(await cap.usage('user-a'), 2);
  });

  it('a refund cannot create allowance out of nothing', async () => {
    const store = new InMemoryQuotaStore();
    const cap = new DailyCap(store, { limit: 1, clock: clock('2026-12-03'), ...quiet });
    await cap.refund('user-a', '2026-12-03');
    assert.strictEqual(await cap.usage('user-a'), 0);
    await cap.reserve('user-a');
    await assert.rejects(cap.reserve('user-a'), QuotaExceededError);
  });

  it('a new day starts fresh; the old day is left alone', async () => {
    let day = '2026-12-03';
    const store = new InMemoryQuotaStore();
    const cap = new DailyCap(store, { limit: 1, clock: { dayKey: () => day }, ...quiet });
    await cap.reserve('user-a');
    await assert.rejects(cap.reserve('user-a'), QuotaExceededError);
    day = '2026-12-04'; // rolled over at UTC midnight
    assert.partialDeepStrictEqual(await cap.reserve('user-a'), { counted: true });
    assert.strictEqual(await cap.usage('user-a'), 1);
    assert.strictEqual(await store.usage('user-a', '2026-12-03'), 1);
  });

  it('fails CLOSED when the counter cannot be read', async () => {
    const broken = {
      reserve: async () => { throw new Error('connection refused'); },
      refund: async () => {},
      usage: async () => 0,
    };
    const cap = new DailyCap(broken, { limit: 1, clock: clock('2026-12-03'), ...quiet });
    await assert.rejects(cap.reserve('user-a'), (e) => String(e && e.message).includes('connection refused'));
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
    assert.partialDeepStrictEqual(await cap.reserve('user-a'), { counted: false });
    assert.strictEqual(seen.some((m) => m.includes('failing open')), true);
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
    assert.strictEqual(await cap.refund('user-a', '2026-12-03'), undefined);
    assert.strictEqual(seen.some((m) => m.includes('refund failed')), true);
  });

  it('pruneToDay keeps the day in use and drops the rest', async () => {
    const store = new InMemoryQuotaStore();
    await store.reserve('user-a', '2026-12-01', 10);
    await store.reserve('user-a', '2026-12-02', 10);
    await store.reserve('user-a', '2026-12-03', 10);
    assert.strictEqual(store.pruneToDay('2026-12-03'), 2);
    assert.strictEqual(await store.usage('user-a', '2026-12-03'), 1);
    assert.strictEqual(await store.usage('user-a', '2026-12-02'), 0);
  });
});

describe('the day a unit was charged on', () => {
  // Red before the fix: refund() read the current day, so a call that crossed
  // midnight gave the unit back to the wrong day and the original day stayed spent.
  it('refunds the day reserve() charged, not the day it happens to be now', async () => {
    let day = '2026-12-03';
    const store = new InMemoryQuotaStore();
    const cap = new DailyCap(store, { limit: 2, clock: { dayKey: () => day }, log: () => {} });

    const charged = await cap.reserve('user-a');
    assert.strictEqual(charged.counted, true);
    assert.strictEqual(charged.dayKey, '2026-12-03');

    day = '2026-12-04'; // the call ran past midnight
    await cap.refund('user-a', charged.dayKey);

    assert.strictEqual(await store.usage('user-a', '2026-12-03'), 0);   // the day that was spent
    assert.strictEqual(await store.usage('user-a', '2026-12-04'), 0);   // must not be credited by a refund it never earned
  });

  // Red before the fix: the fail-open path returned without counting, but the
  // caller still believed it had.
  it('a fail-open pass reports that nothing was counted', async () => {
    const broken = {
      reserve: async () => { throw new Error('connection refused'); },
      refund: async () => {},
      usage: async () => 0,
    };
    const cap = new DailyCap(broken, { limit: 1, clock: { dayKey: () => '2026-12-03' }, failOpen: true, log: () => {} });
    const outcome = await cap.reserve('user-a');
    assert.strictEqual(outcome.counted, false);
    assert.strictEqual(outcome.dayKey, '2026-12-03');
  });

  it('a refund on a day that was never charged does nothing', async () => {
    const store = new InMemoryQuotaStore();
    const cap = new DailyCap(store, { limit: 1, clock: { dayKey: () => '2026-12-03' }, log: () => {} });
    await cap.refund('user-a', '2026-12-02');
    assert.strictEqual(await store.usage('user-a', '2026-12-02'), 0);
  });
});
