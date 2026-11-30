import { type LimitCounts, PER_IP_FACTOR, tooManyRequests } from './limit-counts.js';
import type { LimitCounter } from './limit-store.js';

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
 * the account exists.
 */
export class AccountLimiter {
  constructor(
    private readonly limit: ResolvedAccountLimit,
    private readonly counts: LimitCounts,
  ) {}

  /**
   * @throws HttpException 429
   * @throws ServiceUnavailableException when the limit store fails
   */
  async countSend(ip: string, recipient: string): Promise<void> {
    const { maxSends } = this.limit;
    await this.count('messages requested', [
      this.counter('recipient', recipient.trim().toLowerCase(), maxSends),
      this.counter('sender', ip, maxSends * PER_IP_FACTOR),
    ]);
  }

  /**
   * @throws HttpException 429
   * @throws ServiceUnavailableException when the limit store fails
   */
  async countSignUp(ip: string): Promise<void> {
    await this.count('sign-ups', [this.counter('sign-up', ip, this.limit.maxSignUps)]);
  }

  private counter(group: string, key: string, max: number): LimitCounter {
    return this.counts.counter(group, key, max, this.limit.windowMs);
  }

  private async count(what: string, counters: LimitCounter[]): Promise<void> {
    if (!this.limit.enabled) return;
    const counted = await this.counts.count(counters);
    if (!counted.allowed) throw tooManyRequests(what, counted.retryAfter);
  }
}
