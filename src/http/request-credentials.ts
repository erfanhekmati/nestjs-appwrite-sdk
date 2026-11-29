export type RequestHeaders = Record<string, string | string[] | undefined>;

/** The request fields this package reads; Express, Fastify and Node.js all fit. */
export interface RequestLike {
  headers: RequestHeaders;
  /** Needed for the cross-origin check on cookie sessions. */
  method?: string;
  ip?: string;
  query?: Record<string, unknown>;
}

export type AppwriteCredentials =
  { type: 'session'; secret: string } | { type: 'jwt'; token: string };

export type CredentialSource = 'header' | 'cookie';

export function readHeader(headers: RequestHeaders, name: string): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  const first = Array.isArray(value) ? value[0] : value;
  const trimmed = first?.trim();
  return trimmed ? trimmed : undefined;
}

/** Exact-name lookup in a `Cookie` header, so `a_session_x_legacy` never matches `a_session_x`. */
export function readCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== name) continue;
    let value = part.slice(index + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      value = decodeURIComponent(value);
    } catch {
      // Not percent-encoded; use as is.
    }
    return value || undefined;
  }
  return undefined;
}

const JWT_SHAPE = /^[\w-]+\.[\w-]+\.[\w-]+$/;

/** `extractCredentials()` plus where they were found, which the CSRF check needs. */
export function findCredentials(
  request: RequestLike,
  sessionCookieName: string | false,
): { credentials: AppwriteCredentials; source: CredentialSource } | null {
  const headers = request.headers ?? {};

  const jwt = readHeader(headers, 'x-appwrite-jwt');
  if (jwt) return { credentials: { type: 'jwt', token: jwt }, source: 'header' };

  const session = readHeader(headers, 'x-appwrite-session');
  if (session) return { credentials: { type: 'session', secret: session }, source: 'header' };

  const authorization = readHeader(headers, 'authorization');
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization);
    const token = match?.[1]?.trim();
    if (token && JWT_SHAPE.test(token)) {
      return { credentials: { type: 'jwt', token }, source: 'header' };
    }
  }

  if (sessionCookieName !== false) {
    const cookie = readCookie(readHeader(headers, 'cookie'), sessionCookieName);
    if (cookie) return { credentials: { type: 'session', secret: cookie }, source: 'cookie' };
  }

  return null;
}

/**
 * Precedence: `X-Appwrite-JWT`, `X-Appwrite-Session`, `Authorization: Bearer`
 * (JWT-shaped tokens only), then the session cookie.
 *
 * Applies no CSRF check; `AppwriteClientFactory.getCredentials()` does.
 */
export function extractCredentials(
  request: RequestLike,
  sessionCookieName: string | false,
): AppwriteCredentials | null {
  return findCredentials(request, sessionCookieName)?.credentials ?? null;
}
