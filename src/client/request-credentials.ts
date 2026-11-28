/** Headers of an incoming request, as Express, Fastify and Node.js expose them. */
export type RequestHeaders = Record<string, string | string[] | undefined>;

/** The parts of an incoming HTTP request this package reads. */
export interface RequestLike {
  headers: RequestHeaders;
  /** Client IP as the HTTP adapter reports it (`req.ip` in Express and Fastify). */
  ip?: string;
}

/** Credentials an end user sent to identify themselves to Appwrite. */
export type AppwriteCredentials =
  { type: 'session'; secret: string } | { type: 'jwt'; token: string };

function header(headers: RequestHeaders, name: string): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  const first = Array.isArray(value) ? value[0] : value;
  const trimmed = first?.trim();
  return trimmed ? trimmed : undefined;
}

/** Reads one cookie from a `Cookie` header without a cookie-parsing dependency. */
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
      // Keep the raw value when it is not valid percent-encoding.
    }
    return value || undefined;
  }
  return undefined;
}

const JWT_SHAPE = /^[\w-]+\.[\w-]+\.[\w-]+$/;

/**
 * Finds the end user's Appwrite credentials on a request. In order:
 *
 * 1. `X-Appwrite-JWT` header (a JWT from `account.createJWT()` in a web or mobile app)
 * 2. `X-Appwrite-Session` header (a session secret)
 * 3. `Authorization: Bearer <JWT>` (only when the token has the shape of a JWT)
 * 4. The session cookie (`a_session_<projectId>` unless configured otherwise)
 */
export function extractCredentials(
  request: RequestLike,
  sessionCookieName: string,
): AppwriteCredentials | null {
  const headers = request.headers ?? {};

  const jwt = header(headers, 'x-appwrite-jwt');
  if (jwt) return { type: 'jwt', token: jwt };

  const session = header(headers, 'x-appwrite-session');
  if (session) return { type: 'session', secret: session };

  const authorization = header(headers, 'authorization');
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization);
    const token = match?.[1]?.trim();
    if (token && JWT_SHAPE.test(token)) return { type: 'jwt', token };
  }

  const cookie = readCookie(header(headers, 'cookie'), sessionCookieName);
  if (cookie) return { type: 'session', secret: cookie };

  return null;
}
