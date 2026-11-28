import { type RequestLike, readHeader } from './request-credentials.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Whether a request is a state-changing request sent from another origin,
 * which is what a cross-site request forgery looks like.
 *
 * Modern browsers send `Sec-Fetch-Site` on every request, so that header
 * decides. Older browsers send `Origin` on cross-origin requests, which is
 * compared with `Host`. A request with neither header did not come from a
 * browser page, so it cannot carry a forged cookie, and it is allowed.
 *
 * Origins in `trustedOrigins` are always allowed, for a frontend on another
 * origin that sends the cookie on purpose.
 */
export function isCrossOriginRequest(
  request: RequestLike,
  trustedOrigins: ReadonlySet<string>,
): boolean {
  const method = request.method?.toUpperCase();
  if (!method || SAFE_METHODS.has(method)) return false;

  const headers = request.headers ?? {};
  const origin = readHeader(headers, 'origin');
  if (origin && trustedOrigins.has(origin)) return false;

  const fetchSite = readHeader(headers, 'sec-fetch-site');
  if (fetchSite) return fetchSite !== 'same-origin' && fetchSite !== 'none';

  if (!origin) return false;
  try {
    return new URL(origin).host !== readHeader(headers, 'host');
  } catch {
    // `Origin: null` (sandboxed frames, some redirects) and malformed values.
    return true;
  }
}
