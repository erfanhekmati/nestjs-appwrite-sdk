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
  type PasskeyFinish,
  Public,
} from '../../src/index.js';
import { FakeAppwrite } from '../../src/testing/index.js';

@Controller('auth')
class PasskeyController {
  @Public()
  @Post('start')
  start(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.startPasskeySignIn();
  }

  @Public()
  @Post('finish')
  finish(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: PasskeyFinish) {
    return flow.completePasskeySignIn(body);
  }

  @Public()
  @Post('app/start')
  startApp(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.startPasskeySignIn({ cookie: false });
  }

  @Public()
  @Post('app/finish')
  finishApp(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: PasskeyFinish) {
    return flow.completePasskeySignIn(body, { cookie: false });
  }

  @Get('me')
  me(@CurrentUser() user: Models.User) {
    return { id: user.$id };
  }
}

describe('passkey sign-in', () => {
  let fake: FakeAppwrite;
  let app: INestApplication;
  let credential: Record<string, unknown>;

  beforeAll(async () => {
    fake = await FakeAppwrite.start();
  });

  afterAll(() => fake.close());

  // The limits live in the app, so every test gets a new one.
  beforeEach(async () => {
    fake.reset();
    fake.addUser({ $id: 'ana', email: 'ana@example.com' });
    credential = fake.addPasskey('ana');

    @Module({
      imports: [AppwriteModule.forRoot(fake.moduleOptions())],
      controllers: [PasskeyController],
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
  const cookieOf = (res: request.Response, name: string): string | undefined =>
    [res.headers['set-cookie'] ?? []].flat().find((c) => c.startsWith(`${name}=`));
  const pair = (cookie: string) => cookie.split(';')[0]!;
  const passkeyCookie = 'a_passkey_fake-project';
  const sessionCookie = 'a_session_fake-project';

  /** Starts a sign-in as one browser, and returns the cookie it now holds. */
  async function start(): Promise<string> {
    const res = await post('start').expect(201);
    return pair(cookieOf(res, passkeyCookie)!);
  }
  const finish = (cookie: string, body: object = { credential }) =>
    post('finish', body).set('Cookie', cookie);

  const completions = () =>
    fake.requests.filter((r) => r.method === 'PUT' && r.path === '/account/tokens/passkey');

  describe('with cookies', () => {
    it('keeps the challenge ID in a short-lived cookie, out of the response', async () => {
      const res = await post('start').expect(201);

      expect(res.body).toMatchObject({
        challengeId: '',
        publicKey: { challenge: expect.any(String) },
      });
      expect(res.body.expire).toEqual(expect.any(String));
      expect(cookieOf(res, passkeyCookie)).toMatch(
        /^a_passkey_fake-project=\w+; Path=\/; Max-Age=300; HttpOnly; Secure; SameSite=Lax$/,
      );
    });

    it('signs in, sets the session cookie and clears the challenge', async () => {
      const res = await finish(await start()).expect(201);

      expect(res.body).toMatchObject({ userId: 'ana', secret: '' });
      expect(cookieOf(res, passkeyCookie)).toMatch(/Max-Age=0/);
      await request(app.getHttpServer())
        .get('/auth/me')
        .set('Cookie', pair(cookieOf(res, sessionCookie)!))
        .expect(200, { id: 'ana' });
    });

    it('refuses to finish without the cookie, before calling Appwrite', async () => {
      await start();
      fake.requests.length = 0;

      const res = await post('finish', { credential, challengeId: 'any' }).expect(400);

      expect(res.body.message).toBe('The passkey sign-in has expired. Start it again.');
      expect(fake.requests).toEqual([]);
    });

    it('uses only the challenge of this browser, whatever the body says', async () => {
      const other = await start();
      const mine = await start();

      await finish(mine, { credential, challengeId: other.split('=')[1] }).expect(201);

      expect(completions()[0]!.body.challengeId).toBe(mine.split('=')[1]);
    });

    it('takes a challenge once', async () => {
      const cookie = await start();
      await finish(cookie).expect(201);

      const res = await finish(cookie).expect(401);

      expect(res.body.appwriteType).toBe('user_invalid_token');
    });

    it('clears the challenge when the passkey is refused', async () => {
      const res = await finish(await start(), { credential: { id: 'unknown' } }).expect(401);

      expect(res.body.appwriteType).toBe('user_passkey_invalid');
      expect(cookieOf(res, passkeyCookie)).toMatch(/Max-Age=0/);
      expect(cookieOf(res, sessionCookie)).toBeUndefined();
    });

    it.each([undefined, null, 'text', ['list']])(
      'refuses the credential %o without calling Appwrite',
      async (value) => {
        const cookie = await start();

        const res = await finish(cookie, { credential: value }).expect(400);

        expect(res.body.message).toBe('A passkey sign-in needs a credential.');
        expect(completions()).toEqual([]);
      },
    );

    it('passes on that a user is blocked', async () => {
      fake.addUser({ $id: 'bo', status: false });

      await finish(await start(), { credential: fake.addPasskey('bo') }).expect(403);
    });

    it('ends the session the browser had before', async () => {
      const previous = fake.createSession('ana');
      const cookie = await start();

      await finish(`${cookie}; ${sessionCookie}=${previous}`).expect(201);

      await request(app.getHttpServer())
        .get('/auth/me')
        .set('Cookie', `${sessionCookie}=${previous}`)
        .expect(401);
    });
  });

  describe('without cookies', () => {
    it('returns the challenge ID, then the session secret', async () => {
      const started = await post('app/start').expect(201);
      expect(started.body.challengeId).toEqual(expect.stringMatching(/.+/));
      expect(started.headers).not.toHaveProperty('set-cookie');

      const res = await post('app/finish', {
        challengeId: started.body.challengeId,
        credential,
      }).expect(201);

      expect(res.body.secret).toMatch(/^session-/);
      expect(res.headers).not.toHaveProperty('set-cookie');
    });

    it.each([undefined, '', 7])('refuses the challenge ID %o', async (challengeId) => {
      await post('app/finish', { challengeId, credential }).expect(400);

      expect(fake.requests).toEqual([]);
    });
  });

  describe('limits', () => {
    const attempt = async (body: object = { credential }) => finish(await start(), body);
    const wrong = { credential: { id: 'unknown' } };

    it('stops an IP address after 50 failures, and no other', async () => {
      for (let i = 0; i < 50; i++) expect((await attempt(wrong)).status).toBe(401);

      expect((await attempt()).status).toBe(429);
      expect(completions()).toHaveLength(50);
      const cookie = await start();
      await finish(cookie).set('X-Forwarded-For', '10.0.0.9').expect(201);
    });

    it('stops parallel failures at the limit', async () => {
      const cookies = await Promise.all(Array.from({ length: 80 }, start));

      const responses = await Promise.all(cookies.map((cookie) => finish(cookie, wrong)));

      expect(responses.filter((r) => r.status === 429)).toHaveLength(30);
      expect(completions()).toHaveLength(50);
    });

    it('does not count successful sign-ins', async () => {
      for (let i = 0; i < 60; i++) expect((await attempt()).status).toBe(201);
    });

    it.each([
      ['an outage', 503, 'general_unknown'],
      ['a problem with the API key', 401, 'user_unauthorized'],
    ])('does not count %s', async (_name, status, type) => {
      fake.fail({ method: 'PUT', path: '/account/tokens/passkey', status, type, times: 60 });
      for (let i = 0; i < 60; i++) expect((await attempt()).status).not.toBe(429);

      expect((await attempt()).status).toBe(201);
    });
  });

  describe.each(['start', 'finish'])('%s', (route) => {
    it('refuses a cross-origin request before calling Appwrite', async () => {
      await post(route, { credential }).set('Sec-Fetch-Site', 'cross-site').expect(403);

      expect(fake.requests).toEqual([]);
    });
  });

  describe('the Origin header', () => {
    /** Both calls of a sign-in from a page on this origin, as a same-origin request. */
    async function originsSent(origin: string): Promise<unknown[]> {
      const headers = { Origin: origin, 'Sec-Fetch-Site': 'same-origin' };
      const started = await post('start').set(headers).expect(201);
      await finish(pair(cookieOf(started, passkeyCookie)!))
        .set(headers)
        .expect(201);
      return fake.requests
        .filter((r) => r.path === '/account/tokens/passkey')
        .map((r) => r.headers.origin);
    }

    it.each(['http://localhost:3000', 'https://localhost'])(
      'is passed on for %s, which Appwrite needs for a localhost passkey',
      async (origin) => {
        await expect(originsSent(origin)).resolves.toEqual([origin, origin]);
      },
    );

    it.each([
      'https://app.example.com',
      'http://localhost.example.com',
      'http://127.0.0.1:3000',
      'null',
    ])('is not passed on for %s', async (origin) => {
      await expect(originsSent(origin)).resolves.toEqual([undefined, undefined]);
    });
  });
});
