import {
  Body,
  Controller,
  Get,
  HttpCode,
  type INestApplication,
  Module,
  Post,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type AppwriteAuthFlow,
  AppwriteAuthGuard,
  AppwriteExceptionFilter,
  AppwriteModule,
  AuthFlow,
  Public,
  RequireVerifiedEmail,
} from '../../src/index.js';
import { FakeAppwrite } from '../../src/testing/index.js';

const resetUrl = 'https://app.example.com/reset';
const verifyUrl = 'https://app.example.com/verify';

@Controller('auth')
class AccountController {
  @Public()
  @Post('sign-in')
  signIn(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: { email: string; password: string }) {
    return flow.signInWithPassword(body, { cookie: false });
  }

  @Post('verification')
  @HttpCode(204)
  sendVerification(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.sendEmailVerification({ url: verifyUrl });
  }

  /** No guard checks this route, so only the method itself does. */
  @Public()
  @Post('verification/unguarded')
  @HttpCode(204)
  sendUnguarded(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.sendEmailVerification({ url: verifyUrl });
  }

  @Public()
  @Post('verification/complete')
  @HttpCode(204)
  completeVerification(
    @AuthFlow() flow: AppwriteAuthFlow,
    @Body() body: { userId: string; secret: string },
  ) {
    return flow.completeEmailVerification(body);
  }

  @Public()
  @Post('recovery/link')
  @HttpCode(204)
  sendLink(@AuthFlow() flow: AppwriteAuthFlow, @Body('email') email: string) {
    return flow.sendRecoveryLink({ email, url: resetUrl });
  }

  @Public()
  @Post('recovery/link/complete')
  @HttpCode(204)
  completeLink(
    @AuthFlow() flow: AppwriteAuthFlow,
    @Body() body: { userId: string; secret: string; password: string },
  ) {
    return flow.completeRecovery(body);
  }

  @Public()
  @Post('recovery/code')
  @HttpCode(204)
  sendCode(@AuthFlow() flow: AppwriteAuthFlow, @Body('email') email: string) {
    return flow.sendRecoveryCode(email);
  }

  @Public()
  @Post('recovery/code/complete')
  @HttpCode(204)
  completeCode(
    @AuthFlow() flow: AppwriteAuthFlow,
    @Body() body: { email: string; code: string; password: string },
  ) {
    return flow.completeRecoveryWithCode(body);
  }

  @Get('me')
  me() {
    return {};
  }

  @RequireVerifiedEmail()
  @Get('verified')
  verified() {
    return {};
  }
}

describe('account flows', () => {
  let fake: FakeAppwrite;
  let app: INestApplication;
  const newPassword = 'a new long password';

  beforeAll(async () => {
    fake = await FakeAppwrite.start();
  });

  afterAll(() => fake.close());

  // The limits live in the app, so every test gets a new one.
  beforeEach(async () => {
    fake.reset();
    fake.addUser(
      { $id: 'ana', email: 'ana@example.com', emailVerification: false },
      { password: 'the old password' },
    );

    @Module({
      imports: [
        AppwriteModule.forRoot({
          ...fake.moduleOptions(),
          auth: { cacheTtl: 60_000 },
          accountLimit: { maxSends: 3 },
        }),
      ],
      controllers: [AccountController],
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
  const get = (path: string, session: string) =>
    request(app.getHttpServer()).get(`/auth/${path}`).set('X-Appwrite-Session', session);

  const calls = (method: string, path: string) =>
    fake.requests.filter((r) => r.method === method && r.path === path);
  const codeChecks = () => calls('PUT', '/account/recovery/otp');

  /** Everything a caller can see, apart from the time. */
  const visible = ({ status, headers, text }: request.Response) => {
    const { date: _date, ...rest } = headers;
    return { status, headers: rest, text };
  };

  const completeCode = (email: string, code: string, password = newPassword) =>
    post('recovery/code/complete', { email, code, password });

  describe('email verification', () => {
    const send = (session: string) => post('verification').set('X-Appwrite-Session', session);

    it('sends the signed-in user a link and returns nothing', async () => {
      const res = await send(fake.createSession('ana')).expect(204);

      expect(res.text).toBe('');
      expect(fake.emails).toMatchObject([{ type: 'verification', to: 'ana@example.com' }]);
      expect(fake.emails[0]!.url).toContain(`${verifyUrl}?userId=ana&secret=`);
    });

    it('needs a signed-in user', async () => {
      await post('verification').expect(401);

      expect(fake.requests).toEqual([]);
    });

    it('limits the messages to one address', async () => {
      const session = fake.createSession('ana');
      for (let i = 0; i < 3; i++) await send(session).expect(204);

      const res = await send(session).expect(429);

      expect(res.body.retryAfter).toBeGreaterThan(0);
      expect(fake.emails).toHaveLength(3);
    });

    it('verifies without the API key, and the user passes at once despite the cache', async () => {
      const session = fake.createSession('ana');
      await get('verified', session).expect(403);
      await send(session).expect(204);
      const { userId, secret } = fake.emails[0]!;

      await post('verification/complete', { userId, secret }).expect(204);

      await get('verified', session).expect(200);
      const [completion] = calls('PUT', '/account/verifications/email');
      expect(completion!.headers).not.toHaveProperty('x-appwrite-key');
    });

    it('refuses a wrong secret', async () => {
      const res = await post('verification/complete', { userId: 'ana', secret: 'no' }).expect(401);

      expect(res.body.appwriteType).toBe('user_invalid_token');
    });
  });

  describe.each([
    ['recovery/link', '/account/recovery', 'recovery'],
    ['recovery/code', '/account/recovery/otp', 'recoveryCode'],
  ] as const)('sending through %s', (route, path, type) => {
    const send = (email: unknown) => post(route, { email });

    it('answers known and unknown addresses identically, with nothing in the body', async () => {
      const known = await send('ana@example.com').expect(204);
      const unknown = await send('nobody@example.com').expect(204);

      expect(visible(unknown)).toEqual(visible(known));
      expect(known.text).toBe('');
      expect(fake.emails).toMatchObject([{ type, to: 'ana@example.com' }]);
    });

    it('limits each address, whether or not it has an account', async () => {
      for (const email of ['ana@example.com', 'nobody@example.com']) {
        for (let i = 0; i < 3; i++) await send(email).expect(204);
        await send(`  ${email.toUpperCase()} `).expect(429);
      }

      expect(calls('POST', path)).toHaveLength(6);
    });

    it.each(['user_not_found', 'user_blocked'])('does not report %s', async (error) => {
      fake.fail({ path, status: error === 'user_blocked' ? 401 : 404, type: error });

      await send('ana@example.com').expect(204);
    });

    it('reports other failures', async () => {
      fake.fail({ path, status: 503, type: 'general_smtp_disabled' });

      await send('ana@example.com').expect(502);
    });

    it.each([undefined, '', '   ', ['ana@example.com'], 7])(
      'refuses the email %o before calling Appwrite',
      async (email) => {
        await send(email).expect(400);

        expect(fake.requests).toEqual([]);
      },
    );
  });

  describe('recovery by link', () => {
    it('resets the password without the API key and ends the cached session', async () => {
      const session = fake.createSession('ana');
      await get('me', session).expect(200);
      await post('recovery/link', { email: 'ana@example.com' }).expect(204);
      const { userId, secret } = fake.emails[0]!;

      await post('recovery/link/complete', { userId, secret, password: newPassword }).expect(204);

      await get('me', session).expect(401);
      await post('sign-in', { email: 'ana@example.com', password: newPassword }).expect(201);
      const [completion] = calls('PUT', '/account/recovery');
      expect(completion!.headers).not.toHaveProperty('x-appwrite-key');
    });

    it('passes on why Appwrite refused', async () => {
      const res = await post('recovery/link/complete', {
        userId: 'ana',
        secret: 'no',
        password: newPassword,
      }).expect(401);

      expect(res.body.appwriteType).toBe('user_invalid_token');
    });

    it('sends Appwrite only the three fields', async () => {
      await post('recovery/link/complete', {
        userId: 'ana',
        secret: 'no',
        password: newPassword,
        labels: ['admin'],
      }).expect(401);

      expect(Object.keys(calls('PUT', '/account/recovery')[0]!.body).sort()).toEqual([
        'password',
        'secret',
        'userId',
      ]);
    });
  });

  describe('recovery by code', () => {
    it('resets the password from the email and code, and ends the cached session', async () => {
      const session = fake.createSession('ana');
      await get('me', session).expect(200);
      await post('recovery/code', { email: 'ana@example.com' }).expect(204);

      const res = await completeCode('  ANA@Example.com ', fake.recoveryCode).expect(204);

      expect(res.text).toBe('');
      await get('me', session).expect(401);
      await post('sign-in', { email: 'ana@example.com', password: newPassword }).expect(201);
    });

    it('looks the user up with the API key and completes without it', async () => {
      await completeCode('ana@example.com', '000000').expect(401);

      expect(calls('GET', '/users')[0]!.headers).toHaveProperty('x-appwrite-key');
      expect(codeChecks()[0]!.headers).not.toHaveProperty('x-appwrite-key');
      expect(codeChecks()[0]!.body).toEqual({
        userId: 'ana',
        secret: '000000',
        password: newPassword,
      });
    });

    it('takes the user from the email, not from a userId in the body', async () => {
      fake.addUser({ $id: 'ben', email: 'ben@example.com' });

      await post('recovery/code/complete', {
        email: 'ana@example.com',
        code: '000000',
        password: newPassword,
        userId: 'ben',
        secret: fake.recoveryCode,
      }).expect(401);

      expect(codeChecks()[0]!.body).toEqual({
        userId: 'ana',
        secret: '000000',
        password: newPassword,
      });
    });

    it('answers an unknown address like a wrong code', async () => {
      const wrongCode = await completeCode('ana@example.com', '000000').expect(401);
      const unknown = await completeCode('nobody@example.com', '000000').expect(401);

      expect(visible(unknown)).toEqual(visible(wrongCode));
      expect(unknown.body).toEqual({
        statusCode: 401,
        error: 'Unauthorized',
        message: 'Invalid token passed in the request.',
        appwriteType: 'user_invalid_token',
      });
    });

    it.each([
      ['a password Appwrite will not take', () => undefined, 'short'],
      [
        'the rate limit of Appwrite',
        () =>
          fake.fail({
            path: '/account/recovery/otp',
            status: 429,
            type: 'general_rate_limit_exceeded',
            times: 2,
          }),
        newPassword,
      ],
    ])('answers an unknown address alike for %s', async (_name, arrange, password) => {
      arrange();

      const known = await completeCode('ana@example.com', '000000', password);
      const unknown = await completeCode('nobody@example.com', '000000', password);

      expect(visible(unknown)).toEqual(visible(known));
      expect([400, 429]).toContain(known.status);
    });

    it('stands in a lasting made-up ID for an unknown address', async () => {
      await completeCode('nobody@example.com', '000000').expect(401);
      await completeCode('NOBODY@example.com', '111111').expect(401);
      await completeCode('other@example.com', '000000').expect(401);

      const [first, again, other] = codeChecks().map((r) => r.body.userId as string);
      expect(first).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9._-]{31,35}$/);
      expect(again).toBe(first);
      expect(other).not.toBe(first);
    });

    it.each(['ana@example.com', 'nobody@example.com'])(
      'gives %s no more guesses from other addresses',
      async (email) => {
        await post('recovery/code', { email }).expect(204);
        for (let i = 0; i < 10; i++) {
          await completeCode(email, '000000').set('X-Forwarded-For', `10.0.0.${i}`).expect(401);
        }

        await completeCode(email, fake.recoveryCode).set('X-Forwarded-For', '10.0.1.1').expect(429);
        expect(codeChecks()).toHaveLength(10);
      },
    );

    it('stops parallel guesses at the limit', async () => {
      const responses = await Promise.all(
        Array.from({ length: 60 }, (_, i) =>
          completeCode('ana@example.com', '000000').set('X-Forwarded-For', `10.0.0.${i}`),
        ),
      );

      expect(responses.filter((r) => r.status === 429)).toHaveLength(50);
      expect(codeChecks()).toHaveLength(10);
    });

    it.each([
      ['a password it refuses', 400, 'general_argument_invalid'],
      ['personal data in the password', 400, 'user_password_personal_data'],
      ['a password used before', 400, 'user_password_recently_used'],
      ['an outage', 503, 'general_unknown'],
      ['its own rate limit', 429, 'general_rate_limit_exceeded'],
    ])('does not count a guess when Appwrite reports %s', async (_name, status, type) => {
      await post('recovery/code', { email: 'ana@example.com' }).expect(204);
      fake.fail({ path: '/account/recovery/otp', status, type, times: 15 });
      for (let i = 0; i < 15; i++) {
        const res = await completeCode('ana@example.com', fake.recoveryCode);
        expect(res.body.message).not.toMatch(/Too many/);
      }

      await completeCode('ana@example.com', fake.recoveryCode).expect(204);
    });

    it('does not count a guess when the API key may not look users up', async () => {
      fake.fail({ path: '/users', status: 401, type: 'general_unauthorized_scope', times: 15 });
      for (let i = 0; i < 15; i++) await completeCode('ana@example.com', '000000').expect(502);

      await completeCode('ana@example.com', '000000').expect(401);
    });

    it('keeps its count apart from password sign-in', async () => {
      const signIn = (password: string) => post('sign-in', { email: 'ana@example.com', password });
      for (let i = 0; i < 10; i++) await signIn('wrong').expect(401);
      await signIn('the old password').expect(429);
      await post('recovery/code', { email: 'ana@example.com' }).expect(204);

      await completeCode('ana@example.com', fake.recoveryCode).expect(204);
    });

    it('needs an email, code and password', async () => {
      const res = await post('recovery/code/complete', { email: 'ana@example.com' }).expect(400);

      expect(res.body.message).toBe('A password reset needs email, code and password.');
      expect(fake.requests).toEqual([]);
    });
  });

  it.each([
    'verification/complete',
    'recovery/link',
    'recovery/link/complete',
    'recovery/code',
    'recovery/code/complete',
  ])('refuses a cross-origin POST to %s before calling Appwrite', async (route) => {
    await post(route, {
      email: 'ana@example.com',
      userId: 'ana',
      secret: 's',
      code: '1',
      password: newPassword,
    })
      .set('Sec-Fetch-Site', 'cross-site')
      .expect(403);

    expect(fake.requests).toEqual([]);
  });

  it.each(['verification', 'verification/unguarded'])(
    'refuses a cross-origin POST to %s that carries the session cookie',
    async (route) => {
      await post(route)
        .set('Cookie', `a_session_fake-project=${fake.createSession('ana')}`)
        .set('Sec-Fetch-Site', 'cross-site')
        .expect(403);

      expect(fake.requests).toEqual([]);
    },
  );
});
