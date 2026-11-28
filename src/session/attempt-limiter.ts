export interface SignInLimitOptions {
  /** Failed sign-ins allowed per IP address and account in each window. Defaults to 10. */
  maxFailures?: number;
  /** Window length in milliseconds. Defaults to 15 minutes. */
  windowMs?: number;
}

export type ResolvedSignInLimit = Required<SignInLimitOptions> & { enabled: boolean };

/** An IP address may fail this many times more than one account, across all accounts. */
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
 * Counts failed sign-ins in memory, per IP address and account and per IP
 * address. Appwrite does not rate-limit requests made with an API key, so a
 * server that signs users in with its key has to do it.
 *
 * The count lives in each process. Behind several instances, also limit the
 * sign-in route with `@nestjs/throttler` and shared storage.
 */
export class AttemptLimiter {
  private readonly windows = new Map<string, { failures: number; resetAt: number }>();

  constructor(
    private readonly limit: ResolvedSignInLimit,
    private readonly now: () => number = Date.now,
  ) {}

  /** Seconds until the next attempt is allowed, or 0 when it is allowed now. */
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

  /** Forgets the failures of an account after it signs in. */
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
