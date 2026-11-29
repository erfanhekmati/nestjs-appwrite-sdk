import { type RequestLike, readHeader } from './request-credentials.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * True for an unsafe-method request from another origin. `Sec-Fetch-Site` decides
 * when present, falling back to `Origin` vs `Host` for older browsers. Requests
 * with neither header aren't from a browser page, so can't be forged.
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
    // `Origin: null` (sandboxed frames, privacy redirects) or malformed.
    return true;
  }
}
