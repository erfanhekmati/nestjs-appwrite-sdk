import { Controller, Get, type INestApplication, Module, Param } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { HealthCheck, HealthCheckService } from '@nestjs/terminus';
import { Test } from '@nestjs/testing';
import { type Client, type Models, TablesDB, Users } from 'node-appwrite';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppwriteHealthIndicator, AppwriteHealthModule } from '../src/health/index.js';
import {
  AppwriteAuth,
  type AppwriteAuthContext,
  AppwriteAuthGuard,
  AppwriteAuthService,
  AppwriteExceptionFilter,
  AppwriteModule,
  AppwriteSession,
  CurrentUser,
  OptionalAuth,
  Public,
  RequireLabels,
  RequireTeam,
  RequireVerifiedEmail,
} from '../src/index.js';
import {
  type FakeAppwrite,
  createMockMembership,
  createMockUser,
  startFakeAppwrite,
} from './fake-appwrite.js';

@Controller()
class TestController {
  constructor(
    private readonly users: Users,
    private readonly auth: AppwriteAuthService,
    private readonly health: HealthCheckService,
    private readonly appwriteHealth: AppwriteHealthIndicator,
  ) {}

  @Public()
  @Get('public')
  open() {
    return { ok: true };
  }

  @Get('me')
  me(@CurrentUser() user: Models.User) {
    return { id: user.$id };
  }

  @Get('me/email')
  email(@CurrentUser('email') email: string) {
    return { email };
  }

  @OptionalAuth()
  @Get('maybe')
  maybe(@AppwriteAuth() auth: AppwriteAuthContext | null) {
    return { id: auth?.user.$id ?? null };
  }

  @RequireLabels('admin', 'staff')
  @Get('staff')
  staff() {
    return { ok: true };
  }

  @RequireTeam('editors', 'owner', 'editor')
  @Get('editors')
  editors() {
    return { ok: true };
  }

  @RequireVerifiedEmail()
  @Get('verified')
  verified() {
    return { ok: true };
  }

  @Get('rows/:id')
  async row(@AppwriteSession() client: Client, @Param('id') id: string) {
    return new TablesDB(client).getRow({ databaseId: 'main', tableId: 'notes', rowId: id });
  }

  @Public()
  @Get('admin/jwt')
  jwt() {
    return this.auth.createJwt('u1');
  }

  @Public()
  @Get('boom')
  boom() {
    return this.users.client.call('GET', new URL(`${this.users.client.config.endpoint}/boom`));
  }

  @Public()
  @Get('health')
  @HealthCheck()
  check() {
    return this.health.check([() => this.appwriteHealth.pingCheck('appwrite').withTimeout('2s')]);
  }
}

describe('HTTP integration (against a fake Appwrite server)', () => {
  let fake: FakeAppwrite;
  let app: INestApplication;

  const alice = createMockUser({ $id: 'alice', labels: ['staff'], email: 'alice@example.com' });
  const bob = createMockUser({ $id: 'bob', emailVerification: false });

  beforeAll(async () => {
    fake = await startFakeAppwrite();

    @Module({
      imports: [
        AppwriteModule.forRoot({
          endpoint: fake.endpoint,
          projectId: fake.projectId,
          apiKey: fake.apiKey,
          auth: { cacheTtl: 60_000 },
        }),
        AppwriteModule.forFeature([Users]),
        AppwriteHealthModule,
      ],
      controllers: [TestController],
      providers: [
        { provide: APP_GUARD, useClass: AppwriteAuthGuard },
        { provide: APP_FILTER, useClass: AppwriteExceptionFilter },
      ],
    })
    class AppModule {}

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await fake?.close();
  });

  beforeEach(() => {
    fake.users.clear();
    fake.memberships.clear();
    fake.users.set('alice-session', alice);
    fake.users.set('a.alice.jwt', alice);
    fake.users.set('bob-session', bob);
    fake.memberships.set('alice', [
      createMockMembership({ userId: 'alice', teamId: 'editors', roles: ['editor'] }),
    ]);
    fake.requests.length = 0;
  });

  const server = () => app.getHttpServer();
  const cookie = () => `a_session_${fake.projectId}=alice-session`;

  it('lets @Public() routes through without credentials', async () => {
    await request(server()).get('/public').expect(200, { ok: true });
    expect(fake.requests).toHaveLength(0);
  });

  it('rejects protected routes without credentials', async () => {
    const res = await request(server()).get('/me').expect(401);
    expect(res.body.message).toBe('Sign in to continue');
  });

  it('signs in with the session cookie and sends it to Appwrite as X-Appwrite-Session', async () => {
    await request(server()).get('/me').set('Cookie', cookie()).expect(200, { id: 'alice' });
    const account = fake.requests.find((r) => r.path === '/account');
    expect(account?.headers['x-appwrite-session']).toBe('alice-session');
    expect(account?.headers['x-appwrite-key']).toBeUndefined();
  });

  it('signs in with a JWT', async () => {
    await request(server())
      .get('/me/email')
      .set('Authorization', 'Bearer a.alice.jwt')
      .expect(200, {
        email: 'alice@example.com',
      });
  });

  it('rejects invalid credentials with 401', async () => {
    await request(server()).get('/me').set('X-Appwrite-Session', 'wrong').expect(401);
  });

  it('treats guests and invalid credentials as anonymous on @OptionalAuth() routes', async () => {
    await request(server()).get('/maybe').expect(200, { id: null });
    await request(server())
      .get('/maybe')
      .set('X-Appwrite-Session', 'wrong')
      .expect(200, { id: null });
    await request(server()).get('/maybe').set('Cookie', cookie()).expect(200, { id: 'alice' });
  });

  it('checks labels', async () => {
    await request(server()).get('/staff').set('Cookie', cookie()).expect(200);
    await request(server()).get('/staff').set('X-Appwrite-Session', 'bob-session').expect(403);
  });

  it('checks team membership and roles', async () => {
    await request(server()).get('/editors').set('Cookie', cookie()).expect(200);
    await request(server()).get('/editors').set('X-Appwrite-Session', 'bob-session').expect(403);
  });

  it('does not count an unconfirmed membership', async () => {
    fake.memberships.set('alice', [
      createMockMembership({
        userId: 'alice',
        teamId: 'editors',
        roles: ['editor'],
        confirm: false,
      }),
    ]);
    await request(server()).get('/editors').set('X-Appwrite-JWT', 'a.alice.jwt').expect(403);
  });

  it('checks email verification', async () => {
    await request(server()).get('/verified').set('Cookie', cookie()).expect(200);
    await request(server()).get('/verified').set('X-Appwrite-Session', 'bob-session').expect(403);
  });

  it('caches verified users for the configured TTL', async () => {
    fake.users.set('cache-session', alice);
    await request(server()).get('/me').set('X-Appwrite-Session', 'cache-session').expect(200);
    await request(server()).get('/me').set('X-Appwrite-Session', 'cache-session').expect(200);
    expect(fake.requests.filter((r) => r.path === '/account')).toHaveLength(1);
  });

  it('maps Appwrite errors to HTTP errors and calls Appwrite as the user', async () => {
    const res = await request(server()).get('/rows/missing').set('Cookie', cookie()).expect(404);
    expect(res.body).toEqual({
      statusCode: 404,
      error: 'Not Found',
      message: 'Row with the requested ID could not be found.',
      appwriteType: 'row_not_found',
    });
    const rowRequest = fake.requests.find((r) => r.path.startsWith('/tablesdb/'));
    expect(rowRequest?.headers['x-appwrite-session']).toBe('alice-session');
  });

  it('answers Appwrite server errors with 502 and no details', async () => {
    const res = await request(server()).get('/boom').expect(502);
    expect(res.body.message).toBe('The Appwrite service did not complete the request');
  });

  it('creates JWTs with the API key', async () => {
    await request(server()).get('/admin/jwt').expect(200, { jwt: 'jwt.for.u1' });
    const call = fake.requests.find((r) => r.path === '/users/u1/jwts');
    expect(call?.headers['x-appwrite-key']).toBe(fake.apiKey);
  });

  it('signs every user out', async () => {
    await app.get(AppwriteAuthService).signOutAllUsers();
    await request(server()).get('/me').set('Cookie', cookie()).expect(401);
  });

  it('reports health with a ping', async () => {
    const res = await request(server()).get('/health').expect(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.info.appwrite).toMatchObject({ status: 'up', connection: 'default' });
    expect(fake.requests.some((r) => r.path === '/ping')).toBe(true);
  });
});
