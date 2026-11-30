import { createHash } from 'node:crypto';
import { HttpException, HttpStatus, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { LimitCounter, LimitStore } from './limit-store.js';
import { MemoryLimitStore } from './memory-limit-store.js';

/** What one IP address may do across all accounts, as a multiple of the per-account limit. */
export const PER_IP_FACTOR = 5;

export type LimitStoreFailure = 'refuse' | 'memory';

export type Counted =
  | { allowed: false; retryAfter: number }
  | {
      allowed: true;
      /** Never rejects. Works once. */
      takeBack(): Promise<void>;
      /** Sets a counter back to zero. Never rejects. */
      reset(counter: LimitCounter): Promise<void>;
    };

export interface LimitCountsOptions {
  projectId: string;
  /** Counts in memory when left out. */
  limitStore?: LimitStore;
  /** Defaults to `refuse`. */
  limitStoreFailure?: LimitStoreFailure;
}

/** Counts in the store of one connection, and deals with a store that fails. */
export class LimitCounts {
  private readonly logger = new Logger('AppwriteLimits');
  private readonly store: LimitStore;
  /** Counts while the store fails, with `limitStoreFailure: 'memory'`. */
  private readonly fallback?: MemoryLimitStore;
  private failing = false;

  constructor(private readonly options: LimitCountsOptions) {
    this.store = options.limitStore ?? new MemoryLimitStore();
    if (options.limitStore && options.limitStoreFailure === 'memory') {
      this.fallback = new MemoryLimitStore();
    }
  }

  /** The key is hashed, so a shared store holds no addresses or emails, however long. */
  counter(group: string, key: string, max: number, windowMs: number): LimitCounter {
    return {
      group: `${this.options.projectId}:${group}`,
      key: createHash('sha256').update(key).digest('hex'),
      max,
      windowMs,
    };
  }

  /**
   * Counts one on every counter, or on none when one of them is full.
   *
   * @throws ServiceUnavailableException when the store fails and may not be replaced
   */
  async count(counters: LimitCounter[]): Promise<Counted> {
    let store = this.store;
    let result;
    try {
      result = await store.count(counters);
      this.recovered();
    } catch (error) {
      this.failed(error);
      if (!this.fallback) {
        throw new ServiceUnavailableException(
          'This is not available at the moment. Try again later.',
        );
      }
      store = this.fallback;
      result = await store.count(counters);
    }
    if (!result.allowed) {
      return { allowed: false, retryAfter: Math.ceil(result.retryAfterMs / 1000) };
    }

    const { windows } = result;
    let taken = false;
    return {
      allowed: true,
      takeBack: async () => {
        if (taken) return;
        taken = true;
        await this.quietly(() => store.takeBack(counters, windows));
      },
      reset: (counter) => this.quietly(() => store.reset(counter)),
    };
  }

  /** For what follows the attempt, whose outcome must not change when the store fails. */
  private async quietly(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.failed(error);
    }
  }

  /** Logged once per outage, as callers decide how often they try. */
  private failed(error: unknown): void {
    if (this.failing) return;
    this.failing = true;
    this.logger.error(
      `The limit store failed. Until it works again, ${
        this.fallback ? 'limits are counted in memory' : 'limited calls are refused'
      }. ${error instanceof Error ? error.message : String(error)}`,
      error instanceof Error ? error.stack : undefined,
    );
  }

  private recovered(): void {
    if (!this.failing) return;
    this.failing = false;
    this.logger.log('The limit store works again.');
  }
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
