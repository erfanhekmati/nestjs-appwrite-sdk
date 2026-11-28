import { ForbiddenException } from '@nestjs/common';
import { Client } from 'node-appwrite';
import type { ResolvedAppwriteOptions } from '../appwrite.options.js';
import { isCrossOriginRequest } from './cross-origin.js';
import { addResilience } from './resilience.js';
import {
  type AppwriteCredentials,
  type RequestLike,
  findCredentials,
} from './request-credentials.js';

/**
 * Creates Appwrite clients for one connection.
 *
 * Clients only hold headers, so creating one per request is cheap. Never put
 * a user's session or the forwarded user agent/IP on a client that is shared
 * between requests.
 *
 * Inject it with `constructor(private readonly appwrite: AppwriteClientFactory)`
 * for the default connection, or `@InjectAppwriteClientFactory('name')`.
 */
export class AppwriteClientFactory {
  constructor(
    readonly options: ResolvedAppwriteOptions,
    readonly connection: string,
  ) {}

  /** A client with the endpoint and project only: no key, no user. */
  createClient(): Client {
    const client = this.createBaseClient()
      .setEndpoint(this.options.endpoint)
      .setProject(this.options.projectId);
    if (this.options.selfSigned) client.setSelfSigned(true);
    if (this.options.locale) client.setLocale(this.options.locale);
    return addResilience(client, this.connection, this.options.retry, this.options.instrument);
  }

  /**
   * A client with the API key.
   *
   * Pass the incoming request to record the end user's user agent (and IP,
   * when `trustProxy` is on) on what Appwrite stores, such as a new session.
   * Appwrite only accepts those values from a client with an API key.
   */
  createAdminClient(request?: RequestLike): Client {
    if (!this.options.apiKey) {
      throw new Error(
        `nestjs-appwrite-sdk (connection "${this.connection}"): an admin client needs "apiKey" in the module options.`,
      );
    }
    const client = this.createClient().setKey(this.options.apiKey);
    if (request) {
      client.setRequest(request);
      if (this.options.trustProxy && request.ip) client.setForwardedIP(request.ip);
    }
    return client;
  }

  /** A client that acts as the user who owns this session secret. */
  createSessionClient(secret: string): Client {
    return this.createClient().setSession(secret);
  }

  /** A client that acts as the user this JWT was issued for. */
  createJwtClient(token: string): Client {
    return this.createClient().setJWT(token);
  }

  createClientForCredentials(credentials: AppwriteCredentials): Client {
    return credentials.type === 'jwt'
      ? this.createJwtClient(credentials.token)
      : this.createSessionClient(credentials.secret);
  }

  /**
   * The end user's credentials on this request, or `null` when there are none.
   *
   * @throws ForbiddenException when the credentials are the session cookie on
   * a state-changing request from another origin (see the `csrf` option)
   */
  getCredentials(request: RequestLike): AppwriteCredentials | null {
    const found = findCredentials(request, this.options.sessionCookieName);
    if (!found) return null;
    const { csrf } = this.options;
    if (
      found.source === 'cookie' &&
      csrf.enabled &&
      isCrossOriginRequest(request, csrf.trustedOrigins)
    ) {
      throw new ForbiddenException(
        'Cross-origin request with a session cookie was rejected. Add the origin to the "csrf.trustedOrigins" option if it is your own frontend.',
      );
    }
    return found.credentials;
  }

  /**
   * A client acting as the user who sent this request, or `null` when the
   * request carries no Appwrite credentials. The credentials are not checked
   * with Appwrite here; use `AppwriteAuthGuard` for that.
   *
   * @throws ForbiddenException on a cross-origin cookie request, like `getCredentials()`
   */
  createClientFromRequest(request: RequestLike): Client | null {
    const credentials = this.getCredentials(request);
    return credentials ? this.createClientForCredentials(credentials) : null;
  }

  /** Builds the bare client. Overridden by the testing module. */
  protected createBaseClient(): Client {
    return new Client();
  }
}
