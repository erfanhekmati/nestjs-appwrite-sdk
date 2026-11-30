import { randomBytes } from 'node:crypto';
import type { LimitCounter, LimitResult, LimitStore } from '../session/rate-limit/limit-store.js';

/** An `ioredis` or `iovalkey` client or cluster. */
export interface IoredisLike {
  /** Not in node-redis, so it tells the two apart. */
  call(command: string, ...args: any[]): Promise<unknown>;
  eval(script: string, numberOfKeys: number, ...keysAndArgs: any[]): Promise<unknown>;
}

/** A client or cluster of the `redis` package (node-redis). */
export interface NodeRedisLike {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

/** Runs a Lua script, for any other client. */
export type RedisEval = (script: string, keys: string[], args: string[]) => Promise<unknown>;

export interface RedisLimitStoreOptions {
  /** Starts every key. Defaults to `nestjs-appwrite`. */
  prefix?: string;
  /** Milliseconds to wait for Redis before the store counts as failed. Defaults to 1000. */
  timeout?: number;
}

/** Redis refuses expiry times that overflow, such as `Infinity`. */
const MAX_WINDOW_MS = 365 * 24 * 60 * 60_000;

// Each counter is a hash: `n` is its count, `id` names its window. Redis expires it
// when the window ends, so the clocks of the instances don't matter.

/** KEYS: the counters. ARGV: the ID for new windows, then `max` and `windowMs` of each. */
const COUNT = `
local wait = 0
for i, key in ipairs(KEYS) do
  local n = tonumber(redis.call('HGET', key, 'n') or '0')
  if n >= tonumber(ARGV[2 * i]) then
    local left = redis.call('PTTL', key)
    if left < 0 then
      left = tonumber(ARGV[2 * i + 1])
      redis.call('PEXPIRE', key, ARGV[2 * i + 1])
    end
    wait = math.max(wait, left, 1)
  end
end
if wait > 0 then
  return {0, wait}
end
local result = {1}
for i, key in ipairs(KEYS) do
  if redis.call('EXISTS', key) == 0 then
    redis.call('HSET', key, 'n', 1, 'id', ARGV[1])
    redis.call('PEXPIRE', key, ARGV[2 * i + 1])
  else
    redis.call('HINCRBY', key, 'n', 1)
  end
  result[i + 1] = redis.call('HGET', key, 'id')
end
return result
`;

/** KEYS: the counters. ARGV: the window each was counted in. */
const TAKE_BACK = `
for i, key in ipairs(KEYS) do
  if redis.call('HGET', key, 'id') == ARGV[i] then
    if redis.call('HINCRBY', key, 'n', -1) <= 0 then
      redis.call('DEL', key)
    end
  end
end
return 1
`;

const RESET = `return redis.call('DEL', KEYS[1])`;

/**
 * Counts in Redis or Valkey, so every instance of the app shares its limits. The
 * client stays yours to connect and close.
 *
 * Keys hold hashes instead of addresses and emails. All of them are in one slot
 * of a Redis Cluster.
 */
export class RedisLimitStore implements LimitStore {
  private readonly run: RedisEval;
  private readonly prefix: string;
  private readonly timeout: number;

  constructor(
    client: IoredisLike | NodeRedisLike | RedisEval,
    options: RedisLimitStoreOptions = {},
  ) {
    this.run = toEval(client);
    this.prefix = options.prefix ?? 'nestjs-appwrite';
    this.timeout = options.timeout ?? 1000;
    // A timer that is set for longer fires at once.
    if (!(this.timeout > 0 && this.timeout < 2 ** 31)) {
      throw new Error(
        'nestjs-appwrite-sdk: RedisLimitStore "timeout" must be a positive number of milliseconds.',
      );
    }
  }

  async count(counters: LimitCounter[]): Promise<LimitResult> {
    const args = counters.flatMap(({ max, windowMs }) => [
      String(max),
      String(Math.min(Math.ceil(windowMs), MAX_WINDOW_MS)),
    ]);
    const id = randomBytes(9).toString('base64url');
    const reply = this.run(COUNT, this.keys(counters), [id, ...args]).then((given) =>
      parse(given, counters.length),
    );
    return this.inTime(reply, (late) => {
      // Clients queue commands while they are offline. The caller has been turned
      // away by the time this one ran, so it must not count.
      if (late.allowed) this.takeBack(counters, late.windows).catch(() => {});
    });
  }

  async takeBack(counters: LimitCounter[], windows: string[]): Promise<void> {
    await this.inTime(this.run(TAKE_BACK, this.keys(counters), windows));
  }

  async reset(counter: LimitCounter): Promise<void> {
    await this.inTime(this.run(RESET, this.keys([counter]), []));
  }

  /** The braces put every key in the same slot of a cluster, which scripts need. */
  private keys(counters: LimitCounter[]): string[] {
    return counters.map(({ group, key }) => `${this.prefix}:{limits}:${group}:${key}`);
  }

  private inTime<Reply>(reply: Promise<Reply>, late?: (reply: Reply) => void): Promise<Reply> {
    return new Promise((resolve, reject) => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`Redis did not answer within ${this.timeout} ms.`));
      }, this.timeout);
      reply.then(
        (value) => {
          clearTimeout(timer);
          if (timedOut) late?.(value);
          else resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }
}

function toEval(client: IoredisLike | NodeRedisLike | RedisEval): RedisEval {
  if (typeof client === 'function') return async (...args) => client(...args);
  if (typeof client?.eval !== 'function') {
    throw new Error(
      'nestjs-appwrite-sdk: RedisLimitStore needs an ioredis or node-redis client, or a function that runs a script.',
    );
  }
  // `async`, so that what a client throws becomes a rejection.
  if (isIoredis(client)) {
    return async (script, keys, args) => client.eval(script, keys.length, ...keys, ...args);
  }
  return async (script, keys, args) => client.eval(script, { keys, arguments: args });
}

function isIoredis(client: IoredisLike | NodeRedisLike): client is IoredisLike {
  return typeof (client as IoredisLike).call === 'function';
}

/** Numbers and text may arrive as strings or buffers, as the client is set up. */
function parse(reply: unknown, counters: number): LimitResult {
  if (Array.isArray(reply) && !reply.includes(null)) {
    const [allowed, ...rest] = reply.map(String);
    if (allowed === '1' && rest.length === counters) return { allowed: true, windows: rest };
    const retryAfterMs = Number(rest[0]);
    if (allowed === '0' && retryAfterMs > 0) return { allowed: false, retryAfterMs };
  }
  throw new Error('Redis answered with something other than a count.');
}
