import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  type INestApplication,
  Post,
  Redirect,
} from '@nestjs/common';
import {
  AllowPendingMfa,
  AppwriteAdmin,
  type AppwriteAuthFlow,
  AppwriteSession,
  AuthFlow,
  CurrentUser,
  OptionalAuth,
  Public,
} from '../../src/index.js';
import {
  Account,
  AuthenticationFactor,
  AuthenticatorType,
  ID,
  type Models,
  OAuthProvider,
  Project,
  ProjectOAuthProviderId,
} from 'node-appwrite';
import { createHmac, randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codeIn, linkIn, waitForMail } from './support/mail.js';
import { adminClient, bootApp, createUser, deleteCreatedUsers, env, track } from './support/app.js';

@Public()
@Controller('auth')
class AuthController {
  @Post('sign-in')
  signIn(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: { email: string; password: string }) {
    return flow.signInWithPassword(body);
  }

  @Post('app/sign-in')
  appSignIn(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: { email: string; password: string }) {
    return flow.signInWithPassword(body, { cookie: false });
  }

  @Post('app/sign-out')
  @HttpCode(204)
  appSignOut(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.signOut({ cookie: false });
  }

  @Post('sign-out')
  @HttpCode(204)
  signOut(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.signOut();
  }

  @Post('sign-up')
  signUp(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: any) {
    return flow.signUp(body);
  }

  @Post('guest')
  guest(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.signInAsGuest();
  }

  @Post('email-code')
  async emailCode(@AppwriteAdmin(Account) account: Account, @Body() body: { email: string }) {
    const token = await account.createEmailToken({ userId: ID.unique(), email: body.email });
    return { userId: token.userId };
  }

  @Post('magic-link')
  async magicLink(@AppwriteAdmin(Account) account: Account, @Body() body: { email: string }) {
    const token = await account.createMagicURLToken({
      userId: ID.unique(),
      email: body.email,
      url: 'http://localhost:3000/magic',
    });
    return { userId: token.userId };
  }

  @Post('token')
  token(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: { userId: string; secret: string }) {
    return flow.signInWithToken(body);
  }

  @Get('google')
  @Redirect()
  async google(@AuthFlow() flow: AppwriteAuthFlow) {
    const url = await flow.createOAuthUrl({
      provider: OAuthProvider.Google,
      callbackUrl: 'http://localhost:3000/auth/callback',
    });
    return { url };
  }

  @Get('callback')
  async callback(@AuthFlow() flow: AppwriteAuthFlow) {
    await flow.completeOAuth();
    return {};
  }
}

@Controller()
class AccountController {
  @Get('me')
  me(@CurrentUser() user: Models.User) {
    return { id: user.$id, email: user.email };
  }

  @Post('write')
  @HttpCode(204)
  write() {}

  @OptionalAuth()
  @Get('feed')
  feed(@CurrentUser() user?: Models.User) {
    return { id: user?.$id ?? null };
  }

  @Post('mfa/setup')
  async setup(@AppwriteSession(Account) account: Account) {
    const { recoveryCodes } = await account.createMFARecoveryCodes();
    const { secret, uri } = await account.createMFAAuthenticator({ type: AuthenticatorType.Totp });
    return { recoveryCodes, secret, uri };
  }

  @Post('mfa/finish')
  @HttpCode(204)
  async finish(@AppwriteSession(Account) account: Account, @Body() body: { otp: string }) {
    await account.updateMFAAuthenticator({ type: AuthenticatorType.Totp, otp: body.otp });
    await account.updateMFA({ mfa: true });
  }

  @AllowPendingMfa()
  @Get('mfa/factors')
  factors(@AppwriteSession(Account) account: Account) {
    return account.listMFAFactors();
  }

  @AllowPendingMfa()
  @Post('mfa/challenge')
  async challenge(
    @AppwriteSession(Account) account: Account,
    @Body() body: { factor?: AuthenticationFactor },
  ) {
    const challenge = await account.createMFAChallenge({
      factor: body.factor ?? AuthenticationFactor.Totp,
    });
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
  @Delete('mfa/session')
  @HttpCode(204)
  cancel(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.signOut();
  }
}

/** RFC 6238, as an authenticator app computes it. */
function totp(base32: string, step = Math.floor(Date.now() / 30_000)): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...base32.replace(/=+$/, '').toUpperCase()]
    .map((c) => alphabet.indexOf(c).toString(2).padStart(5, '0'))
    .join('');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hash = createHmac('sha1', key).update(counter).digest();
  const offset = hash.at(-1)! & 0xf;
  return String((hash.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

const address = () => `suite-${randomBytes(6).toString('hex')}@example.com`;
const password = () => `Aa1!-${randomBytes(12).toString('hex')}`;

let app: INestApplication;
const http = () => request(app.getHttpServer());
const cookiesOf = (res: request.Response): string[] =>
  ([] as string[]).concat(res.headers['set-cookie'] ?? []);

beforeAll(async () => {
  app = await bootApp({ controllers: [AuthController, AccountController] });
});

afterAll(async () => {
  await deleteCreatedUsers();
  await app?.close();
});

describe('@AuthFlow over HTTP', () => {
  it('signs in with a hardened cookie, hides the secret, and signs out', async () => {
    const person = await createUser();
    const agent = request.agent(app.getHttpServer());
    const res = await agent.post('/auth/sign-in').send(person).expect(201);
    expect(res.body.secret).toBe('');
    const cookie = cookiesOf(res).find((c) => c.startsWith(`a_session_${env.projectId}=`))!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Expires=|Max-Age=/i);

    // supertest talks plain HTTP, so a Secure cookie is sent by hand.
    const header = cookie.split(';')[0]!;
    await http().get('/me').set('Cookie', header).expect(200);
    await http().post('/auth/sign-out').set('Cookie', header).expect(204);
    await http().get('/me').set('Cookie', header).expect(401);
  });

  it('gives mobile clients the secret with { cookie: false }', async () => {
    const person = await createUser();
    const res = await http().post('/auth/app/sign-in').send(person).expect(201);
    expect(res.body.secret).toBeTruthy();
    expect(cookiesOf(res)).toHaveLength(0);
    await http().get('/me').set('X-Appwrite-Session', res.body.secret).expect(200);
    await http().post('/auth/app/sign-out').set('X-Appwrite-Session', res.body.secret).expect(204);
    await http().get('/me').set('X-Appwrite-Session', res.body.secret).expect(401);
  });

  it('signs out cleanly when the session is already gone', async () => {
    const res = await http()
      .post('/auth/sign-out')
      .set('Cookie', `a_session_${env.projectId}=dead`)
      .expect(204);
    expect(cookiesOf(res)[0]).toMatch(/Max-Age=0/);
  });

  it('ends the previous session when signing in again', async () => {
    const person = await createUser();
    const first = await http().post('/auth/sign-in').send(person).expect(201);
    const old = cookiesOf(first)[0]!.split(';')[0]!;
    await http().post('/auth/sign-in').set('Cookie', old).send(person).expect(201);
    await http().get('/me').set('Cookie', old).expect(401);
  });

  it('signs up and signs in a guest', async () => {
    const body = { email: address(), password: password(), name: 'New' };
    const res = await http().post('/auth/sign-up').send(body).expect(201);
    track(res.body.userId);
    await http().post('/auth/sign-up').send(body).expect(409);
    const guest = await http().post('/auth/guest').expect(201);
    track(guest.body.userId);
    expect(guest.body.provider).toBe('anonymous');
  });

  it('ignores a user ID sent with sign-up', async () => {
    const res = await http()
      .post('/auth/sign-up')
      .send({ email: address(), password: password(), userId: 'chosen-by-caller' })
      .expect(201);
    track(res.body.userId);
    expect(res.body.userId).not.toBe('chosen-by-caller');
  });

  it('refuses cross-origin writes and sign-ins', async () => {
    const person = await createUser();
    const res = await http().post('/auth/sign-in').send(person).expect(201);
    const cookie = cookiesOf(res)[0]!.split(';')[0]!;
    await http()
      .post('/write')
      .set('Cookie', cookie)
      .set('Origin', 'https://evil.example')
      .set('Sec-Fetch-Site', 'cross-site')
      .expect(403);
    await http().post('/write').set('Cookie', cookie).expect(204);
    await http()
      .post('/auth/sign-in')
      .set('Origin', 'https://evil.example')
      .set('Sec-Fetch-Site', 'cross-site')
      .send(person)
      .expect(403);
  });

  it('answers 429 after 10 wrong passwords', async () => {
    const person = await createUser();
    const wrong = { email: person.email, password: password() };
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      statuses.push((await http().post('/auth/sign-in').send(wrong)).status);
    }
    expect(statuses).toEqual([...Array(10).fill(401), 429]);
  });
});

describe('passwordless sign-in by real email', () => {
  it('email code', async () => {
    const email = address();
    const sent = await http().post('/auth/email-code').send({ email }).expect(201);
    track(sent.body.userId);
    expect(Object.keys(sent.body)).toEqual(['userId']);
    const code = codeIn(await waitForMail(env.mailpit, email))!;
    expect(code).toMatch(/^\d{6}$/);
    await http().post('/auth/token').send({ userId: sent.body.userId, secret: code }).expect(201);
  });

  it('magic link, which works once', async () => {
    const email = address();
    const sent = await http().post('/auth/magic-link').send({ email }).expect(201);
    track(sent.body.userId);
    const link = linkIn(await waitForMail(env.mailpit, email), '/magic')!;
    const query = new URL(link).searchParams;
    const token = { userId: query.get('userId'), secret: query.get('secret') };
    await http().post('/auth/token').send(token).expect(201);
    await http().post('/auth/token').send(token).expect(401);
  });
});

describe('multi-factor authentication', () => {
  it('turns TOTP on, holds the next sign-in, and completes it', async () => {
    const person = await createUser();
    const first = await http().post('/auth/app/sign-in').send(person).expect(201);
    const header = (secret: string) => ({ 'X-Appwrite-Session': secret });

    const setup = await http().post('/mfa/setup').set(header(first.body.secret));
    expect(setup.status, JSON.stringify(setup.body)).toBe(201);
    expect(setup.body.recoveryCodes.length).toBeGreaterThan(0);
    const step = Math.floor(Date.now() / 30_000);
    const finish = await http()
      .post('/mfa/finish')
      .set(header(first.body.secret))
      .send({ otp: totp(setup.body.secret, step) });
    expect(finish.status, JSON.stringify(finish.body)).toBe(204);

    const second = await http().post('/auth/app/sign-in').send(person).expect(201);
    const pending = header(second.body.secret);
    const refused = await http().get('/me').set(pending).expect(401);
    expect(refused.body.appwriteType).toBe('user_more_factors_required');
    expect((await http().get('/feed').set(pending).expect(200)).body).toEqual({ id: null });
    const factors = await http().get('/mfa/factors').set(pending).expect(200);
    expect(factors.body.totp).toBe(true);

    const challenge = await http().post('/mfa/challenge').set(pending).send({}).expect(201);
    const wrong = await http()
      .post('/mfa/verify')
      .set(pending)
      .send({ challengeId: challenge.body.challengeId, otp: '000000' });
    expect(wrong.status).toBe(401);
    // A code that was already used may be refused, so wait for the next one.
    while (Math.floor(Date.now() / 30_000) <= step) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    const verified = await http()
      .post('/mfa/verify')
      .set(pending)
      .send({ challengeId: challenge.body.challengeId, otp: totp(setup.body.secret) });
    expect(verified.status, JSON.stringify(verified.body)).toBe(204);
    await http().get('/me').set(pending).expect(200);

    const third = await http().post('/auth/app/sign-in').send(person).expect(201);
    await http().delete('/mfa/session').set(header(third.body.secret)).expect(204);
    await http().get('/mfa/factors').set(header(third.body.secret)).expect(401);
  });
});

describe('OAuth2, up to the provider', () => {
  const clientId = 'placeholder-client-id';
  const google = new Project(adminClient());
  let enabledHere = false;

  beforeAll(async () => {
    const before = (await google.getOAuth2Provider({
      providerId: ProjectOAuthProviderId.Google,
    })) as Models.OAuth2Google;
    // Real settings could not be put back, as Appwrite doesn't return the client secret.
    if (before.clientId && before.clientId !== clientId) {
      throw new Error('This project has its own Google sign-in settings. Use a throwaway project.');
    }
    enabledHere = true;
    await google.updateOAuth2Google({
      clientId,
      clientSecret: 'placeholder-client-secret',
      enabled: true,
    });
  });

  afterAll(async () => {
    if (!enabledHere) return;
    await google.updateOAuth2Google({ clientId: '', clientSecret: '', enabled: false });
  });

  // Not followed: it leaves this machine.
  it('sets a state cookie and redirects to the provider', async () => {
    const res = await http().get('/auth/google').expect(302);
    const state = cookiesOf(res).find((c) => c.startsWith('a_oauth_state_'))!;
    expect(state).toMatch(/HttpOnly/i);
    const target = new URL(res.headers.location!);
    expect(target.hostname).toBe('accounts.google.com');
    expect(target.searchParams.get('client_id')).toBe(clientId);
    expect(target.searchParams.get('redirect_uri')).toContain('localhost');
  });

  it('refuses a callback that did not start in this browser', async () => {
    await http().get('/auth/callback?state=forged&userId=x&secret=y').expect(403);
  });
});
