import type { Provider } from '@nestjs/common';
import type { Client } from 'node-appwrite';
import {
  DEFAULT_CONNECTION,
  getAppwriteAuthServiceToken,
  getAppwriteClientFactoryToken,
  getAppwriteClientToken,
  getAppwriteOptionsToken,
} from './appwrite.constants.js';
import type { ResolvedAppwriteOptions } from './appwrite.options.js';
import { AppwriteAuthService } from './auth/appwrite-auth.service.js';
import { AppwriteClientFactory } from './client/appwrite-client.factory.js';

type FactoryClass = new (
  options: ResolvedAppwriteOptions,
  connection: string,
) => AppwriteClientFactory;
type AuthServiceFactory = (clients: AppwriteClientFactory) => AppwriteAuthService;

export interface ConnectionProviderOverrides {
  factoryClass?: FactoryClass;
  createAuthService?: AuthServiceFactory;
}

/**
 * Providers every connection has, given a provider for its resolved options.
 * Shared by `AppwriteModule` and `AppwriteTestingModule`.
 */
export function createConnectionProviders(
  connection: string,
  overrides: ConnectionProviderOverrides = {},
): { providers: Provider[]; exports: (string | Function)[] } {
  const FactoryClass = overrides.factoryClass ?? AppwriteClientFactory;
  const createAuthService =
    overrides.createAuthService ?? ((clients) => new AppwriteAuthService(clients));

  const optionsToken = getAppwriteOptionsToken(connection);
  const factoryToken = getAppwriteClientFactoryToken(connection);
  const clientToken = getAppwriteClientToken(connection);
  const authToken = getAppwriteAuthServiceToken(connection);

  const providers: Provider[] = [
    {
      provide: factoryToken,
      useFactory: (options: ResolvedAppwriteOptions) => new FactoryClass(options, connection),
      inject: [optionsToken],
    },
    {
      provide: clientToken,
      useFactory: (clients: AppwriteClientFactory): Client =>
        clients.options.apiKey ? clients.createAdminClient() : clients.createClient(),
      inject: [factoryToken],
    },
    {
      provide: authToken,
      useFactory: createAuthService,
      inject: [factoryToken],
    },
  ];
  const exports: (string | Function)[] = [optionsToken, factoryToken, clientToken, authToken];

  if (connection === DEFAULT_CONNECTION) {
    providers.push(
      { provide: AppwriteClientFactory, useExisting: factoryToken },
      { provide: AppwriteAuthService, useExisting: authToken },
    );
    exports.push(AppwriteClientFactory, AppwriteAuthService);
  }

  return { providers, exports };
}
