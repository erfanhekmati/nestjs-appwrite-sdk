import {
  Body,
  Controller,
  Get,
  type INestApplication,
  Module,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { Request, Response } from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AppwriteExceptionFilter,
  AppwriteModule,
  AppwriteSessionService,
} from '../../src/index.js';
import { FakeAppwrite } from '../../src/testing/index.js';

@Controller('auth')
class AuthController {
  constructor(private readonly sessions: AppwriteSessionService) {}

  @Post('login')
  login(@Req() req: Request, @Body() body: { email: string; password: string }) {
    return this.sessions.signInWithPassword(req, body);
  }

  @Post('token')
  token(@Req() req: Request, @Body() body: { userId: string; secret: string }) {
    return this.sessions.signInWithToken(req, body);
  }

  @Get('callback')
  callback(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.sessions.completeOAuth(req, res);
  }
}

describe('signInLimit', () => {
  let fake: FakeAppwrite;
  let app: INestApplication;

  beforeAll(async () => {
    fake = await FakeAppwrite.start();
  });

  afterAll(async () => {
    await fake?.close();
  });

  // The counts live in the app, so every test gets a new one.
  beforeEach(async () => {
    fake.reset();
    fake.addUser({ $id: 'ana', email: 'ana@example.com' }, { password: 'right' });
    fake.addUser({ $id: 'ben', email: 'ben@example.com' }, { password: 'right' });

    @Module({
      imports: [AppwriteModule.forRoot(fake.moduleOptions())],
      controllers: [AuthController],
      providers: [{ provide: APP_FILTER, useClass: AppwriteExceptionFilter }],
    })
    class AppModule {}

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    // So that a test can choose its IP address with X-Forwarded-For.
    app.getHttpAdapter().getInstance().set('trust proxy', true);
    await app.listen(0);
  });

  afterEach(async () => {
    await app?.close();
  });

  const login = (password: string, email = 'ana@example.com') =>
    request(app.getHttpServer()).post('/auth/login').send({ email, password });

  const token = (secret: string, ip: string, userId: unknown = 'ana') =>
    request(app.getHttpServer())
      .post('/auth/token')
      .set('X-Forwarded-For', ip)
      .send({ userId, secret });

  /** A callback whose state cookie the caller made up, as any client can. */
  const callback = (secret: string, ip: string) =>
    request(app.getHttpServer())
      .get('/auth/callback')
      .query({ state: 'mine', userId: 'ana', secret })
      .set('Cookie', `a_oauth_state_${fake.projectId}=mine`)
      .set('X-Forwarded-For', ip);

  const calls = (path: string) => fake.requests.filter((r) => r.path === path).length;
  const passwordCalls = () => calls('/account/sessions/email');
  const tokenCalls = () => calls('/account/sessions/token');

  const countStatuses = (responses: { status: number }[]) =>
    responses.reduce<Record<number, number>>((counts, { status }) => {
      counts[status] = (counts[status] ?? 0) + 1;
      return counts;
    }, {});

  const times = <T>(count: number, make: (index: number) => T): T[] =>
    Array.from({ length: count }, (_, index) => make(index));

  async function failTimes(count: number): Promise<void> {
    for (let i = 0; i < count; i++) await login('wrong').expect(401);
  }

  describe('passwords', () => {
    it('stops parallel guesses at the limit', async () => {
      const responses = await Promise.all(times(200, () => login('wrong')));

      expect(countStatuses(responses)).toEqual({ 401: 10, 429: 190 });
      expect(passwordCalls()).toBe(10);
    });

    it('stops parallel guesses across accounts at the limit of the address', async () => {
      const responses = await Promise.all(
        times(200, (i) => login('wrong', `user${i}@example.com`)),
      );

      expect(countStatuses(responses)).toEqual({ 401: 50, 429: 150 });
      expect(passwordCalls()).toBe(50);
    });

    it.each([
      ['an outage', 503, 'general_unknown'],
      ['a rate limit of Appwrite', 429, 'general_rate_limit_exceeded'],
      ['an unknown API key', 401, 'user_unauthorized'],
      ['an API key without the scope', 401, 'general_unauthorized_scope'],
      ['an expired API key', 401, 'project_key_expired'],
    ])('does not count %s', async (_name, status, type) => {
      fake.fail({ path: '/account/sessions/email', status, type, times: 60 });
      for (let i = 0; i < 60; i++) {
        const res = await login('right');
        expect(res.body.message).not.toMatch(/Too many/);
      }

      await failTimes(10);
      await login('wrong').expect(429);
    });

    it('does not count correct sign-ins', async () => {
      for (let i = 0; i < 60; i++) await login('right').expect(201);
    });

    it('clears the failures of an account after a correct sign-in', async () => {
      await failTimes(9);
      await login('right').expect(201);

      await failTimes(10);
      await login('wrong').expect(429);
    });

    it('does not let other addresses lock an account', async () => {
      for (let i = 0; i < 25; i++) {
        await login('wrong').set('X-Forwarded-For', `10.0.0.${i}`).expect(401);
      }
      await login('right').set('X-Forwarded-For', '10.0.1.1').expect(201);
    });
  });

  describe('one-time codes', () => {
    it('gives no more guesses to a caller that changes address', async () => {
      fake.createToken('ana', '123456');
      for (let i = 0; i < 10; i++) await token('000000', `10.0.0.${i}`).expect(401);

      await token('123456', '10.0.1.1').expect(429);
      expect(tokenCalls()).toBe(10);
    });

    it('stops parallel guesses from many addresses at the limit', async () => {
      const responses = await Promise.all(times(100, (i) => token('000000', `10.0.0.${i}`)));

      expect(countStatuses(responses)).toEqual({ 401: 10, 429: 90 });
      expect(tokenCalls()).toBe(10);
    });

    it('counts guesses made through the OAuth2 callback too', async () => {
      for (let i = 0; i < 10; i++) await callback('000000', `10.0.0.${i}`).expect(401);

      await callback('000000', '10.0.1.1').expect(429);
      await token('000000', '10.0.1.2').expect(429);
      expect(tokenCalls()).toBe(10);
    });

    it('counts a code padded to look like a long secret', async () => {
      const padded = `000000${' '.repeat(40)}`;
      for (let i = 0; i < 10; i++) await token(padded, `10.0.0.${i}`).expect(401);

      await token(padded, '10.0.1.1').expect(429);
    });

    it('does not lock magic links and OAuth2, whose secrets cannot be guessed', async () => {
      for (let i = 0; i < 10; i++) await token('000000', `10.0.0.${i}`).expect(401);
      const link = fake.createToken('ana', 'a1'.repeat(32));

      await token(link, '10.0.1.1').expect(201);
    });

    it('keeps users apart', async () => {
      for (let i = 0; i < 10; i++) await token('000000', `10.0.0.${i}`).expect(401);
      fake.createToken('ben', '654321');

      await token('654321', '10.0.1.1', 'ben').expect(201);
    });

    it('keeps counting failures against a user after one correct code', async () => {
      for (let i = 0; i < 9; i++) await token('000000', `10.0.0.${i}`).expect(401);
      fake.createToken('ana', '123456');
      await token('123456', '10.0.1.1').expect(201);

      await token('000000', '10.0.1.2').expect(401);
      await token('000000', '10.0.1.3').expect(429);
    });

    it('answers a userId that is not text without failing', async () => {
      await token('000000', '10.0.0.1', 7).expect(401);
    });
  });
});
