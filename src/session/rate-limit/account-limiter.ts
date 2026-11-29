import {
  type Counter,
  FixedWindows,
  PER_IP_FACTOR,
  countAll,
  tooManyRequests,
} from './fixed-windows.js';

export interface AccountLimitOptions {
  /**
   * Messages, such as recovery emails, per recipient per window. Each IP address
   * gets five times as many. Defaults to 5.
   */
  maxSends?: number;
  /** New accounts per IP address per window. Defaults to 20. */
  maxSignUps?: number;
  /** Defaults to 1 hour. */
  windowMs?: number;
}

export type ResolvedAccountLimit = Required<AccountLimitOptions> & { enabled: boolean };

export function resolveAccountLimit(
  options: AccountLimitOptions | false | undefined,
  where: string,
): ResolvedAccountLimit {
  if (options === false) return { enabled: false, maxSends: 0, maxSignUps: 0, windowMs: 0 };
  const resolved = {
    enabled: true,
    maxSends: options?.maxSends ?? 5,
    maxSignUps: options?.maxSignUps ?? 20,
    windowMs: options?.windowMs ?? 60 * 60_000,
  };
  for (const name of ['maxSends', 'maxSignUps'] as const) {
    if (!Number.isInteger(resolved[name]) || resolved[name] < 1) {
      throw new Error(`${where}: "accountLimit.${name}" must be a positive integer.`);
    }
  }
  if (!(resolved.windowMs > 0)) {
    throw new Error(`${where}: "accountLimit.windowMs" must be more than 0.`);
  }
  return resolved;
}

/**
 * Limits what a caller can make Appwrite do before signing in: send messages and
 * create accounts. Every attempt counts, whatever comes of it, and whether or not
 * the account exists. In-memory and per process, like `AttemptLimiter`.
 */
export class AccountLimiter {
  private readonly recipients: FixedWindows;
  private readonly senders: FixedWindows;
  private readonly signUps: FixedWindows;

  constructor(
    private readonly limit: ResolvedAccountLimit,
    now: () => number = Date.now,
  ) {
    this.recipients = new FixedWindows(limit.windowMs, now);
    this.senders = new FixedWindows(limit.windowMs, now);
    this.signUps = new FixedWindows(limit.windowMs, now);
  }

  /** @throws HttpException 429 */
  countSend(ip: string, recipient: string): void {
    const { maxSends } = this.limit;
    this.count('messages requested', [
      { windows: this.recipients, key: recipient.trim().toLowerCase(), max: maxSends },
      { windows: this.senders, key: ip, max: maxSends * PER_IP_FACTOR },
    ]);
  }

  /** @throws HttpException 429 */
  countSignUp(ip: string): void {
    this.count('sign-ups', [{ windows: this.signUps, key: ip, max: this.limit.maxSignUps }]);
  }

  private count(what: string, counters: Counter[]): void {
    if (!this.limit.enabled) return;
    const counted = countAll(counters);
    if (!counted.allowed) throw tooManyRequests(what, counted.retryAfter);
  }
}
