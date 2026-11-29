import { Injectable, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { type Client, TablesDB, Users } from 'node-appwrite';
import { describe, expect, it } from 'vitest';
import {
  AppwriteAuthService,
  AppwriteClientFactory,
  AppwriteModule,
  type AppwriteModuleOptions,
  type AppwriteOptionsFactory,
  InjectAppwrite,
  InjectAppwriteClient,
  InjectAppwriteClientFactory,
  getAppwriteServiceToken,
} from '../../src/index.js';

const options: AppwriteModuleOptions = {
  endpoint: 'https://fra.cloud.appwrite.io/v1',
  projectId: 'p1',
  apiKey: 'k1',
};

@Injectable()
class UsesDefault {
  constructor(
    readonly users: Users,
    readonly tables: TablesDB,
    readonly clients: AppwriteClientFactory,
    readonly auth: AppwriteAuthService,
  ) {}
}

@Module({ imports: [AppwriteModule.forFeature([Users, TablesDB])], providers: [UsesDefault] })
class DefaultFeature {}

@Injectable()
class UsesNamed {
  constructor(
    @InjectAppwrite(Users, 'analytics') readonly users: Users,
    @InjectAppwriteClient('analytics') readonly client: Client,
    @InjectAppwriteClientFactory('analytics') readonly clients: AppwriteClientFactory,
  ) {}
}

@Module({ imports: [AppwriteModule.forFeature([Users], 'analytics')], providers: [UsesNamed] })
class NamedFeature {}

describe('AppwriteModule', () => {
  it('forRoot + forFeature injects SDK services by class on the default connection', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppwriteModule.forRoot(options), DefaultFeature],
    }).compile();

    const consumer = moduleRef.get(UsesDefault);
    expect(consumer.users).toBeInstanceOf(Users);
    expect(consumer.tables).toBeInstanceOf(TablesDB);
    expect(consumer.users.client.config.key).toBe('k1');
    expect(consumer.users.client).toBe(consumer.tables.client);
    expect(consumer.clients.options.projectId).toBe('p1');
    expect(consumer.auth).toBeInstanceOf(AppwriteAuthService);
  });

  it('supports named connections next to the default one', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        AppwriteModule.forRoot(options),
        AppwriteModule.forRoot({
          ...options,
          projectId: 'p2',
          apiKey: 'k2',
          connection: 'analytics',
        }),
        DefaultFeature,
        NamedFeature,
      ],
    }).compile();

    const named = moduleRef.get(UsesNamed);
    expect(named.users.client.config.project).toBe('p2');
    expect(named.client.config.key).toBe('k2');
    expect(named.clients.connection).toBe('analytics');
    expect(moduleRef.get(UsesDefault).users.client.config.project).toBe('p1');
  });

  it('forRootAsync with useFactory and inject', async () => {
    const CONFIG = 'CONFIG';
    @Module({ providers: [{ provide: CONFIG, useValue: options }], exports: [CONFIG] })
    class ConfigModule {}

    const moduleRef = await Test.createTestingModule({
      imports: [
        AppwriteModule.forRootAsync({
          imports: [ConfigModule],
          inject: [CONFIG],
          useFactory: async (config: AppwriteModuleOptions) => ({ ...config, locale: 'de' }),
        }),
        DefaultFeature,
      ],
    }).compile();

    expect(moduleRef.get(UsesDefault).users.client.config.locale).toBe('de');
  });

  it('forRootAsync with useClass', async () => {
    @Injectable()
    class AppwriteConfig implements AppwriteOptionsFactory {
      createAppwriteOptions() {
        return { ...options, projectId: 'from-class' };
      }
    }

    const moduleRef = await Test.createTestingModule({
      imports: [AppwriteModule.forRootAsync({ useClass: AppwriteConfig }), DefaultFeature],
    }).compile();

    expect(moduleRef.get(UsesDefault).users.client.config.project).toBe('from-class');
  });

  it('fails at startup when async options are invalid', async () => {
    await expect(
      Test.createTestingModule({
        imports: [
          AppwriteModule.forRootAsync({ useFactory: () => ({ ...options, endpoint: 'nope' }) }),
        ],
      }).compile(),
    ).rejects.toThrow(/endpoint/);
  });

  it('fails immediately when sync options are invalid', () => {
    expect(() => AppwriteModule.forRoot({ ...options, projectId: '' })).toThrow(/projectId/);
  });

  it('requires a factory for forRootAsync', () => {
    expect(() => AppwriteModule.forRootAsync({})).toThrow(/useFactory, useClass or useExisting/);
  });

  it('constructs the class it was given, whichever copy of node-appwrite it came from', async () => {
    // Stand-in for the same class loaded from the other build (CommonJS vs ESM).
    class OtherUsers {
      constructor(readonly client: Client) {}
    }
    Object.defineProperty(OtherUsers, 'name', { value: 'Users' });

    const moduleRef = await Test.createTestingModule({
      imports: [AppwriteModule.forRoot(options), AppwriteModule.forFeature([OtherUsers])],
    }).compile();

    const instance = moduleRef.get(OtherUsers, { strict: false });
    expect(instance).toBeInstanceOf(OtherUsers);
    expect(getAppwriteServiceToken(OtherUsers)).toBe(getAppwriteServiceToken(Users));
  });

  it('uses a keyless shared client when no API key is configured', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppwriteModule.forRoot({ ...options, apiKey: undefined }), DefaultFeature],
    }).compile();
    expect(moduleRef.get(UsesDefault).users.client.config.key).toBe('');
  });
});
