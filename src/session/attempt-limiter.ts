import { type Counter, FixedWindows, PER_IP_FACTOR, countAll } from './fixed-windows.js';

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
  private readonly byAddress: FixedWindows;
  /** Kept apart, so attempts that aren't counted per account can't push these out. */
  private readonly byAccount: FixedWindows;

  constructor(
    private readonly limit: ResolvedSignInLimit,
    now: () => number = Date.now,
  ) {
    this.byAddress = new FixedWindows(limit.windowMs, now);
    this.byAccount = new FixedWindows(limit.windowMs, now);
  }

  /**
   * Checks the limits and counts the attempt in one step. It stays counted, as a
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

    const counted = countAll(counters);
    if (!counted.allowed) return counted;
    return {
      allowed: true,
      refund: counted.takeBack,
      succeed: () => {
        counted.takeBack();
        this.byAddress.delete(pair);
      },
    };
  }
}
