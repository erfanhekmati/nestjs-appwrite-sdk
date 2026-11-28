import { UnauthorizedException } from '@nestjs/common';
import { Account, type Client, type Models, Project, Users } from 'node-appwrite';
import type { AppwriteClientFactory } from '../client/appwrite-client.factory.js';
import type { AppwriteCredentials, RequestLike } from '../client/request-credentials.js';
import { isAppwriteException } from '../errors/appwrite-exception.utils.js';
import { UserCache } from './user-cache.js';

/** Who sent a request, as verified by Appwrite. */
export interface AppwriteAuthContext<
  Preferences extends Models.Preferences = Models.DefaultPreferences,
> {
  user: Models.User<Preferences>;
  /** A client acting as this user. Create services from it: `new TablesDB(auth.client)`. */
  client: Client;
  credentials: AppwriteCredentials;
  /** The user's team memberships, loaded on first call and then kept for this request. */
  memberships(): Promise<Models.Membership[]>;
}

/**
 * Verifies end-user credentials with Appwrite. `AppwriteAuthGuard` uses it,
 * and it can be injected to do the same in code that is not a route.
 */
export class AppwriteAuthService {
  private readonly cache: UserCache;

  constructor(readonly clients: AppwriteClientFactory) {
    const { cacheTtl, cacheMaxEntries } = clients.options.auth;
    this.cache = new UserCache(cacheTtl, cacheMaxEntries);
  }

  /**
   * Verifies the credentials on a request.
   *
   * @returns the auth context, or `null` when the request has no Appwrite credentials
   * @throws UnauthorizedException when the credentials are invalid or expired
   */
  async authenticate(request: RequestLike): Promise<AppwriteAuthContext | null> {
    const credentials = this.clients.getCredentials(request);
    return credentials ? this.verify(credentials) : null;
  }

  /**
   * Verifies credentials by asking Appwrite for the account they belong to.
   *
   * @throws UnauthorizedException when Appwrite rejects them
   */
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

  /** Forgets a cached session, for example right after signing the user out. */
  forget(credentials: AppwriteCredentials): void {
    this.cache.delete(credentials);
  }

  /**
   * Creates a JWT for a user with the API key. Since node-appwrite 28 a
   * server can no longer create one with `account.createJWT()`.
   */
  createJwt(
    userId: string,
    options: { sessionId?: string; duration?: number } = {},
  ): Promise<Models.Jwt> {
    return new Users(this.clients.createAdminClient()).createJWT({ userId, ...options });
  }

  /**
   * Signs every user of the project out of every session and JWT
   * (Appwrite 2.7+). API keys keep working. Also clears the local user cache.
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
  loadMemberships: () => Promise<Models.Membership[]> = async () =>
    (await new Account(client).listMemberships()).memberships,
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
