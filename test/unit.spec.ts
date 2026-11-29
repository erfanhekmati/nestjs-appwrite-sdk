import { HttpException } from '@nestjs/common';
import { AppwriteException } from 'node-appwrite';
import { describe, expect, it } from 'vitest';
import { insecureTransportWarnings, resolveAppwriteOptions } from '../src/core/appwrite.options.js';
import { UserCache } from '../src/auth/user-cache.js';
import {
  APPWRITE_SERVER_SETUP_ERROR_TYPES,
  AppwriteClientFactory,
  extractCredentials,
  findCredentials,
  isAppwriteException,
  isCrossOriginRequest,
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

  it('normalises trusted origins and rejects values that are not origins', () => {
    const resolved = resolveAppwriteOptions(
      { ...base, csrf: { trustedOrigins: ['https://App.Example.com/', 'http://localhost:3000'] } },
      'default',
    );
    expect([...resolved.csrf.trustedOrigins]).toEqual([
      'https://app.example.com',
      'http://localhost:3000',
    ]);
    expect(resolved.csrf.enabled).toBe(true);
    expect(() =>
      resolveAppwriteOptions({ ...base, csrf: { trustedOrigins: ['app.example.com'] } }, 'default'),
    ).toThrow(/trustedOrigins/);
  });

  it('turns CSRF protection and cookie sessions off on request', () => {
    const resolved = resolveAppwriteOptions(
      { ...base, csrf: false, sessionCookieName: false },
      'default',
    );
    expect(resolved.csrf.enabled).toBe(false);
    expect(resolved.sessionCookieName).toBe(false);
    expect(() => resolveAppwriteOptions({ ...base, sessionCookieName: '' }, 'default')).toThrow(
      /sessionCookieName/,
    );
  });

  it('keeps secrets out of logs and JSON, but readable in code', async () => {
    const { inspect } = await import('node:util');
    const resolved = resolveAppwriteOptions(
      {
        ...base,
        apiKey: 'standard_secret_key',
        webhooks: { rows: { url: 'https://api.example.com/hook', signatureKey: 'webhook-secret' } },
      },
      'default',
    );
    expect(resolved.apiKey).toBe('standard_secret_key');
    expect(resolved.webhooks.rows!.signatureKeys).toEqual(['webhook-secret']);
    for (const text of [
      JSON.stringify(resolved),
      inspect(resolved),
      `${JSON.stringify({ resolved })}`,
    ]) {
      expect(text).not.toContain('standard_secret_key');
      expect(text).not.toContain('webhook-secret');
      expect(text).toContain('[hidden]');
    }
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

describe('findCredentials', () => {
  it('says where the credentials came from', () => {
    expect(findCredentials({ headers: { 'x-appwrite-session': 's' } }, 'c')?.source).toBe('header');
    expect(findCredentials({ headers: { cookie: 'c=s' } }, 'c')?.source).toBe('cookie');
  });

  it('ignores cookies when the cookie name is false', () => {
    expect(findCredentials({ headers: { cookie: 'c=s' } }, false)).toBeNull();
    expect(extractCredentials({ headers: { cookie: 'c=s' } }, false)).toBeNull();
  });
});

describe('isCrossOriginRequest', () => {
  const none = new Set<string>();
  const post = (headers: Record<string, string>) => ({ method: 'POST', headers });

  it('never flags safe methods or requests without a method', () => {
    expect(
      isCrossOriginRequest({ method: 'GET', headers: { 'sec-fetch-site': 'cross-site' } }, none),
    ).toBe(false);
    expect(isCrossOriginRequest({ headers: { 'sec-fetch-site': 'cross-site' } }, none)).toBe(false);
  });

  it('trusts Sec-Fetch-Site first', () => {
    expect(isCrossOriginRequest(post({ 'sec-fetch-site': 'same-origin' }), none)).toBe(false);
    expect(isCrossOriginRequest(post({ 'sec-fetch-site': 'none' }), none)).toBe(false);
    expect(isCrossOriginRequest(post({ 'sec-fetch-site': 'same-site' }), none)).toBe(true);
    // A matching Origin does not overrule the browser's own verdict.
    expect(
      isCrossOriginRequest(
        post({
          'sec-fetch-site': 'cross-site',
          origin: 'https://api.example.com',
          host: 'api.example.com',
        }),
        none,
      ),
    ).toBe(true);
  });

  it('falls back to comparing Origin with Host', () => {
    expect(
      isCrossOriginRequest(
        post({ origin: 'https://api.example.com', host: 'api.example.com' }),
        none,
      ),
    ).toBe(false);
    expect(
      isCrossOriginRequest(post({ origin: 'https://evil.example', host: 'api.example.com' }), none),
    ).toBe(true);
    expect(isCrossOriginRequest(post({ origin: 'null', host: 'api.example.com' }), none)).toBe(
      true,
    );
    expect(isCrossOriginRequest(post({}), none)).toBe(false);
  });

  it('allows trusted origins', () => {
    const trusted = new Set(['https://app.example.com']);
    expect(
      isCrossOriginRequest(
        post({ 'sec-fetch-site': 'same-site', origin: 'https://app.example.com' }),
        trusted,
      ),
    ).toBe(false);
  });
});

describe('insecureTransportWarnings', () => {
  const warn = (options: object, env?: string) =>
    insecureTransportWarnings(resolveAppwriteOptions({ ...base, ...options }, 'default'), env);

  it('warns about plain http on a public host', () => {
    expect(warn({ endpoint: 'http://appwrite.example.com/v1', apiKey: 'k' })[0]).toMatch(
      /API key and user sessions travel unencrypted/,
    );
  });

  it('accepts plain http on local and private hosts', () => {
    for (const endpoint of [
      'http://localhost/v1',
      'http://127.0.0.1:8080/v1',
      'http://[::1]/v1',
      'http://appwrite/v1',
      'http://10.0.0.5/v1',
      'http://192.168.1.2/v1',
      'http://172.20.0.3/v1',
      'http://appwrite.internal/v1',
    ]) {
      expect(warn({ endpoint }), endpoint).toEqual([]);
    }
    expect(warn({ endpoint: 'http://172.32.0.1/v1' })).toHaveLength(1);
  });

  it('warns about selfSigned only in production', () => {
    expect(warn({ selfSigned: true }, 'development')).toEqual([]);
    expect(warn({ selfSigned: true }, 'production')[0]).toMatch(/selfSigned/);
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

  it.each([...APPWRITE_SERVER_SETUP_ERROR_TYPES])(
    'treats %s as a server problem, not a client error',
    (type) => {
      const error = new AppwriteException('role: applications missing scopes', 401, type);
      const http = toHttpException(error);
      expect(http.getStatus()).toBe(502);
      expect(JSON.stringify(http.getResponse())).not.toContain('scopes');
    },
  );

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
