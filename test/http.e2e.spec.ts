import { Controller, Get, type INestApplication, Module, Param, Post } from '@nestjs/common';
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
import { FakeAppwrite, createMockUser } from '../src/testing/index.js';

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

  @Get('notes')
  notes(@AppwriteSession(TablesDB) tables: TablesDB) {
    return tables.listRows({ databaseId: 'main', tableId: 'notes' });
  }

  @OptionalAuth()
  @Get('notes/maybe')
  maybeNotes(@AppwriteSession(TablesDB) tables?: TablesDB) {
    return { signedIn: tables !== undefined };
  }

  @Get('rows/:id')
  async row(@AppwriteSession() client: Client, @Param('id') id: string) {
    return new TablesDB(client).getRow({ databaseId: 'main', tableId: 'notes', rowId: id });
  }

  @Public()
  @Get('admin/jwt')
  jwt() {
    return this.auth.createJwt('alice');
  }

  @Public()
  @Get('boom')
  boom() {
    return this.users.client.call('GET', new URL(`${this.users.client.config.endpoint}/boom`));
  }

  @Public()
  @Get('scope')
  scope() {
    return this.users.client.call('GET', new URL(`${this.users.client.config.endpoint}/scope`));
  }

  @Post('notes')
  createNote(@CurrentUser('$id') id: string) {
    return { by: id };
  }

  @Public()
  @Get('health')
  @HealthCheck()
  check() {
    return this.health.check([() => this.appwriteHealth.pingCheck('appwrite').withTimeout('2s')]);
  }

  @Public()
  @Get('health/down')
  @HealthCheck()
  checkDown() {
    return this.health.check([
      () => this.appwriteHealth.pingCheck('down', { connection: 'down' }).withTimeout('2s'),
    ]);
  }

  @Public()
  @Get('health/down/details')
  @HealthCheck()
  checkDownDetails() {
    return this.health.check([
      () =>
        this.appwriteHealth
          .pingCheck('down', { connection: 'down', exposeError: true })
          .withTimeout('2s'),
    ]);
  }
}

/** Mixes open and restricted decorators, which must never open a restricted route. */
@Public()
@Controller('open')
class OpenController {
  @Get('status')
  status() {
    return { ok: true };
  }

  @RequireLabels('admin')
  @Get('admin')
  admin() {
    return { ok: true };
  }
}

@OptionalAuth()
@Controller('optional')
class OptionalController {
  @RequireTeam('editors')
  @Get('editors')
  editors() {
    return { ok: true };
  }
}

@RequireLabels('staff')
@Controller('staff-only')
class StaffController {
  @Public()
  @Get('status')
  status() {
    return { ok: true };
  }
}

describe('HTTP integration (against a fake Appwrite server)', () => {
  let fake: FakeAppwrite;
  let app: INestApplication;

  const alice = createMockUser({ $id: 'alice', labels: ['staff'], email: 'alice@example.com' });
  const bob = createMockUser({ $id: 'bob', emailVerification: false });

  beforeAll(async () => {
    fake = await FakeAppwrite.start();

    @Module({
      imports: [
        AppwriteModule.forRoot({
          endpoint: fake.endpoint,
          projectId: fake.projectId,
          apiKey: fake.apiKey,
          auth: { cacheTtl: 60_000 },
          csrf: { trustedOrigins: ['https://app.example.com'] },
        }),
        // Nothing listens on port 9, so pings to this connection fail.
        AppwriteModule.forRoot({
          endpoint: 'http://127.0.0.1:9/v1',
          projectId: 'down',
          connection: 'down',
        }),
        AppwriteModule.forFeature([Users]),
        AppwriteHealthModule,
      ],
      controllers: [TestController, OpenController, OptionalController, StaffController],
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
    fake.reset();
    fake.addUser(alice);
    fake.addUser(bob);
    fake.createSession('alice', 'alice-session');
    fake.createJwt('alice', 'a.alice.jwt');
    fake.createSession('bob', 'bob-session');
    fake.addMembership('alice', 'editors', ['editor']);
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
    fake.reset();
    fake.addUser(alice);
    fake.createJwt('alice', 'a.alice.jwt');
    fake.addMembership('alice', 'editors', ['editor'], { confirm: false });
    await request(server()).get('/editors').set('X-Appwrite-JWT', 'a.alice.jwt').expect(403);
  });

  it('checks email verification', async () => {
    await request(server()).get('/verified').set('Cookie', cookie()).expect(200);
    await request(server()).get('/verified').set('X-Appwrite-Session', 'bob-session').expect(403);
  });

  it('caches verified users for the configured TTL', async () => {
    fake.createSession('alice', 'cache-session');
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

  it('builds services that act as the signed-in user', async () => {
    fake.addRow('main', 'notes', { $id: 'n1' });
    const res = await request(server()).get('/notes').set('Cookie', cookie()).expect(200);
    expect(res.body.rows).toHaveLength(1);
    const call = fake.requests.find((r) => r.path === '/tablesdb/main/tables/notes/rows');
    expect(call?.headers['x-appwrite-session']).toBe('alice-session');
    expect(call?.headers['x-appwrite-key']).toBeUndefined();
    await request(server()).get('/notes/maybe').expect(200, { signedIn: false });
  });

  it('answers Appwrite server errors with 502 and no details', async () => {
    fake.fail({ path: '/boom', status: 500, message: 'Server error' });
    const res = await request(server()).get('/boom').expect(502);
    expect(res.body.message).toBe('The Appwrite service did not complete the request');
  });

  it('creates JWTs with the API key', async () => {
    const res = await request(server()).get('/admin/jwt').expect(200);
    expect(res.body.jwt).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
    const call = fake.requests.find((r) => r.path === '/users/alice/jwts');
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

  describe('requirements always apply', () => {
    it('keeps a @RequireLabels() handler closed in a @Public() controller', async () => {
      await request(server()).get('/open/status').expect(200);
      await request(server()).get('/open/admin').expect(401);
      await request(server()).get('/open/admin').set('Cookie', cookie()).expect(403);
    });

    it('keeps a @RequireTeam() handler closed in an @OptionalAuth() controller', async () => {
      await request(server()).get('/optional/editors').expect(401);
      await request(server())
        .get('/optional/editors')
        .set('X-Appwrite-Session', 'wrong')
        .expect(401);
      await request(server()).get('/optional/editors').set('Cookie', cookie()).expect(200);
    });

    it('keeps a @Public() handler closed in a @RequireLabels() controller', async () => {
      await request(server()).get('/staff-only/status').expect(401);
      await request(server()).get('/staff-only/status').set('Cookie', cookie()).expect(200);
    });
  });

  describe('cross-origin protection for cookie sessions', () => {
    it('rejects a cross-site POST signed in by the cookie', async () => {
      const res = await request(server())
        .post('/notes')
        .set('Cookie', cookie())
        .set('Sec-Fetch-Site', 'cross-site')
        .expect(403);
      expect(res.body.message).toMatch(/csrf\.trustedOrigins/);
      expect(fake.requests).toHaveLength(0);
    });

    it('rejects a same-site but cross-origin POST', async () => {
      await request(server())
        .post('/notes')
        .set('Cookie', cookie())
        .set('Sec-Fetch-Site', 'same-site')
        .expect(403);
    });

    it('rejects a POST whose Origin does not match the host, from browsers without Sec-Fetch-Site', async () => {
      await request(server())
        .post('/notes')
        .set('Cookie', cookie())
        .set('Origin', 'https://evil.example')
        .expect(403);
    });

    it('accepts same-origin POSTs, trusted origins and requests without browser headers', async () => {
      await request(server())
        .post('/notes')
        .set('Cookie', cookie())
        .set('Sec-Fetch-Site', 'same-origin')
        .expect(201, { by: 'alice' });
      await request(server())
        .post('/notes')
        .set('Cookie', cookie())
        .set('Sec-Fetch-Site', 'same-site')
        .set('Origin', 'https://app.example.com')
        .expect(201);
      await request(server()).post('/notes').set('Cookie', cookie()).expect(201);
    });

    it('does not check credentials sent in headers, or GET requests', async () => {
      await request(server())
        .post('/notes')
        .set('X-Appwrite-Session', 'alice-session')
        .set('Sec-Fetch-Site', 'cross-site')
        .expect(201);
      await request(server())
        .get('/me')
        .set('Cookie', cookie())
        .set('Sec-Fetch-Site', 'cross-site')
        .expect(200);
    });
  });

  it('reads every page of memberships for team checks', async () => {
    fake.reset();
    fake.addUser(alice);
    fake.createSession('alice', 'alice-session');
    for (let i = 0; i < 130; i++) fake.addMembership('alice', `team-${i}`);
    fake.addMembership('alice', 'editors', ['editor']);
    await request(server()).get('/editors').set('X-Appwrite-Session', 'alice-session').expect(200);
    expect(fake.requests.filter((r) => r.path === '/account/memberships')).toHaveLength(2);
  });

  it("does not show errors from the server's own API key to the client", async () => {
    fake.fail({
      path: '/scope',
      status: 401,
      type: 'general_unauthorized_scope',
      message:
        'app.fake-project@service.cloud.appwrite.io (role: applications) missing scopes (["users.read"])',
    });
    const res = await request(server()).get('/scope').expect(502);
    expect(JSON.stringify(res.body)).not.toMatch(/scopes|role|fake-project/);
  });

  it('hides why a health check failed unless asked to show it', async () => {
    const hidden = await request(server()).get('/health/down').expect(503);
    expect(hidden.body.details.down).toMatchObject({
      status: 'down',
      message: 'Appwrite did not answer the ping',
    });
    const shown = await request(server()).get('/health/down/details').expect(503);
    expect(shown.body.details.down.message).not.toBe('Appwrite did not answer the ping');
  });
});
