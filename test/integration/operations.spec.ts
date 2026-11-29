/** The exception filter, health check, retries, tracing and named connections. */
import { Controller, Get, Injectable, Module } from '@nestjs/common';
import { HealthCheck, HealthCheckService } from '@nestjs/terminus';
import { ID, Project, ProjectKeyScopes, Teams, Users } from 'node-appwrite';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { AppwriteHealthIndicator, AppwriteHealthModule } from '../../src/health/index.js';
import {
  AppwriteClientFactory,
  AppwriteModule,
  InjectAppwrite,
  Public,
  isRetryableError,
} from '../../src/index.js';
import { adminClient, bootApp, deleteCreatedUsers, options } from './support/app.js';

afterAll(deleteCreatedUsers);

describe('exception filter', () => {
  @Controller('errors')
  class ErrorsController {
    constructor(
      private readonly users: Users,
      private readonly teams: Teams,
    ) {}

    @Public()
    @Get('missing')
    missing() {
      return this.users.get({ userId: 'nobody-here' });
    }

    @Public()
    @Get('scope')
    scope() {
      return this.teams.list();
    }
  }

  @Module({
    imports: [AppwriteModule.forFeature([Users, Teams])],
    controllers: [ErrorsController],
  })
  class ErrorsModule {}

  it('passes a 4xx through with its type', async () => {
    const app = await bootApp({ imports: [ErrorsModule] });
    const res = await request(app.getHttpServer()).get('/errors/missing').expect(404);
    expect(res.body.appwriteType).toBe('user_not_found');
    await app.close();
  });

  it('hides a missing key scope behind 502', async () => {
    const { secret } = await new Project(adminClient()).createEphemeralKey({
      scopes: [ProjectKeyScopes.UsersRead],
      duration: 300,
    });
    const app = await bootApp({ imports: [ErrorsModule], module: { apiKey: secret } });
    const res = await request(app.getHttpServer()).get('/errors/scope');
    expect(res.status, JSON.stringify(res.body)).toBe(502);
    expect(JSON.stringify(res.body)).not.toMatch(/scope|role/i);
    await app.close();
  });

  it('answers 502 for an unknown project', async () => {
    const app = await bootApp({
      imports: [ErrorsModule],
      module: { projectId: 'no-such-project' },
    });
    const res = await request(app.getHttpServer()).get('/errors/missing');
    expect(res.status, JSON.stringify(res.body)).toBe(502);
    await app.close();
  });
});

describe('health check', () => {
  @Public()
  @Controller('health')
  class HealthController {
    constructor(
      private readonly health: HealthCheckService,
      private readonly appwrite: AppwriteHealthIndicator,
    ) {}

    @Get()
    @HealthCheck()
    check() {
      return this.health.check([() => this.appwrite.pingCheck('appwrite').withTimeout('2s')]);
    }
  }

  @Module({ imports: [AppwriteHealthModule], controllers: [HealthController] })
  class HealthModule {}

  it('is up against the server, with no API key', async () => {
    const app = await bootApp({ imports: [HealthModule], module: { apiKey: undefined } });
    const res = await request(app.getHttpServer()).get('/health').expect(200);
    expect(res.body.info.appwrite.status).toBe('up');
    await app.close();
  });

  it('is down when nothing answers, without leaking the error', async () => {
    const app = await bootApp({
      imports: [HealthModule],
      module: { endpoint: 'http://127.0.0.1:9/v1' },
    });
    const res = await request(app.getHttpServer()).get('/health').expect(503);
    expect(res.body.error.appwrite.message).toBe('Appwrite did not answer the ping');
    await app.close();
  });
});

describe('retries and tracing', () => {
  it('instrument wraps real calls without query strings', async () => {
    const calls: { method: string; path: string; attempt: number }[] = [];
    const app = await bootApp({
      module: {
        instrument: async (call, run) => {
          calls.push(call);
          return run();
        },
      },
    });
    const client = app.get(AppwriteClientFactory).createAdminClient();
    await new Users(client).list({ search: 'needle' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'GET', attempt: 1 });
    expect(calls[0]!.path).not.toContain('needle');
    await app.close();
  });

  it('retries a failed read, not a failed write', async () => {
    const calls: string[] = [];
    const app = await bootApp({
      module: {
        endpoint: 'http://127.0.0.1:9/v1',
        retry: { attempts: 2, minDelay: 10, maxDelay: 20 },
        instrument: async (call, run) => {
          calls.push(call.method);
          return run();
        },
      },
    });
    const users = new Users(app.get(AppwriteClientFactory).createAdminClient());
    const error = await users.list().catch((e: unknown) => e);
    expect(isRetryableError(error)).toBe(true);
    const reads = calls.length;
    await users.create({ userId: ID.unique() }).catch(() => {});
    expect(reads).toBeGreaterThan(1);
    expect(calls.length - reads).toBe(1);
    await app.close();
  });
});

describe('named connections', () => {
  // One project, two keys: enough to see that each connection uses its own.
  it('a named connection uses its own credentials', async () => {
    const { secret } = await new Project(adminClient()).createEphemeralKey({
      scopes: [ProjectKeyScopes.UsersRead],
      duration: 300,
    });
    @Injectable()
    class Both {
      constructor(
        readonly first: Teams,
        @InjectAppwrite(Teams, 'second') readonly second: Teams,
      ) {}
    }

    const app = await bootApp({
      imports: [
        AppwriteModule.forRoot({
          ...options({ apiKey: secret }),
          connection: 'second',
        }),
        AppwriteModule.forFeature([Teams]),
        AppwriteModule.forFeature([Teams], 'second'),
      ],
      providers: [Both],
    });
    const both = app.get(Both);
    await expect(both.first.list()).resolves.toBeDefined();
    await expect(both.second.list()).rejects.toMatchObject({ code: 401 });
    await app.close();
  });
});
