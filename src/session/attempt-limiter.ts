export interface SignInLimitOptions {
  /**
   * Per IP and account, per window. Also per account across all IP addresses for
   * one-time codes. Defaults to 10.
   */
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

interface Window {
  attempts: number;
  resetAt: number;
}

interface Counter {
  windows: Map<string, Window>;
  key: string;
  max: number;
}

/** An attempt that was counted, or the seconds to wait before another is allowed. */
export type Reservation =
  | { allowed: false; retryAfter: number }
  | {
      allowed: true;
      /** Takes the attempt back, when its outcome says nothing about the credentials. */
      refund(): void;
      /** `refund()`, and clears what the account has counted against this IP address. */
      succeed(): void;
    };

/**
 * Fixed-window counter of failed attempts, per IP+account, per IP and, on request,
 * per account. In-memory and per process: pair it with a shared throttler when
 * running several instances.
 */
export class AttemptLimiter {
  /** Keyed by IP address, alone or with an account. */
  private readonly byAddress = new Map<string, Window>();
  /** Kept apart, so attempts that aren't counted per account can't push these out. */
  private readonly byAccount = new Map<string, Window>();

  constructor(
    private readonly limit: ResolvedSignInLimit,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Checks the limits and counts the attempt in one synchronous step, so that
   * attempts made in parallel can't all pass the check. It stays counted, as a
   * failure, unless it is taken back.
   *
   * `perAccount` also counts the account across all IP addresses, for secrets
   * short enough to guess.
   */
  reserve(ip: string, account: string, options: { perAccount?: boolean } = {}): Reservation {
    if (!this.limit.enabled) return { allowed: true, refund() {}, succeed() {} };

    const name = account.trim().toLowerCase();
    const { maxFailures } = this.limit;
    const pair = JSON.stringify([ip, name]);
    const counters: Counter[] = [
      { windows: this.byAddress, key: pair, max: maxFailures },
      { windows: this.byAddress, key: JSON.stringify([ip]), max: maxFailures * PER_IP_FACTOR },
    ];
    if (options.perAccount) {
      counters.push({ windows: this.byAccount, key: name, max: maxFailures });
    }

    const retryAfter = Math.max(...counters.map((counter) => this.waitFor(counter)));
    if (retryAfter > 0) return { allowed: false, retryAfter };

    const taken = counters.map((counter) => this.count(counter));
    // Emptied as it runs, so a second call takes nothing more back.
    const refund = () => taken.splice(0).forEach((takeBack) => takeBack());
    return {
      allowed: true,
      refund,
      succeed: () => {
        refund();
        this.byAddress.delete(pair);
      },
    };
  }

  /** Seconds until the counter allows another attempt, or 0. */
  private waitFor({ windows, key, max }: Counter): number {
    const window = this.current(windows, key);
    return window && window.attempts >= max ? Math.ceil((window.resetAt - this.now()) / 1000) : 0;
  }

  /** @returns takes this one attempt back */
  private count({ windows, key }: Counter): () => void {
    const window = this.current(windows, key) ?? {
      attempts: 0,
      resetAt: this.now() + this.limit.windowMs,
    };
    window.attempts++;
    windows.delete(key);
    windows.set(key, window);
    while (windows.size > MAX_KEYS) {
      const oldest = windows.keys().next().value;
      if (oldest === undefined) break;
      windows.delete(oldest);
    }
    return () => {
      // The window itself, so an attempt never comes out of a later one.
      window.attempts--;
      if (window.attempts === 0 && windows.get(key) === window) windows.delete(key);
    };
  }

  private current(windows: Map<string, Window>, key: string): Window | undefined {
    const window = windows.get(key);
    if (window && window.resetAt <= this.now()) {
      windows.delete(key);
      return undefined;
    }
    return window;
  }
}
