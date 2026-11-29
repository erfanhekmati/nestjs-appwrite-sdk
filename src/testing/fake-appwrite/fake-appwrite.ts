import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Models } from 'node-appwrite';
import type { AppwriteModuleOptions } from '../../core/appwrite.options.js';
import { accountRoutes } from './account-routes.js';
import { FakeAccounts, MFA_CODE, RECOVERY_CODE } from './accounts.js';
import { adminRoutes } from './admin-routes.js';
import {
  FakeError,
  type FakeRequest,
  type FakeResponse,
  Redirect,
  id,
  ok,
  routeNotFound,
} from './protocol.js';
import { tableRoutes } from './table-routes.js';
import { FakeTables } from './tables.js';
import type { FakeAppwriteOptions, FakeEmail, FakeFailure, RecordedRequest } from './types.js';

/** The routes Appwrite opens to a session whose second factor is pending. */
const OPEN_TO_PENDING_MFA = [
  /^DELETE \/account\/sessions\/[^/]+$/,
  /^GET \/account\/mfa\/factors$/,
  /^(POST|PUT) \/account\/mfa\/challenges?$/,
];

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
  private readonly accounts = new FakeAccounts();
  private readonly tables = new FakeTables();
  private failures: FakeFailure[] = [];

  readonly requests: RecordedRequest[] = [];
  /** The one-time password that completes any MFA challenge. */
  readonly mfaCode = MFA_CODE;
  /** The code in every password recovery email that carries one. */
  readonly recoveryCode = RECOVERY_CODE;
  /** In the order they were sent. */
  readonly emails: FakeEmail[] = this.accounts.emails;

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
  addUser(user?: Partial<Models.User>, options?: { password?: string }): Models.User {
    return this.accounts.addUser(user, options);
  }

  /**
   * Returns the session secret. `overrides` sets fields such as `$createdAt`, or
   * `factors: ['password', 'totp']` for a completed MFA sign-in.
   */
  createSession(userId: string, secret?: string, overrides?: Partial<Models.Session>): string {
    return this.accounts.createSession(userId, secret, overrides);
  }

  createJwt(userId: string, jwt?: string): string {
    return this.accounts.createJwt(userId, jwt);
  }

  /** A single-use secret for `account.createSession()`, as a magic URL or OTP would issue. */
  createToken(userId: string, secret?: string): string {
    return this.accounts.createToken(userId, secret);
  }

  /**
   * Gives the user a passkey and returns the credential that signs them in, where
   * a browser would return `credential.toJSON()`. No WebAuthn is checked.
   */
  addPasskey(userId: string): Record<string, unknown> {
    return this.accounts.addPasskey(userId);
  }

  /** Confirmed unless `overrides.confirm` is false. */
  addMembership(
    userId: string,
    teamId: string,
    roles?: string[],
    overrides?: Partial<Models.Membership>,
  ): Models.Membership {
    return this.accounts.addMembership(userId, teamId, roles, overrides);
  }

  addRow(
    databaseId: string,
    tableId: string,
    data: Record<string, unknown> & { $id?: string },
    permissions: string[] = [],
  ): Models.Row {
    const { $id = id(), ...rest } = data;
    return this.tables.writeRow({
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
    return this.tables.rows(databaseId, tableId);
  }

  /** The next matching request(s) get this error instead of being handled. */
  fail(failure: FakeFailure): void {
    this.failures.push({ times: 1, ...failure });
  }

  /** Clears all state, recorded requests and pending failures. */
  reset(): void {
    this.requests.length = 0;
    this.accounts.reset();
    this.tables.reset();
    this.failures = [];
  }

  close(): Promise<void> {
    return new Promise((resolve, reject) => this.server.close((e) => (e ? reject(e) : resolve())));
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
  ): FakeResponse {
    const isAdmin = req.headers['x-appwrite-key'] === this.apiKey;
    const credential =
      header(req, 'x-appwrite-session') ?? header(req, 'x-appwrite-jwt') ?? undefined;
    const signedIn = credential ? this.accounts.credentials.get(credential) : undefined;
    const session = signedIn?.session;
    const user = session ? this.accounts.users.get(session.userId)?.user : undefined;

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

    const request: FakeRequest = { method, path, url, body, isAdmin, credential, session, user };
    if (path === '/account' || path.startsWith('/account/')) {
      return accountRoutes(this.accounts, request);
    }
    if (path.startsWith('/users') || path.startsWith('/project/')) {
      return adminRoutes(this.accounts, request);
    }
    if (path.startsWith('/tablesdb/')) return tableRoutes(this.tables, request);
    throw routeNotFound();
  }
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
