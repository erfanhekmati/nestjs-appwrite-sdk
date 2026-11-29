/** Cookie settings, cross-origin settings, limits and trustProxy. */
import { Body, Controller, Get, HttpCode, type INestApplication, Post } from '@nestjs/common';
import {
  type AppwriteAuthFlow,
  AuthFlow,
  CurrentUser,
  type AppwriteModuleOptions,
  Public,
} from '../../src/index.js';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bootApp,
  createUser,
  deleteCreatedUsers,
  env,
  type Person,
  track,
  users,
} from './support/app.js';

@Controller()
class Routes {
  @Public()
  @Post('sign-in')
  signIn(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: Person) {
    return flow.signInWithPassword({ email: body.email, password: body.password });
  }

  @Public()
  @Post('app/sign-in')
  appSignIn(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: Person) {
    return flow.signInWithPassword(
      { email: body.email, password: body.password },
      { cookie: false },
    );
  }

  @Post('sign-out')
  @HttpCode(204)
  signOut(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.signOut();
  }

  @Public()
  @Post('sign-up')
  signUp(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: any) {
    return flow.signUp(body);
  }

  @Public()
  @Post('guest')
  guest(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.signInAsGuest();
  }

  @Public()
  @Post('recovery')
  @HttpCode(204)
  recovery(@AuthFlow() flow: AppwriteAuthFlow, @Body('email') email: string) {
    return flow.sendRecoveryCode(email);
  }

  @Post('verify-email')
  @HttpCode(204)
  verifyEmail(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.sendEmailVerification({ url: 'http://localhost:3000/verify' });
  }

  @Get('me')
  me(@CurrentUser('$id') id: string) {
    return { id };
  }

  @Post('write')
  @HttpCode(204)
  write() {}
}

const apps: INestApplication[] = [];
const boot = async (module: Partial<AppwriteModuleOptions> = {}) => {
  const app = await bootApp({ controllers: [Routes], module });
  apps.push(app);
  return { app, http: () => request(app.getHttpServer()) };
};

afterAll(async () => {
  await deleteCreatedUsers();
  for (const app of apps) await app.close();
});

const cookiesOf = (res: request.Response): string[] =>
  ([] as string[]).concat(res.headers['set-cookie'] ?? []);
const pair = (res: request.Response) => cookiesOf(res)[0]!.split(';')[0]!;
const address = () => `suite-${randomBytes(6).toString('hex')}@example.com`;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const evil = { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' };
const friend = { Origin: 'https://app.example.com', 'Sec-Fetch-Site': 'cross-site' };

describe('cookie settings', () => {
  it('uses domain, path, secure and sameSite, also when clearing', async () => {
    const { http } = await boot({
      cookie: { domain: 'example.com', path: '/api', secure: false, sameSite: 'strict' },
    });
    const person = await createUser();
    const res = await http().post('/sign-in').send(person).expect(201);
    const check = (cookie: string) => {
      expect(cookie).toContain('Domain=example.com');
      expect(cookie).toContain('Path=/api');
      expect(cookie).toContain('SameSite=Strict');
      expect(cookie).toContain('HttpOnly');
      expect(cookie).not.toContain('Secure');
    };
    check(cookiesOf(res)[0]!);
    const out = await http().post('/sign-out').set('Cookie', pair(res)).expect(204);
    check(cookiesOf(out)[0]!);
    expect(cookiesOf(out)[0]).toContain('Max-Age=0');
  });

  it('sameSite none', async () => {
    const { http } = await boot({ cookie: { sameSite: 'none' } });
    const res = await http()
      .post('/sign-in')
      .send(await createUser())
      .expect(201);
    expect(cookiesOf(res)[0]).toMatch(/Secure; SameSite=None/);
  });

  it('refuses sameSite none without secure at startup', async () => {
    await expect(boot({ cookie: { sameSite: 'none', secure: false } })).rejects.toThrow(/secure/);
  });

  it('a custom sessionCookieName is set and read', async () => {
    const { http } = await boot({ sessionCookieName: 'sid' });
    const person = await createUser();
    const res = await http().post('/sign-in').send(person).expect(201);
    expect(pair(res)).toMatch(/^sid=/);
    await http().get('/me').set('Cookie', pair(res)).expect(200);
    const secret = pair(res).slice('sid='.length);
    await http().get('/me').set('Cookie', `a_session_${env.projectId}=${secret}`).expect(401);
  });

  it('sessionCookieName false reads and sets no cookie', async () => {
    const { http } = await boot({ sessionCookieName: false });
    const person = await createUser();
    await http().post('/sign-in').send(person).expect(500);
    const res = await http().post('/app/sign-in').send(person).expect(201);
    expect(cookiesOf(res)).toHaveLength(0);
    await http().get('/me').set('X-Appwrite-Session', res.body.secret).expect(200);
    await http()
      .get('/me')
      .set('Cookie', `a_session_${env.projectId}=${res.body.secret}`)
      .expect(401);
  });
});

describe('cross-origin settings', () => {
  it('csrf.trustedOrigins lets your own frontend in, and nobody else', async () => {
    const { http } = await boot({ csrf: { trustedOrigins: ['https://app.example.com'] } });
    const person = await createUser();
    const res = await http().post('/sign-in').set(friend).send(person).expect(201);
    await http().post('/write').set('Cookie', pair(res)).set(friend).expect(204);
    await http().post('/write').set('Cookie', pair(res)).set(evil).expect(403);
    await http().post('/sign-in').set(evil).send(person).expect(403);
  });

  it('csrf false turns the check off', async () => {
    const { http } = await boot({ csrf: false });
    const res = await http()
      .post('/sign-in')
      .set(evil)
      .send(await createUser())
      .expect(201);
    await http().post('/write').set('Cookie', pair(res)).set(evil).expect(204);
  });
});

describe('signInLimit', () => {
  it('uses maxFailures and windowMs', async () => {
    const { http } = await boot({ signInLimit: { maxFailures: 3, windowMs: 4000 } });
    const person = await createUser();
    const wrong = { email: person.email, password: 'not-the-password' };
    for (let i = 0; i < 3; i++) await http().post('/sign-in').send(wrong).expect(401);
    const blocked = await http().post('/sign-in').send(person).expect(429);
    expect(blocked.body.retryAfter).toBeGreaterThan(0);
    await wait(4200);
    await http().post('/sign-in').send(person).expect(201);
  });

  it('false turns it off', async () => {
    const { http } = await boot({ signInLimit: false });
    const person = await createUser();
    const wrong = { email: person.email, password: 'not-the-password' };
    for (let i = 0; i < 13; i++) await http().post('/sign-in').send(wrong).expect(401);
  });
});

describe('accountLimit', () => {
  it('limits recovery and verification mail per recipient', async () => {
    const { http } = await boot({ accountLimit: { maxSends: 2, windowMs: 4000 } });
    const person = await createUser();
    const session = await http().post('/app/sign-in').send(person).expect(201);
    await http().post('/recovery').send({ email: person.email }).expect(204);
    await http().post('/verify-email').set('X-Appwrite-Session', session.body.secret).expect(204);
    await http().post('/recovery').send({ email: person.email }).expect(429);
    await http().post('/recovery').send({ email: address() }).expect(204);
    await wait(4200);
    await http().post('/recovery').send({ email: person.email }).expect(204);
  });

  it('limits sign-ups and guests together', async () => {
    const { http } = await boot({ accountLimit: { maxSignUps: 2 } });
    const body = () => ({ email: address(), password: 'Aa1!-long-enough-password' });
    track((await http().post('/sign-up').send(body()).expect(201)).body.userId);
    track((await http().post('/guest').expect(201)).body.userId);
    await http().post('/sign-up').send(body()).expect(429);
    await http().post('/guest').expect(429);
  });

  it('false turns it off', async () => {
    const { http } = await boot({ accountLimit: false });
    const email = address();
    for (let i = 0; i < 7; i++) await http().post('/recovery').send({ email }).expect(204);
  });
});

describe('what a session records about the caller', () => {
  const firefox =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0';
  const caller = '203.0.113.7';

  const signInFrom = async (trustProxy: boolean) => {
    const { app, http } = await boot({ trustProxy });
    app.getHttpAdapter().getInstance().set('trust proxy', true);
    const person = await createUser();
    await http()
      .post('/sign-in')
      .set('User-Agent', firefox)
      .set('X-Forwarded-For', caller)
      .send(person)
      .expect(201);
    return (await users().listSessions({ userId: person.id })).sessions[0]!;
  };

  it('records the browser', async () => {
    expect((await signInFrom(false)).clientName).toBe('Firefox');
  });

  it('does not take the caller address without trustProxy', async () => {
    expect((await signInFrom(false)).ip).not.toBe(caller);
  });

  describe('with trustProxy', () => {
    // Signed in here, so that a failed sign-in is reported instead of counting as expected.
    let session: Awaited<ReturnType<typeof signInFrom>>;
    beforeAll(async () => {
      session = await signInFrom(true);
    });

    // Known failure on Appwrite 2.7.4: trustProxy has no effect. The SDK sends the address
    // as X-Forwarded-IP, which the server never reads. Once this "fails", the server does.
    it.fails('known on 2.7.4: records the caller address', () => {
      expect(session.ip).toBe(caller);
    });
  });
});
