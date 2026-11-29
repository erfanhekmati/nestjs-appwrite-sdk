export interface AppwriteCookieOptions {
  /** Omit to scope the cookie to the exact host, the safest choice. */
  domain?: string;
  /** Defaults to `/`. */
  path?: string;
  /**
   * Defaults to `true`. Chrome and Firefox allow secure cookies on
   * `http://localhost`; Safari does not.
   */
  secure?: boolean;
  /** Defaults to `lax`. `none` requires `secure`. */
  sameSite?: 'lax' | 'strict' | 'none';
}

export type ResolvedCookieOptions = Required<Omit<AppwriteCookieOptions, 'domain'>> &
  Pick<AppwriteCookieOptions, 'domain'>;

/** Structural type covering Express, Fastify and Node.js responses. */
export interface ResponseLike {
  append?(name: string, value: string): unknown;
  header?(name: string, value: string): unknown;
  getHeader?(name: string): unknown;
  setHeader?(name: string, value: string | string[]): unknown;
  raw?: unknown;
}

const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const DOMAIN = /^\.?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;
// oxlint-disable-next-line no-control-regex -- intentional
const PATH = /^\/[^;\s\x00-\x1f\x7f]*$/;

export function isValidCookieName(name: string): boolean {
  return COOKIE_NAME.test(name);
}

/** Validated here so a malformed attribute can't be injected into `Set-Cookie`. */
export function resolveCookieOptions(
  options: AppwriteCookieOptions = {},
  where: string,
): ResolvedCookieOptions {
  const resolved: ResolvedCookieOptions = {
    domain: options.domain,
    path: options.path ?? '/',
    secure: options.secure ?? true,
    sameSite: options.sameSite ?? 'lax',
  };
  if (resolved.domain !== undefined && !DOMAIN.test(resolved.domain)) {
    throw new Error(`${where}: "cookie.domain" must be a host name such as example.com.`);
  }
  if (!PATH.test(resolved.path)) {
    throw new Error(`${where}: "cookie.path" must start with "/" and have no spaces or ";".`);
  }
  if (!['lax', 'strict', 'none'].includes(resolved.sameSite)) {
    throw new Error(`${where}: "cookie.sameSite" must be "lax", "strict" or "none".`);
  }
  if (resolved.sameSite === 'none' && !resolved.secure) {
    throw new Error(
      `${where}: "cookie.sameSite" "none" needs "cookie.secure" (browsers require it).`,
    );
  }
  return resolved;
}

export interface SerializeCookieOptions extends ResolvedCookieOptions {
  expires?: Date;
  /** Seconds. */
  maxAge?: number;
  httpOnly?: boolean;
}

/** The value is percent-encoded; the name must be a valid token. */
export function serializeCookie(
  name: string,
  value: string,
  options: SerializeCookieOptions,
): string {
  if (!isValidCookieName(name)) throw new Error(`Invalid cookie name "${name}".`);
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${options.path}`];
  if (options.domain) parts.push(`Domain=${options.domain}`);
  if (options.expires) parts.push(`Expires=${options.expires.toUTCString()}`);
  if (options.maxAge !== undefined)
    parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
  if (options.httpOnly ?? true) parts.push('HttpOnly');
  if (options.secure) parts.push('Secure');
  parts.push(`SameSite=${options.sameSite[0]!.toUpperCase()}${options.sameSite.slice(1)}`);
  return parts.join('; ');
}

/** Appends rather than replaces, so cookies set earlier in the request survive. */
export function appendSetCookie(response: ResponseLike, cookie: string): void {
  if (typeof response.append === 'function') {
    response.append('Set-Cookie', cookie);
  } else if (typeof response.header === 'function' && response.raw) {
    // Fastify accumulates set-cookie values.
    response.header('set-cookie', cookie);
  } else if (typeof response.setHeader === 'function') {
    const current = response.getHeader?.('set-cookie');
    const list = current === undefined ? [] : Array.isArray(current) ? current : [String(current)];
    response.setHeader('Set-Cookie', [...list.map(String), cookie]);
  } else {
    throw new Error('nestjs-appwrite-sdk: cannot set a cookie on this response object.');
  }
}
