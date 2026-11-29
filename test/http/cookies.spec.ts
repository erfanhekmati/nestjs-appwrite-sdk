import { describe, expect, it } from 'vitest';
import { resolveCookieOptions } from '../../src/http/cookies.js';
import { appendSetCookie, serializeCookie } from '../../src/index.js';

describe('cookies', () => {
  const options = resolveCookieOptions({}, 'test');

  it('serializes with safe defaults and encodes the value', () => {
    expect(serializeCookie('s', 'a b;c', { ...options, maxAge: 10 })).toBe(
      's=a%20b%3Bc; Path=/; Max-Age=10; HttpOnly; Secure; SameSite=Lax',
    );
  });

  it('rejects unsafe cookie options', () => {
    expect(() => resolveCookieOptions({ sameSite: 'none', secure: false }, 'test')).toThrow(
      /secure/,
    );
    expect(() => resolveCookieOptions({ domain: 'evil.com; Path=/' }, 'test')).toThrow(/domain/);
    expect(() => resolveCookieOptions({ path: '/a; HttpOnly' }, 'test')).toThrow(/path/);
    expect(() => serializeCookie('bad name', 'x', options)).toThrow(/cookie name/);
  });

  it('appends Set-Cookie on Express, Fastify and plain Node.js responses', () => {
    const express: string[] = [];
    appendSetCookie({ append: (_n, v) => express.push(v) }, 'a=1');
    expect(express).toEqual(['a=1']);

    const fastify: string[] = [];
    appendSetCookie({ header: (_n, v) => fastify.push(v), raw: {} }, 'b=2');
    expect(fastify).toEqual(['b=2']);

    const headers: Record<string, unknown> = { 'set-cookie': 'x=0' };
    appendSetCookie(
      {
        getHeader: (n) => headers[n.toLowerCase()],
        setHeader: (n, v) => {
          headers[n.toLowerCase()] = v;
        },
      },
      'c=3',
    );
    expect(headers['set-cookie']).toEqual(['x=0', 'c=3']);
  });
});
