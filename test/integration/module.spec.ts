/** forRootAsync, locale, selfSigned and the injection decorators. */
import { Injectable, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  AppwriteAuthService,
  AppwriteClientFactory,
  AppwriteModule,
  type AppwriteModuleOptions,
  type AppwriteOptionsFactory,
  AppwriteSessionService,
  InjectAppwriteAuth,
  InjectAppwriteClient,
  InjectAppwriteClientFactory,
  InjectAppwriteOptions,
  InjectAppwriteSessions,
  type ResolvedAppwriteOptions,
} from '../../src/index.js';
import { Account, type Client, Locale, Users } from 'node-appwrite';
import { inspect } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { createUser, deleteCreatedUsers, env, options } from './support/app.js';

afterAll(deleteCreatedUsers);

const start = async (imports: any[], providers: any[] = []) => {
  const moduleRef = await Test.createTestingModule({ imports, providers }).compile();
  await moduleRef.init();
  return moduleRef;
};

@Injectable()
class Config {
  readonly values = options();
}

@Module({ providers: [Config], exports: [Config] })
class ConfigModule {}

@Injectable()
class OptionsFactory implements AppwriteOptionsFactory {
  createAppwriteOptions(): AppwriteModuleOptions {
    return options();
  }
}

@Module({ providers: [OptionsFactory], exports: [OptionsFactory] })
class FactoryModule {}

describe('forRootAsync', () => {
  const works = async (module: any) => {
    const app = await start([module, AppwriteModule.forFeature([Users])]);
    await expect(app.get(Users, { strict: false }).list()).resolves.toBeDefined();
    await app.close();
  };

  it('useFactory with inject and imports', async () => {
    await works(
      AppwriteModule.forRootAsync({
        imports: [ConfigModule],
        inject: [Config],
        useFactory: async (config: Config) => config.values,
      }),
    );
  });

  it('useClass', async () => {
    await works(AppwriteModule.forRootAsync({ useClass: OptionsFactory }));
  });

  it('useExisting', async () => {
    await works(
      AppwriteModule.forRootAsync({ imports: [FactoryModule], useExisting: OptionsFactory }),
    );
  });

  it('extraProviders', async () => {
    await works(
      AppwriteModule.forRootAsync({
        extraProviders: [{ provide: 'PROJECT', useValue: env.projectId }],
        inject: ['PROJECT'],
        useFactory: (projectId: string) => options({ projectId }),
      }),
    );
  });
});

describe('connection options', () => {
  it('locale changes what Appwrite sends back', async () => {
    const names = async (locale?: string) => {
      const app = await start([
        AppwriteModule.forRoot(options({ locale })),
        AppwriteModule.forFeature([Locale]),
      ]);
      const { countries } = await app.get(Locale, { strict: false }).listCountries();
      await app.close();
      return countries.map((country) => country.name);
    };
    expect(await names()).toContain('Germany');
    expect(await names('de')).toContain('Deutschland');
  });

  // A local install answers https with a self-signed certificate. Other servers are skipped.
  const { hostname } = new URL(env.endpoint);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(hostname);

  it.skipIf(!local)(
    'selfSigned accepts a self-signed certificate, refused without it',
    async () => {
      const ping = async (selfSigned: boolean) => {
        const app = await start([
          AppwriteModule.forRoot(options({ endpoint: `https://${hostname}/v1`, selfSigned })),
        ]);
        try {
          return await app.get(AppwriteClientFactory).createClient().ping();
        } finally {
          await app.close();
        }
      };
      await expect(ping(false)).rejects.toBeDefined();
      await expect(ping(true)).resolves.toBeDefined();
    },
  );

  it('logging the options hides the key', async () => {
    @Injectable()
    class Reader {
      constructor(@InjectAppwriteOptions() readonly options: ResolvedAppwriteOptions) {}
    }
    const app = await start([AppwriteModule.forRoot(options())], [Reader]);
    const resolved = app.get(Reader).options;
    // Compared as booleans, so that a failure doesn't print the key.
    const logged = `${JSON.stringify(resolved)} ${inspect(resolved, { depth: 5 })}`;
    expect(logged.includes(env.apiKey), 'the key was logged').toBe(false);
    expect(resolved.apiKey === env.apiKey, 'the key cannot be read').toBe(true);
    await app.close();
  });
});

describe('injection decorators', () => {
  @Injectable()
  class Everything {
    constructor(
      @InjectAppwriteClient() readonly client: Client,
      @InjectAppwriteClientFactory() readonly factory: AppwriteClientFactory,
      @InjectAppwriteAuth() readonly auth: AppwriteAuthService,
      @InjectAppwriteSessions() readonly sessions: AppwriteSessionService,
      @InjectAppwriteOptions() readonly options: ResolvedAppwriteOptions,
    ) {}
  }

  @Injectable()
  class Named {
    constructor(
      @InjectAppwriteClient('other') readonly client: Client,
      @InjectAppwriteClientFactory('other') readonly factory: AppwriteClientFactory,
      @InjectAppwriteAuth('other') readonly auth: AppwriteAuthService,
      @InjectAppwriteSessions('other') readonly sessions: AppwriteSessionService,
      @InjectAppwriteOptions('other') readonly options: ResolvedAppwriteOptions,
    ) {}
  }

  const exercise = async (injected: Everything | Named) => {
    await expect(new Users(injected.client).list()).resolves.toBeDefined();
    await expect(new Users(injected.factory.createAdminClient()).list()).resolves.toBeDefined();
    const person = await createUser();
    const session = await injected.sessions.signInWithPassword({ headers: {} }, person);
    const context = await injected.auth.verify({ type: 'session', secret: session.secret });
    expect(context.user.$id).toBe(person.id);
    await expect(new Account(context.client).get()).resolves.toMatchObject({ $id: person.id });
    expect(injected.options.projectId).toBe(env.projectId);
  };

  it('on the default connection', async () => {
    const app = await start([AppwriteModule.forRoot(options())], [Everything]);
    await exercise(app.get(Everything));
    await app.close();
  });

  it('on a named connection set up with forRootAsync', async () => {
    const app = await start(
      [AppwriteModule.forRootAsync({ connection: 'other', useFactory: () => options() })],
      [Named],
    );
    await exercise(app.get(Named));
    expect(app.get(Named).factory.connection).toBe('other');
    await app.close();
  });
});
