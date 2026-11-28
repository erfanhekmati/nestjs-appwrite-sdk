import { randomBytes } from 'node:crypto';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Models } from 'node-appwrite';
import type { AppwriteModuleOptions } from '../appwrite.options.js';
import { createMockMembership, createMockUser } from './mocks.js';

/** A request the fake received, for assertions. Header names are lower case. */
export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

/** An error the fake answers with instead of handling a request. */
export interface FakeFailure {
  method?: string;
  /** Path without `/v1`, or a pattern it must match. */
  path: string | RegExp;
  status: number;
  type?: string;
  message?: string;
  /** How many requests fail. Defaults to 1. */
  times?: number;
}

export interface FakeAppwriteOptions {
  projectId?: string;
  apiKey?: string;
}

interface StoredUser {
  user: Models.User;
  password?: string;
}

interface Operation {
  action: 'create' | 'update' | 'upsert' | 'delete';
  databaseId: string;
  tableId: string;
  rowId: string;
  data?: Record<string, unknown>;
  permissions?: string[] | null;
}

interface StoredTransaction {
  transaction: Models.Transaction;
  operations: Operation[];
}

interface ParsedQuery {
  method: string;
  attribute?: string;
  values?: unknown[];
}

class FakeError extends Error {
  constructor(
    readonly status: number,
    readonly type: string,
    message: string,
  ) {
    super(message);
  }
}

const now = () => new Date().toISOString().replace('Z', '+00:00');
const id = () => randomBytes(10).toString('hex');

/**
 * An in-memory Appwrite server for integration tests. It speaks enough of the
 * real REST API for `node-appwrite` and this package to run against it:
 *
 * - `/ping`
 * - account: get, memberships (paged), sign in with email and password or a
 *   token, OAuth2 tokens, deleting a session
 * - users: get, create JWT; project: delete all sessions
 * - TablesDB rows: create, get, list, update, upsert, delete, with
 *   transactions and the common queries (`equal`, `notEqual`, `lessThan`,
 *   `lessThanEqual`, `greaterThan`, `greaterThanEqual`, `between`, `isNull`,
 *   `isNotNull`, `startsWith`, `endsWith`, `contains`, `limit`, `offset`,
 *   `cursorAfter`, `cursorBefore`, `orderAsc`, `orderDesc`, `select`)
 *
 * It does not enforce row permissions: any signed-in user or API key can
 * read and write every row. Anything else answers `404 general_route_not_found`.
 *
 * @example
 * const fake = await FakeAppwrite.start();
 * const alice = fake.addUser({ $id: 'alice', labels: ['admin'] });
 * const secret = fake.createSession('alice');
 * // AppwriteModule.forRoot(fake.moduleOptions())
 * await fake.close();
 */
export class FakeAppwrite {
  readonly requests: RecordedRequest[] = [];

  private readonly users = new Map<string, StoredUser>();
  /** Session secret or JWT to user ID and session ID. */
  private readonly credentials = new Map<string, { userId: string; sessionId: string }>();
  /** Token secrets for `account.createSession()`. */
  private readonly tokens = new Map<string, string>();
  private readonly memberships = new Map<string, Models.Membership[]>();
  private readonly tables = new Map<string, Map<string, Models.Row>>();
  private readonly transactions = new Map<string, StoredTransaction>();
  private failures: FakeFailure[] = [];
  private sequence = 0;

  private constructor(
    private readonly server: Server,
    readonly endpoint: string,
    readonly projectId: string,
    readonly apiKey: string,
  ) {}

  /** Starts the fake on a free port of 127.0.0.1. */
  static async start(options: FakeAppwriteOptions = {}): Promise<FakeAppwrite> {
    let fake: FakeAppwrite | undefined;
    const server = createServer((req, res) => {
      void fake!.handle(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    fake = new FakeAppwrite(
      server,
      `http://127.0.0.1:${port}/v1`,
      options.projectId ?? 'fake-project',
      options.apiKey ?? 'fake-api-key',
    );
    return fake;
  }

  /** Options for `AppwriteModule.forRoot()` that point at this fake. */
  moduleOptions(): AppwriteModuleOptions {
    return { endpoint: this.endpoint, projectId: this.projectId, apiKey: this.apiKey };
  }

  /**
   * Adds a user. Give `options.password` to let it sign in with
   * `account.createEmailPasswordSession()`.
   */
  addUser(user: Partial<Models.User> = {}, options: { password?: string } = {}): Models.User {
    const created = createMockUser({ $id: id(), ...user });
    this.users.set(created.$id, { user: created, password: options.password });
    return created;
  }

  /** Creates a session for a user and returns its secret (random unless given). */
  createSession(userId: string, secret = `session-${id()}`): string {
    this.requireUser(userId);
    this.credentials.set(secret, { userId, sessionId: id() });
    return secret;
  }

  /** Creates a JWT for a user (random unless given). */
  createJwt(userId: string, jwt = `${id()}.${id()}.${id()}`): string {
    this.requireUser(userId);
    this.credentials.set(jwt, { userId, sessionId: id() });
    return jwt;
  }

  /**
   * Creates a one-time token secret for `account.createSession({ userId, secret })`,
   * as a magic URL, email OTP or OAuth2 callback would.
   */
  createToken(userId: string): string {
    this.requireUser(userId);
    const secret = `token-${id()}`;
    this.tokens.set(secret, userId);
    return secret;
  }

  /** Adds a confirmed team membership unless `confirm: false` is given. */
  addMembership(
    userId: string,
    teamId: string,
    roles: string[] = [],
    overrides: Partial<Models.Membership> = {},
  ): Models.Membership {
    const membership = createMockMembership({ $id: id(), userId, teamId, roles, ...overrides });
    const list = this.memberships.get(userId) ?? [];
    list.push(membership);
    this.memberships.set(userId, list);
    return membership;
  }

  /** Adds a row directly, without a request. */
  addRow(
    databaseId: string,
    tableId: string,
    data: Record<string, unknown> & { $id?: string },
    permissions: string[] = [],
  ): Models.Row {
    const { $id = id(), ...rest } = data;
    return this.writeRow({
      action: 'create',
      databaseId,
      tableId,
      rowId: $id,
      data: rest,
      permissions,
    });
  }

  /** The rows of a table, in insertion order. */
  rows(databaseId: string, tableId: string): Models.Row[] {
    return [...this.table(databaseId, tableId).values()];
  }

  /** Makes matching requests fail, for testing error handling. */
  fail(failure: FakeFailure): void {
    this.failures.push({ times: 1, ...failure });
  }

  /** Forgets users, sessions, rows, recorded requests and planned failures. */
  reset(): void {
    this.requests.length = 0;
    this.users.clear();
    this.credentials.clear();
    this.tokens.clear();
    this.memberships.clear();
    this.tables.clear();
    this.transactions.clear();
    this.failures = [];
  }

  close(): Promise<void> {
    return new Promise((resolve, reject) => this.server.close((e) => (e ? reject(e) : resolve())));
  }

  private requireUser(userId: string): Models.User {
    const stored = this.users.get(userId);
    if (!stored) throw new Error(`FakeAppwrite: no user "${userId}". Call addUser() first.`);
    return stored.user;
  }

  private table(databaseId: string, tableId: string): Map<string, Models.Row> {
    const key = `${databaseId}/${tableId}`;
    let table = this.tables.get(key);
    if (!table) {
      table = new Map();
      this.tables.set(key, table);
    }
    return table;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://fake');
      const path = url.pathname.replace(/^\/v1/, '');
      const method = req.method ?? 'GET';
      const raw = await readBody(req);
      let body: Record<string, unknown> = {};
      if (raw && String(req.headers['content-type']).includes('application/json')) {
        body = JSON.parse(raw) as Record<string, unknown>;
      }
      this.requests.push({ method, path, query: url.searchParams, headers: req.headers, body });

      const failure = this.failures.find(
        (f) =>
          (!f.method || f.method === method) &&
          (typeof f.path === 'string' ? f.path === path : f.path.test(path)),
      );
      if (failure) {
        failure.times = (failure.times ?? 1) - 1;
        if (failure.times <= 0) this.failures.splice(this.failures.indexOf(failure), 1);
        throw new FakeError(
          failure.status,
          failure.type ?? 'general_unknown',
          failure.message ?? 'Fake failure',
        );
      }

      const result = this.route(method, path, url, req, body);
      if (result === undefined) {
        res.writeHead(204);
        res.end();
      } else if (result instanceof Redirect) {
        res.writeHead(301, { location: result.location });
        res.end();
      } else {
        send(res, result.status, result.body);
      }
    } catch (error) {
      if (error instanceof FakeError) {
        send(res, error.status, { message: error.message, code: error.status, type: error.type });
      } else {
        send(res, 500, { message: String(error), code: 500, type: 'general_unknown' });
      }
    }
  }

  private route(
    method: string,
    path: string,
    url: URL,
    req: IncomingMessage,
    body: Record<string, unknown>,
  ): { status: number; body: unknown } | Redirect | undefined {
    const isAdmin = req.headers['x-appwrite-key'] === this.apiKey;
    const credential =
      header(req, 'x-appwrite-session') ?? header(req, 'x-appwrite-jwt') ?? undefined;
    const signedIn = credential ? this.credentials.get(credential) : undefined;
    const user = signedIn ? this.users.get(signedIn.userId)?.user : undefined;
    const ok = (data: unknown, status = 200) => ({ status, body: data });
    const guest = () =>
      new FakeError(
        401,
        'general_unauthorized_scope',
        'User (role: guests) missing scopes (["account"])',
      );
    const needsKey = () => {
      if (!isAdmin) {
        throw new FakeError(
          401,
          'general_unauthorized_scope',
          'User (role: guests) missing scopes',
        );
      }
    };

    if (path === '/ping') {
      if (req.headers['x-appwrite-project'] !== this.projectId) {
        throw new FakeError(404, 'project_not_found', 'Project not found');
      }
      return ok('Pong!');
    }

    // Account
    if (path === '/account' && method === 'GET') {
      if (!user) throw guest();
      return ok(user);
    }
    if (path === '/account/memberships' && method === 'GET') {
      if (!user) throw guest();
      const list = this.memberships.get(user.$id) ?? [];
      return ok({ total: list.length, memberships: applyQueries(list, parseQueries(url)) });
    }
    if (path === '/account/sessions/email' && method === 'POST') {
      const stored = [...this.users.values()].find((u) => u.user.email === body.email);
      if (!stored || stored.password === undefined || stored.password !== body.password) {
        throw new FakeError(401, 'user_invalid_credentials', 'Invalid credentials.');
      }
      return ok(this.newSession(stored.user.$id, 'email', isAdmin), 201);
    }
    if (path === '/account/sessions/token' && method === 'POST') {
      const userId = this.tokens.get(String(body.secret));
      if (!userId || userId !== body.userId) {
        throw new FakeError(401, 'user_invalid_token', 'Invalid token passed in the request.');
      }
      this.tokens.delete(String(body.secret));
      return ok(this.newSession(userId, 'token', isAdmin), 201);
    }
    const sessionPath = /^\/account\/sessions\/([^/]+)$/.exec(path);
    if (sessionPath && method === 'DELETE') {
      if (!signedIn || !credential) throw guest();
      if (sessionPath[1] === 'current' || sessionPath[1] === signedIn.sessionId) {
        this.credentials.delete(credential);
      }
      return undefined;
    }
    const oauth = /^\/account\/tokens\/oauth2\/([^/]+)$/.exec(path);
    if (oauth && method === 'GET') {
      const location = new URL(`https://oauth.fake/${oauth[1]}`);
      for (const key of ['success', 'failure', 'state']) {
        const value = url.searchParams.get(key);
        if (value) location.searchParams.set(key, value);
      }
      for (const [key, value] of url.searchParams) {
        if (/^scopes\[\d+\]$/.test(key)) location.searchParams.append('scope', value);
      }
      return new Redirect(location.toString());
    }

    // Users and project
    const jwt = /^\/users\/([^/]+)\/jwts$/.exec(path);
    if (jwt && method === 'POST') {
      needsKey();
      this.requireUserOr404(jwt[1]!);
      return ok({ jwt: this.createJwt(jwt[1]!) }, 201);
    }
    const userPath = /^\/users\/([^/]+)$/.exec(path);
    if (userPath && method === 'GET') {
      needsKey();
      return ok(this.requireUserOr404(userPath[1]!));
    }
    if (path === '/project/sessions' && method === 'DELETE') {
      needsKey();
      this.credentials.clear();
      return undefined;
    }

    // TablesDB
    if (path.startsWith('/tablesdb/')) {
      if (!isAdmin && !user) throw guest();
      return this.tablesRoute(method, path, url, body);
    }

    throw new FakeError(404, 'general_route_not_found', 'Route not found');
  }

  private tablesRoute(
    method: string,
    path: string,
    url: URL,
    body: Record<string, unknown>,
  ): { status: number; body: unknown } | undefined {
    const ok = (data: unknown, status = 200) => ({ status, body: data });

    if (path === '/tablesdb/transactions' && method === 'POST') {
      const ttl = typeof body.ttl === 'number' ? body.ttl : 300;
      const transaction: Models.Transaction = {
        $id: id(),
        $createdAt: now(),
        $updatedAt: now(),
        status: 'pending',
        operations: 0,
        expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
      };
      this.transactions.set(transaction.$id, { transaction, operations: [] });
      return ok(transaction, 201);
    }
    const txPath = /^\/tablesdb\/transactions\/([^/]+)$/.exec(path);
    if (txPath && method === 'PATCH') {
      const stored = this.pendingTransaction(txPath[1]!);
      if (body.commit) {
        // Apply all or nothing, like Appwrite.
        const snapshot = new Map([...this.tables].map(([k, v]) => [k, new Map(v)]));
        try {
          for (const operation of stored.operations) this.writeRow(operation);
        } catch (error) {
          this.tables.clear();
          for (const [k, v] of snapshot) this.tables.set(k, v);
          stored.transaction.status = 'failed';
          throw error;
        }
        stored.transaction.status = 'committed';
      } else if (body.rollback) {
        stored.transaction.status = 'rolledBack';
      }
      stored.transaction.$updatedAt = now();
      return ok(stored.transaction);
    }

    const rows = /^\/tablesdb\/([^/]+)\/tables\/([^/]+)\/rows(?:\/([^/]+))?$/.exec(path);
    if (!rows) throw new FakeError(404, 'general_route_not_found', 'Route not found');
    const [, databaseId, tableId, rowId] = rows as unknown as [string, string, string, string?];
    const transactionId =
      (typeof body.transactionId === 'string' && body.transactionId) ||
      url.searchParams.get('transactionId') ||
      undefined;

    if (!rowId && method === 'GET') {
      const list = this.rows(databaseId, tableId);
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
      return ok(this.apply(operation, transactionId), 201);
    }
    if (!rowId) throw new FakeError(404, 'general_route_not_found', 'Route not found');

    if (method === 'GET') {
      const row = this.table(databaseId, tableId).get(rowId);
      if (!row) throw rowNotFound();
      return ok(row);
    }
    const action = ({ PATCH: 'update', PUT: 'upsert', DELETE: 'delete' } as const)[
      method as 'PATCH' | 'PUT' | 'DELETE'
    ];
    if (!action) throw new FakeError(405, 'general_route_not_found', 'Method not allowed');
    const result = this.apply(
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

  private pendingTransaction(transactionId: string): StoredTransaction {
    const stored = this.transactions.get(transactionId);
    if (!stored) {
      throw new FakeError(
        404,
        'transaction_not_found',
        'Transaction with the requested ID could not be found.',
      );
    }
    if (stored.transaction.status !== 'pending') {
      throw new FakeError(400, 'transaction_invalid_state', 'Transaction is not pending.');
    }
    return stored;
  }

  /** Writes now, or stages the operation in a transaction and answers with the staged row. */
  private apply(operation: Operation, transactionId: string | undefined): Models.Row | undefined {
    if (!transactionId) return this.writeRow(operation);
    const stored = this.pendingTransaction(transactionId);
    stored.operations.push(operation);
    stored.transaction.operations = stored.operations.length;
    const existing = this.table(operation.databaseId, operation.tableId).get(operation.rowId);
    return operation.action === 'delete' ? undefined : this.buildRow(operation, existing);
  }

  private writeRow(operation: Operation): Models.Row {
    const table = this.table(operation.databaseId, operation.tableId);
    const existing = table.get(operation.rowId);
    if (operation.action === 'create' && existing) {
      throw new FakeError(409, 'row_already_exists', 'Row with the requested ID already exists.');
    }
    if ((operation.action === 'update' || operation.action === 'delete') && !existing) {
      throw rowNotFound();
    }
    if (operation.action === 'delete') {
      table.delete(operation.rowId);
      return existing!;
    }
    const row = this.buildRow(operation, existing);
    table.set(row.$id, row);
    return row;
  }

  private buildRow(operation: Operation, existing: Models.Row | undefined): Models.Row {
    const {
      $id: _id,
      $sequence: _seq,
      ...data
    } = (operation.data ?? {}) as Record<string, unknown>;
    return {
      ...existing,
      ...data,
      $id: operation.rowId,
      $sequence: existing?.$sequence ?? String(++this.sequence),
      $tableId: operation.tableId,
      $databaseId: operation.databaseId,
      $createdAt: existing?.$createdAt ?? now(),
      $updatedAt: now(),
      $permissions: operation.permissions ?? existing?.$permissions ?? [],
    } as Models.Row;
  }

  private requireUserOr404(userId: string): Models.User {
    const stored = this.users.get(userId);
    if (!stored)
      throw new FakeError(404, 'user_not_found', 'User with the requested ID could not be found.');
    return stored.user;
  }

  private newSession(userId: string, provider: string, withSecret: boolean): Models.Session {
    const secret = `session-${id()}`;
    const sessionId = id();
    this.credentials.set(secret, { userId, sessionId });
    const expire = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString();
    return {
      $id: sessionId,
      $createdAt: now(),
      $updatedAt: now(),
      userId,
      expire,
      provider,
      providerUid: '',
      providerAccessToken: '',
      providerAccessTokenExpiry: '',
      providerRefreshToken: '',
      ip: '127.0.0.1',
      osCode: '',
      osName: '',
      osVersion: '',
      clientType: '',
      clientCode: '',
      clientName: '',
      clientVersion: '',
      clientEngine: '',
      clientEngineVersion: '',
      deviceName: '',
      deviceBrand: '',
      deviceModel: '',
      countryCode: '',
      countryName: '',
      current: true,
      factors: [provider],
      // Appwrite only returns the secret to a server that sent its API key.
      secret: withSecret ? secret : '',
      mfaUpdatedAt: '',
    } as Models.Session;
  }
}

class Redirect {
  constructor(readonly location: string) {}
}

function rowNotFound(): FakeError {
  return new FakeError(404, 'row_not_found', 'Row with the requested ID could not be found.');
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseQueries(url: URL): ParsedQuery[] {
  return [...url.searchParams]
    .filter(([key]) => /^queries\[\d+\]$/.test(key))
    .map(([, value]) => JSON.parse(value) as ParsedQuery);
}

const PAGING = new Set([
  'limit',
  'offset',
  'cursorAfter',
  'cursorBefore',
  'orderAsc',
  'orderDesc',
  'select',
]);
const isPaging = (query: ParsedQuery) => PAGING.has(query.method);
const FILTERS = new Set([
  'equal',
  'notEqual',
  'lessThan',
  'lessThanEqual',
  'greaterThan',
  'greaterThanEqual',
  'between',
  'isNull',
  'isNotNull',
  'startsWith',
  'endsWith',
  'contains',
]);

function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  return (a as number | string) < (b as number | string) ? -1 : 1;
}

function matches(item: Record<string, unknown>, query: ParsedQuery): boolean {
  const value = item[query.attribute ?? ''];
  const values = query.values ?? [];
  switch (query.method) {
    case 'equal':
      return values.some((v) => (Array.isArray(value) ? value.includes(v) : value === v));
    case 'notEqual':
      return values.every((v) => value !== v);
    case 'lessThan':
      return compare(value, values[0]) < 0;
    case 'lessThanEqual':
      return compare(value, values[0]) <= 0;
    case 'greaterThan':
      return compare(value, values[0]) > 0;
    case 'greaterThanEqual':
      return compare(value, values[0]) >= 0;
    case 'between':
      return compare(value, values[0]) >= 0 && compare(value, values[1]) <= 0;
    case 'isNull':
      return value === null || value === undefined;
    case 'isNotNull':
      return value !== null && value !== undefined;
    case 'startsWith':
      return typeof value === 'string' && value.startsWith(String(values[0]));
    case 'endsWith':
      return typeof value === 'string' && value.endsWith(String(values[0]));
    case 'contains':
      return values.some((v) =>
        Array.isArray(value)
          ? value.includes(v)
          : typeof value === 'string' && value.includes(String(v)),
      );
    default:
      throw new FakeError(
        400,
        'general_query_invalid',
        `FakeAppwrite does not support the "${query.method}" query.`,
      );
  }
}

function applyQueries<T extends { $id: string }>(
  items: T[],
  queries: ParsedQuery[],
  defaultLimit = 25,
): T[] {
  for (const query of queries) {
    if (!isPaging(query) && !FILTERS.has(query.method)) {
      throw new FakeError(
        400,
        'general_query_invalid',
        `FakeAppwrite does not support the "${query.method}" query.`,
      );
    }
  }
  let result = items.filter((item) =>
    queries.every((q) => isPaging(q) || matches(item as Record<string, unknown>, q)),
  );
  const orders = queries.filter((q) => q.method === 'orderAsc' || q.method === 'orderDesc');
  if (orders.length) {
    result = [...result].sort((a, b) => {
      for (const order of orders) {
        const key = order.attribute ?? '';
        const diff = compare(
          (a as Record<string, unknown>)[key],
          (b as Record<string, unknown>)[key],
        );
        if (diff) return order.method === 'orderAsc' ? diff : -diff;
      }
      return 0;
    });
  }
  for (const query of queries) {
    const cursor = query.values?.[0];
    if (query.method === 'cursorAfter') {
      const index = result.findIndex((item) => item.$id === cursor);
      if (index === -1) throw new FakeError(400, 'general_cursor_not_found', 'Cursor not found.');
      result = result.slice(index + 1);
    }
    if (query.method === 'cursorBefore') {
      const index = result.findIndex((item) => item.$id === cursor);
      if (index === -1) throw new FakeError(400, 'general_cursor_not_found', 'Cursor not found.');
      result = result.slice(0, index);
    }
  }
  const offset = queries.find((q) => q.method === 'offset');
  if (offset) result = result.slice(Number(offset.values?.[0] ?? 0));
  const limit = queries.find((q) => q.method === 'limit');
  return result.slice(0, limit ? Number(limit.values?.[0]) : defaultLimit);
}
