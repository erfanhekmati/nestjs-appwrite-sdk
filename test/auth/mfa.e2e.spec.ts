import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  type INestApplication,
  Module,
  Post,
  Req,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Account, AuthenticationFactor, type Models } from 'node-appwrite';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AllowPendingMfa,
  AppwriteAuth,
  type AppwriteAuthContext,
  AppwriteAuthGuard,
  AppwriteExceptionFilter,
  AppwriteModule,
  AppwriteSession,
  AppwriteSessionService,
  CurrentUser,
  OptionalAuth,
  Public,
  type RequestLike,
  RequireLabels,
} from '../../src/index.js';
import { FakeAppwrite } from '../../src/testing/index.js';

@Controller()
class MfaController {
  constructor(private readonly sessions: AppwriteSessionService) {}

  @Get('me')
  me(@CurrentUser('$id') id: string) {
    return { id };
  }

  @Get('session')
  async session(@AppwriteAuth() auth: AppwriteAuthContext) {
    const [first, second] = await Promise.all([auth.session(), auth.session()]);
    return { same: first === second, provider: first.provider };
  }

  @OptionalAuth()
  @Get('feed')
  feed(@CurrentUser() user?: Models.User, @AppwriteSession() client?: unknown) {
    return { id: user?.$id ?? null, client: client !== undefined };
  }

  @AllowPendingMfa()
  @Get('mfa/state')
  state(
    @CurrentUser() user: Models.User | undefined,
    @AppwriteAuth() auth: AppwriteAuthContext | null,
    @AppwriteSession(Account) account: Account | undefined,
  ) {
    return { id: user?.$id ?? null, auth: auth !== null, account: account !== undefined };
  }

  @AllowPendingMfa()
  @Post('mfa/challenge')
  async challenge(@AppwriteSession(Account) account: Account) {
    const challenge = await account.createMFAChallenge({ factor: AuthenticationFactor.Totp });
    return { challengeId: challenge.$id };
  }

  @AllowPendingMfa()
  @Post('mfa/verify')
  @HttpCode(204)
  async verify(
    @AppwriteSession(Account) account: Account,
    @Body() body: { challengeId: string; otp: string },
  ) {
    await account.updateMFAChallenge(body);
  }

  @AllowPendingMfa()
  @Delete('session')
  @HttpCode(204)
  signOut(@Req() req: RequestLike) {
    return this.sessions.signOut(req);
  }

  @AllowPendingMfa()
  @RequireLabels('admin')
  @Get('mfa/admin')
  admin() {
    return { ok: true };
  }
}

/** `@AllowPendingMfa()` must never be weakened by an open class, nor by an open handler. */
@Public()
@Controller('public')
class PublicController {
  @AllowPendingMfa()
  @Get('mfa')
  mfa(@AppwriteSession() client: unknown) {
    return { client: client !== undefined };
  }
}

@OptionalAuth()
@Controller('optional')
class OptionalController {
  @AllowPendingMfa()
  @Get('mfa')
  mfa() {
    return { ok: true };
  }
}

@AllowPendingMfa()
@Controller('all-mfa')
class PendingController {
  @Public()
  @Get('open')
  open() {
    return { ok: true };
  }
}

describe('multi-factor sign-in', () => {
  let fake: FakeAppwrite;
  let app: INestApplication;
  let pending: string;
  let complete: string;

  beforeAll(async () => {
    fake = await FakeAppwrite.start();

    @Module({
      imports: [AppwriteModule.forRoot({ ...fake.moduleOptions(), auth: { cacheTtl: 60_000 } })],
      controllers: [MfaController, PublicController, OptionalController, PendingController],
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

  beforeEach(() => {
    fake.reset();
    fake.addUser({ $id: 'mia', mfa: true, labels: ['admin'] });
    pending = fake.createSession('mia');
    complete = fake.createSession('mia', undefined, { factors: ['password', 'totp'] });
  });

  afterAll(async () => {
    await app.close();
    await fake.close();
  });

  const server = () => app.getHttpServer();
  const get = (path: string, secret: string) =>
    request(server()).get(path).set('X-Appwrite-Session', secret);
  const post = (path: string, secret: string) =>
    request(server()).post(path).set('X-Appwrite-Session', secret);

  it('tells a frontend that more factors are required', async () => {
    const res = await get('/me', pending).expect(401);
    expect(res.body).toEqual({
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Complete multi-factor authentication to continue',
      appwriteType: 'user_more_factors_required',
    });
  });

  it('keeps Appwrite’s type on other rejected credentials, but not setup types', async () => {
    fake.fail({ path: '/account', status: 401, type: 'user_jwt_invalid' });
    const jwt = await get('/me', 'one').expect(401);
    expect(jwt.body).toMatchObject({
      message: 'Invalid or expired Appwrite credentials',
      appwriteType: 'user_jwt_invalid',
    });
    // An unknown session reaches Appwrite as a guest, which it reports as a scope error.
    const unknown = await get('/me', 'two').expect(401);
    expect(unknown.body.appwriteType).toBeUndefined();
  });

  it('lets a pending session in, with only the session client', async () => {
    await get('/mfa/state', pending).expect(200, { id: null, auth: false, account: true });
  });

  it('gives a fully signed-in user the normal context', async () => {
    await get('/mfa/state', complete).expect(200, { id: 'mia', auth: true, account: true });
  });

  it('still needs valid credentials', async () => {
    await request(server()).get('/mfa/state').expect(401);
    await get('/mfa/state', 'wrong').expect(401);
  });

  it('completes the sign-in through a challenge', async () => {
    await get('/me', pending).expect(401);
    const { body } = await post('/mfa/challenge', pending).expect(201);
    await post('/mfa/verify', pending)
      .send({ challengeId: body.challengeId, otp: '000000' })
      .expect(401);
    await post('/mfa/verify', pending)
      .send({ challengeId: body.challengeId, otp: fake.mfaCode })
      .expect(204);
    // The rejection above was not cached.
    await get('/me', pending).expect(200, { id: 'mia' });
  });

  it('lets a pending session sign out', async () => {
    await request(server()).delete('/session').set('X-Appwrite-Session', pending).expect(204);
    await get('/mfa/state', pending).expect(401);
  });

  it('keeps the cross-origin check for cookie sessions', async () => {
    await request(server())
      .post('/mfa/challenge')
      .set('Cookie', `a_session_${fake.projectId}=${pending}`)
      .set('Sec-Fetch-Site', 'cross-site')
      .expect(403);
    expect(fake.requests).toHaveLength(0);
  });

  it('needs a full sign-in when a requirement applies', async () => {
    await get('/mfa/admin', pending).expect(401);
    await get('/mfa/admin', complete).expect(200);
  });

  it('is not opened up by @Public() or @OptionalAuth()', async () => {
    await request(server()).get('/public/mfa').expect(401);
    await get('/public/mfa', pending).expect(200, { client: true });
    await request(server()).get('/optional/mfa').expect(401);
    await request(server()).get('/all-mfa/open').expect(401);
  });

  it('treats a pending session as a guest on @OptionalAuth() routes', async () => {
    await get('/feed', pending).expect(200, { id: null, client: false });
  });

  it('loads the current session once per request', async () => {
    await get('/session', complete).expect(200, { same: true, provider: 'email' });
    expect(fake.requests.filter((r) => r.path === '/account/sessions/current')).toHaveLength(1);
  });
});
