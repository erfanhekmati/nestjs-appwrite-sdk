import {
  Body,
  Controller,
  Get,
  HttpCode,
  type INestApplication,
  Module,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { Request, Response } from 'express';
import type { Models } from 'node-appwrite';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AppwriteAuthGuard,
  AppwriteExceptionFilter,
  AppwriteModule,
  AppwriteSessionService,
  CurrentUser,
  Public,
  appendSetCookie,
  serializeCookie,
} from '../src/index.js';
import { resolveCookieOptions } from '../src/http/cookies.js';
import { FakeAppwrite } from '../src/testing/index.js';

@Controller('auth')
class AuthController {
  constructor(private readonly sessions: AppwriteSessionService) {}

  @Public()
  @Post('login')
  login(
    @Req() req: Request,
    @Body() body: { email: string; password: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.sessions.signInWithPassword(req, body, res);
  }

  @Public()
  @Post('login/server')
  loginWithoutCookie(@Req() req: Request, @Body() body: { email: string; password: string }) {
    return this.sessions.signInWithPassword(req, body);
  }

  @Public()
  @Post('token')
  token(
    @Req() req: Request,
    @Body() body: { userId: string; secret: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.sessions.signInWithToken(req, body, res);
  }

  @Public()
  @Post('logout')
  @HttpCode(204)
  logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.sessions.signOut(req, res);
  }

  @Public()
  @Get('oauth')
  async oauth(@Res({ passthrough: true }) res: Response) {
    const url = await this.sessions.createOAuthUrl(res, {
      provider: 'github',
      callbackUrl: 'https://api.example.com/auth/oauth/callback',
      scopes: ['read:user'],
    });
    return { url };
  }

  @Public()
  @Get('oauth/callback')
  callback(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.sessions.completeOAuth(req, res);
  }

  @Get('me')
  me(@CurrentUser() user: Models.User) {
    return { id: user.$id };
  }
}

describe('AppwriteSessionService', () => {
  let fake: FakeAppwrite;
  let app: INestApplication;
  const server = () => app.getHttpServer();
  const cookieName = () => `a_session_${fake.projectId}`;
  const stateCookie = () => `a_oauth_state_${fake.projectId}`;

  beforeAll(async () => {
    fake = await FakeAppwrite.start();

    @Module({
      imports: [AppwriteModule.forRoot(fake.moduleOptions())],
      controllers: [AuthController],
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
    fake.addUser({ $id: 'ana', email: 'ana@example.com' }, { password: 'correct horse' });
  });

  const cookiesOf = (res: request.Response): string[] => {
    const value = res.headers['set-cookie'] as unknown;
    return Array.isArray(value) ? value : value ? [String(value)] : [];
  };
  const sessionCookie = (res: request.Response) =>
    cookiesOf(res).find((c) => c.startsWith(`${cookieName()}=`));
  const valueOf = (cookie: string | undefined) => cookie?.split(';')[0];

  const login = () =>
    request(server())
      .post('/auth/login')
      .send({ email: 'ana@example.com', password: 'correct horse' });

  it('signs in, sets a hardened cookie and hides the secret', async () => {
    const res = await login().expect(201);
    const cookie = sessionCookie(res);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Path=\//);
    expect(cookie).toMatch(/Expires=/);
    expect(res.body.secret).toBe('');
    expect(res.body.userId).toBe('ana');

    await request(server())
      .get('/auth/me')
      .set('Cookie', valueOf(cookie)!)
      .expect(200, { id: 'ana' });
  });

  it('forwards the user agent when it creates the session', async () => {
    await login().set('User-Agent', 'Browser/9').expect(201);
    const call = fake.requests.find((r) => r.path === '/account/sessions/email');
    expect(call?.headers['x-forwarded-user-agent']).toBe('Browser/9');
    expect(call?.headers['x-appwrite-key']).toBe(fake.apiKey);
  });

  it('returns the full session when no response is given', async () => {
    const res = await request(server())
      .post('/auth/login/server')
      .send({ email: 'ana@example.com', password: 'correct horse' })
      .expect(201);
    expect(res.body.secret).not.toBe('');
    expect(sessionCookie(res)).toBeUndefined();
  });

  it('answers a wrong password with 401', async () => {
    const res = await request(server())
      .post('/auth/login')
      .send({ email: 'ana@example.com', password: 'wrong' })
      .expect(401);
    expect(res.body.appwriteType).toBe('user_invalid_credentials');
  });

  it('rejects a cross-site login form (login CSRF) before calling Appwrite', async () => {
    await login().set('Sec-Fetch-Site', 'cross-site').expect(403);
    expect(fake.requests).toHaveLength(0);
  });

  it('ends the previous session when the browser signs in again', async () => {
    const old = fake.createSession('ana', 'old-session');
    await login().set('Cookie', `${cookieName()}=${old}`).expect(201);
    await request(server()).get('/auth/me').set('Cookie', `${cookieName()}=${old}`).expect(401);
  });

  it('signs out: deletes the session and clears the cookie', async () => {
    const cookie = valueOf(sessionCookie(await login()))!;
    const res = await request(server()).post('/auth/logout').set('Cookie', cookie).expect(204);
    expect(sessionCookie(res)).toMatch(/Max-Age=0/);
    await request(server()).get('/auth/me').set('Cookie', cookie).expect(401);
    // Idempotent, with or without a session.
    await request(server()).post('/auth/logout').set('Cookie', cookie).expect(204);
    await request(server()).post('/auth/logout').expect(204);
  });

  it('limits failed sign-ins per IP address and account', async () => {
    fake.addUser({ $id: 'ben', email: 'ben@example.com' }, { password: 'right' });
    const attempt = (password: string) =>
      request(server()).post('/auth/login').send({ email: 'BEN@example.com', password });
    for (let i = 0; i < 10; i++) await attempt('wrong').expect(401);
    const blocked = await attempt('right').expect(429);
    expect(blocked.body.message).toMatch(/Too many failed sign-in attempts/);
    expect(blocked.body.retryAfter).toBeGreaterThan(0);
    const calls = fake.requests.filter((r) => r.path === '/account/sessions/email');
    expect(calls).toHaveLength(10);
    // Other accounts from the same address still work.
    await login().expect(201);
  });

  it('signs in with a one-time token', async () => {
    const secret = fake.createToken('ana');
    const res = await request(server())
      .post('/auth/token')
      .send({ userId: 'ana', secret })
      .expect(201);
    expect(sessionCookie(res)).toBeDefined();
  });

  describe('OAuth2', () => {
    async function start() {
      const res = await request(server()).get('/auth/oauth').expect(200);
      const state = cookiesOf(res).find((c) => c.startsWith(`${stateCookie()}=`));
      const provider = new URL(res.body.url as string);
      const success = new URL(provider.searchParams.get('success')!);
      return { res, state, provider, success };
    }

    it('sends the user to the provider with a state bound to this browser', async () => {
      const { state, provider, success } = await start();
      expect(provider.origin).toBe('https://oauth.fake');
      expect(provider.searchParams.getAll('scope')).toEqual(['read:user']);
      expect(success.origin + success.pathname).toBe('https://api.example.com/auth/oauth/callback');
      expect(state).toMatch(/HttpOnly/);
      expect(state).toMatch(/Max-Age=600/);
      expect(valueOf(state)).toBe(`${stateCookie()}=${success.searchParams.get('state')}`);
    });

    it('completes sign-in on the callback when the state matches', async () => {
      const { state, success } = await start();
      const secret = fake.createToken('ana');
      const res = await request(server())
        .get('/auth/oauth/callback')
        .query({ state: success.searchParams.get('state'), userId: 'ana', secret })
        .set('Cookie', valueOf(state)!)
        .expect(200);
      expect(sessionCookie(res)).toBeDefined();
      expect(res.body.providerAccessToken).toBe('');
      // The state cookie is cleared, so the link cannot be used twice.
      expect(cookiesOf(res).find((c) => c.startsWith(`${stateCookie()}=`))).toMatch(/Max-Age=0/);
    });

    it('rejects a callback link that did not start in this browser', async () => {
      const { state, success } = await start();
      const secret = fake.createToken('ana');
      await request(server())
        .get('/auth/oauth/callback')
        .query({ state: success.searchParams.get('state'), userId: 'ana', secret })
        .expect(403);
      await request(server())
        .get('/auth/oauth/callback')
        .query({ state: 'forged', userId: 'ana', secret })
        .set('Cookie', valueOf(state)!)
        .expect(403);
      expect(fake.requests.some((r) => r.path === '/account/sessions/token')).toBe(false);
    });

    it('answers a failed provider sign-in with 400', async () => {
      const { state, success } = await start();
      await request(server())
        .get('/auth/oauth/callback')
        .query({ state: success.searchParams.get('state') })
        .set('Cookie', valueOf(state)!)
        .expect(400);
    });
  });
});

describe('cookies', () => {
  const options = resolveCookieOptions({}, 'test');

  it('serializes with safe defaults and encodes the value', () => {
    expect(serializeCookie('s', 'a b;c', { ...options, maxAge: 10 })).toBe(
      's=a%20b%3Bc; Path=/; Max-Age=10; HttpOnly; Secure; SameSite=Lax',
    );
  });

  it('rejects unsafe cookie options', () => {
    expect(() => resolveCookieOptions({ sameSite: 'none', secure: false }, 'test')).toThrow(
      /secure/,
    );
    expect(() => resolveCookieOptions({ domain: 'evil.com; Path=/' }, 'test')).toThrow(/domain/);
    expect(() => resolveCookieOptions({ path: '/a; HttpOnly' }, 'test')).toThrow(/path/);
    expect(() => serializeCookie('bad name', 'x', options)).toThrow(/cookie name/);
  });

  it('appends Set-Cookie on Express, Fastify and plain Node.js responses', () => {
    const express: string[] = [];
    appendSetCookie({ append: (_n, v) => express.push(v) }, 'a=1');
    expect(express).toEqual(['a=1']);

    const fastify: string[] = [];
    appendSetCookie({ header: (_n, v) => fastify.push(v), raw: {} }, 'b=2');
    expect(fastify).toEqual(['b=2']);

    const headers: Record<string, unknown> = { 'set-cookie': 'x=0' };
    appendSetCookie(
      {
        getHeader: (n) => headers[n.toLowerCase()],
        setHeader: (n, v) => {
          headers[n.toLowerCase()] = v;
        },
      },
      'c=3',
    );
    expect(headers['set-cookie']).toEqual(['x=0', 'c=3']);
  });
});

describe('AttemptLimiter', () => {
  it('blocks after maxFailures, per account and per IP, until the window ends', async () => {
    const { AttemptLimiter } = await import('../src/session/rate-limit/attempt-limiter.js');
    let now = 0;
    const limiter = new AttemptLimiter(
      { enabled: true, maxFailures: 2, windowMs: 1000 },
      () => now,
    );
    const attempt = (ip: string, account: string) => limiter.reserve(ip, account);
    expect(attempt('1.1.1.1', 'a').allowed).toBe(true);
    expect(attempt('1.1.1.1', 'A ').allowed).toBe(true);
    expect(attempt('1.1.1.1', 'a')).toEqual({ allowed: false, retryAfter: 1 });
    expect(attempt('2.2.2.2', 'a').allowed).toBe(true);
    for (const account of ['b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'])
      expect(attempt('1.1.1.1', account).allowed).toBe(true);
    // 10 failures from one address block it for every account (5 x maxFailures).
    expect(attempt('1.1.1.1', 'new').allowed).toBe(false);
    now = 1000;
    expect(attempt('1.1.1.1', 'a').allowed).toBe(true);
  });

  it('counts an account across addresses only when asked to', async () => {
    const { AttemptLimiter } = await import('../src/session/rate-limit/attempt-limiter.js');
    const limiter = new AttemptLimiter({ enabled: true, maxFailures: 1, windowMs: 1000 });
    expect(limiter.reserve('1.1.1.1', 'a', { perAccount: true }).allowed).toBe(true);
    expect(limiter.reserve('2.2.2.2', 'a', { perAccount: true }).allowed).toBe(false);
    expect(limiter.reserve('2.2.2.2', 'a').allowed).toBe(true);
  });

  it('takes an attempt back once, and never out of a later window', async () => {
    const { AttemptLimiter } = await import('../src/session/rate-limit/attempt-limiter.js');
    let now = 0;
    const limiter = new AttemptLimiter(
      { enabled: true, maxFailures: 2, windowMs: 1000 },
      () => now,
    );
    const reserve = () => {
      const attempt = limiter.reserve('ip', 'a');
      if (!attempt.allowed) throw new Error('refused');
      return attempt;
    };
    reserve();
    const second = reserve();
    second.refund();
    second.refund();
    const slow = reserve();
    expect(() => reserve()).toThrow('refused');

    now = 1000;
    reserve();
    reserve();
    slow.refund();
    expect(() => reserve()).toThrow('refused');
  });

  it('can be turned off', async () => {
    const { AttemptLimiter, resolveSignInLimit } =
      await import('../src/session/rate-limit/attempt-limiter.js');
    const limiter = new AttemptLimiter(resolveSignInLimit(false, 'test'));
    for (let i = 0; i < 100; i++) {
      expect(limiter.reserve('ip', 'a', { perAccount: true }).allowed).toBe(true);
    }
    expect(() => resolveSignInLimit({ maxFailures: 0 }, 'test')).toThrow(/maxFailures/);
  });
});
