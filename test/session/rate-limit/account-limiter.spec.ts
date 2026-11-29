import { HttpException } from '@nestjs/common';
import { beforeEach, describe, expect, it } from 'vitest';
import { resolveAppwriteOptions } from '../../../src/core/appwrite.options.js';
import { AppwriteModule } from '../../../src/index.js';
import {
  type AccountLimitOptions,
  AccountLimiter,
  resolveAccountLimit,
} from '../../../src/session/rate-limit/account-limiter.js';

const options = { endpoint: 'https://cloud.appwrite.io/v1', projectId: 'p' };

describe('the accountLimit option', () => {
  it('has defaults', () => {
    expect(resolveAppwriteOptions(options, 'default').accountLimit).toEqual({
      enabled: true,
      maxSends: 5,
      maxSignUps: 20,
      windowMs: 3_600_000,
    });
  });

  it.each<[AccountLimitOptions, RegExp]>([
    [{ maxSends: 0 }, /accountLimit\.maxSends/],
    [{ maxSends: 1.5 }, /accountLimit\.maxSends/],
    [{ maxSignUps: -1 }, /accountLimit\.maxSignUps/],
    [{ windowMs: 0 }, /accountLimit\.windowMs/],
    [{ windowMs: Number.NaN }, /accountLimit\.windowMs/],
  ])('stops startup for %o', (accountLimit, message) => {
    expect(() => AppwriteModule.forRoot({ ...options, accountLimit })).toThrow(message);
  });

  it('can be turned off', () => {
    const resolved = resolveAppwriteOptions({ ...options, accountLimit: false }, 'default');
    const limiter = new AccountLimiter(resolved.accountLimit);

    for (let i = 0; i < 100; i++) {
      limiter.countSend('1.1.1.1', 'ana@example.com');
      limiter.countSignUp('1.1.1.1');
    }
  });
});

describe('AccountLimiter', () => {
  let now = 0;
  let limiter: AccountLimiter;

  beforeEach(() => {
    now = 0;
    limiter = new AccountLimiter(
      resolveAccountLimit({ maxSends: 2, maxSignUps: 3, windowMs: 60_000 }, 'test'),
      () => now,
    );
  });

  const times = (count: number, run: (index: number) => void) => {
    for (let i = 0; i < count; i++) run(i);
  };

  const refusalOf = (run: () => void): HttpException => {
    try {
      run();
    } catch (error) {
      if (error instanceof HttpException) return error;
      throw error;
    }
    throw new Error('It was allowed.');
  };

  it('limits messages to one recipient, from any address', () => {
    limiter.countSend('1.1.1.1', 'ana@example.com');
    limiter.countSend('2.2.2.2', ' ANA@example.com ');

    expect(() => limiter.countSend('3.3.3.3', 'ana@example.com')).toThrow(/Too many messages/);
    expect(() => limiter.countSend('1.1.1.1', 'ben@example.com')).not.toThrow();
  });

  it('limits messages from one address to five times as many, across recipients', () => {
    times(10, (i) => limiter.countSend('1.1.1.1', `${i}@example.com`));

    expect(() => limiter.countSend('1.1.1.1', 'new@example.com')).toThrow(/Too many messages/);
    expect(() => limiter.countSend('2.2.2.2', 'new@example.com')).not.toThrow();
  });

  it('counts nothing for a refused message', () => {
    times(10, (i) => limiter.countSend('1.1.1.1', `${i}@example.com`));
    times(5, () => refusalOf(() => limiter.countSend('1.1.1.1', 'ana@example.com')));

    times(2, () => limiter.countSend('2.2.2.2', 'ana@example.com'));
  });

  it('limits sign-ups per address, apart from messages', () => {
    times(3, () => limiter.countSignUp('1.1.1.1'));

    expect(() => limiter.countSignUp('1.1.1.1')).toThrow(/Too many sign-ups/);
    expect(() => limiter.countSignUp('2.2.2.2')).not.toThrow();
    expect(() => limiter.countSend('1.1.1.1', 'ana@example.com')).not.toThrow();
  });

  it('answers 429 and says how long to wait', () => {
    times(3, () => limiter.countSignUp('1.1.1.1'));
    now = 30_000;

    const refusal = refusalOf(() => limiter.countSignUp('1.1.1.1'));

    expect(refusal.getStatus()).toBe(429);
    expect(refusal.getResponse()).toEqual({
      statusCode: 429,
      error: 'Too Many Requests',
      message: 'Too many sign-ups. Try again in 1 minute(s).',
      retryAfter: 30,
    });
  });

  it('allows more when the window ends, however often it refused meanwhile', () => {
    times(3, () => limiter.countSignUp('1.1.1.1'));
    now = 59_999;
    times(10, () => refusalOf(() => limiter.countSignUp('1.1.1.1')));
    now = 60_000;

    expect(() => times(3, () => limiter.countSignUp('1.1.1.1'))).not.toThrow();
  });
});
