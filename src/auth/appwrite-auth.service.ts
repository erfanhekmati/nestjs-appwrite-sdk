import { UnauthorizedException } from '@nestjs/common';
import { Account, type Client, type Models, Project, Users } from 'node-appwrite';
import type { AppwriteClientFactory } from '../client/appwrite-client.factory.js';
import type { AppwriteCredentials, RequestLike } from '../http/request-credentials.js';
import {
  APPWRITE_SERVER_SETUP_ERROR_TYPES,
  type AppwriteExceptionLike,
  isAppwriteException,
} from '../errors/appwrite-exception.utils.js';
import { listAll } from '../common/pagination.js';
import { UserCache } from './user-cache.js';

/** The verified caller of a request. */
export interface AppwriteAuthContext<
  Preferences extends Models.Preferences = Models.DefaultPreferences,
> {
  user: Models.User<Preferences>;
  /** Acts as this user, so Appwrite applies their permissions. */
  client: Client;
  credentials: AppwriteCredentials;
  /** All pages of the user's memberships, fetched lazily and memoised per request. */
  memberships(): Promise<Models.Membership[]>;
  /** The session behind the credentials, fetched lazily and memoised per request. */
  session(): Promise<Models.Session>;
}

/** Appwrite's error type for a session that still owes its second factor. */
const MFA_PENDING_TYPE = 'user_more_factors_required';

/** True for the guard's rejection of a session whose second factor is pending. */
export function isMfaPending(error: unknown): boolean {
  return (
    error instanceof UnauthorizedException &&
    isAppwriteException(error.cause) &&
    error.cause.type === MFA_PENDING_TYPE
  );
}

/** Verifies end-user credentials against Appwrite. Backs `AppwriteAuthGuard`. */
export class AppwriteAuthService {
  private readonly cache: UserCache;

  constructor(readonly clients: AppwriteClientFactory) {
    const { cacheTtl, cacheMaxEntries } = clients.options.auth;
    this.cache = new UserCache(cacheTtl, cacheMaxEntries);
  }

  /**
   * @returns `null` when the request carries no credentials
   * @throws UnauthorizedException when they are invalid or expired
   */
  async authenticate(request: RequestLike): Promise<AppwriteAuthContext | null> {
    const credentials = this.clients.getCredentials(request);
    return credentials ? this.verify(credentials) : null;
  }

  /** @throws UnauthorizedException when Appwrite rejects the credentials */
  async verify(credentials: AppwriteCredentials): Promise<AppwriteAuthContext> {
    const client = this.clients.createClientForCredentials(credentials);
    let user = this.cache.get(credentials);
    if (!user) {
      const evictions = this.cache.evictions;
      try {
        user = await new Account(client).get();
      } catch (error) {
        if (isAppwriteException(error) && error.code === 401) {
          this.cache.discard(credentials);
          throw rejection(error);
        }
        throw error;
      }
      this.cache.set(credentials, user, evictions);
    }
    return createAuthContext(user, client, credentials);
  }

  /** Evicts from this process's cache only; other instances wait out `auth.cacheTtl`. */
  async forget(credentials: AppwriteCredentials): Promise<void> {
    this.cache.delete(credentials);
  }

  /**
   * `forget()` for every session and JWT of a user, such as after changing their
   * labels or blocking them. This process's cache only.
   */
  async forgetUser(userId: string): Promise<void> {
    this.cache.deleteUser(userId);
  }

  /** Uses the API key: server SDKs dropped `account.createJWT()` in node-appwrite 28. */
  createJwt(
    userId: string,
    options: { sessionId?: string; duration?: number } = {},
  ): Promise<Models.Jwt> {
    return new Users(this.clients.createAdminClient()).createJWT({ userId, ...options });
  }

  /**
   * Revokes every session and JWT in the project (Appwrite 2.7+). API keys are
   * unaffected. Clears this process's cache only.
   */
  async signOutAllUsers(): Promise<void> {
    await new Project(this.clients.createAdminClient()).deleteSessions();
    this.cache.clear();
  }
}

export function createAuthContext<
  Preferences extends Models.Preferences = Models.DefaultPreferences,
>(
  user: Models.User<Preferences>,
  client: Client,
  credentials: AppwriteCredentials,
  loadMemberships: () => Promise<Models.Membership[]> = () => listAllMemberships(client),
  loadSession: () => Promise<Models.Session> = () =>
    new Account(client).getSession({ sessionId: 'current' }),
): AppwriteAuthContext<Preferences> {
  return {
    user,
    client,
    credentials,
    memberships: memoised(loadMemberships),
    session: memoised(loadSession),
  };
}

/** Loads once; a failure is not remembered. */
function memoised<T>(load: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined;
  return () => {
    result ??= load().catch((error: unknown) => {
      result = undefined;
      throw error;
    });
    return result;
  };
}

/**
 * The 401 for credentials Appwrite refused. It names Appwrite's error type, so a
 * frontend can tell a pending second factor from a dead session.
 */
function rejection(error: AppwriteExceptionLike): UnauthorizedException {
  const exposeType = error.type && !APPWRITE_SERVER_SETUP_ERROR_TYPES.has(error.type);
  return new UnauthorizedException(
    {
      statusCode: 401,
      error: 'Unauthorized',
      message:
        error.type === MFA_PENDING_TYPE
          ? 'Complete multi-factor authentication to continue'
          : 'Invalid or expired Appwrite credentials',
      ...(exposeType ? { appwriteType: error.type } : {}),
    },
    { cause: error },
  );
}

/** Appwrite pages memberships 25 at a time by default, so a single call can miss teams. */
function listAllMemberships(client: Client): Promise<Models.Membership[]> {
  const account = new Account(client);
  return listAll((paging) => account.listMemberships({ queries: paging, total: false }), {
    max: Number.POSITIVE_INFINITY,
  });
}
