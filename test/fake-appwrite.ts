import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Models } from 'node-appwrite';
import { createMockMembership, createMockUser } from '../src/testing/index.js';

export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
}

export interface FakeAppwrite {
  endpoint: string;
  projectId: string;
  apiKey: string;
  requests: RecordedRequest[];
  /** Session secrets and JWTs the fake accepts, mapped to their user. */
  users: Map<string, Models.User>;
  memberships: Map<string, Models.Membership[]>;
  close(): Promise<void>;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/**
 * A tiny stand-in for the Appwrite API, enough to exercise the SDK's real
 * requests: account, memberships, a row lookup, project sessions, JWTs and ping.
 */
export async function startFakeAppwrite(): Promise<FakeAppwrite> {
  const projectId = 'fake-project';
  const apiKey = 'fake-key';
  const requests: RecordedRequest[] = [];
  const users = new Map<string, Models.User>();
  const memberships = new Map<string, Models.Membership[]>();

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname.replace(/^\/v1/, '');
    requests.push({ method: req.method ?? 'GET', path, headers: req.headers });

    // The server SDK only sends X-Appwrite-Project on ping(); Appwrite finds the
    // project from the API key, session or JWT on every other request.
    if (path === '/ping' && req.headers['x-appwrite-project'] !== projectId) {
      return send(res, 404, { message: 'Project not found', code: 404, type: 'project_not_found' });
    }

    const credential =
      (req.headers['x-appwrite-session'] as string | undefined) ??
      (req.headers['x-appwrite-jwt'] as string | undefined);
    const user = credential ? users.get(credential) : undefined;
    const isAdmin = req.headers['x-appwrite-key'] === apiKey;

    if (path === '/ping') return send(res, 200, 'Pong!');

    if (path === '/account') {
      if (!user) {
        return send(res, 401, {
          message: 'User (role: guests) missing scopes (["account"])',
          code: 401,
          type: 'general_unauthorized_scope',
        });
      }
      return send(res, 200, user);
    }

    if (path === '/account/memberships') {
      if (!user)
        return send(res, 401, {
          message: 'Unauthorized',
          code: 401,
          type: 'general_unauthorized_scope',
        });
      // Honours limit and cursorAfter, like Appwrite, so paging is exercised.
      let list = memberships.get(user.$id) ?? [];
      let limit = 25;
      const raws = [...url.searchParams].filter(([k]) => /^queries\[\d+\]$/.test(k));
      for (const [, raw] of raws) {
        const query = JSON.parse(raw) as { method: string; values: unknown[] };
        if (query.method === 'limit') limit = Number(query.values[0]);
        if (query.method === 'cursorAfter') {
          list = list.slice(list.findIndex((m) => m.$id === query.values[0]) + 1);
        }
      }
      return send(res, 200, { total: 0, memberships: list.slice(0, limit) });
    }

    if (path.startsWith('/tablesdb/') && path.includes('/rows/')) {
      return send(res, 404, {
        message: 'Row with the requested ID could not be found.',
        code: 404,
        type: 'row_not_found',
      });
    }

    if (path === '/project/sessions' && req.method === 'DELETE') {
      if (!isAdmin)
        return send(res, 401, {
          message: 'Unauthorized',
          code: 401,
          type: 'general_unauthorized_scope',
        });
      users.clear();
      res.writeHead(204);
      return res.end();
    }

    const jwt = /^\/users\/([^/]+)\/jwts$/.exec(path);
    if (jwt && req.method === 'POST') {
      if (!isAdmin)
        return send(res, 401, {
          message: 'Unauthorized',
          code: 401,
          type: 'general_unauthorized_scope',
        });
      return send(res, 201, { jwt: `jwt.for.${jwt[1]}` });
    }

    if (path === '/scope') {
      return send(res, 401, {
        message:
          'app.fake-project@service.cloud.appwrite.io (role: applications) missing scopes (["users.read"])',
        code: 401,
        type: 'general_unauthorized_scope',
      });
    }

    if (path === '/boom')
      return send(res, 500, { message: 'Server error', code: 500, type: 'general_unknown' });

    return send(res, 404, {
      message: 'Route not found',
      code: 404,
      type: 'general_route_not_found',
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    endpoint: `http://127.0.0.1:${port}/v1`,
    projectId,
    apiKey,
    requests,
    users,
    memberships,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

export { createMockMembership, createMockUser };
