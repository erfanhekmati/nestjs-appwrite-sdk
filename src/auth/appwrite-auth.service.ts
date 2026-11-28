import { UnauthorizedException } from '@nestjs/common';
import { Account, type Client, type Models, Project, Query, Users } from 'node-appwrite';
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
  /**
   * All of the user's team memberships, loaded on first call (every page of
   * them) and then kept for this request.
   */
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

  /**
   * Forgets a cached session, for example right after signing the user out.
   *
   * This only clears the cache of this process. Other instances of the app
   * keep trusting the session until their entry expires (`auth.cacheTtl`).
   */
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
   * (Appwrite 2.7+). API keys keep working. Also clears the user cache of
   * this process; other instances keep cached users until `auth.cacheTtl` ends.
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

const MEMBERSHIPS_PAGE_SIZE = 100;

/**
 * Lists every membership of the user a client acts as. Appwrite returns 25
 * per request by default, so a single call can miss teams.
 */
async function listAllMemberships(client: Client): Promise<Models.Membership[]> {
  const account = new Account(client);
  const all: Models.Membership[] = [];
  for (;;) {
    const last = all.at(-1);
    const queries = [Query.limit(MEMBERSHIPS_PAGE_SIZE)];
    if (last) queries.push(Query.cursorAfter(last.$id));
    const { memberships } = await account.listMemberships({ queries, total: false });
    all.push(...memberships);
    // Also stop when a page brings nothing new, so a server that ignores the cursor cannot loop forever.
    if (memberships.length < MEMBERSHIPS_PAGE_SIZE || memberships.at(-1)?.$id === last?.$id) {
      return all;
    }
  }
}
