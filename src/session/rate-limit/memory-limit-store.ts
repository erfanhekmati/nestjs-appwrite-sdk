import type { LimitCounter, LimitResult, LimitStore } from './limit-store.js';

const MAX_KEYS_PER_GROUP = 10_000;

interface Window {
  id: string;
  count: number;
  resetAt: number;
}

/**
 * Counts in this process's memory. It holds a limited number of keys per group,
 * so one group can't push out another's, and drops the one counted longest ago
 * first.
 */
export class MemoryLimitStore implements LimitStore {
  private readonly groups = new Map<string, Map<string, Window>>();
  private lastId = 0;

  constructor(private readonly now: () => number = Date.now) {}

  // Nothing in here waits, so requests made in parallel can't all pass the check.
  async count(counters: LimitCounter[]): Promise<LimitResult> {
    const waits = counters.map((counter) => {
      const window = this.current(counter);
      return window && window.count >= counter.max ? window.resetAt - this.now() : 0;
    });
    const retryAfterMs = Math.max(...waits);
    if (retryAfterMs > 0) return { allowed: false, retryAfterMs };
    return { allowed: true, windows: counters.map((counter) => this.add(counter)) };
  }

  async takeBack(counters: LimitCounter[], windows: string[]): Promise<void> {
    counters.forEach((counter, index) => {
      const window = this.current(counter);
      if (!window || window.id !== windows[index]) return;
      window.count--;
      if (window.count === 0) this.group(counter).delete(counter.key);
    });
  }

  async reset(counter: LimitCounter): Promise<void> {
    this.group(counter).delete(counter.key);
  }

  private add(counter: LimitCounter): string {
    const group = this.group(counter);
    const window = this.current(counter) ?? {
      id: String(++this.lastId),
      count: 0,
      resetAt: this.now() + counter.windowMs,
    };
    window.count++;
    group.delete(counter.key);
    group.set(counter.key, window);
    while (group.size > MAX_KEYS_PER_GROUP) {
      const oldest = group.keys().next().value;
      if (oldest === undefined) break;
      group.delete(oldest);
    }
    return window.id;
  }

  private current(counter: LimitCounter): Window | undefined {
    const group = this.group(counter);
    const window = group.get(counter.key);
    if (window && window.resetAt <= this.now()) {
      group.delete(counter.key);
      return undefined;
    }
    return window;
  }

  private group({ group }: LimitCounter): Map<string, Window> {
    let windows = this.groups.get(group);
    if (!windows) this.groups.set(group, (windows = new Map()));
    return windows;
  }
}
