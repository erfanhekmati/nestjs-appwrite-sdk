export interface SignInLimitOptions {
  /** Per IP and account, per window. Defaults to 10. */
  maxFailures?: number;
  /** Defaults to 15 minutes. */
  windowMs?: number;
}

export type ResolvedSignInLimit = Required<SignInLimitOptions> & { enabled: boolean };

/** Per-IP budget across all accounts, as a multiple of the per-account limit. */
const PER_IP_FACTOR = 5;
const MAX_KEYS = 10_000;

export function resolveSignInLimit(
  options: SignInLimitOptions | false | undefined,
  where: string,
): ResolvedSignInLimit {
  if (options === false) return { enabled: false, maxFailures: 0, windowMs: 0 };
  const resolved = {
    enabled: true,
    maxFailures: options?.maxFailures ?? 10,
    windowMs: options?.windowMs ?? 15 * 60_000,
  };
  if (!Number.isInteger(resolved.maxFailures) || resolved.maxFailures < 1) {
    throw new Error(`${where}: "signInLimit.maxFailures" must be a positive integer.`);
  }
  if (!(resolved.windowMs > 0)) {
    throw new Error(`${where}: "signInLimit.windowMs" must be more than 0.`);
  }
  return resolved;
}

/**
 * Fixed-window failure counter, per IP+account and per IP. In-memory and
 * per process: pair it with a shared throttler when running several instances.
 */
export class AttemptLimiter {
  private readonly windows = new Map<string, { failures: number; resetAt: number }>();

  constructor(
    private readonly limit: ResolvedSignInLimit,
    private readonly now: () => number = Date.now,
  ) {}

  /** Seconds to wait, or 0 when allowed. */
  retryAfter(ip: string, account: string): number {
    if (!this.limit.enabled) return 0;
    const wait = (key: string, max: number) => {
      const window = this.current(key);
      return window && window.failures >= max ? Math.ceil((window.resetAt - this.now()) / 1000) : 0;
    };
    return Math.max(
      wait(this.accountKey(ip, account), this.limit.maxFailures),
      wait(this.ipKey(ip), this.limit.maxFailures * PER_IP_FACTOR),
    );
  }

  fail(ip: string, account: string): void {
    if (!this.limit.enabled) return;
    for (const key of [this.accountKey(ip, account), this.ipKey(ip)]) {
      const window = this.current(key) ?? {
        failures: 0,
        resetAt: this.now() + this.limit.windowMs,
      };
      window.failures++;
      this.windows.delete(key);
      this.windows.set(key, window);
    }
    while (this.windows.size > MAX_KEYS) {
      const oldest = this.windows.keys().next().value;
      if (oldest === undefined) break;
      this.windows.delete(oldest);
    }
  }

  /** Resets the account's count; the per-IP count is kept. */
  succeed(ip: string, account: string): void {
    this.windows.delete(this.accountKey(ip, account));
  }

  private current(key: string) {
    const window = this.windows.get(key);
    if (window && window.resetAt <= this.now()) {
      this.windows.delete(key);
      return undefined;
    }
    return window;
  }

  private accountKey(ip: string, account: string) {
    return `${ip}\u0000${account.trim().toLowerCase()}`;
  }

  private ipKey(ip: string) {
    return `${ip}\u0000*`;
  }
}
