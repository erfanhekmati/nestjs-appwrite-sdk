import { randomBytes, timingSafeEqual } from 'node:crypto';
import { BadRequestException, ForbiddenException, HttpException, HttpStatus } from '@nestjs/common';
import { Account, type Models, type OAuthProvider } from 'node-appwrite';
import type { AppwriteAuthService } from '../auth/appwrite-auth.service.js';
import type { AppwriteClientFactory } from '../client/appwrite-client.factory.js';
import { isCrossOriginRequest } from '../client/cross-origin.js';
import {
  type RequestLike,
  findCredentials,
  readCookie,
  readHeader,
} from '../client/request-credentials.js';
import { isAppwriteException } from '../errors/appwrite-exception.utils.js';
import { AttemptLimiter } from './attempt-limiter.js';
import { type ResponseLike, appendSetCookie, serializeCookie } from './cookies.js';

/** How long an OAuth2 sign-in may take, from redirect to callback. */
const OAUTH_STATE_TTL_SECONDS = 600;

export interface PasswordSignIn {
  email: string;
  password: string;
  /** Session length in seconds, for example when the user did not tick "remember me". */
  duration?: number;
}

export interface TokenSignIn {
  /** `userId` from the magic URL, email OTP, phone or OAuth2 callback. */
  userId: string;
  /** `secret` from the same place. */
  secret: string;
}

export interface OAuthStart {
  provider: OAuthProvider | `${OAuthProvider}`;
  /**
   * Your callback route, as an absolute URL, for example
   * `https://api.example.com/auth/oauth/callback`. Appwrite sends the user
   * back here with `userId` and `secret`. Its host must be a platform of the project.
   */
  callbackUrl: string;
  /** Where Appwrite sends the user when sign-in fails. Defaults to `callbackUrl`. */
  failureUrl?: string;
  /** Extra OAuth2 scopes to ask the provider for. */
  scopes?: string[];
}

/**
 * Signs users in and out on the server, the way Appwrite's server-side
 * rendering guide does it: the server creates the session with its API key
 * and keeps the secret in an `HttpOnly` cookie, so browser scripts never see it.
 *
 * Every method that takes a response sets or clears the session cookie on it
 * and returns the session without its secret or OAuth2 provider tokens, so
 * returning it from a route is safe. Without a response, the full session is
 * returned for you to store (for example in a mobile app).
 *
 * Needs `apiKey` with the `sessions.write` scope.
 *
 * Appwrite does not rate-limit requests made with an API key, so failed
 * sign-ins are limited here (see the `signInLimit` option): too many from one
 * IP address get `429`.
 */
export class AppwriteSessionService {
  private readonly limiter: AttemptLimiter;

  constructor(
    readonly clients: AppwriteClientFactory,
    private readonly auth: AppwriteAuthService,
  ) {
    this.limiter = new AttemptLimiter(clients.options.signInLimit);
  }

  /** Name of the cookie that holds the OAuth2 `state` between redirect and callback. */
  get oauthStateCookieName(): string {
    return `a_oauth_state_${this.clients.options.projectId}`;
  }

  /**
   * Signs in with email and password.
   *
   * @throws ForbiddenException for a cross-origin form post (login CSRF)
   * @throws HttpException `429` after too many failed attempts
   * @throws AppwriteException `401 user_invalid_credentials` for a wrong email or password
   */
  async signInWithPassword(
    request: RequestLike,
    credentials: PasswordSignIn,
    response?: ResponseLike,
  ): Promise<Models.Session> {
    this.assertSameOrigin(request);
    const session = await this.limited(request, String(credentials.email ?? ''), () =>
      new Account(this.clients.createAdminClient(request)).createEmailPasswordSession({
        email: credentials.email,
        password: credentials.password,
        duration: credentials.duration,
      }),
    );
    return this.finishSignIn(request, session, response);
  }

  /**
   * Signs in with a one-time token: a magic URL, an email or phone OTP, or the
   * `userId` and `secret` of an OAuth2 callback.
   *
   * @throws ForbiddenException for a cross-origin request with an unsafe method
   */
  async signInWithToken(
    request: RequestLike,
    token: TokenSignIn,
    response?: ResponseLike,
  ): Promise<Models.Session> {
    this.assertSameOrigin(request);
    return this.createSessionFromToken(request, token, response);
  }

  /**
   * Starts an OAuth2 sign-in. Returns the provider URL to redirect the user to,
   * and sets a short-lived cookie with a random `state` that `completeOAuth()`
   * checks, so nobody can sign a user in to someone else's account by sending
   * them a callback link.
   *
   * @example
   * res.redirect(await this.sessions.createOAuthUrl(res, { provider: 'google', callbackUrl }));
   */
  async createOAuthUrl(response: ResponseLike, start: OAuthStart): Promise<string> {
    const state = randomBytes(24).toString('base64url');
    const success = withQuery(start.callbackUrl, 'state', state);
    const failure = withQuery(start.failureUrl ?? start.callbackUrl, 'state', state);
    const url = await new Account(this.clients.createAdminClient()).createOAuth2Token({
      provider: start.provider as OAuthProvider,
      success,
      failure,
      scopes: start.scopes,
    });
    appendSetCookie(
      response,
      serializeCookie(this.oauthStateCookieName, state, {
        ...this.clients.options.cookie,
        // Lax at most: the callback is a top-level redirect from another site.
        sameSite: this.clients.options.cookie.sameSite === 'none' ? 'none' : 'lax',
        maxAge: OAUTH_STATE_TTL_SECONDS,
      }),
    );
    return url;
  }

  /**
   * Finishes an OAuth2 sign-in on the callback route. Reads `userId`,
   * `secret` and `state` from the query string, checks `state` against the
   * cookie from `createOAuthUrl()`, and creates the session.
   *
   * @throws BadRequestException when the provider reported a failure or the query is incomplete
   * @throws ForbiddenException when `state` is missing or does not match
   */
  async completeOAuth(request: RequestLike, response: ResponseLike): Promise<Models.Session> {
    const query = request.query ?? {};
    const stateCookie = readCookie(
      readHeader(request.headers ?? {}, 'cookie'),
      this.oauthStateCookieName,
    );
    appendSetCookie(response, this.expiredCookie(this.oauthStateCookieName));

    const state = single(query.state);
    if (!stateCookie || !state || !safeEqual(state, stateCookie)) {
      throw new ForbiddenException(
        'The sign-in link is not from this browser. Start the sign-in again.',
      );
    }
    const userId = single(query.userId);
    const secret = single(query.secret);
    if (!userId || !secret) {
      throw new BadRequestException('Sign-in was cancelled or failed. Try again.');
    }
    return this.createSessionFromToken(request, { userId, secret }, response);
  }

  /**
   * Signs the user out of the session on this request, clears the cookie and
   * forgets the cached user. Does nothing when there is no session.
   *
   * @throws ForbiddenException for a cross-origin request with an unsafe method
   */
  async signOut(request: RequestLike, response?: ResponseLike): Promise<void> {
    this.assertSameOrigin(request);
    const found = findCredentials(request, this.clients.options.sessionCookieName);
    if (response && this.clients.options.sessionCookieName !== false)
      this.clearSessionCookie(response);
    if (!found) return;
    this.auth.forget(found.credentials);
    try {
      await new Account(this.clients.createClientForCredentials(found.credentials)).deleteSession({
        sessionId: 'current',
      });
    } catch (error) {
      // Already gone or expired: the user is signed out either way.
      if (!(isAppwriteException(error) && error.code === 401)) throw error;
    }
  }

  /** Sets the session cookie for a session that has its secret. */
  setSessionCookie(response: ResponseLike, session: Models.Session): void {
    if (!session.secret) {
      throw new Error(
        'nestjs-appwrite-sdk: the session has no secret. Appwrite only returns it to a server that sends an API key with the "sessions.write" scope.',
      );
    }
    appendSetCookie(
      response,
      serializeCookie(this.sessionCookieName(), session.secret, {
        ...this.clients.options.cookie,
        expires: new Date(session.expire),
      }),
    );
  }

  /** Clears the session cookie. */
  clearSessionCookie(response: ResponseLike): void {
    appendSetCookie(response, this.expiredCookie(this.sessionCookieName()));
  }

  private async createSessionFromToken(
    request: RequestLike,
    token: TokenSignIn,
    response: ResponseLike | undefined,
  ): Promise<Models.Session> {
    if (!token.userId || !token.secret) {
      throw new BadRequestException('A token sign-in needs userId and secret.');
    }
    const session = await this.limited(request, token.userId, () =>
      new Account(this.clients.createAdminClient(request)).createSession({
        userId: token.userId,
        secret: token.secret,
      }),
    );
    return this.finishSignIn(request, session, response);
  }

  /** Runs a sign-in, counting rejected credentials against the IP address and account. */
  private async limited(
    request: RequestLike,
    account: string,
    signIn: () => Promise<Models.Session>,
  ): Promise<Models.Session> {
    const ip = request.ip || 'unknown';
    const wait = this.limiter.retryAfter(ip, account);
    if (wait > 0) {
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: 'Too Many Requests',
          message: `Too many failed sign-in attempts. Try again in ${Math.ceil(wait / 60)} minute(s).`,
          retryAfter: wait,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    try {
      const session = await signIn();
      this.limiter.succeed(ip, account);
      return session;
    } catch (error) {
      if (isAppwriteException(error) && (error.code === 400 || error.code === 401)) {
        this.limiter.fail(ip, account);
      }
      throw error;
    }
  }

  private async finishSignIn(
    request: RequestLike,
    session: Models.Session,
    response: ResponseLike | undefined,
  ): Promise<Models.Session> {
    if (!response) return session;
    this.setSessionCookie(response, session);
    await this.endPreviousCookieSession(request, session);
    return { ...session, secret: '', providerAccessToken: '', providerRefreshToken: '' };
  }

  /** Deletes the session the browser had before signing in again, so it cannot be reused. */
  private async endPreviousCookieSession(
    request: RequestLike,
    next: Models.Session,
  ): Promise<void> {
    const name = this.clients.options.sessionCookieName;
    if (name === false) return;
    const previous = readCookie(readHeader(request.headers ?? {}, 'cookie'), name);
    if (!previous || previous === next.secret) return;
    const credentials = { type: 'session', secret: previous } as const;
    this.auth.forget(credentials);
    try {
      await new Account(this.clients.createSessionClient(previous)).deleteSession({
        sessionId: 'current',
      });
    } catch {
      // Expired or invalid already; nothing to clean up.
    }
  }

  private sessionCookieName(): string {
    const name = this.clients.options.sessionCookieName;
    if (name === false) {
      throw new Error(
        'nestjs-appwrite-sdk: "sessionCookieName" is false, so there is no session cookie. Call the sign-in method without a response to get the secret instead.',
      );
    }
    return name;
  }

  private expiredCookie(name: string): string {
    return serializeCookie(name, '', {
      ...this.clients.options.cookie,
      expires: new Date(0),
      maxAge: 0,
    });
  }

  private assertSameOrigin(request: RequestLike): void {
    const { csrf } = this.clients.options;
    if (csrf.enabled && isCrossOriginRequest(request, csrf.trustedOrigins)) {
      throw new ForbiddenException(
        'Cross-origin sign-in request was rejected. Add the origin to the "csrf.trustedOrigins" option if it is your own frontend.',
      );
    }
  }
}

function withQuery(url: string, key: string, value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`nestjs-appwrite-sdk: "${url}" is not an absolute URL.`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`nestjs-appwrite-sdk: "${url}" must use http or https.`);
  }
  parsed.searchParams.set(key, value);
  return parsed.toString();
}

function single(value: unknown): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' && first ? first : undefined;
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
