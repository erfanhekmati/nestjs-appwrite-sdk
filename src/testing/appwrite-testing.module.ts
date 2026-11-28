import { type DynamicModule, Module } from '@nestjs/common';
import { Client, type Models } from 'node-appwrite';
import { DEFAULT_CONNECTION, getAppwriteOptionsToken } from '../appwrite.constants.js';
import { type AppwriteModuleOptions, resolveAppwriteOptions } from '../appwrite.options.js';
import { createConnectionProviders } from '../appwrite.providers.js';
import {
  type AppwriteAuthContext,
  AppwriteAuthService,
  createAuthContext,
} from '../auth/appwrite-auth.service.js';
import { AppwriteClientFactory } from '../client/appwrite-client.factory.js';
import type { AppwriteCredentials } from '../client/request-credentials.js';
import { createMockMembership, createMockUser } from './mocks.js';

const OFFLINE_MESSAGE =
  'nestjs-appwrite-sdk/testing: network calls are disabled. Replace the service with ' +
  'overrideProvider(Users).useValue(...) or mock the method you call.';

/** A `Client` that never reaches the network: every request rejects. */
export class OfflineClient extends Client {
  override call(): Promise<never> {
    return Promise.reject(new Error(OFFLINE_MESSAGE));
  }

  override redirect(): Promise<never> {
    return Promise.reject(new Error(OFFLINE_MESSAGE));
  }
}

class OfflineClientFactory extends AppwriteClientFactory {
  protected override createBaseClient(): Client {
    return new OfflineClient();
  }
}

export interface AppwriteTestingModuleOptions {
  /** Connection to register. Defaults to the default connection. */
  connection?: string;
  /** Module options to use instead of the test defaults. */
  options?: Partial<AppwriteModuleOptions>;
  /**
   * Who the auth guard sees:
   * - a user (or partial user): every request is signed in as that user,
   * - `null`: every request is a guest,
   * - omitted: credentials are read from the request as usual, and any
   *   request that has some fails, since the client is offline.
   */
  user?: Partial<Models.User> | null;
  /** Team memberships of `user`. */
  memberships?: Partial<Models.Membership>[];
}

class StaticAuthService extends AppwriteAuthService {
  constructor(
    clients: AppwriteClientFactory,
    private readonly user: Models.User | null,
    private readonly memberships: Models.Membership[],
  ) {
    super(clients);
  }

  override async authenticate(): Promise<AppwriteAuthContext | null> {
    return this.user ? this.contextFor({ type: 'session', secret: 'test-session' }) : null;
  }

  override async verify(credentials: AppwriteCredentials): Promise<AppwriteAuthContext> {
    if (!this.user) return super.verify(credentials);
    return this.contextFor(credentials);
  }

  private contextFor(credentials: AppwriteCredentials): AppwriteAuthContext {
    const user = this.user as Models.User;
    return createAuthContext(
      user,
      this.clients.createClientForCredentials(credentials),
      credentials,
      async () => this.memberships,
    );
  }
}

/**
 * Stands in for `AppwriteModule.forRoot()` in tests: registers the same
 * providers with a client that never calls Appwrite.
 *
 * @example
 * const moduleRef = await Test.createTestingModule({
 *   imports: [AppwriteTestingModule.forRoot({ user: { labels: ['admin'] } }), ReportsModule],
 * })
 *   .overrideProvider(TablesDB)
 *   .useValue({ listRows: vi.fn().mockResolvedValue({ total: 0, rows: [] }) })
 *   .compile();
 */
@Module({})
export class AppwriteTestingModule {
  static forRoot(testing: AppwriteTestingModuleOptions = {}): DynamicModule {
    const connection = testing.connection ?? DEFAULT_CONNECTION;
    const resolved = resolveAppwriteOptions(
      {
        endpoint: 'http://appwrite.test/v1',
        projectId: 'test-project',
        apiKey: 'test-api-key',
        ...testing.options,
      },
      connection,
    );

    const hasStaticUser = testing.user !== undefined;
    const user = testing.user ? createMockUser(testing.user) : null;
    const memberships = (testing.memberships ?? []).map((m) =>
      createMockMembership({ userId: user?.$id, ...m }),
    );

    const { providers, exports } = createConnectionProviders(connection, {
      factoryClass: OfflineClientFactory,
      createAuthService: hasStaticUser
        ? (clients) => new StaticAuthService(clients, user, memberships)
        : undefined,
    });

    return {
      module: AppwriteTestingModule,
      global: true,
      providers: [
        { provide: getAppwriteOptionsToken(connection), useValue: resolved },
        ...providers,
      ],
      exports,
    };
  }
}
