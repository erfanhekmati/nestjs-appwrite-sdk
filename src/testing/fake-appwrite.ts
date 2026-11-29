import { randomBytes } from 'node:crypto';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Models } from 'node-appwrite';
import type { AppwriteModuleOptions } from '../core/appwrite.options.js';
import { createMockMembership, createMockSession, createMockUser } from './mocks.js';

/** Header names are lower-cased, as Node.js delivers them. */
export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

/** A canned error response, registered with `FakeAppwrite.fail()`. */
export interface FakeFailure {
  method?: string;
  /** Path without the `/v1` prefix. */
  path: string | RegExp;
  status: number;
  type?: string;
  message?: string;
  /** Defaults to 1. */
  times?: number;
}

/** An email the fake "sent": what its recipient would have received. */
export interface FakeEmail {
  type: 'verification' | 'recovery' | 'recoveryCode';
  to: string;
  userId: string;
  /** The code, or the secret inside the link. */
  secret: string;
  /** The link, with `userId` and `secret` in its query. Not set for a code. */
  url?: string;
}

export interface FakeAppwriteOptions {
  projectId?: string;
  apiKey?: string;
}

interface StoredUser {
  user: Models.User;
  password?: string;
}

interface StoredSession {
  /** The session as Appwrite returns it, without its secret. */
  session: Models.Session;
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

/** The routes Appwrite opens to a session whose second factor is pending. */
const OPEN_TO_PENDING_MFA = [
  /^DELETE \/account\/sessions\/[^/]+$/,
  /^GET \/account\/mfa\/factors$/,
  /^(POST|PUT) \/account\/mfa\/challenges?$/,
];

const now = () => new Date().toISOString().replace('Z', '+00:00');
const id = () => randomBytes(10).toString('hex');

/**
 * In-memory Appwrite server for integration tests, covering the account
 * (including sign-up, MFA challenges, anonymous sessions, passkey sign-in, email
 * verification and password recovery), users, project sessions and TablesDB rows (with transactions and
 * common queries). Unsupported queries fail with 400 and unknown routes with 404.
 *
 * A user with `mfa: true` needs two factors: until a session has them, it can
 * only answer a challenge, list factors or be deleted.
 *
 * Row permissions are stored but not enforced.
 */
export class FakeAppwrite {
  readonly requests: RecordedRequest[] = [];
  /** The one-time password that completes any MFA challenge. */
  readonly mfaCode = '123456';
  /** The code in every password recovery email that carries one. */
  readonly recoveryCode = '654321';
  /** In the order they were sent. */
  readonly emails: FakeEmail[] = [];

  private readonly users = new Map<string, StoredUser>();
  /** Keyed by session secret or JWT. */
  private readonly credentials = new Map<string, StoredSession>();
  /** Challenge ID to the session that asked for it. */
  private readonly challenges = new Map<string, string>();
  /** One-time token secret to user ID. */
  private readonly tokens = new Map<string, string>();
  /** The secret that was emailed last, by email type and user ID. */
  private readonly emailed = new Map<string, string>();
  /** Credential ID to user ID. */
  private readonly passkeys = new Map<string, string>();
  /** Passkey sign-in challenges that haven't been used. */
  private readonly passkeyChallenges = new Set<string>();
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

  /** Listens on a random port on 127.0.0.1. */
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

  /** Options for `AppwriteModule.forRoot()`. */
  moduleOptions(): AppwriteModuleOptions {
    return { endpoint: this.endpoint, projectId: this.projectId, apiKey: this.apiKey };
  }

  /** `options.password` enables email/password sign-in for the user. */
  addUser(user: Partial<Models.User> = {}, options: { password?: string } = {}): Models.User {
    const created = createMockUser({ $id: id(), ...user });
    this.users.set(created.$id, { user: created, password: options.password });
    return created;
  }

  /**
   * Returns the session secret. `overrides` sets fields such as `$createdAt`, or
   * `factors: ['password', 'totp']` for a completed MFA sign-in.
   */
  createSession(
    userId: string,
    secret = `session-${id()}`,
    overrides: Partial<Models.Session> = {},
  ): string {
    this.requireUser(userId);
    this.storeSession(secret, userId, overrides);
    return secret;
  }

  createJwt(userId: string, jwt = `${id()}.${id()}.${id()}`): string {
    this.requireUser(userId);
    this.storeSession(jwt, userId);
    return jwt;
  }

  /** A single-use secret for `account.createSession()`, as a magic URL or OTP would issue. */
  createToken(userId: string, secret = `token-${id()}`): string {
    this.requireUser(userId);
    this.tokens.set(secret, userId);
    return secret;
  }

  /**
   * Gives the user a passkey and returns the credential that signs them in, where
   * a browser would return `credential.toJSON()`. No WebAuthn is checked.
   */
  addPasskey(userId: string): Record<string, unknown> {
    this.requireUser(userId);
    const credentialId = `passkey-${id()}`;
    this.passkeys.set(credentialId, userId);
    return { id: credentialId, rawId: credentialId, type: 'public-key', response: {} };
  }

  /** Confirmed unless `overrides.confirm` is false. */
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

  /** In insertion order. */
  rows(databaseId: string, tableId: string): Models.Row[] {
    return [...this.table(databaseId, tableId).values()];
  }

  /** The next matching request(s) get this error instead of being handled. */
  fail(failure: FakeFailure): void {
    this.failures.push({ times: 1, ...failure });
  }

  /** Clears all state, recorded requests and pending failures. */
  reset(): void {
    this.requests.length = 0;
    this.users.clear();
    this.credentials.clear();
    this.challenges.clear();
    this.tokens.clear();
    this.emails.length = 0;
    this.emailed.clear();
    this.passkeys.clear();
    this.passkeyChallenges.clear();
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
    const session = signedIn?.session;
    const user = session ? this.users.get(session.userId)?.user : undefined;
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

    const route = `${method} ${path}`;
    if (
      !isAdmin &&
      user?.mfa &&
      session!.factors.length < 2 &&
      !OPEN_TO_PENDING_MFA.some((open) => open.test(route))
    ) {
      throw new FakeError(
        401,
        'user_more_factors_required',
        'More factors are required to complete the sign in process.',
      );
    }

    // Account
    if (path === '/account' && method === 'POST') {
      const userId = String(body.userId);
      const email = String(body.email).toLowerCase();
      checkPassword(body.password);
      if (this.users.has(userId) || this.findByEmail(email)) {
        throw new FakeError(
          409,
          'user_already_exists',
          'A user with the same id, email, or phone already exists in this project.',
        );
      }
      const name = typeof body.name === 'string' ? body.name : '';
      const created = this.addUser(
        { $id: userId, email, name, emailVerification: false },
        { password: String(body.password) },
      );
      return ok(created, 201);
    }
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
      const stored = this.findByEmail(String(body.email));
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
    if (path === '/account/sessions/anonymous' && method === 'POST') {
      const anonymous = this.addUser({ name: '', email: '', emailVerification: false });
      return ok(this.newSession(anonymous.$id, 'anonymous', isAdmin), 201);
    }
    if (path === '/account/tokens/passkey' && method === 'POST') {
      const challengeId = id();
      this.passkeyChallenges.add(challengeId);
      return ok(
        {
          $id: challengeId,
          $createdAt: now(),
          passkeyId: '',
          expire: new Date(Date.now() + 300 * 1000).toISOString(),
          publicKey: { challenge: id(), userVerification: 'required' },
        },
        201,
      );
    }
    if (path === '/account/tokens/passkey' && method === 'PUT') {
      // A challenge is used up even when the credential turns out to be wrong.
      if (!this.passkeyChallenges.delete(String(body.challengeId))) {
        throw new FakeError(401, 'user_invalid_token', 'Invalid token passed in the request.');
      }
      const credential = body.credential as { id?: unknown } | undefined;
      const userId = this.passkeys.get(String(credential?.id));
      if (!userId) {
        throw new FakeError(
          401,
          'user_passkey_invalid',
          'The passkey credential could not be verified. Please restart the ceremony and try again.',
        );
      }
      if (!this.requireUser(userId).status) {
        throw new FakeError(403, 'user_blocked', 'The current user has been blocked.');
      }
      return ok(newToken(userId, this.createToken(userId)), 201);
    }
    const sessionPath = /^\/account\/sessions\/([^/]+)$/.exec(path);
    if (sessionPath && method === 'GET') {
      if (!session || !user) throw guest();
      if (sessionPath[1] !== 'current' && sessionPath[1] !== session.$id) {
        throw new FakeError(404, 'user_session_not_found', 'Session not found.');
      }
      return ok(session);
    }
    if (sessionPath && method === 'DELETE') {
      if (!session || !credential) throw guest();
      if (sessionPath[1] === 'current' || sessionPath[1] === session.$id) {
        this.credentials.delete(credential);
      }
      return undefined;
    }
    if (path === '/account/mfa/factors' && method === 'GET') {
      if (!user) throw guest();
      return ok({
        totp: user.mfa,
        email: user.emailVerification,
        phone: user.phoneVerification,
        recoveryCode: user.mfa,
      });
    }
    if (/^\/account\/mfa\/challenges?$/.test(path) && method === 'POST') {
      if (!session || !user) throw guest();
      const challengeId = id();
      this.challenges.set(challengeId, session.$id);
      return ok(
        { $id: challengeId, $createdAt: now(), userId: user.$id, expire: session.expire },
        201,
      );
    }
    if (/^\/account\/mfa\/challenges?$/.test(path) && method === 'PUT') {
      if (!session) throw guest();
      const challengeId = String(body.challengeId);
      if (this.challenges.get(challengeId) !== session.$id || body.otp !== this.mfaCode) {
        throw new FakeError(401, 'user_invalid_token', 'Invalid token passed in the request.');
      }
      this.challenges.delete(challengeId);
      session.factors = [...session.factors, 'totp'];
      session.mfaUpdatedAt = now();
      return ok(session);
    }
    const recovery = /^\/account\/recovery(\/otp)?$/.exec(path);
    if (recovery) {
      const type = recovery[1] ? 'recoveryCode' : 'recovery';
      if (method === 'POST') {
        const email = String(body.email).toLowerCase();
        const found = this.findByEmail(email)?.user;
        // Like Appwrite 2.7, an unknown or blocked address is answered too, with a made-up user ID.
        const recipient = found?.status ? found : undefined;
        return ok(this.sendEmail(type, recipient, isAdmin, body.url), 201);
      }
      if (method === 'PUT') {
        // Appwrite checks the parameters before it looks for the user.
        const password = checkPassword(body.password);
        const target = this.requireUserOr404(String(body.userId));
        const token = this.redeem(type, target.$id, body.secret);
        this.users.get(target.$id)!.password = password;
        target.emailVerification = true;
        for (const [key, stored] of this.credentials) {
          if (stored.session.userId === target.$id) this.credentials.delete(key);
        }
        return ok(token);
      }
    }
    if (path === '/account/verifications/email' && method === 'POST') {
      if (!user) throw guest();
      if (user.emailVerification) {
        throw new FakeError(409, 'user_email_already_verified', 'User email is already verified');
      }
      return ok(this.sendEmail('verification', user, isAdmin, body.url), 201);
    }
    if (path === '/account/verifications/email' && method === 'PUT') {
      const target = this.requireUserOr404(String(body.userId));
      const token = this.redeem('verification', target.$id, body.secret);
      target.emailVerification = true;
      return ok(token);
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
    if (path === '/users' && method === 'GET') {
      needsKey();
      const all = [...this.users.values()].map((stored) => stored.user);
      const users = applyQueries(all, parseQueries(url));
      return ok({ total: users.length, users });
    }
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
        // Atomic, like Appwrite: restore the snapshot if any operation fails.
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

  /** Inside a transaction, stages the operation and returns the would-be row. */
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

  private findByEmail(email: string): StoredUser | undefined {
    return [...this.users.values()].find((stored) => stored.user.email === email);
  }

  /** Records the email, unless there is nobody to send it to. */
  private sendEmail(
    type: FakeEmail['type'],
    recipient: Models.User | undefined,
    isAdmin: boolean,
    url: unknown,
  ): Models.Token {
    const userId = recipient?.$id ?? id();
    const secret = type === 'recoveryCode' ? this.recoveryCode : `${id()}${id()}`;
    if (recipient) {
      this.emailed.set(`${type}:${userId}`, secret);
      let link: URL | undefined;
      if (type !== 'recoveryCode') {
        link = new URL(String(url));
        link.searchParams.set('userId', userId);
        link.searchParams.set('secret', secret);
      }
      this.emails.push({ type, to: recipient.email, userId, secret, url: link?.toString() });
    }
    // The worst case: a key that is allowed to read the secret back.
    return newToken(userId, isAdmin ? secret : '');
  }

  /** Uses up an emailed secret. */
  private redeem(type: FakeEmail['type'], userId: string, secret: unknown): Models.Token {
    if (this.emailed.get(`${type}:${userId}`) !== secret) {
      throw new FakeError(401, 'user_invalid_token', 'Invalid token passed in the request.');
    }
    this.emailed.delete(`${type}:${userId}`);
    return newToken(userId, '');
  }

  private storeSession(
    secret: string,
    userId: string,
    overrides: Partial<Models.Session> = {},
  ): Models.Session {
    const session = createMockSession({
      $id: id(),
      $createdAt: now(),
      $updatedAt: now(),
      userId,
      expire: new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString(),
      ...overrides,
    });
    this.credentials.set(secret, { session });
    return session;
  }

  private newSession(userId: string, provider: string, withSecret: boolean): Models.Session {
    const secret = `session-${id()}`;
    const session = this.storeSession(secret, userId, { provider, factors: [provider] });
    // Appwrite only returns the secret to a server that sent its API key.
    return { ...session, secret: withSecret ? secret : '' };
  }
}

class Redirect {
  constructor(readonly location: string) {}
}

function newToken(userId: string, secret: string): Models.Token {
  const expire = new Date(Date.now() + 3600 * 1000).toISOString();
  return { $id: id(), $createdAt: now(), userId, secret, expire, phrase: '' };
}

/** Appwrite's rule for a new password. */
function checkPassword(value: unknown): string {
  const password = String(value);
  if (password.length < 8 || password.length > 256) {
    throw new FakeError(
      400,
      'general_argument_invalid',
      'Invalid `password` param: Password must be between 8 and 256 characters long.',
    );
  }
  return password;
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
