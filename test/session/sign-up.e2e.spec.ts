import { Body, Controller, Get, type INestApplication, Module, Post } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { Models } from 'node-appwrite';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type AppwriteAuthFlow,
  AppwriteAuthGuard,
  AppwriteExceptionFilter,
  AppwriteModule,
  AuthFlow,
  CurrentUser,
  Public,
  type SignUp,
} from '../../src/index.js';
import { FakeAppwrite } from '../../src/testing/index.js';

@Controller('auth')
class AuthController {
  @Public()
  @Post('sign-up')
  signUp(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: SignUp) {
    return flow.signUp(body);
  }

  @Public()
  @Post('sign-up/app')
  signUpApp(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: SignUp) {
    return flow.signUp(body, { cookie: false });
  }

  @Public()
  @Post('sign-in')
  signIn(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: SignUp) {
    return flow.signInWithPassword(body);
  }

  @Public()
  @Post('guest')
  guest(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.signInAsGuest();
  }

  @Public()
  @Post('guest/app')
  guestApp(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.signInAsGuest({ cookie: false });
  }

  @Get('me')
  me(@CurrentUser() user: Models.User) {
    return { id: user.$id, email: user.email, name: user.name, labels: user.labels };
  }
}

const bo = { email: 'bo@example.com', password: 'a long password', name: 'Bo' };

describe('sign-up and guests', () => {
  let fake: FakeAppwrite;
  let app: INestApplication;

  beforeAll(async () => {
    fake = await FakeAppwrite.start();
  });

  afterAll(() => fake.close());

  // The limits live in the app, so every test gets a new one.
  beforeEach(async () => {
    fake.reset();
    fake.addUser({ $id: 'ana', email: 'ana@example.com' }, { password: 'the old password' });

    @Module({
      imports: [
        AppwriteModule.forRoot({ ...fake.moduleOptions(), accountLimit: { maxSignUps: 3 } }),
      ],
      controllers: [AuthController],
      providers: [
        { provide: APP_GUARD, useClass: AppwriteAuthGuard },
        { provide: APP_FILTER, useClass: AppwriteExceptionFilter },
      ],
    })
    class AppModule {}

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    // So that a test can choose its IP address with X-Forwarded-For.
    app.getHttpAdapter().getInstance().set('trust proxy', true);
    await app.listen(0);
  });

  afterEach(() => app?.close());

  const post = (path: string, body: object = {}) =>
    request(app.getHttpServer()).post(`/auth/${path}`).send(body);
  const me = (cookie: string) => request(app.getHttpServer()).get('/auth/me').set('Cookie', cookie);

  const sessionCookie = (res: request.Response): string | undefined =>
    [res.headers['set-cookie'] ?? []]
      .flat()
      .find((c) => c.startsWith('a_session_fake-project='))
      ?.split(';')[0];
  const calls = (method: string, path: string) =>
    fake.requests.filter((r) => r.method === method && r.path === path);
  const accountsCreated = () => calls('POST', '/account');

  describe('signUp()', () => {
    it('creates the account and signs it in with a cookie', async () => {
      const res = await post('sign-up', bo).expect(201);

      expect(res.body.secret).toBe('');
      const user = await me(sessionCookie(res)!).expect(200);
      expect(user.body).toMatchObject({ email: 'bo@example.com', name: 'Bo', labels: [] });
    });

    it('chooses the user ID itself and sends Appwrite nothing else from the body', async () => {
      await post('sign-up', { ...bo, userId: 'admin', $id: 'admin', labels: ['admin'] }).expect(
        201,
      );

      const { body } = accountsCreated()[0]!;
      expect(Object.keys(body).sort()).toEqual(['email', 'name', 'password', 'userId']);
      expect(body.userId).not.toBe('admin');
    });

    it.each([undefined, '', '  '])('leaves out the name %o', async (name) => {
      await post('sign-up', { ...bo, name }).expect(201);

      expect(accountsCreated()[0]!.body).not.toHaveProperty('name');
    });

    it('returns the secret and no cookie when asked to', async () => {
      const res = await post('sign-up/app', bo).expect(201);

      expect(res.body.secret).toMatch(/^session-/);
      expect(sessionCookie(res)).toBeUndefined();
    });

    it('answers 409 for a taken email, without signing in', async () => {
      const res = await post('sign-up', { ...bo, email: 'ana@example.com' }).expect(409);

      expect(res.body.appwriteType).toBe('user_already_exists');
      expect(sessionCookie(res)).toBeUndefined();
      expect(calls('POST', '/account/sessions/email')).toEqual([]);
    });

    it.each<[object, string]>([
      [{ password: bo.password }, 'A sign-up needs email and password.'],
      [{ email: bo.email }, 'A sign-up needs email and password.'],
      [{ ...bo, email: ['bo@example.com'] }, 'A sign-up needs email and password.'],
      [{ ...bo, name: { first: 'Bo' } }, 'A sign-up name must be text.'],
    ])('refuses %o without calling Appwrite or counting it', async (body, message) => {
      for (let i = 0; i < 5; i++) {
        const res = await post('sign-up', body).expect(400);
        expect(res.body.message).toBe(message);
      }

      expect(fake.requests).toEqual([]);
      await post('sign-up', bo).expect(201);
    });

    it('is not held back by failed sign-ins for that address', async () => {
      for (let i = 0; i < 10; i++) await post('sign-in', bo).expect(401);
      await post('sign-in', bo).expect(429);

      await post('sign-up', bo).expect(201);
    });

    it('leaves a usable account when only the sign-in fails', async () => {
      fake.fail({ path: '/account/sessions/email', status: 503 });
      await post('sign-up', bo).expect(502);

      await post('sign-in', bo).expect(201);
    });
  });

  describe('signInAsGuest()', () => {
    it('signs a new anonymous user in with a cookie', async () => {
      const res = await post('guest').expect(201);

      expect(res.body).toMatchObject({ provider: 'anonymous', secret: '' });
      const user = await me(sessionCookie(res)!).expect(200);
      expect(user.body.email).toBe('');
    });

    it('returns the secret and no cookie when asked to', async () => {
      const res = await post('guest/app').expect(201);

      expect(res.body.secret).toMatch(/^session-/);
      expect(sessionCookie(res)).toBeUndefined();
    });
  });

  describe.each([
    ['sign-up', bo, '/account'],
    ['guest', {}, '/account/sessions/anonymous'],
  ])('%s', (route, body, path) => {
    it('refuses a cross-origin request before calling Appwrite', async () => {
      await post(route, body).set('Sec-Fetch-Site', 'cross-site').expect(403);

      expect(fake.requests).toEqual([]);
    });

    it('ends the session the browser had before', async () => {
      const previous = `a_session_fake-project=${fake.createSession('ana')}`;

      await post(route, body).set('Cookie', previous).expect(201);

      await me(previous).expect(401);
    });

    it('counts every attempt against its IP address, and lets another address on', async () => {
      const attempt = (i: number) => post(route, { ...bo, email: `bo${i}@example.com` });
      for (let i = 0; i < 3; i++) await attempt(i).expect(201);

      const res = await attempt(3).expect(429);

      expect(res.body.message).toMatch(/Too many sign-ups/);
      expect(calls('POST', path)).toHaveLength(3);
      await attempt(4).set('X-Forwarded-For', '10.0.0.9').expect(201);
    });

    it('stops parallel requests at the limit', async () => {
      const responses = await Promise.all(
        Array.from({ length: 30 }, (_, i) => post(route, { ...bo, email: `bo${i}@example.com` })),
      );

      expect(responses.filter((r) => r.status === 429)).toHaveLength(27);
      expect(calls('POST', path)).toHaveLength(3);
    });
  });

  it('counts a taken email, and shares the limit between sign-ups and guests', async () => {
    await post('sign-up', { ...bo, email: 'ana@example.com' }).expect(409);
    await post('sign-up', bo).expect(201);
    await post('guest').expect(201);

    await post('guest').expect(429);
    await post('sign-up', { ...bo, email: 'cy@example.com' }).expect(429);
  });
});
