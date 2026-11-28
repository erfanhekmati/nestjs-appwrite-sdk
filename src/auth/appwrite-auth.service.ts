import { UnauthorizedException } from '@nestjs/common';
import { Account, type Client, type Models, Project, Users } from 'node-appwrite';
import type { AppwriteClientFactory } from '../client/appwrite-client.factory.js';
import type { AppwriteCredentials, RequestLike } from '../client/request-credentials.js';
import { isAppwriteException } from '../errors/appwrite-exception.utils.js';
import { listAll } from '../pagination.js';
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
      try {
        user = await new Account(client).get();
      } catch (error) {
        if (isAppwriteException(error) && error.code === 401) {
          this.cache.delete(credentials);
          throw new UnauthorizedException('Invalid or expired Appwrite credentials');
        }
        throw error;
      }
      this.cache.set(credentials, user);
    }
    return createAuthContext(user, client, credentials);
  }

  /** Evicts from this process's cache only; other instances wait out `auth.cacheTtl`. */
  forget(credentials: AppwriteCredentials): void {
    this.cache.delete(credentials);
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
): AppwriteAuthContext<Preferences> {
  let memberships: Promise<Models.Membership[]> | undefined;
  return {
    user,
    client,
    credentials,
    memberships() {
      memberships ??= loadMemberships().catch((error: unknown) => {
        memberships = undefined;
        throw error;
      });
      return memberships;
    },
  };
}

/** Appwrite pages memberships 25 at a time by default, so a single call can miss teams. */
function listAllMemberships(client: Client): Promise<Models.Membership[]> {
  const account = new Account(client);
  return listAll((paging) => account.listMemberships({ queries: paging, total: false }), {
    max: Number.POSITIVE_INFINITY,
  });
}
