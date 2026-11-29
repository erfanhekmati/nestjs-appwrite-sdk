import { type DynamicModule, Logger, Module, type Provider } from '@nestjs/common';
import { type Client, TablesDB } from 'node-appwrite';
import {
  type AppwriteServiceClass,
  DEFAULT_CONNECTION,
  getAppwriteClientToken,
  getAppwriteOptionsToken,
  getAppwriteServiceToken,
  getAppwriteTableToken,
} from './core/appwrite.constants.js';
import {
  type AppwriteConnectionOptions,
  type AppwriteModuleAsyncOptions,
  type AppwriteModuleOptions,
  type AppwriteOptionsFactory,
  type ResolvedAppwriteOptions,
  insecureTransportWarnings,
  resolveAppwriteOptions,
} from './core/appwrite.options.js';
import { createConnectionProviders } from './appwrite.providers.js';
import { TableRepository } from './tables/table-repository.js';

@Module({})
export class AppwriteModule {
  /**
   * Registers a global connection to one project. Options are validated
   * immediately, so misconfiguration fails at boot.
   */
  static forRoot(options: AppwriteModuleOptions & AppwriteConnectionOptions): DynamicModule {
    const { connection = DEFAULT_CONNECTION, ...moduleOptions } = options;
    const resolved = resolveAppwriteOptions(moduleOptions, connection);
    return AppwriteModule.createRoot(connection, [
      { provide: getAppwriteOptionsToken(connection), useValue: resolved },
    ]);
  }

  /** Like `forRoot()`, with options from `useFactory`, `useClass` or `useExisting`. */
  static forRootAsync(options: AppwriteModuleAsyncOptions): DynamicModule {
    const connection = options.connection ?? DEFAULT_CONNECTION;
    const optionsToken = getAppwriteOptionsToken(connection);
    const rawToken = `${optionsToken}:raw`;

    const providers: Provider[] = [...(options.extraProviders ?? [])];
    if (options.useFactory) {
      providers.push({
        provide: rawToken,
        useFactory: options.useFactory,
        inject: options.inject ?? [],
      });
    } else if (options.useClass) {
      providers.push(
        { provide: options.useClass, useClass: options.useClass },
        {
          provide: rawToken,
          useFactory: (factory: AppwriteOptionsFactory) => factory.createAppwriteOptions(),
          inject: [options.useClass],
        },
      );
    } else if (options.useExisting) {
      providers.push({
        provide: rawToken,
        useFactory: (factory: AppwriteOptionsFactory) => factory.createAppwriteOptions(),
        inject: [options.useExisting],
      });
    } else {
      throw new Error(
        `nestjs-appwrite-sdk (connection "${connection}"): forRootAsync() needs useFactory, useClass or useExisting.`,
      );
    }
    providers.push({
      provide: optionsToken,
      useFactory: (raw: AppwriteModuleOptions) => resolveAppwriteOptions(raw, connection),
      inject: [rawToken],
    });

    return AppwriteModule.createRoot(connection, providers, options.imports);
  }

  /**
   * Provides SDK services built on the connection's shared (API key) client.
   * Inject by class on the default connection, or with `@InjectAppwrite()`.
   *
   * The caller's class is constructed and keyed by name, so the CommonJS and
   * ESM builds of node-appwrite resolve to the same provider.
   */
  static forFeature(
    services: AppwriteServiceClass[],
    connection: string = DEFAULT_CONNECTION,
  ): DynamicModule {
    const providers: Provider[] = [];
    const exports: (string | Function)[] = [];
    const seen = new Set<string>();

    for (const service of services) {
      if (typeof service !== 'function' || !service.name) {
        throw new Error(
          'nestjs-appwrite-sdk: forFeature() takes Appwrite service classes, such as Users or TablesDB.',
        );
      }
      const token = getAppwriteServiceToken(service, connection);
      if (seen.has(token)) continue;
      seen.add(token);

      providers.push({
        provide: token,
        useFactory: (client: ConstructorParameters<typeof service>[0]) => new service(client),
        inject: [getAppwriteClientToken(connection)],
      });
      exports.push(token);

      if (connection === DEFAULT_CONNECTION) {
        providers.push({ provide: service, useExisting: token });
        exports.push(service);
      }
    }

    return { module: AppwriteModule, providers, exports };
  }

  /** Provides a `TableRepository` per table, on the shared client. Inject with `@InjectTable()`. */
  static forTables(
    tables: { databaseId: string; tableId: string }[],
    connection: string = DEFAULT_CONNECTION,
  ): DynamicModule {
    const providers: Provider[] = [];
    const exports: string[] = [];
    for (const { databaseId, tableId } of tables) {
      if (!databaseId || !tableId) {
        throw new Error(
          'nestjs-appwrite-sdk: forTables() needs a databaseId and a tableId for every table.',
        );
      }
      const token = getAppwriteTableToken(databaseId, tableId, connection);
      if (exports.includes(token)) continue;
      providers.push({
        provide: token,
        useFactory: (client: Client) =>
          new TableRepository(new TablesDB(client), databaseId, tableId),
        inject: [getAppwriteClientToken(connection)],
      });
      exports.push(token);
    }
    return { module: AppwriteModule, providers, exports };
  }

  private static createRoot(
    connection: string,
    optionsProviders: Provider[],
    imports: DynamicModule['imports'] = [],
  ): DynamicModule {
    const { providers, exports } = createConnectionProviders(connection);
    const optionsToken = getAppwriteOptionsToken(connection);
    const startupChecks: Provider = {
      provide: `${optionsToken}:startup-checks`,
      useFactory: (options: ResolvedAppwriteOptions) => {
        const logger = new Logger('AppwriteModule');
        for (const warning of insecureTransportWarnings(options)) {
          logger.warn(`Connection "${connection}": ${warning}`);
        }
        return true;
      },
      inject: [optionsToken],
    };
    return {
      module: AppwriteModule,
      global: true,
      imports,
      providers: [...optionsProviders, ...providers, startupChecks],
      exports,
    };
  }
}
