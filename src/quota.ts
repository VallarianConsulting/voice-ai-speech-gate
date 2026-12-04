/**
 * A per-user daily cap with a refund, behind a storage interface.
 *
 * Counting happens immediately before the paid provider call, so audio that never
 * reaches a provider (silence, an undecodable upload) does not burn the
 * allowance. When a call is made but produces no result - timeout, network
 * failure, non-2xx - the unit is given back: a failed attempt must not spend the
 * user's day.
 *
 * Two things the first version got wrong, and both are now tested:
 *  - the refund must go back to the day that was charged, not to the day it
 *    happens to be when the provider fails, so reserve() reports the dayKey it
 *    used and refund() takes it;
 *  - a refund must never be described for a unit that was never taken, so
 *    reserve() reports whether it counted - the fail-open path grants a call
 *    without spending anything.
 *
 * The cap fails CLOSED by default: a counter that cannot be read is a counter
 * that cannot be enforced, and refusing one call is cheaper than an outage that
 * spends the account. Set SPEECH_GATE_QUOTA_FAIL_OPEN=true for the opposite;
 * both paths are tested.
 */

export interface DayKeyed {
  /** ISO day, e.g. "2026-12-03". Derived from an injected clock, never Date.now(). */
  dayKey(): string;
}

/** Storage behind an interface: swap in Redis, Postgres, or a test double. */
export interface DailyQuotaStore {
  /** Reserve one unit for (day, user). true = allowed, false = cap reached. */
  reserve(userId: string, dayKey: string, limit: number): Promise<boolean>;
  /** Undo one reservation. Never goes below zero. */
  refund(userId: string, dayKey: string): Promise<void>;
  /** Units currently held for (day, user). */
  usage(userId: string, dayKey: string): Promise<number>;
}

export interface ReserveOutcome {
  /** Whether a unit was actually taken. False on the fail-open path. */
  counted: boolean;
  /** The day the unit was taken from. Refund this one, not "today". */
  dayKey: string;
}

export class QuotaExceededError extends Error {
  code = 'QUOTA_EXCEEDED';
  readonly detail: { userId: string; dayKey: string; limit: number };
  constructor(
    message = 'Daily allowance reached.',
    detail: { userId: string; dayKey: string; limit: number } = {
      userId: '',
      dayKey: '',
      limit: 0,
    },
  ) {
    super(message);
    this.name = 'QuotaExceededError';
    // A parameter property is TS sugar; node's strip-only mode cannot build it, so the field is declared and
    // assigned here. Same object, same readonly, same values.
    this.detail = detail;
  }
}

/** In-memory implementation of the same interface, for tests and single-process runs. */
export class InMemoryQuotaStore implements DailyQuotaStore {
  private held = new Map<string, number>();

  private key(dayKey: string, userId: string): string {
    return `${dayKey}\u0000${userId}`;
  }

  async reserve(userId: string, dayKey: string, limit: number): Promise<boolean> {
    const k = this.key(dayKey, userId);
    const current = this.held.get(k) ?? 0;
    if (current >= limit) return false;
    this.held.set(k, current + 1);
    return true;
  }

  async refund(userId: string, dayKey: string): Promise<void> {
    const k = this.key(dayKey, userId);
    const current = this.held.get(k) ?? 0;
    if (current === 0) return; // a refund must not create a negative allowance
    this.held.set(k, current - 1);
  }

  async usage(userId: string, dayKey: string): Promise<number> {
    return this.held.get(this.key(dayKey, userId)) ?? 0;
  }

  /**
   * Drop every day except the one in use. Without this the map grows by one key
   * per user per day forever.
   */
  pruneToDay(dayKey: string): number {
    let removed = 0;
    for (const k of this.held.keys()) {
      if (!k.startsWith(`${dayKey}\u0000`)) {
        this.held.delete(k);
        removed++;
      }
    }
    return removed;
  }
}

/** The cap itself: clock is injected so the day boundary is testable. */
export class DailyCap {
  private store: DailyQuotaStore;
  private opts: {
    limit: number;
    clock: DayKeyed;
    failOpen?: boolean;
    log?: (message: string, detail?: Record<string, unknown>) => void;
  };
  constructor(store: DailyQuotaStore, opts: {
    limit: number;
    clock: DayKeyed;
    failOpen?: boolean;
    log?: (message: string, detail?: Record<string, unknown>) => void;
  }) {
    // Same reasoning as above: assigned, not sugar.
    this.store = store;
    this.opts = opts;
  }

  async reserve(userId: string): Promise<ReserveOutcome> {
    const dayKey = this.opts.clock.dayKey();
    try {
      if (await this.store.reserve(userId, dayKey, this.opts.limit)) {
        return { counted: true, dayKey };
      }
      throw new QuotaExceededError('Daily allowance reached.', { userId, dayKey, limit: this.opts.limit });
    } catch (error) {
      if (error instanceof QuotaExceededError) throw error;
      if (this.opts.failOpen) {
        this.log('daily cap: counter unavailable, failing open without counting', { userId, dayKey, error: messageOf(error) });
        return { counted: false, dayKey };
      }
      this.log('daily cap: counter unavailable, refusing the call', { userId, dayKey, error: messageOf(error) });
      throw error;
    }
  }

  /**
   * Undo one unit on the day it was taken from. Never throws: a refund problem
   * must not replace the error the caller is reporting.
   */
  async refund(userId: string, dayKey: string): Promise<void> {
    try {
      await this.store.refund(userId, dayKey);
    } catch (error) {
      this.log('daily cap: refund failed, allowance not returned', { userId, dayKey, error: messageOf(error) });
    }
  }

  async usage(userId: string, dayKey?: string): Promise<number> {
    return this.store.usage(userId, dayKey ?? this.opts.clock.dayKey());
  }

  private log(message: string, detail?: Record<string, unknown>): void {
    (this.opts.log ?? ((m: string, d?: Record<string, unknown>) => console.warn(m, d)))(message, detail);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
