import { describe, expect, it } from 'vitest';
import { extractCredentials, findCredentials, readCookie } from '../../src/index.js';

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
