/** How session cookies are set. */
export interface AppwriteCookieOptions {
  /** `Domain` attribute. Omit it to keep the cookie on the exact host (safest). */
  domain?: string;
  /** `Path` attribute. Defaults to `/`. */
  path?: string;
  /**
   * `Secure` attribute. Defaults to `true`. Chrome and Firefox accept secure
   * cookies on `http://localhost`; Safari does not, so turn it off only for
   * local development over plain http in Safari.
   */
  secure?: boolean;
  /** `SameSite` attribute. Defaults to `lax`. `none` needs `secure`. */
  sameSite?: 'lax' | 'strict' | 'none';
}

export type ResolvedCookieOptions = Required<Omit<AppwriteCookieOptions, 'domain'>> &
  Pick<AppwriteCookieOptions, 'domain'>;

/**
 * The parts of an HTTP response this package uses to set cookies: Express
 * (`append`), Fastify (`header` on a reply) and Node.js (`setHeader`).
 */
export interface ResponseLike {
  append?(name: string, value: string): unknown;
  header?(name: string, value: string): unknown;
  getHeader?(name: string): unknown;
  setHeader?(name: string, value: string | string[]): unknown;
  raw?: unknown;
}

const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const DOMAIN = /^\.?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;
// oxlint-disable-next-line no-control-regex -- rejecting control characters is the point
const PATH = /^\/[^;\s\x00-\x1f\x7f]*$/;

export function isValidCookieName(name: string): boolean {
  return COOKIE_NAME.test(name);
}

/** Checks cookie options and fills in defaults. Throws with a readable message. */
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

/** Builds a `Set-Cookie` header value. The value is percent-encoded. */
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

/** Adds a `Set-Cookie` header without dropping ones already set. */
export function appendSetCookie(response: ResponseLike, cookie: string): void {
  if (typeof response.append === 'function') {
    // Express
    response.append('Set-Cookie', cookie);
  } else if (typeof response.header === 'function' && response.raw) {
    // Fastify keeps every set-cookie header it is given.
    response.header('set-cookie', cookie);
  } else if (typeof response.setHeader === 'function') {
    // Node.js
    const current = response.getHeader?.('set-cookie');
    const list = current === undefined ? [] : Array.isArray(current) ? current : [String(current)];
    response.setHeader('Set-Cookie', [...list.map(String), cookie]);
  } else {
    throw new Error('nestjs-appwrite-sdk: cannot set a cookie on this response object.');
  }
}
