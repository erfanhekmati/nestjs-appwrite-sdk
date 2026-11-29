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
import {
  APPWRITE_SERVER_SETUP_ERROR_TYPES,
  isAppwriteException,
} from '../errors/appwrite-exception.utils.js';
import { AttemptLimiter } from './attempt-limiter.js';
import { type ResponseLike, appendSetCookie, serializeCookie } from './cookies.js';

/** Upper bound on the time between OAuth2 redirect and callback. */
const OAUTH_STATE_TTL_SECONDS = 600;
/**
 * Appwrite's magic URL and OAuth2 secrets are 64 letters and digits. Anything
 * else, such as a 6-digit code, is treated as short enough to guess.
 */
const UNGUESSABLE_SECRET = /^[A-Za-z0-9]{32,}$/;

export interface PasswordSignIn {
  email: string;
  password: string;
  /** Session length in seconds, e.g. a short session when "remember me" is off. */
  duration?: number;
}

export interface TokenSignIn {
  /** From the magic URL, OTP or OAuth2 callback. */
  userId: string;
  secret: string;
}

export interface OAuthStart {
  provider: OAuthProvider | `${OAuthProvider}`;
  /**
   * Absolute URL of the route that calls `completeOAuth()`. Its host must be a
   * registered platform of the project.
   */
  callbackUrl: string;
  /** Defaults to `callbackUrl`. */
  failureUrl?: string;
  scopes?: string[];
}

/**
 * Server-side sign-in following Appwrite's SSR model: sessions are created with
 * the API key (`sessions.write` scope) and the secret lives in an `HttpOnly`
 * cookie.
 *
 * When a response is passed, the cookie is set and the returned session has its
 * secret and provider tokens blanked, so it is safe to return from a route.
 * Without one, the full session is returned for clients that store the secret
 * themselves.
 */
export class AppwriteSessionService {
  private readonly limiter: AttemptLimiter;

  constructor(
    readonly clients: AppwriteClientFactory,
    private readonly auth: AppwriteAuthService,
  ) {
    this.limiter = new AttemptLimiter(clients.options.signInLimit);
  }

  /** Holds the OAuth2 `state` between redirect and callback. */
  get oauthStateCookieName(): string {
    return `a_oauth_state_${this.clients.options.projectId}`;
  }

  /**
   * @throws ForbiddenException on a cross-origin request (login CSRF)
   * @throws HttpException 429 once `signInLimit` is reached
   * @throws AppwriteException 401 `user_invalid_credentials`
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
   * Exchanges a one-time token (magic URL, email or phone OTP) for a session.
   *
   * @throws ForbiddenException on a cross-origin request with an unsafe method
   * @throws HttpException 429 once `signInLimit` is reached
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
   * Returns the provider URL to redirect to, and binds the flow to this browser
   * with a random `state` cookie. Without that binding, a forwarded callback
   * link would sign the victim in to the attacker's account.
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
        // Strict would drop the cookie on the provider's cross-site redirect back.
        sameSite: this.clients.options.cookie.sameSite === 'none' ? 'none' : 'lax',
        maxAge: OAUTH_STATE_TTL_SECONDS,
      }),
    );
    return url;
  }

  /**
   * Handles the OAuth2 callback: verifies `state` against the cookie, then
   * exchanges `userId` and `secret` from the query for a session.
   *
   * @throws ForbiddenException when `state` is missing or does not match
   * @throws BadRequestException when the provider reported a failure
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
   * Deletes the request's session, clears the cookie and evicts the cached user.
   * A no-op without a session.
   *
   * @throws ForbiddenException on a cross-origin request with an unsafe method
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
      // Already expired or deleted.
      if (!(isAppwriteException(error) && error.code === 401)) throw error;
    }
  }

  /** @throws Error when the session has no secret (created without an API key). */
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
    const session = await this.limited(
      request,
      String(token.userId),
      () =>
        new Account(this.clients.createAdminClient(request)).createSession({
          userId: token.userId,
          secret: token.secret,
        }),
      // Across addresses too, so changing address buys no more guesses at a code.
      // The OAuth2 callback comes through here, since it takes codes as well.
      { perAccount: !UNGUESSABLE_SECRET.test(String(token.secret)) },
    );
    return this.finishSignIn(request, session, response);
  }

  /**
   * Applies `signInLimit`. Every attempt is counted before Appwrite is asked, and
   * stays counted only when the credentials are rejected.
   */
  private async limited(
    request: RequestLike,
    account: string,
    signIn: () => Promise<Models.Session>,
    options?: { perAccount?: boolean },
  ): Promise<Models.Session> {
    const attempt = this.limiter.reserve(request.ip || 'unknown', account, options);
    if (!attempt.allowed) {
      const { retryAfter } = attempt;
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: 'Too Many Requests',
          message: `Too many failed sign-in attempts. Try again in ${Math.ceil(retryAfter / 60)} minute(s).`,
          retryAfter,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    try {
      const session = await signIn();
      attempt.succeed();
      return session;
    } catch (error) {
      if (!isRejectedCredentials(error)) attempt.refund();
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

  /** Revokes the browser's previous session so a planted or stale secret can't be reused. */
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
      // Already invalid.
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

/** A 400 or 401 about what the caller sent, not about the server's API key or setup. */
function isRejectedCredentials(error: unknown): boolean {
  return (
    isAppwriteException(error) &&
    (error.code === 400 || error.code === 401) &&
    !APPWRITE_SERVER_SETUP_ERROR_TYPES.has(error.type) &&
    // Appwrite's answer to an API key it doesn't know.
    error.type !== 'user_unauthorized'
  );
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
