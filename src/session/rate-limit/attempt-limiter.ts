import { type LimitCounts, PER_IP_FACTOR } from './limit-counts.js';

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
      refund(): Promise<void>;
      /** `refund()`, and clears what the account has counted against this IP address. */
      succeed(): Promise<void>;
    };

/**
 * Fixed-window counter of failed attempts, per IP+account, per IP and, on request,
 * per account.
 */
export class AttemptLimiter {
  /** @param name keeps the counts apart from those of other limiters */
  constructor(
    private readonly limit: ResolvedSignInLimit,
    private readonly counts: LimitCounts,
    private readonly name: string,
  ) {}

  /**
   * Checks the limits and counts the attempt in one step. It stays counted, as a
   * failure, unless it is taken back.
   *
   * `perAccount` also counts the account across all IP addresses, for secrets
   * short enough to guess.
   *
   * @throws ServiceUnavailableException when the limit store fails
   */
  async reserve(
    ip: string,
    account: string,
    options: { perAccount?: boolean } = {},
  ): Promise<Reservation> {
    if (!this.limit.enabled) return { allowed: true, async refund() {}, async succeed() {} };

    const name = account.trim().toLowerCase();
    const { maxFailures, windowMs } = this.limit;
    const counter = (group: string, key: string, max: number) =>
      this.counts.counter(`${this.name}:${group}`, key, max, windowMs);
    const pair = counter('address', JSON.stringify([ip, name]), maxFailures);
    const counters = [pair, counter('address', JSON.stringify([ip]), maxFailures * PER_IP_FACTOR)];
    // A group of its own, so attempts that aren't counted per account can't push these out.
    if (options.perAccount) counters.push(counter('account', name, maxFailures));

    const counted = await this.counts.count(counters);
    if (!counted.allowed) return counted;
    return {
      allowed: true,
      refund: counted.takeBack,
      succeed: async () => {
        await Promise.all([counted.takeBack(), counted.reset(pair)]);
      },
    };
  }
}
