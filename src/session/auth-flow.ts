import type { Models } from 'node-appwrite';
import type { RequestLike } from '../http/request-credentials.js';
import type {
  AppwriteSessionService,
  EmailConfirmation,
  OAuthStart,
  PasskeyFinish,
  PasskeyStart,
  PasswordReset,
  PasswordResetByCode,
  PasswordSignIn,
  RecoveryLink,
  SignUp,
  TokenSignIn,
  VerificationLink,
} from './appwrite-session.service.js';
import type { ResponseLike } from '../http/cookies.js';

export interface FlowOptions {
  /**
   * `false` neither sets nor clears the session cookie, and a sign-in returns the
   * full session, secret included: for clients that store the secret themselves.
   * Defaults to `true`.
   */
  cookie?: boolean;
}

/**
 * `AppwriteSessionService` bound to one request and its response. Get it with
 * `@AuthFlow()`.
 *
 * Methods that use cookies throw when there is no response to set them on. They
 * never fall back to returning the secret.
 */
export interface AppwriteAuthFlow {
  /** @see AppwriteSessionService.signInWithPassword */
  signInWithPassword(credentials: PasswordSignIn, options?: FlowOptions): Promise<Models.Session>;
  /** @see AppwriteSessionService.signInWithToken */
  signInWithToken(token: TokenSignIn, options?: FlowOptions): Promise<Models.Session>;
  /** @see AppwriteSessionService.signUp */
  signUp(account: SignUp, options?: FlowOptions): Promise<Models.Session>;
  /** @see AppwriteSessionService.signInAsGuest */
  signInAsGuest(options?: FlowOptions): Promise<Models.Session>;
  /** @see AppwriteSessionService.startPasskeySignIn */
  startPasskeySignIn(options?: FlowOptions): Promise<PasskeyStart>;
  /** @see AppwriteSessionService.completePasskeySignIn */
  completePasskeySignIn(finish: PasskeyFinish, options?: FlowOptions): Promise<Models.Session>;
  /** @see AppwriteSessionService.createOAuthUrl */
  createOAuthUrl(start: OAuthStart): Promise<string>;
  /** @see AppwriteSessionService.completeOAuth */
  completeOAuth(): Promise<Models.Session>;
  /** @see AppwriteSessionService.signOut */
  signOut(options?: FlowOptions): Promise<void>;
  /** @see AppwriteSessionService.sendEmailVerification */
  sendEmailVerification(link: VerificationLink): Promise<void>;
  /** @see AppwriteSessionService.completeEmailVerification */
  completeEmailVerification(confirmation: EmailConfirmation): Promise<void>;
  /** @see AppwriteSessionService.sendRecoveryLink */
  sendRecoveryLink(link: RecoveryLink): Promise<void>;
  /** @see AppwriteSessionService.completeRecovery */
  completeRecovery(reset: PasswordReset): Promise<void>;
  /** @see AppwriteSessionService.sendRecoveryCode */
  sendRecoveryCode(email: string): Promise<void>;
  /** @see AppwriteSessionService.completeRecoveryWithCode */
  completeRecoveryWithCode(reset: PasswordResetByCode): Promise<void>;
}

/**
 * What `@AuthFlow()` does, for code that has the request at hand, such as
 * middleware. Leave `response` out when there is none.
 */
export function bindAuthFlow(
  sessions: AppwriteSessionService,
  request: RequestLike,
  response?: ResponseLike | null,
): AppwriteAuthFlow {
  const cookiesOff = () => sessions.clients.options.sessionCookieName === false;

  const cookieResponse = (): ResponseLike => {
    if (!response) {
      throw new Error(
        'nestjs-appwrite-sdk: there is no response to set cookies on. In GraphQL, put it in the context, as in "context: ({ req, res }) => ({ req, res })". To sign in or out without cookies, pass { cookie: false }.',
      );
    }
    return response;
  };

  // Checked before Appwrite is called, so no session is created that can't be handed over.
  const sessionResponse = (): ResponseLike => {
    if (cookiesOff()) {
      throw new Error(
        'nestjs-appwrite-sdk: "sessionCookieName" is false, so there is no session cookie. Pass { cookie: false } to get the secret instead.',
      );
    }
    return cookieResponse();
  };

  // Only `false` itself opts out, as that returns the secret to the caller.
  const unlessOptedOut = (options: FlowOptions | undefined) =>
    options?.cookie === false ? undefined : sessionResponse();

  // `async`, so that a setup error rejects like any other failure.
  return {
    signInWithPassword: async (credentials, options) =>
      sessions.signInWithPassword(request, credentials, unlessOptedOut(options)),
    signInWithToken: async (token, options) =>
      sessions.signInWithToken(request, token, unlessOptedOut(options)),
    signUp: async (account, options) => sessions.signUp(request, account, unlessOptedOut(options)),
    signInAsGuest: async (options) => sessions.signInAsGuest(request, unlessOptedOut(options)),
    startPasskeySignIn: async (options) =>
      sessions.startPasskeySignIn(request, unlessOptedOut(options)),
    completePasskeySignIn: async (finish, options) =>
      sessions.completePasskeySignIn(request, finish, unlessOptedOut(options)),
    createOAuthUrl: async (start) => sessions.createOAuthUrl(cookieResponse(), start),
    completeOAuth: async () => sessions.completeOAuth(request, sessionResponse()),
    signOut: async (options) => {
      const withoutCookie = options?.cookie === false || cookiesOff();
      await sessions.signOut(request, withoutCookie ? undefined : cookieResponse());
    },
    sendEmailVerification: async (link) => sessions.sendEmailVerification(request, link),
    completeEmailVerification: async (confirmation) =>
      sessions.completeEmailVerification(request, confirmation),
    sendRecoveryLink: async (link) => sessions.sendRecoveryLink(request, link),
    completeRecovery: async (reset) => sessions.completeRecovery(request, reset),
    sendRecoveryCode: async (email) => sessions.sendRecoveryCode(request, email),
    completeRecoveryWithCode: async (reset) => sessions.completeRecoveryWithCode(request, reset),
  };
}
