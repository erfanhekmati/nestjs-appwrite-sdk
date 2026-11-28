import { HttpException } from '@nestjs/common';
import { AppwriteException } from 'node-appwrite';
import { describe, expect, it } from 'vitest';
import { resolveAppwriteOptions } from '../src/appwrite.options.js';
import { UserCache } from '../src/auth/user-cache.js';
import {
  AppwriteClientFactory,
  extractCredentials,
  isAppwriteException,
  readCookie,
  toHttpException,
} from '../src/index.js';
import { createMockUser } from '../src/testing/index.js';

const base = { endpoint: 'https://fra.cloud.appwrite.io/v1', projectId: 'p1' };

describe('resolveAppwriteOptions', () => {
  it('fills in defaults and trims the endpoint', () => {
    const resolved = resolveAppwriteOptions(
      { ...base, endpoint: 'https://fra.cloud.appwrite.io/v1/' },
      'default',
    );
    expect(resolved).toMatchObject({
      endpoint: 'https://fra.cloud.appwrite.io/v1',
      sessionCookieName: 'a_session_p1',
      trustProxy: false,
      auth: { cacheTtl: 0, cacheMaxEntries: 1000 },
    });
  });

  it.each([
    [{ ...base, endpoint: 'not a url' }, /endpoint/],
    [{ ...base, endpoint: 'ftp://x/v1' }, /http or https/],
    [{ ...base, projectId: ' ' }, /projectId/],
    [{ ...base, apiKey: '' }, /apiKey/],
    [{ ...base, auth: { cacheTtl: -1 } }, /cacheTtl/],
    [{ ...base, auth: { cacheMaxEntries: 0 } }, /cacheMaxEntries/],
  ])('rejects invalid options %#', (options, message) => {
    expect(() => resolveAppwriteOptions(options as never, 'main')).toThrow(message);
  });

  it('names the connection in errors', () => {
    expect(() => resolveAppwriteOptions({ ...base, projectId: '' }, 'analytics')).toThrow(
      /"analytics"/,
    );
  });
});

describe('extractCredentials', () => {
  const cookie = 'a_session_p1';

  it('prefers the JWT header, then the session header, then Bearer, then the cookie', () => {
    const all = {
      'x-appwrite-jwt': 'h.jwt.x',
      'x-appwrite-session': 'session-header',
      authorization: 'Bearer a.b.c',
      cookie: `${cookie}=session-cookie`,
    };
    expect(extractCredentials({ headers: all }, cookie)).toEqual({ type: 'jwt', token: 'h.jwt.x' });
    const { 'x-appwrite-jwt': _, ...noJwt } = all;
    expect(extractCredentials({ headers: noJwt }, cookie)).toEqual({
      type: 'session',
      secret: 'session-header',
    });
    const { 'x-appwrite-session': __, ...bearer } = noJwt;
    expect(extractCredentials({ headers: bearer }, cookie)).toEqual({
      type: 'jwt',
      token: 'a.b.c',
    });
    expect(extractCredentials({ headers: { cookie: all.cookie } }, cookie)).toEqual({
      type: 'session',
      secret: 'session-cookie',
    });
  });

  it('ignores a Bearer token that is not a JWT', () => {
    expect(
      extractCredentials({ headers: { authorization: 'Bearer opaque-token' } }, cookie),
    ).toBeNull();
  });

  it('returns null without credentials', () => {
    expect(extractCredentials({ headers: {} }, cookie)).toBeNull();
  });

  it('reads the first value of a repeated header', () => {
    expect(
      extractCredentials({ headers: { 'x-appwrite-session': ['one', 'two'] } }, cookie),
    ).toEqual({
      type: 'session',
      secret: 'one',
    });
  });
});

describe('readCookie', () => {
  it('finds a cookie among others and decodes it', () => {
    expect(readCookie('a=1; a_session_p1=abc%3D%3D; b=2', 'a_session_p1')).toBe('abc==');
  });

  it('does not match a cookie whose name only starts with the wanted name', () => {
    expect(readCookie('a_session_p1_legacy=old', 'a_session_p1')).toBeUndefined();
  });

  it('keeps a value that is not valid percent-encoding', () => {
    expect(readCookie('s=%E0%A4%A', 's')).toBe('%E0%A4%A');
  });
});

describe('AppwriteClientFactory', () => {
  const headersOf = (client: ReturnType<AppwriteClientFactory['createClient']>) =>
    client.prepareRequest('GET', new URL('https://fra.cloud.appwrite.io/v1/account')).options
      .headers as Record<string, string>;

  it('creates admin clients with the key and forwards the request user agent', () => {
    const factory = new AppwriteClientFactory(
      resolveAppwriteOptions({ ...base, apiKey: 'k' }, 'default'),
      'default',
    );
    const headers = headersOf(
      factory.createAdminClient({ headers: { 'user-agent': 'Browser/1.0' }, ip: '203.0.113.7' }),
    );
    expect(headers['X-Appwrite-Key']).toBe('k');
    expect(headers['X-Forwarded-User-Agent']).toBe('Browser/1.0');
    expect(headers['X-Forwarded-IP']).toBeUndefined();
  });

  it('forwards the IP only with trustProxy', () => {
    const factory = new AppwriteClientFactory(
      resolveAppwriteOptions({ ...base, apiKey: 'k', trustProxy: true }, 'default'),
      'default',
    );
    expect(
      headersOf(factory.createAdminClient({ headers: {}, ip: '203.0.113.7' }))['X-Forwarded-IP'],
    ).toBe('203.0.113.7');
  });

  it('refuses to create an admin client without an API key', () => {
    const factory = new AppwriteClientFactory(resolveAppwriteOptions(base, 'default'), 'default');
    expect(() => factory.createAdminClient()).toThrow(/apiKey/);
  });

  it('creates session and JWT clients without the key', () => {
    const factory = new AppwriteClientFactory(
      resolveAppwriteOptions({ ...base, apiKey: 'k' }, 'default'),
      'default',
    );
    const session = headersOf(factory.createSessionClient('s1'));
    expect(session['X-Appwrite-Session']).toBe('s1');
    expect(session['X-Appwrite-Key']).toBeUndefined();
    expect(headersOf(factory.createJwtClient('a.b.c'))['X-Appwrite-JWT']).toBe('a.b.c');
  });

  it('gives each call its own client', () => {
    const factory = new AppwriteClientFactory(resolveAppwriteOptions(base, 'default'), 'default');
    expect(factory.createSessionClient('a')).not.toBe(factory.createSessionClient('a'));
  });
});

describe('toHttpException', () => {
  it('detects AppwriteException by shape', () => {
    expect(isAppwriteException(new AppwriteException('x', 404, 'row_not_found'))).toBe(true);
    const lookalike = Object.assign(new Error('x'), { name: 'AppwriteException', code: 404 });
    expect(isAppwriteException(lookalike)).toBe(true);
    expect(isAppwriteException(new Error('x'))).toBe(false);
    expect(isAppwriteException({ name: 'AppwriteException', code: 1 })).toBe(false);
  });

  it('keeps 4xx status, message and type', () => {
    const http = toHttpException(new AppwriteException('Row not found', 404, 'row_not_found'));
    expect(http).toBeInstanceOf(HttpException);
    expect(http.getStatus()).toBe(404);
    expect(http.getResponse()).toEqual({
      statusCode: 404,
      error: 'Not Found',
      message: 'Row not found',
      appwriteType: 'row_not_found',
    });
  });

  it('maps 429 to Too Many Requests', () => {
    expect(
      toHttpException(
        new AppwriteException('Rate limit', 429, 'general_rate_limit_exceeded'),
      ).getStatus(),
    ).toBe(429);
  });

  it('can hide the Appwrite type', () => {
    const body = toHttpException(new AppwriteException('x', 409, 'row_already_exists'), {
      exposeType: false,
    }).getResponse();
    expect(body).not.toHaveProperty('appwriteType');
  });

  it.each([500, 503, 0, 302])('hides upstream details for code %i', (code) => {
    const error = new AppwriteException('secret internals', code, 'general_unknown');
    const http = toHttpException(error);
    expect(http.getStatus()).toBe(502);
    expect(JSON.stringify(http.getResponse())).not.toContain('secret internals');
    expect(http.cause).toBe(error);
  });
});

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
