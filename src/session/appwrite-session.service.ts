import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import {
  Account,
  AppwriteException,
  type Client,
  ID,
  type Models,
  type OAuthProvider,
  Query,
  Users,
} from 'node-appwrite';
import type { AppwriteAuthService } from '../auth/appwrite-auth.service.js';
import type { AppwriteClientFactory } from '../client/appwrite-client.factory.js';
import { isCrossOriginRequest } from '../http/cross-origin.js';
import {
  type RequestLike,
  findCredentials,
  readCookie,
  readHeader,
} from '../http/request-credentials.js';
import {
  APPWRITE_SERVER_SETUP_ERROR_TYPES,
  isAppwriteException,
} from '../errors/appwrite-exception.utils.js';
import { AccountLimiter } from './rate-limit/account-limiter.js';
import { AttemptLimiter, type Reservation } from './rate-limit/attempt-limiter.js';
import { type ResponseLike, appendSetCookie, serializeCookie } from '../http/cookies.js';
import { LimitCounts, tooManyRequests } from './rate-limit/limit-counts.js';

/** Upper bound on the time between OAuth2 redirect and callback. */
const OAUTH_STATE_TTL_SECONDS = 600;
/** How long Appwrite keeps a passkey challenge. */
const PASSKEY_CHALLENGE_TTL_SECONDS = 300;
/**
 * Appwrite's magic URL and OAuth2 secrets are 64 letters and digits. Anything
 * else, such as a 6-digit code, is treated as short enough to guess.
 */
const UNGUESSABLE_SECRET = /^[A-Za-z0-9]{32,}$/;
/** Appwrite errors that would tell whether an address has an account. */
const REVEALS_ACCOUNT = new Set(['user_not_found', 'user_blocked']);
/** Appwrite's answers to a wrong code: the second only ever for an unknown address. */
const WRONG_CODE = new Set(['user_invalid_token', 'user_not_found']);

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

export interface SignUp {
  email: string;
  password: string;
  name?: string;
}

export interface PasskeyStart {
  /** Empty when it went into the cookie. */
  challengeId: string;
  /** For `PublicKeyCredential.parseRequestOptionsFromJSON()` in the browser. */
  publicKey: object;
  expire: string;
}

export interface PasskeyFinish {
  /** `toJSON()` of the credential that `navigator.credentials.get()` returned. */
  credential: object;
  /** The ID from `startPasskeySignIn()`. Read only when no cookie is used. */
  challengeId?: string;
}

export interface VerificationLink {
  /**
   * Absolute URL of your page that completes the request. Its host must be a
   * platform of the project. Set it in your code, not from the request.
   */
  url: string;
}

export interface EmailConfirmation {
  /** Both from the query of the emailed link. */
  userId: string;
  secret: string;
}

export interface RecoveryLink extends VerificationLink {
  email: string;
}

export interface PasswordReset extends EmailConfirmation {
  /** The new password. */
  password: string;
}

export interface PasswordResetByCode {
  email: string;
  /** The code from the email. */
  code: string;
  /** The new password. */
  password: string;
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
 * cookie. Also passkeys, sign-up, guests, email verification and password
 * recovery, within `accountLimit` and `signInLimit`.
 *
 * When a response is passed, the cookie is set and the returned session has its
 * secret and provider tokens blanked, so it is safe to return from a route.
 * Without one, the full session is returned for clients that store the secret
 * themselves.
 */
export class AppwriteSessionService {
  private readonly limiter: AttemptLimiter;
  /** Apart from sign-in, so failed passwords don't block the reset that follows them. */
  private readonly codeLimiter: AttemptLimiter;
  private readonly accountLimiter: AccountLimiter;

  constructor(
    readonly clients: AppwriteClientFactory,
    private readonly auth: AppwriteAuthService,
  ) {
    const { signInLimit, accountLimit } = clients.options;
    const counts = new LimitCounts(clients.options);
    this.limiter = new AttemptLimiter(signInLimit, counts, 'sign-in');
    this.codeLimiter = new AttemptLimiter(signInLimit, counts, 'recovery-code');
    this.accountLimiter = new AccountLimiter(accountLimit, counts);
  }

  /** Holds the passkey challenge ID between the start and the end of a sign-in. */
  get passkeyCookieName(): string {
    return `a_passkey_${this.clients.options.projectId}`;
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
   * Creates an account and signs it in. Every attempt counts toward
   * `accountLimit`. If only the sign-in fails, the account exists all the same.
   *
   * @throws ForbiddenException on a cross-origin request (login CSRF)
   * @throws HttpException 429 once `accountLimit` is reached
   * @throws AppwriteException 409 `user_already_exists`
   */
  async signUp(
    request: RequestLike,
    account: SignUp,
    response?: ResponseLike,
  ): Promise<Models.Session> {
    this.assertSameOrigin(request);
    const { email, password } = requireText(account, ['email', 'password'], 'A sign-up');
    const name: unknown = account.name ?? '';
    if (typeof name !== 'string') throw new BadRequestException('A sign-up name must be text.');
    await this.accountLimiter.countSignUp(ipOf(request));

    const appwrite = new Account(this.clients.createAdminClient(request));
    // The ID is always made here, so nobody can pick their own.
    await appwrite.create({
      userId: ID.unique(),
      email,
      password,
      name: name.trim() || undefined,
    });
    // `signInLimit` doesn't apply: the password was set a moment ago, so nothing is guessed.
    const session = await appwrite.createEmailPasswordSession({ email, password });
    return this.finishSignIn(request, session, response);
  }

  /**
   * Signs in as a new anonymous user, replacing the browser's session. A guest who
   * calls it again gets another account.
   *
   * @throws ForbiddenException on a cross-origin request (login CSRF)
   * @throws HttpException 429 once `accountLimit` is reached
   */
  async signInAsGuest(request: RequestLike, response?: ResponseLike): Promise<Models.Session> {
    this.assertSameOrigin(request);
    await this.accountLimiter.countSignUp(ipOf(request));
    const appwrite = new Account(this.clients.createAdminClient(request));
    return this.finishSignIn(request, await appwrite.createAnonymousSession(), response);
  }

  /**
   * Starts a sign-in with a passkey. With a response, the challenge ID goes into a
   * 5-minute `HttpOnly` cookie, which ties it to this browser. Without one, it is
   * returned.
   *
   * Appwrite doesn't rate-limit this for an API key, and neither does this method.
   *
   * @throws ForbiddenException on a cross-origin request
   * @throws AppwriteException 501 `user_auth_method_unsupported` when the project
   * has no passkeys set up
   */
  async startPasskeySignIn(request: RequestLike, response?: ResponseLike): Promise<PasskeyStart> {
    this.assertSameOrigin(request);
    const appwrite = new Account(this.passkeyClient(request));
    const { $id: challengeId, publicKey, expire } = await appwrite.createPasskeyToken();
    if (!response) return { challengeId, publicKey, expire };
    appendSetCookie(
      response,
      serializeCookie(this.passkeyCookieName, challengeId, {
        ...this.clients.options.cookie,
        maxAge: PASSKEY_CHALLENGE_TTL_SECONDS,
      }),
    );
    return { challengeId: '', publicKey, expire };
  }

  /**
   * Finishes a passkey sign-in. With a response, the challenge ID comes from the
   * cookie alone, and the session cookie is set. Refused passkeys count toward the
   * `signInLimit` of the IP address. The session satisfies MFA.
   *
   * @throws ForbiddenException on a cross-origin request
   * @throws BadRequestException without a challenge or a credential
   * @throws HttpException 429 once `signInLimit` is reached
   * @throws AppwriteException 401 `user_passkey_invalid` or `user_invalid_token`
   */
  async completePasskeySignIn(
    request: RequestLike,
    finish: PasskeyFinish,
    response?: ResponseLike,
  ): Promise<Models.Session> {
    this.assertSameOrigin(request);
    let challengeId: unknown = finish?.challengeId;
    if (response) {
      challengeId = readCookie(readHeader(request.headers ?? {}, 'cookie'), this.passkeyCookieName);
      // Whatever happens next, as a challenge works once.
      appendSetCookie(response, this.expiredCookie(this.passkeyCookieName));
    }
    if (typeof challengeId !== 'string' || !challengeId) {
      throw new BadRequestException('The passkey sign-in has expired. Start it again.');
    }
    const credential: unknown = finish?.credential;
    if (typeof credential !== 'object' || credential === null || Array.isArray(credential)) {
      throw new BadRequestException('A passkey sign-in needs a credential.');
    }

    // Nobody is named yet, so what limits this is the count for the IP address.
    const session = await this.limited(request, `passkey:${challengeId}`, async () => {
      const appwrite = new Account(this.passkeyClient(request));
      const token = await appwrite.updatePasskeyToken({ challengeId, credential });
      // Straight from Appwrite, so exchanging it guesses nothing.
      return appwrite.createSession({ userId: token.userId, secret: token.secret });
    });
    return this.finishSignIn(request, session, response);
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
    await this.auth.forget(found.credentials);
    try {
      await new Account(this.clients.createClientForCredentials(found.credentials)).deleteSession({
        sessionId: 'current',
      });
    } catch (error) {
      // Already expired or deleted.
      if (!(isAppwriteException(error) && error.code === 401)) throw error;
    } finally {
      // Again, as a request verified during the delete may have cached it.
      await this.auth.forget(found.credentials);
    }
  }

  /**
   * Emails the signed-in user a link that verifies their address.
   *
   * @throws UnauthorizedException without valid credentials
   * @throws HttpException 429 once `accountLimit` is reached
   */
  async sendEmailVerification(request: RequestLike, link: VerificationLink): Promise<void> {
    // Refuses a cross-origin request that carries the session cookie.
    const signedIn = await this.auth.authenticate(request);
    if (!signedIn) throw new UnauthorizedException('Sign in to continue');
    const { user, client } = signedIn;
    await this.accountLimiter.countSend(ipOf(request), user.email || user.$id);
    await new Account(client).createEmailVerification({ url: link.url });
  }

  /**
   * Verifies the address with the values from the emailed link, then drops the
   * user from the cache. Needs no session.
   *
   * @throws ForbiddenException on a cross-origin request with an unsafe method
   * @throws AppwriteException 401 `user_invalid_token`
   */
  async completeEmailVerification(
    request: RequestLike,
    confirmation: EmailConfirmation,
  ): Promise<void> {
    this.assertSameOrigin(request);
    const { userId, secret } = requireText(
      confirmation,
      ['userId', 'secret'],
      'An email verification',
    );
    // Without the API key, so Appwrite's own limit on attempts applies.
    await new Account(this.clients.createClient()).updateEmailVerification({ userId, secret });
    await this.auth.forgetUser(userId);
  }

  /**
   * Emails a link that resets the password. It returns the same for an address
   * without an account, and never returns the token.
   *
   * @throws ForbiddenException on a cross-origin request with an unsafe method
   * @throws HttpException 429 once `accountLimit` is reached
   */
  async sendRecoveryLink(request: RequestLike, link: RecoveryLink): Promise<void> {
    this.assertSameOrigin(request);
    const { email, url } = requireText(link, ['email', 'url'], 'A recovery link');
    await this.sendRecovery(request, email, (account, address) =>
      account.createRecovery({ email: address, url }),
    );
  }

  /**
   * Sets a new password with the values from the emailed link. Appwrite ends the
   * user's sessions, unless the project turns that off.
   *
   * @throws ForbiddenException on a cross-origin request with an unsafe method
   * @throws AppwriteException such as 401 `user_invalid_token`
   */
  async completeRecovery(request: RequestLike, reset: PasswordReset): Promise<void> {
    this.assertSameOrigin(request);
    const { userId, secret, password } = requireText(
      reset,
      ['userId', 'secret', 'password'],
      'A password reset',
    );
    await new Account(this.clients.createClient()).updateRecovery({ userId, secret, password });
    await this.auth.forgetUser(userId);
  }

  /**
   * `sendRecoveryLink()` with a code to type in, for apps without a reset page.
   *
   * @throws ForbiddenException on a cross-origin request with an unsafe method
   * @throws HttpException 429 once `accountLimit` is reached
   */
  async sendRecoveryCode(request: RequestLike, email: string): Promise<void> {
    this.assertSameOrigin(request);
    const given = requireText({ email }, ['email'], 'A password reset');
    await this.sendRecovery(request, given.email, (account, address) =>
      account.createRecoveryOTP({ email: address }),
    );
  }

  /**
   * Sets a new password with an emailed code. Needs the `users.read` scope, to
   * find the user by email. Wrong codes are limited by `signInLimit`, per user
   * across all IP addresses.
   *
   * @throws ForbiddenException on a cross-origin request with an unsafe method
   * @throws HttpException 429 once `signInLimit` is reached
   * @throws AppwriteException 401 `user_invalid_token`, also for an unknown address
   */
  async completeRecoveryWithCode(request: RequestLike, reset: PasswordResetByCode): Promise<void> {
    this.assertSameOrigin(request);
    const { email, code, password } = requireText(
      reset,
      ['email', 'code', 'password'],
      'A password reset',
    );
    const address = normalizeEmail(email);
    const attempt = await this.codeLimiter.reserve(ipOf(request), address, { perAccount: true });
    const complete = async () => {
      const userId = (await this.findUserId(address)) ?? this.standInUserId(address);
      await new Account(this.clients.createClient()).updateRecoveryOTP({
        userId,
        secret: code,
        password,
      });
      return userId;
    };
    try {
      const userId = await this.counted(
        attempt,
        'failed password reset attempts',
        complete,
        isWrongCode,
      );
      await this.auth.forgetUser(userId);
    } catch (error) {
      // One answer for both, so an unknown address looks like a wrong code.
      if (isAppwriteException(error) && WRONG_CODE.has(error.type)) throw wrongCode();
      throw error;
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

  /** Applies `signInLimit`. */
  private async limited(
    request: RequestLike,
    account: string,
    signIn: () => Promise<Models.Session>,
    options?: { perAccount?: boolean },
  ): Promise<Models.Session> {
    const attempt = await this.limiter.reserve(ipOf(request), account, options);
    return this.counted(attempt, 'failed sign-in attempts', signIn, isRejectedCredentials);
  }

  /**
   * Runs an attempt that was counted before Appwrite is asked. It stays counted
   * only when `rejected` says the guess was wrong.
   */
  private async counted<Result>(
    attempt: Reservation,
    what: string,
    run: () => Promise<Result>,
    rejected: (error: unknown) => boolean,
  ): Promise<Result> {
    if (!attempt.allowed) throw tooManyRequests(what, attempt.retryAfter);
    try {
      const result = await run();
      await attempt.succeed();
      return result;
    } catch (error) {
      if (!rejected(error)) await attempt.refund();
      throw error;
    }
  }

  /** Counts the message first, and keeps quiet about whether the address has an account. */
  private async sendRecovery(
    request: RequestLike,
    email: string,
    send: (account: Account, address: string) => Promise<unknown>,
  ): Promise<void> {
    const address = normalizeEmail(email);
    await this.accountLimiter.countSend(ipOf(request), address);
    try {
      await send(new Account(this.clients.createAdminClient(request)), address);
    } catch (error) {
      if (!(isAppwriteException(error) && REVEALS_ACCOUNT.has(error.type))) throw error;
    }
  }

  /**
   * An admin client for the passkey calls. Appwrite needs the page's `Origin` to
   * use a `localhost` passkey; otherwise the project's relying party ID decides.
   */
  private passkeyClient(request: RequestLike): Client {
    const client = this.clients.createAdminClient(request);
    const origin = readHeader(request.headers ?? {}, 'origin');
    if (origin && isLocalhost(origin)) client.addHeader('Origin', origin);
    return client;
  }

  private async findUserId(email: string): Promise<string | undefined> {
    const { users } = await new Users(this.clients.createAdminClient()).list({
      queries: [Query.equal('email', [email])],
      total: false,
    });
    return users[0]?.$id;
  }

  /**
   * An ID for an address without an account, so that Appwrite checks the password,
   * applies its rate limit and answers as it would for a user. It is derived with
   * the API key, so nobody can create that user in advance.
   */
  private standInUserId(email: string): string {
    const digest = createHmac('sha256', this.clients.options.apiKey ?? '').update(email);
    return `r${digest.digest('hex').slice(0, 32)}`;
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
    await this.auth.forget(credentials);
    try {
      await new Account(this.clients.createSessionClient(previous)).deleteSession({
        sessionId: 'current',
      });
    } catch {
      // Already invalid.
    } finally {
      await this.auth.forget(credentials);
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
        'Cross-origin sign-in or account request was rejected. Add the origin to the "csrf.trustedOrigins" option if it is your own frontend.',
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

/**
 * Whether a guess at a recovery code counts. Not when Appwrite refuses the new
 * password, which it does before it looks at the code, or once the code is right.
 */
function isWrongCode(error: unknown): boolean {
  if (!isAppwriteException(error)) return false;
  // The stand-in for an unknown address counts like any wrong code.
  if (error.type === 'user_not_found') return true;
  return (
    isRejectedCredentials(error) &&
    error.type !== 'general_argument_invalid' &&
    !error.type.startsWith('user_password_')
  );
}

/** Appwrite's error for a wrong code. */
function wrongCode(): AppwriteException {
  return new AppwriteException('Invalid token passed in the request.', 401, 'user_invalid_token');
}

/**
 * Reads the named fields of a request body, whose TypeScript type nothing checks
 * while the app runs. The rest of the body goes no further.
 *
 * @throws BadRequestException unless each is a string that isn't blank
 */
function requireText<Field extends string>(
  body: object,
  fields: Field[],
  what: string,
): Record<Field, string> {
  const source = (body ?? {}) as Partial<Record<Field, unknown>>;
  const values = {} as Record<Field, string>;
  for (const field of fields) {
    const value = source[field];
    if (typeof value !== 'string' || !value.trim()) {
      const names = fields.join(', ').replace(/, ([^,]+)$/, ' and $1');
      throw new BadRequestException(`${what} needs ${names}.`);
    }
    values[field] = value;
  }
  return values;
}

function isLocalhost(origin: string): boolean {
  try {
    return new URL(origin).hostname === 'localhost';
  } catch {
    return false;
  }
}

function ipOf(request: RequestLike): string {
  return request.ip || 'unknown';
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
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
