import { HttpException, HttpStatus } from '@nestjs/common';

/** What one IP address may do across all accounts, as a multiple of the per-account limit. */
export const PER_IP_FACTOR = 5;
const MAX_KEYS = 10_000;

interface Window {
  count: number;
  resetAt: number;
}

/**
 * Fixed-window counts in this process's memory. It holds a limited number of
 * keys and drops the one counted longest ago first.
 */
export class FixedWindows {
  private readonly windows = new Map<string, Window>();

  constructor(
    private readonly windowMs: number,
    private readonly now: () => number,
  ) {}

  /** Seconds until `key` is under `max` again, or 0 when it is now. */
  waitFor(key: string, max: number): number {
    const window = this.current(key);
    return window && window.count >= max ? Math.ceil((window.resetAt - this.now()) / 1000) : 0;
  }

  /** @returns takes this one count back */
  count(key: string): () => void {
    const window = this.current(key) ?? { count: 0, resetAt: this.now() + this.windowMs };
    window.count++;
    this.windows.delete(key);
    this.windows.set(key, window);
    while (this.windows.size > MAX_KEYS) {
      const oldest = this.windows.keys().next().value;
      if (oldest === undefined) break;
      this.windows.delete(oldest);
    }
    return () => {
      // The window itself, so a count never comes out of a later one.
      window.count--;
      if (window.count === 0 && this.windows.get(key) === window) this.windows.delete(key);
    };
  }

  delete(key: string): void {
    this.windows.delete(key);
  }

  private current(key: string): Window | undefined {
    const window = this.windows.get(key);
    if (window && window.resetAt <= this.now()) {
      this.windows.delete(key);
      return undefined;
    }
    return window;
  }
}

export interface Counter {
  windows: FixedWindows;
  key: string;
  max: number;
}

export type Counted = { allowed: false; retryAfter: number } | { allowed: true; takeBack(): void };

/**
 * Counts one on every counter, or on none when one of them is full. It is
 * synchronous, so requests made in parallel can't all pass the check.
 */
export function countAll(counters: Counter[]): Counted {
  const retryAfter = Math.max(
    ...counters.map(({ windows, key, max }) => windows.waitFor(key, max)),
  );
  if (retryAfter > 0) return { allowed: false, retryAfter };

  const taken = counters.map(({ windows, key }) => windows.count(key));
  // Emptied as it runs, so a second call takes nothing more back.
  return { allowed: true, takeBack: () => taken.splice(0).forEach((undo) => undo()) };
}

/** The `429` for a full counter. `what` completes "Too many …". */
export function tooManyRequests(what: string, retryAfter: number): HttpException {
  return new HttpException(
    {
      statusCode: HttpStatus.TOO_MANY_REQUESTS,
      error: 'Too Many Requests',
      message: `Too many ${what}. Try again in ${Math.ceil(retryAfter / 60)} minute(s).`,
      retryAfter,
    },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}
