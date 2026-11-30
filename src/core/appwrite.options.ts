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
} from '../client/resilience.js';
import {
  type AccountLimitOptions,
  type ResolvedAccountLimit,
  resolveAccountLimit,
} from '../session/rate-limit/account-limiter.js';
import {
  type ResolvedSignInLimit,
  type SignInLimitOptions,
  resolveSignInLimit,
} from '../session/rate-limit/attempt-limiter.js';
import type { LimitStoreFailure } from '../session/rate-limit/limit-counts.js';
import type { LimitStore } from '../session/rate-limit/limit-store.js';
import {
  type AppwriteCookieOptions,
  type ResolvedCookieOptions,
  isValidCookieName,
  resolveCookieOptions,
} from '../http/cookies.js';

export interface AppwriteAuthOptions {
  /**
   * Milliseconds a verified session or JWT is trusted before Appwrite is asked
   * again. Revoked sessions and blocked users keep access for up to this long.
   * Defaults to 0 (verify every request).
   */
  cacheTtl?: number;
  /** Defaults to 1000. */
  cacheMaxEntries?: number;
}

export interface AppwriteModuleOptions {
  /** Including `/v1`, e.g. `https://fra.cloud.appwrite.io/v1`. */
  endpoint: string;
  projectId: string;
  /** Required for the admin client, `forFeature()` services, sign-in and JWTs. */
  apiKey?: string;
  /** Accept a self-signed TLS certificate. Self-hosted development only. */
  selfSigned?: boolean;
  locale?: string;
  /**
   * Defaults to `a_session_<projectId>`. `false` disables cookie sessions
   * entirely, for APIs that only take credentials in headers.
   */
  sessionCookieName?: string | false;
  cookie?: AppwriteCookieOptions;
  /**
   * Failed sign-ins allowed per IP and account, and wrong password reset codes,
   * counted apart. Appwrite does not rate-limit password sign-ins made with an API
   * key, so server-side sign-in has to. Defaults to 10 per 15 minutes.
   */
  signInLimit?: SignInLimitOptions | false;
  /**
   * Messages and sign-ups allowed to callers who haven't signed in, every attempt
   * counted. Defaults to 5 messages per recipient and 20 sign-ups per IP address
   * per hour.
   */
  accountLimit?: AccountLimitOptions | false;
  /**
   * Where the counts of both limits are kept, such as a `RedisLimitStore` shared by
   * every instance. Defaults to the memory of this process.
   */
  limitStore?: LimitStore;
  /**
   * What happens to limited calls while `limitStore` fails: `refuse` answers `503`,
   * `memory` counts in each process. Defaults to `refuse`.
   */
  limitStoreFailure?: LimitStoreFailure;
  /**
   * Forward `request.ip` on admin clients. Enable only when the HTTP adapter
   * trusts its proxy; otherwise clients choose their own IP. Defaults to `false`.
   * Self-hosted Appwrite 2.7.4 ignores the forwarded address.
   */
  trustProxy?: boolean;
  auth?: AppwriteAuthOptions;
  /**
   * Rejects cross-origin POST/PUT/PATCH/DELETE requests authenticated by the
   * session cookie. Header credentials are unaffected. On by default.
   */
  csrf?: AppwriteCsrfOptions | false;
  /**
   * Webhooks received by this app, keyed by the name used in `@AppwriteWebhook()`.
   * `url` must match the one configured in Appwrite exactly: it is signed.
   * Pass several keys during rotation.
   */
  webhooks?: Record<string, { url: string; signatureKey: string | string[] }>;
  /** Retries idempotent reads on 429, 5xx and network errors. Off by default. */
  retry?: AppwriteRetryOptions | boolean;
  /** Wraps every Appwrite call, for tracing and metrics. */
  instrument?: AppwriteInstrumentation;
}

export interface AppwriteCsrfOptions {
  /** Origins allowed to send the session cookie cross-origin, e.g. your own frontend. */
  trustedOrigins?: string[];
}

/** Validated options with defaults applied. */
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
  | 'accountLimit'
  | 'limitStoreFailure'
> {
  limitStoreFailure: LimitStoreFailure;
  signInLimit: ResolvedSignInLimit;
  accountLimit: ResolvedAccountLimit;
  webhooks: Record<string, { url: string; signatureKeys: string[] }>;
  retry: ResolvedRetryOptions;
  sessionCookieName: string | false;
  cookie: ResolvedCookieOptions;
  trustProxy: boolean;
  auth: Required<AppwriteAuthOptions>;
  csrf: { enabled: boolean; trustedOrigins: ReadonlySet<string> };
}

export interface AppwriteConnectionOptions {
  /** Omit for the default connection. */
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
      // Fall through to the error below.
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
      // Fall through to the error below.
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

  const { limitStore, limitStoreFailure = 'refuse' } = options;
  if (
    limitStore !== undefined &&
    !(['count', 'takeBack', 'reset'] as const).every(
      (method) => typeof limitStore?.[method] === 'function',
    )
  ) {
    throw new Error(`${where}: "limitStore" must have count(), takeBack() and reset().`);
  }
  if (limitStoreFailure !== 'refuse' && limitStoreFailure !== 'memory') {
    throw new Error(`${where}: "limitStoreFailure" must be "refuse" or "memory".`);
  }

  return hideSecrets({
    ...options,
    limitStoreFailure,
    webhooks,
    retry: resolveRetryOptions(options.retry, where),
    signInLimit: resolveSignInLimit(options.signInLimit, where),
    accountLimit: resolveAccountLimit(options.accountLimit, where),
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
 * Redacts the API key, webhook keys and limit store from `util.inspect()` and `JSON.stringify()`
 * so logging the options can't leak them. Property access is unaffected.
 */
function hideSecrets(options: ResolvedAppwriteOptions): ResolvedAppwriteOptions {
  const redacted = () => ({
    ...options,
    ...(options.apiKey ? { apiKey: '[hidden]' } : {}),
    // It holds a client, with a password of its own.
    ...(options.limitStore ? { limitStore: '[hidden]' } : {}),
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
  // Single-label hosts (`appwrite`) are Docker/Kubernetes service names.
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

/** Startup warnings for settings that weaken transport security. */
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
