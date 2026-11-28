import type { Client } from 'node-appwrite';
import { isAppwriteException } from '../errors/appwrite-exception.utils.js';

export interface AppwriteCallInfo {
  connection: string;
  method: string;
  /** Path only. Query strings and headers are withheld so traces carry no secrets. */
  path: string;
  /** 1-based; retries increment it. */
  attempt: number;
}

/** Wraps each Appwrite call (and each retry). Must call `run()` exactly once. */
export type AppwriteInstrumentation = <T>(
  call: AppwriteCallInfo,
  run: () => Promise<T>,
) => Promise<T>;

export interface AppwriteRetryOptions {
  /** Retries after the first attempt. Defaults to 2. */
  attempts?: number;
  /** Base backoff in ms, doubled per retry with full jitter. Defaults to 100. */
  minDelay?: number;
  /** Defaults to 2000. */
  maxDelay?: number;
}

export type ResolvedRetryOptions = Required<AppwriteRetryOptions>;

const IDEMPOTENT = new Set(['GET', 'HEAD']);
const RETRYABLE_STATUS = new Set([0, 429, 500, 502, 503, 504]);

export function resolveRetryOptions(
  retry: AppwriteRetryOptions | boolean | undefined,
  where: string,
): ResolvedRetryOptions {
  if (retry === undefined || retry === false) return { attempts: 0, minDelay: 0, maxDelay: 0 };
  const options = retry === true ? {} : retry;
  const resolved = {
    attempts: options.attempts ?? 2,
    minDelay: options.minDelay ?? 100,
    maxDelay: options.maxDelay ?? 2000,
  };
  if (!Number.isInteger(resolved.attempts) || resolved.attempts < 0 || resolved.attempts > 10) {
    throw new Error(`${where}: "retry.attempts" must be an integer from 0 to 10.`);
  }
  if (!(resolved.minDelay >= 0) || !(resolved.maxDelay >= resolved.minDelay)) {
    throw new Error(
      `${where}: "retry.minDelay" and "retry.maxDelay" must be 0 or more, with maxDelay >= minDelay.`,
    );
  }
  return resolved;
}

/** Rate limits, upstream 5xx and network failures. */
export function isRetryableError(error: unknown): boolean {
  if (isAppwriteException(error)) return RETRYABLE_STATUS.has(error.code);
  // fetch() rejects with TypeError on connection failures.
  return error instanceof TypeError;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Patches `call`/`redirect` on one client instance. Only GET and HEAD are
 * retried: a failed write may still have been applied.
 */
export function addResilience(
  client: Client,
  connection: string,
  retry: ResolvedRetryOptions,
  instrument: AppwriteInstrumentation | undefined,
): Client {
  if (retry.attempts === 0 && !instrument) return client;

  const run = async <T>(
    method: string,
    url: URL,
    attempt: () => Promise<T>,
    canRetry: boolean,
  ): Promise<T> => {
    const retries = canRetry && IDEMPOTENT.has(method.toUpperCase()) ? retry.attempts : 0;
    for (let tryNumber = 1; ; tryNumber++) {
      const info: AppwriteCallInfo = {
        connection,
        method: method.toUpperCase(),
        path: url.pathname,
        attempt: tryNumber,
      };
      try {
        return await (instrument ? instrument(info, attempt) : attempt());
      } catch (error) {
        if (tryNumber > retries || !isRetryableError(error)) throw error;
        const ceiling = Math.min(retry.maxDelay, retry.minDelay * 2 ** (tryNumber - 1));
        await sleep(Math.random() * ceiling);
      }
    }
  };

  const call = client.call.bind(client);
  client.call = (method, url, headers, params, responseType) =>
    run(method, url, () => call(method, url, headers, params, responseType), true);
  const redirect = client.redirect.bind(client);
  client.redirect = (method, url, headers, params) =>
    run(method, url, () => redirect(method, url, headers, params), false);
  return client;
}
