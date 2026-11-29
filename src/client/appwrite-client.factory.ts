import { ForbiddenException } from '@nestjs/common';
import { Client } from 'node-appwrite';
import type { ResolvedAppwriteOptions } from '../core/appwrite.options.js';
import { isCrossOriginRequest } from '../http/cross-origin.js';
import { addResilience } from './resilience.js';
import {
  type AppwriteCredentials,
  type RequestLike,
  findCredentials,
} from '../http/request-credentials.js';

/**
 * Builds clients for one connection. Clients are just headers, so create one
 * per request rather than sharing a client that carries user state.
 */
export class AppwriteClientFactory {
  constructor(
    readonly options: ResolvedAppwriteOptions,
    readonly connection: string,
  ) {}

  /** No key, no user. */
  createClient(): Client {
    const client = this.createBaseClient()
      .setEndpoint(this.options.endpoint)
      .setProject(this.options.projectId);
    if (this.options.selfSigned) client.setSelfSigned(true);
    if (this.options.locale) client.setLocale(this.options.locale);
    return addResilience(client, this.connection, this.options.retry, this.options.instrument);
  }

  /**
   * Uses the API key. Given the request, forwards the user agent so sessions record the end
   * user's browser rather than the server's. With `trustProxy` it also sends the IP, which
   * self-hosted Appwrite 2.7.4 ignores.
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

  createSessionClient(secret: string): Client {
    return this.createClient().setSession(secret);
  }

  createJwtClient(token: string): Client {
    return this.createClient().setJWT(token);
  }

  createClientForCredentials(credentials: AppwriteCredentials): Client {
    return credentials.type === 'jwt'
      ? this.createJwtClient(credentials.token)
      : this.createSessionClient(credentials.secret);
  }

  /** @throws ForbiddenException for a cookie session on a cross-origin unsafe request */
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
   * Does not verify the credentials; use `AppwriteAuthGuard` or `AppwriteAuthService` for that.
   *
   * @throws ForbiddenException for a cookie session on a cross-origin unsafe request
   */
  createClientFromRequest(request: RequestLike): Client | null {
    const credentials = this.getCredentials(request);
    return credentials ? this.createClientForCredentials(credentials) : null;
  }

  /** Seam for `AppwriteTestingModule`. */
  protected createBaseClient(): Client {
    return new Client();
  }
}
