import { describe, expect, it } from 'vitest';
import {
  AttemptLimiter,
  type ResolvedSignInLimit,
  resolveSignInLimit,
} from '../../../src/session/rate-limit/attempt-limiter.js';
import { LimitCounts } from '../../../src/session/rate-limit/limit-counts.js';
import { MemoryLimitStore } from '../../../src/session/rate-limit/memory-limit-store.js';

const limiterFor = (
  limit: ResolvedSignInLimit,
  limitStore = new MemoryLimitStore(),
  name = 'test',
) => new AttemptLimiter(limit, new LimitCounts({ projectId: 'p', limitStore }), name);

describe('AttemptLimiter', () => {
  it('blocks after maxFailures, per account and per IP, until the window ends', async () => {
    let now = 0;
    const limiter = limiterFor(
      { enabled: true, maxFailures: 2, windowMs: 1000 },
      new MemoryLimitStore(() => now),
    );
    const attempt = (ip: string, account: string) => limiter.reserve(ip, account);
    expect((await attempt('1.1.1.1', 'a')).allowed).toBe(true);
    expect((await attempt('1.1.1.1', 'A ')).allowed).toBe(true);
    expect(await attempt('1.1.1.1', 'a')).toEqual({ allowed: false, retryAfter: 1 });
    expect((await attempt('2.2.2.2', 'a')).allowed).toBe(true);
    for (const account of ['b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'])
      expect((await attempt('1.1.1.1', account)).allowed).toBe(true);
    // 10 failures from one address block it for every account (5 x maxFailures).
    expect((await attempt('1.1.1.1', 'new')).allowed).toBe(false);
    now = 1000;
    expect((await attempt('1.1.1.1', 'a')).allowed).toBe(true);
  });

  it('counts an account across addresses only when asked to', async () => {
    const limiter = limiterFor({ enabled: true, maxFailures: 1, windowMs: 1000 });
    expect((await limiter.reserve('1.1.1.1', 'a', { perAccount: true })).allowed).toBe(true);
    expect((await limiter.reserve('2.2.2.2', 'a', { perAccount: true })).allowed).toBe(false);
    expect((await limiter.reserve('2.2.2.2', 'a')).allowed).toBe(true);
  });

  it('keeps limiters with another name apart in one store', async () => {
    const limit = { enabled: true, maxFailures: 1, windowMs: 1000 };
    const store = new MemoryLimitStore();
    const signIn = limiterFor(limit, store, 'sign-in');
    const code = limiterFor(limit, store, 'recovery-code');

    expect((await signIn.reserve('ip', 'a', { perAccount: true })).allowed).toBe(true);
    expect((await code.reserve('ip', 'a', { perAccount: true })).allowed).toBe(true);
    expect((await signIn.reserve('ip', 'a')).allowed).toBe(false);
  });

  it('clears the account at the address after a success, and takes the attempt back', async () => {
    const limiter = limiterFor({ enabled: true, maxFailures: 2, windowMs: 1000 });
    await limiter.reserve('ip', 'a', { perAccount: true });
    const second = await limiter.reserve('ip', 'a', { perAccount: true });
    if (!second.allowed) throw new Error('refused');
    await second.succeed();

    expect((await limiter.reserve('ip', 'a')).allowed).toBe(true);
    // Only its own attempt, so one of the two is left per account.
    expect((await limiter.reserve('ip2', 'a', { perAccount: true })).allowed).toBe(true);
    expect((await limiter.reserve('ip3', 'a', { perAccount: true })).allowed).toBe(false);
  });

  it('takes an attempt back once, and never out of a later window', async () => {
    let now = 0;
    const limiter = limiterFor(
      { enabled: true, maxFailures: 2, windowMs: 1000 },
      new MemoryLimitStore(() => now),
    );
    const reserve = async () => {
      const attempt = await limiter.reserve('ip', 'a');
      if (!attempt.allowed) throw new Error('refused');
      return attempt;
    };
    await reserve();
    const second = await reserve();
    await second.refund();
    await second.refund();
    const slow = await reserve();
    await expect(reserve()).rejects.toThrow('refused');

    now = 1000;
    await reserve();
    await reserve();
    await slow.refund();
    await expect(reserve()).rejects.toThrow('refused');
  });

  it('can be turned off', async () => {
    const limiter = limiterFor(resolveSignInLimit(false, 'test'));
    for (let i = 0; i < 100; i++) {
      expect((await limiter.reserve('ip', 'a', { perAccount: true })).allowed).toBe(true);
    }
    expect(() => resolveSignInLimit({ maxFailures: 0 }, 'test')).toThrow(/maxFailures/);
  });
});
