import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RedisLimitStore } from '../../../src/redis/index.js';
import type { LimitCounter, LimitStore } from '../../../src/session/rate-limit/limit-store.js';
import { MemoryLimitStore } from '../../../src/session/rate-limit/memory-limit-store.js';
import { TestRedis, redisUrl } from '../../support/redis.js';

let group: string;
beforeEach(() => {
  group = `test:${randomUUID()}`;
});

const counter = (key: string, max = 2, windowMs = 60_000): LimitCounter => ({
  group,
  key,
  max,
  windowMs,
});

/** What every store has to do. */
function behavesLikeAStore(storeFor: () => LimitStore): void {
  let store: LimitStore;
  beforeEach(() => {
    store = storeFor();
  });

  const count = async (...counters: LimitCounter[]) => {
    const result = await store.count(counters);
    if (!result.allowed) throw new Error('refused');
    return result.windows;
  };
  const isFull = async (...counters: LimitCounter[]) => !(await store.count(counters)).allowed;

  it('refuses once the counter is full, and says how long to wait', async () => {
    await count(counter('a'));
    await count(counter('a'));

    const result = await store.count([counter('a')]);

    if (result.allowed) throw new Error('It was allowed.');
    expect(result.retryAfterMs).toBeGreaterThan(50_000);
    expect(result.retryAfterMs).toBeLessThanOrEqual(60_000);
  });

  it('keeps keys and groups apart', async () => {
    await count(counter('a', 1));

    await count(counter('b', 1));
    await count({ ...counter('a', 1), group: `${group}:other` });
    expect(await isFull(counter('a', 1))).toBe(true);
  });

  it('counts on no counter when one is full', async () => {
    await count(counter('full', 1));
    for (let i = 0; i < 5; i++) {
      expect(await isFull(counter('free', 1), counter('full', 1))).toBe(true);
    }

    await count(counter('free', 1));
  });

  it('waits for the counter that takes longest', async () => {
    await count(counter('short', 1, 5_000));
    await count(counter('long', 1, 60_000));

    const result = await store.count([counter('long', 1), counter('short', 1)]);

    if (result.allowed) throw new Error('It was allowed.');
    expect(result.retryAfterMs).toBeGreaterThan(50_000);
  });

  it('lets no more than the maximum through in parallel', async () => {
    const results = await Promise.all(
      Array.from({ length: 200 }, () => store.count([counter('a', 10), counter('b', 100)])),
    );

    expect(results.filter(({ allowed }) => allowed)).toHaveLength(10);
  });

  it('starts over when the window ends, however often it was counted meanwhile', async () => {
    const short = counter('a', 2, 800);
    await count(short);
    await sleep(400);
    await count(short);
    expect(await isFull(short)).toBe(true);
    await sleep(600);

    await count(short);
  });

  it('takes a count back from every counter', async () => {
    const counters = [counter('a', 1), counter('b', 1)];
    const windows = await count(...counters);

    await store.takeBack(counters, windows);

    await count(...counters);
  });

  it('takes back one count, not the window', async () => {
    await count(counter('a'));
    const windows = await count(counter('a'));

    await store.takeBack([counter('a')], windows);

    await count(counter('a'));
    expect(await isFull(counter('a'))).toBe(true);
  });

  it('takes nothing out of a later window', async () => {
    const short = counter('a', 1, 150);
    const windows = await count(short);
    await sleep(300);
    const later = counter('a', 1, 60_000);
    await count(later);

    await store.takeBack([short], windows);

    expect(await isFull(later)).toBe(true);
  });

  it('takes nothing out of the window that follows a reset', async () => {
    const windows = await count(counter('a', 1));
    await store.reset(counter('a', 1));
    await count(counter('a', 1));

    await store.takeBack([counter('a', 1)], windows);

    expect(await isFull(counter('a', 1))).toBe(true);
  });

  it('resets one counter', async () => {
    await count(counter('a', 1), counter('b', 1));

    await store.reset(counter('a', 1));

    await count(counter('a', 1));
    expect(await isFull(counter('b', 1))).toBe(true);
  });

  it('takes windows of a fraction or without an end', async () => {
    await count(counter('a', 1, 60_000.5), counter('b', 1, Infinity));

    expect(await isFull(counter('b', 1, Infinity))).toBe(true);
  });
}

describe('MemoryLimitStore', () => {
  behavesLikeAStore(() => new MemoryLimitStore());

  it('drops the key counted longest ago past 10 000, per group', async () => {
    const store = new MemoryLimitStore();
    const other = { ...counter('kept', 1), group: 'other' };
    await store.count([other]);
    await store.count([counter('first', 1)]);
    await store.count([counter('counted again', 2)]);
    for (let i = 0; i < 9_999; i++) {
      await store.count([counter(`${i}`, 1)]);
      if (i === 100) await store.count([counter('counted again', 2)]);
    }
    await store.count([counter('one more', 1)]);

    expect((await store.count([counter('counted again', 2)])).allowed).toBe(false);
    expect((await store.count([counter('9998', 1)])).allowed).toBe(false);
    expect((await store.count([other])).allowed).toBe(false);
    expect((await store.count([counter('first', 1)])).allowed).toBe(true);
  });
});

describe.skipIf(!redisUrl)('RedisLimitStore on a real server', () => {
  let redis: TestRedis;
  beforeAll(async () => {
    redis = await TestRedis.connect(redisUrl!);
  });
  afterAll(() => redis?.close());

  behavesLikeAStore(() => new RedisLimitStore(redis));

  const redisKey = () => `nestjs-appwrite:{limits}:${group}:a`;

  it('shares counts between instances', async () => {
    const other = await TestRedis.connect(redisUrl!);
    try {
      const stores = [new RedisLimitStore(redis), new RedisLimitStore(other)];
      const results = await Promise.all(
        Array.from({ length: 200 }, (_, i) => stores[i % 2]!.count([counter('a', 10)])),
      );
      expect(results.filter(({ allowed }) => allowed)).toHaveLength(10);
    } finally {
      other.close();
    }
  });

  it('keeps prefixes apart', async () => {
    await new RedisLimitStore(redis, { prefix: 'one' }).count([counter('a', 1)]);

    const result = await new RedisLimitStore(redis, { prefix: 'two' }).count([counter('a', 1)]);

    expect(result.allowed).toBe(true);
  });

  it('leaves nothing without an expiry', async () => {
    await new RedisLimitStore(redis).count([counter('a')]);

    expect(await redis.call('PTTL', redisKey())).toBeGreaterThan(50_000);
  });

  it('gives a full counter that lost its expiry a new one', async () => {
    const store = new RedisLimitStore(redis);
    await store.count([counter('a', 1)]);
    await redis.call('PERSIST', redisKey());

    expect(await store.count([counter('a', 1)])).toEqual({ allowed: false, retryAfterMs: 60_000 });
    expect(await redis.call('PTTL', redisKey())).toBeGreaterThan(50_000);
  });
});
