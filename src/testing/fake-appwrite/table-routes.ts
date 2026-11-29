import {
  FakeError,
  type FakeRequest,
  type FakeResponse,
  guest,
  ok,
  routeNotFound,
} from './protocol.js';
import { applyQueries, isPaging, parseQueries } from './queries.js';
import type { FakeTables, Operation } from './tables.js';

/** Everything under `/tablesdb`. */
export function tableRoutes(tables: FakeTables, request: FakeRequest): FakeResponse {
  const { method, path, url, body, isAdmin, user } = request;
  if (!isAdmin && !user) throw guest();

  if (path === '/tablesdb/transactions' && method === 'POST') {
    return ok(tables.begin(typeof body.ttl === 'number' ? body.ttl : 300), 201);
  }
  const txPath = /^\/tablesdb\/transactions\/([^/]+)$/.exec(path);
  if (txPath && method === 'PATCH') return ok(tables.finish(txPath[1]!, body));

  const rows = /^\/tablesdb\/([^/]+)\/tables\/([^/]+)\/rows(?:\/([^/]+))?$/.exec(path);
  if (!rows) throw routeNotFound();
  const [, databaseId, tableId, rowId] = rows as unknown as [string, string, string, string?];
  const transactionId =
    (typeof body.transactionId === 'string' && body.transactionId) ||
    url.searchParams.get('transactionId') ||
    undefined;

  if (!rowId && method === 'GET') {
    const list = tables.rows(databaseId, tableId);
    const queries = parseQueries(url);
    const filtered = applyQueries(
      list,
      queries.filter((q) => !isPaging(q)),
      Number.POSITIVE_INFINITY,
    );
    const page = applyQueries(filtered, queries.filter(isPaging));
    const withTotal = url.searchParams.get('total') !== 'false';
    return ok({ total: withTotal ? filtered.length : 0, rows: page });
  }
  if (!rowId && method === 'POST') {
    const operation: Operation = {
      action: 'create',
      databaseId,
      tableId,
      rowId: String(body.rowId),
      data: (body.data as Record<string, unknown>) ?? {},
      permissions: (body.permissions as string[] | undefined) ?? [],
    };
    return ok(tables.apply(operation, transactionId), 201);
  }
  if (!rowId) throw routeNotFound();

  if (method === 'GET') {
    return ok(tables.row(databaseId, tableId, rowId));
  }
  const action = ({ PATCH: 'update', PUT: 'upsert', DELETE: 'delete' } as const)[
    method as 'PATCH' | 'PUT' | 'DELETE'
  ];
  if (!action) throw new FakeError(405, 'general_route_not_found', 'Method not allowed');
  const result = tables.apply(
    {
      action,
      databaseId,
      tableId,
      rowId,
      data: body.data as Record<string, unknown> | undefined,
      permissions: body.permissions as string[] | null | undefined,
    },
    transactionId,
  );
  return action === 'delete' ? undefined : ok(result);
}
