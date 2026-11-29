import { type DynamicModule, Module } from '@nestjs/common';
import { Client, type Models } from 'node-appwrite';
import { DEFAULT_CONNECTION, getAppwriteOptionsToken } from '../core/appwrite.constants.js';
import { type AppwriteModuleOptions, resolveAppwriteOptions } from '../core/appwrite.options.js';
import { createConnectionProviders } from '../appwrite.providers.js';
import {
  type AppwriteAuthContext,
  AppwriteAuthService,
  createAuthContext,
} from '../auth/appwrite-auth.service.js';
import { AppwriteClientFactory } from '../client/appwrite-client.factory.js';
import type { AppwriteCredentials } from '../http/request-credentials.js';
import { createMockMembership, createMockSession, createMockUser } from './mocks.js';

const OFFLINE_MESSAGE =
  'nestjs-appwrite-sdk/testing: network calls are disabled. Replace the service with ' +
  'overrideProvider(Users).useValue(...) or mock the method you call.';

/** Rejects every request, so an un-mocked call fails loudly instead of hitting the network. */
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
  connection?: string;
  /** Overrides the test defaults. */
  options?: Partial<AppwriteModuleOptions>;
  /**
   * A user signs every request in; `null` makes every request a guest. Omitted,
   * credentials are read normally (and fail, as the client is offline).
   */
  user?: Partial<Models.User> | null;
  memberships?: Partial<Models.Membership>[];
  /** The user's current session, signed in just now unless overridden. Needs `user`. */
  session?: Partial<Models.Session>;
}

class StaticAuthService extends AppwriteAuthService {
  constructor(
    clients: AppwriteClientFactory,
    private readonly user: Models.User | null,
    private readonly memberships: Models.Membership[],
    private readonly session: Models.Session,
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
      async () => this.session,
    );
  }
}

/** Drop-in for `AppwriteModule.forRoot()` with the same providers and an offline client. */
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
    const session = createMockSession({
      $createdAt: new Date().toISOString(),
      userId: user?.$id,
      ...testing.session,
    });

    const { providers, exports } = createConnectionProviders(connection, {
      factoryClass: OfflineClientFactory,
      createAuthService: hasStaticUser
        ? (clients) => new StaticAuthService(clients, user, memberships, session)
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
