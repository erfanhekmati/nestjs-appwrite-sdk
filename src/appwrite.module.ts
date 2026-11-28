import { type DynamicModule, Logger, Module, type Provider } from '@nestjs/common';
import {
  type AppwriteServiceClass,
  DEFAULT_CONNECTION,
  getAppwriteClientToken,
  getAppwriteOptionsToken,
  getAppwriteServiceToken,
  getAppwriteTableToken,
} from './appwrite.constants.js';
import { TableRepository } from './tables/table-repository.js';
import { TablesDB, type Client } from 'node-appwrite';
import {
  type AppwriteConnectionOptions,
  type AppwriteModuleAsyncOptions,
  type AppwriteModuleOptions,
  type AppwriteOptionsFactory,
  type ResolvedAppwriteOptions,
  insecureTransportWarnings,
  resolveAppwriteOptions,
} from './appwrite.options.js';
import { createConnectionProviders } from './appwrite.providers.js';

@Module({})
export class AppwriteModule {
  /**
   * Registers a connection to one Appwrite project. The module is global, so
   * call it once (per connection) in the root module.
   *
   * @example
   * AppwriteModule.forRoot({
   *   endpoint: 'https://fra.cloud.appwrite.io/v1',
   *   projectId: process.env.APPWRITE_PROJECT_ID!,
   *   apiKey: process.env.APPWRITE_API_KEY,
   * })
   */
  static forRoot(options: AppwriteModuleOptions & AppwriteConnectionOptions): DynamicModule {
    const { connection = DEFAULT_CONNECTION, ...moduleOptions } = options;
    const resolved = resolveAppwriteOptions(moduleOptions, connection);
    return AppwriteModule.createRoot(connection, [
      { provide: getAppwriteOptionsToken(connection), useValue: resolved },
    ]);
  }

  /**
   * Registers a connection whose options come from other providers, such as
   * `ConfigService`.
   *
   * @example
   * AppwriteModule.forRootAsync({
   *   imports: [ConfigModule],
   *   inject: [ConfigService],
   *   useFactory: (config: ConfigService) => ({
   *     endpoint: config.getOrThrow('APPWRITE_ENDPOINT'),
   *     projectId: config.getOrThrow('APPWRITE_PROJECT_ID'),
   *     apiKey: config.getOrThrow('APPWRITE_API_KEY'),
   *   }),
   * })
   */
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
   * Makes Appwrite SDK services injectable in a feature module. Pass the
   * classes imported from `node-appwrite`.
   *
   * On the default connection a service is injected by its class:
   * `constructor(private readonly users: Users) {}`.
   * On a named connection use `@InjectAppwrite(Users, 'name')`.
   *
   * Services use the connection's shared client, which carries the API key
   * when one is configured. To act as the signed-in user, create the service
   * from the request's client instead: `new TablesDB(auth.client)`.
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

  /**
   * Makes tables injectable as typed `TableRepository` instances, with the
   * connection's shared client (the API key):
   *
   * ```ts
   * imports: [AppwriteModule.forTables([{ databaseId: 'main', tableId: 'notes' }])]
   * constructor(@InjectTable('main', 'notes') private readonly notes: TableRepository<Note>) {}
   * ```
   */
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
