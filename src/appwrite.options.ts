import type {
  InjectionToken,
  ModuleMetadata,
  OptionalFactoryDependency,
  Provider,
  Type,
} from '@nestjs/common';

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
  /** Session cookie to read. Defaults to `a_session_<projectId>`. */
  sessionCookieName?: string;
  /**
   * Forward `request.ip` to Appwrite on per-request admin clients.
   *
   * Turn on only when the app's HTTP adapter is set up to trust its proxy
   * (for example Express `app.set('trust proxy', ...)`), because otherwise
   * callers can choose their own IP address. Defaults to `false`.
   */
  trustProxy?: boolean;
  auth?: AppwriteAuthOptions;
}

/** Options after validation, with defaults filled in. */
export interface ResolvedAppwriteOptions extends Omit<
  AppwriteModuleOptions,
  'sessionCookieName' | 'trustProxy' | 'auth'
> {
  sessionCookieName: string;
  trustProxy: boolean;
  auth: Required<AppwriteAuthOptions>;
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

  return {
    ...options,
    endpoint: endpoint.replace(/\/+$/, ''),
    projectId,
    sessionCookieName: options.sessionCookieName ?? `a_session_${projectId}`,
    trustProxy: options.trustProxy ?? false,
    auth: { cacheTtl, cacheMaxEntries },
  };
}
