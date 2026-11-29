import { describe, expect, it } from 'vitest';
import {
  AttemptLimiter,
  resolveSignInLimit,
} from '../../../src/session/rate-limit/attempt-limiter.js';

describe('AttemptLimiter', () => {
  it('blocks after maxFailures, per account and per IP, until the window ends', () => {
    let now = 0;
    const limiter = new AttemptLimiter(
      { enabled: true, maxFailures: 2, windowMs: 1000 },
      () => now,
    );
    const attempt = (ip: string, account: string) => limiter.reserve(ip, account);
    expect(attempt('1.1.1.1', 'a').allowed).toBe(true);
    expect(attempt('1.1.1.1', 'A ').allowed).toBe(true);
    expect(attempt('1.1.1.1', 'a')).toEqual({ allowed: false, retryAfter: 1 });
    expect(attempt('2.2.2.2', 'a').allowed).toBe(true);
    for (const account of ['b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'])
      expect(attempt('1.1.1.1', account).allowed).toBe(true);
    // 10 failures from one address block it for every account (5 x maxFailures).
    expect(attempt('1.1.1.1', 'new').allowed).toBe(false);
    now = 1000;
    expect(attempt('1.1.1.1', 'a').allowed).toBe(true);
  });

  it('counts an account across addresses only when asked to', () => {
    const limiter = new AttemptLimiter({ enabled: true, maxFailures: 1, windowMs: 1000 });
    expect(limiter.reserve('1.1.1.1', 'a', { perAccount: true }).allowed).toBe(true);
    expect(limiter.reserve('2.2.2.2', 'a', { perAccount: true }).allowed).toBe(false);
    expect(limiter.reserve('2.2.2.2', 'a').allowed).toBe(true);
  });

  it('takes an attempt back once, and never out of a later window', () => {
    let now = 0;
    const limiter = new AttemptLimiter(
      { enabled: true, maxFailures: 2, windowMs: 1000 },
      () => now,
    );
    const reserve = () => {
      const attempt = limiter.reserve('ip', 'a');
      if (!attempt.allowed) throw new Error('refused');
      return attempt;
    };
    reserve();
    const second = reserve();
    second.refund();
    second.refund();
    const slow = reserve();
    expect(() => reserve()).toThrow('refused');

    now = 1000;
    reserve();
    reserve();
    slow.refund();
    expect(() => reserve()).toThrow('refused');
  });

  it('can be turned off', () => {
    const limiter = new AttemptLimiter(resolveSignInLimit(false, 'test'));
    for (let i = 0; i < 100; i++) {
      expect(limiter.reserve('ip', 'a', { perAccount: true }).allowed).toBe(true);
    }
    expect(() => resolveSignInLimit({ maxFailures: 0 }, 'test')).toThrow(/maxFailures/);
  });
});
