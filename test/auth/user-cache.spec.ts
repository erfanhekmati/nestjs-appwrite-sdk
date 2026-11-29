import { describe, expect, it } from 'vitest';
import { UserCache } from '../../src/auth/user-cache.js';
import { createMockUser } from '../../src/testing/index.js';

describe('UserCache', () => {
  const user = createMockUser();
  const session = { type: 'session', secret: 's' } as const;

  it('does nothing when the TTL is 0', () => {
    const cache = new UserCache(0, 10);
    cache.set(session, user);
    expect(cache.get(session)).toBeUndefined();
  });

  it('expires entries', () => {
    let now = 1000;
    const cache = new UserCache(100, 10, () => now);
    cache.set(session, user);
    expect(cache.get(session)).toBe(user);
    now = 1100;
    expect(cache.get(session)).toBeUndefined();
  });

  it('evicts the oldest entry beyond the limit', () => {
    const cache = new UserCache(1000, 2);
    cache.set({ type: 'session', secret: 'a' }, user);
    cache.set({ type: 'session', secret: 'b' }, user);
    cache.set({ type: 'session', secret: 'c' }, user);
    expect(cache.size).toBe(2);
    expect(cache.get({ type: 'session', secret: 'a' })).toBeUndefined();
  });

  it('keeps sessions and JWTs with the same value apart', () => {
    const cache = new UserCache(1000, 10);
    cache.set({ type: 'session', secret: 'x' }, user);
    expect(cache.get({ type: 'jwt', token: 'x' })).toBeUndefined();
  });
});
