import type { FakeAccounts } from './accounts.js';
import { FakeError, type FakeRequest, type FakeResponse, ok, routeNotFound } from './protocol.js';
import { applyQueries, parseQueries } from './queries.js';

/** The users and project routes, which need the API key. */
export function adminRoutes(accounts: FakeAccounts, request: FakeRequest): FakeResponse {
  const { method, path, url, isAdmin } = request;
  const needsKey = () => {
    if (!isAdmin) {
      throw new FakeError(401, 'general_unauthorized_scope', 'User (role: guests) missing scopes');
    }
  };

  if (path === '/users' && method === 'GET') {
    needsKey();
    const all = [...accounts.users.values()].map((stored) => stored.user);
    const users = applyQueries(all, parseQueries(url));
    return ok({ total: users.length, users });
  }
  const jwt = /^\/users\/([^/]+)\/jwts$/.exec(path);
  if (jwt && method === 'POST') {
    needsKey();
    accounts.requireUserOr404(jwt[1]!);
    return ok({ jwt: accounts.createJwt(jwt[1]!) }, 201);
  }
  const userPath = /^\/users\/([^/]+)$/.exec(path);
  if (userPath && method === 'GET') {
    needsKey();
    return ok(accounts.requireUserOr404(userPath[1]!));
  }
  if (path === '/project/sessions' && method === 'DELETE') {
    needsKey();
    accounts.credentials.clear();
    return undefined;
  }

  throw routeNotFound();
}
