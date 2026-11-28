import type {
  InjectionToken,
  ModuleMetadata,
  OptionalFactoryDependency,
  Provider,
  Type,
} from '@nestjs/common';
import {
  type AppwriteInstrumentation,
  type AppwriteRetryOptions,
  type ResolvedRetryOptions,
  resolveRetryOptions,
} from './client/resilience.js';
import {
  type ResolvedSignInLimit,
  type SignInLimitOptions,
  resolveSignInLimit,
} from './session/attempt-limiter.js';
import {
  type AppwriteCookieOptions,
  type ResolvedCookieOptions,
  isValidCookieName,
  resolveCookieOptions,
} from './session/cookies.js';

export interface AppwriteAuthOptions {
  /**
   * How long, in milliseconds, a verified session or JWT is trusted before
   * Appwrite is asked again. `0` (the default) checks every request.
   *
   * A cached user stays signed in for up to this long after their session is
   * deleted or they are blocked, so keep it short.
   */
  cacheTtl?: number;
  /** Most entries the user cache holds. Defaults to 1000. */
  cacheMaxEntries?: number;
}

export interface AppwriteModuleOptions {
  /** API endpoint, for example `https://fra.cloud.appwrite.io/v1`. */
  endpoint: string;
  /** Project ID. */
  projectId: string;
  /**
   * Server API key. Required for the admin client and for every service that
   * acts with the project's own rights (Users, TablesDB with bulk writes, and so on).
   * Keep it in the environment, never in code.
   */
  apiKey?: string;
  /** Accept a self-signed TLS certificate (self-hosted development only). */
  selfSigned?: boolean;
  /** Locale sent with every request, for example `en-US`. */
  locale?: string;
  /**
   * Session cookie to read. Defaults to `a_session_<projectId>`.
   * Pass `false` when the app never authenticates with cookies, so a
   * browser's cookie can never sign a request in.
   */
  sessionCookieName?: string | false;
  /** How `AppwriteSessionService` sets cookies. */
  cookie?: AppwriteCookieOptions;
  /**
   * Limits failed sign-ins through `AppwriteSessionService`, per IP address
   * and account (Appwrite does not rate-limit requests made with an API key).
   * Defaults to 10 failures per 15 minutes. `false` turns it off.
   */
  signInLimit?: SignInLimitOptions | false;
  /**
   * Forward `request.ip` to Appwrite on per-request admin clients.
   *
   * Turn on only when the app's HTTP adapter is set up to trust its proxy
   * (for example Express `app.set('trust proxy', ...)`), because otherwise
   * callers can choose their own IP address. Defaults to `false`.
   */
  trustProxy?: boolean;
  auth?: AppwriteAuthOptions;
  /**
   * Cross-site request forgery protection for cookie sessions, on by default.
   *
   * A POST, PUT, PATCH or DELETE that is authenticated by the session cookie
   * and comes from another origin is rejected with `403`. Sessions and JWTs
   * sent in headers are not affected, since a browser never adds those on
   * its own. Pass `false` to turn the check off.
   */
  csrf?: AppwriteCsrfOptions | false;
  /**
   * Webhooks this app receives, by name, for `@AppwriteWebhook(name)`.
   * `url` must be exactly the URL configured in Appwrite, since it is part of
   * the signature. Give several keys while rotating one.
   */
  webhooks?: Record<string, { url: string; signatureKey: string | string[] }>;
  /**
   * Retry reads (GET) that fail with 429, 5xx or a network error, with
   * exponential backoff. Writes are never retried. Off by default; `true`
   * uses 2 retries.
   */
  retry?: AppwriteRetryOptions | boolean;
  /** Wraps every call to Appwrite, for tracing and metrics. */
  instrument?: AppwriteInstrumentation;
}

export interface AppwriteCsrfOptions {
  /**
   * Origins allowed to send the session cookie with state-changing requests,
   * such as `https://app.example.com` for a frontend on another origin.
   */
  trustedOrigins?: string[];
}

/** Options after validation, with defaults filled in. */
export interface ResolvedAppwriteOptions extends Omit<
  AppwriteModuleOptions,
  | 'sessionCookieName'
  | 'trustProxy'
  | 'auth'
  | 'csrf'
  | 'cookie'
  | 'webhooks'
  | 'retry'
  | 'signInLimit'
> {
  signInLimit: ResolvedSignInLimit;
  webhooks: Record<string, { url: string; signatureKeys: string[] }>;
  retry: ResolvedRetryOptions;
  sessionCookieName: string | false;
  cookie: ResolvedCookieOptions;
  trustProxy: boolean;
  auth: Required<AppwriteAuthOptions>;
  csrf: { enabled: boolean; trustedOrigins: ReadonlySet<string> };
}

export interface AppwriteConnectionOptions {
  /** Name of this connection. Omit it for the default connection. */
  connection?: string;
}

export interface AppwriteOptionsFactory {
  createAppwriteOptions(): AppwriteModuleOptions | Promise<AppwriteModuleOptions>;
}

export interface AppwriteModuleAsyncOptions
  extends AppwriteConnectionOptions, Pick<ModuleMetadata, 'imports'> {
  useFactory?: (...args: any[]) => AppwriteModuleOptions | Promise<AppwriteModuleOptions>;
  inject?: (InjectionToken | OptionalFactoryDependency)[];
  useClass?: Type<AppwriteOptionsFactory>;
  useExisting?: InjectionToken<AppwriteOptionsFactory>;
  extraProviders?: Provider[];
}

export function resolveAppwriteOptions(
  options: AppwriteModuleOptions,
  connection: string,
): ResolvedAppwriteOptions {
  const where = `nestjs-appwrite-sdk (connection "${connection}")`;
  if (!options || typeof options !== 'object') {
    throw new Error(`${where}: options are missing.`);
  }

  const endpoint = typeof options.endpoint === 'string' ? options.endpoint.trim() : '';
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(
      `${where}: "endpoint" must be a full URL such as https://fra.cloud.appwrite.io/v1.`,
    );
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`${where}: "endpoint" must use http or https.`);
  }

  const projectId = typeof options.projectId === 'string' ? options.projectId.trim() : '';
  if (!projectId) {
    throw new Error(`${where}: "projectId" is required.`);
  }

  if (
    options.apiKey !== undefined &&
    (typeof options.apiKey !== 'string' || !options.apiKey.trim())
  ) {
    throw new Error(`${where}: "apiKey" must be a non-empty string when set.`);
  }

  const cacheTtl = options.auth?.cacheTtl ?? 0;
  const cacheMaxEntries = options.auth?.cacheMaxEntries ?? 1000;
  if (!Number.isFinite(cacheTtl) || cacheTtl < 0) {
    throw new Error(`${where}: "auth.cacheTtl" must be 0 or more milliseconds.`);
  }
  if (!Number.isInteger(cacheMaxEntries) || cacheMaxEntries < 1) {
    throw new Error(`${where}: "auth.cacheMaxEntries" must be a positive integer.`);
  }

  const sessionCookieName = options.sessionCookieName ?? `a_session_${projectId}`;
  if (
    sessionCookieName !== false &&
    (typeof sessionCookieName !== 'string' || !isValidCookieName(sessionCookieName))
  ) {
    throw new Error(`${where}: "sessionCookieName" must be a valid cookie name or false.`);
  }
  const cookie = resolveCookieOptions(options.cookie, where);

  const csrf = options.csrf ?? {};
  const trustedOrigins = new Set<string>();
  for (const value of (csrf && csrf.trustedOrigins) || []) {
    let origin: string | undefined;
    try {
      origin = new URL(value).origin;
    } catch {
      // Reported below.
    }
    if (!origin || origin === 'null') {
      throw new Error(
        `${where}: "csrf.trustedOrigins" takes origins such as https://app.example.com, not "${value}".`,
      );
    }
    trustedOrigins.add(origin);
  }

  const webhooks: ResolvedAppwriteOptions['webhooks'] = {};
  for (const [name, webhook] of Object.entries(options.webhooks ?? {})) {
    let webhookUrl: URL | undefined;
    try {
      webhookUrl = new URL(webhook?.url);
    } catch {
      // Reported below.
    }
    if (!webhookUrl || (webhookUrl.protocol !== 'https:' && webhookUrl.protocol !== 'http:')) {
      throw new Error(
        `${where}: "webhooks.${name}.url" must be the full URL configured in Appwrite.`,
      );
    }
    const keys = [webhook.signatureKey].flat();
    if (!keys.length || keys.some((key) => typeof key !== 'string' || key.length < 8)) {
      throw new Error(
        `${where}: "webhooks.${name}.signatureKey" must be the webhook's key (8 or more characters).`,
      );
    }
    webhooks[name] = { url: webhook.url, signatureKeys: keys };
  }

  if (options.instrument !== undefined && typeof options.instrument !== 'function') {
    throw new Error(`${where}: "instrument" must be a function.`);
  }

  return hideSecrets({
    ...options,
    webhooks,
    retry: resolveRetryOptions(options.retry, where),
    signInLimit: resolveSignInLimit(options.signInLimit, where),
    endpoint: endpoint.replace(/\/+$/, ''),
    projectId,
    sessionCookieName,
    cookie,
    trustProxy: options.trustProxy ?? false,
    auth: { cacheTtl, cacheMaxEntries },
    csrf: { enabled: csrf !== false, trustedOrigins },
  });
}

/**
 * Keeps the API key and webhook keys out of `console.log()`, `util.inspect()`
 * and `JSON.stringify()` of the options, which are easy to log by accident.
 * The values themselves stay readable.
 */
function hideSecrets(options: ResolvedAppwriteOptions): ResolvedAppwriteOptions {
  const redacted = () => ({
    ...options,
    ...(options.apiKey ? { apiKey: '[hidden]' } : {}),
    webhooks: Object.fromEntries(
      Object.entries(options.webhooks).map(([name, webhook]) => [
        name,
        { url: webhook.url, signatureKeys: webhook.signatureKeys.map(() => '[hidden]') },
      ]),
    ),
  });
  Object.defineProperties(options, {
    toJSON: { value: redacted, enumerable: false },
    [Symbol.for('nodejs.util.inspect.custom')]: { value: redacted, enumerable: false },
  });
  return options;
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1') return true;
  // Single-label names such as `appwrite` are container or service names on a private network.
  if (!host.includes('.') && !host.includes(':')) return true;
  if (/\.(local|internal|lan|home\.arpa)$/.test(host)) return true;
  const ipv4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  return /^f[cd][0-9a-f]{2}:/.test(host);
}

/**
 * Settings that weaken the connection to Appwrite, worded for a startup
 * warning. Empty when there are none.
 */
export function insecureTransportWarnings(
  options: ResolvedAppwriteOptions,
  env: string | undefined = process.env.NODE_ENV,
): string[] {
  const warnings: string[] = [];
  const url = new URL(options.endpoint);
  if (url.protocol === 'http:' && !isPrivateHost(url.hostname)) {
    warnings.push(
      `"endpoint" uses plain http on a public host (${url.host}), so ${
        options.apiKey ? 'the API key and ' : ''
      }user sessions travel unencrypted. Use https.`,
    );
  }
  if (options.selfSigned && env === 'production') {
    warnings.push(
      '"selfSigned" is on in production, so the TLS certificate of Appwrite is not checked.',
    );
  }
  return warnings;
}
