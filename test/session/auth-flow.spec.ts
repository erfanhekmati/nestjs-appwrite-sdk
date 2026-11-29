import type { ExecutionContext, PipeTransform } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type AppwriteModuleOptions,
  resolveAppwriteOptions,
} from '../../src/core/appwrite.options.js';
import {
  AppwriteAuthService,
  AppwriteClientFactory,
  type AppwriteAuthFlow,
  AppwriteSessionService,
  AuthFlow,
  type RequestLike,
  bindAuthFlow,
} from '../../src/index.js';
import { FakeAppwrite } from '../../src/testing/index.js';

const credentials = { email: 'ana@example.com', password: 'right' };
const callbackUrl = 'https://api.example.com/auth/callback';

let fake: FakeAppwrite;

beforeAll(async () => {
  fake = await FakeAppwrite.start();
});

afterAll(() => fake.close());

beforeEach(() => {
  fake.reset();
  fake.addUser({ $id: 'ana', email: 'ana@example.com' }, { password: 'right' });
});

function sessionService(options: Partial<AppwriteModuleOptions> = {}): AppwriteSessionService {
  const clients = new AppwriteClientFactory(
    resolveAppwriteOptions({ ...fake.moduleOptions(), ...options }, 'default'),
    'default',
  );
  return new AppwriteSessionService(clients, new AppwriteAuthService(clients));
}

const post = (headers: Record<string, string> = {}): RequestLike => ({
  headers,
  method: 'POST',
  ip: '10.0.0.1',
  query: {},
});

function recorder() {
  const cookies: string[] = [];
  return { cookies, response: { append: (_name: string, value: string) => cookies.push(value) } };
}

const cookieCalls: [string, (flow: AppwriteAuthFlow) => Promise<unknown>][] = [
  ['signInWithPassword()', (flow) => flow.signInWithPassword(credentials)],
  ['signInWithToken()', (flow) => flow.signInWithToken({ userId: 'ana', secret: '123456' })],
  ['createOAuthUrl()', (flow) => flow.createOAuthUrl({ provider: 'github', callbackUrl })],
  ['completeOAuth()', (flow) => flow.completeOAuth()],
  ['signOut()', (flow) => flow.signOut()],
  ['signUp()', (flow) => flow.signUp({ email: 'bo@example.com', password: 'a long password' })],
  ['signInAsGuest()', (flow) => flow.signInAsGuest()],
  ['startPasskeySignIn()', (flow) => flow.startPasskeySignIn()],
  ['completePasskeySignIn()', (flow) => flow.completePasskeySignIn({ credential: {} })],
];

describe('bindAuthFlow()', () => {
  describe('with a response', () => {
    it('sets the session cookie and returns no secret', async () => {
      const { cookies, response } = recorder();
      const session = await bindAuthFlow(sessionService(), post(), response).signInWithPassword(
        credentials,
      );

      expect(session.secret).toBe('');
      expect(cookies).toHaveLength(1);
      expect(cookies[0]).toMatch(/^a_session_fake-project=session-/);
    });

    it('sets no cookie and returns the secret with { cookie: false }', async () => {
      const { cookies, response } = recorder();
      const token = { userId: 'ana', secret: fake.createToken('ana') };
      const session = await bindAuthFlow(sessionService(), post(), response).signInWithToken(
        token,
        {
          cookie: false,
        },
      );

      expect(session.secret).toMatch(/^session-/);
      expect(cookies).toEqual([]);
    });

    it('ends the session and clears the cookie', async () => {
      const { cookies, response } = recorder();
      const secret = fake.createSession('ana');
      const request = post({ cookie: `a_session_fake-project=${secret}` });

      await bindAuthFlow(sessionService(), request, response).signOut();

      expect(cookies[0]).toMatch(/^a_session_fake-project=; .*Max-Age=0/);
      expect(fake.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
        'DELETE /account/sessions/current',
      ]);
    });
  });

  describe('without a response', () => {
    it.each(cookieCalls)('refuses %s before calling Appwrite', async (_name, call) => {
      const request = post({ 'x-appwrite-session': fake.createSession('ana') });

      await expect(call(bindAuthFlow(sessionService(), request))).rejects.toThrow(
        /no response to set cookies on/,
      );
      expect(fake.requests).toEqual([]);
    });

    it.each([undefined, null, 0, ''])('keeps using cookies for { cookie: %o }', async (cookie) => {
      const flow = bindAuthFlow(sessionService(), post(), null);

      await expect(
        flow.signInWithPassword(credentials, { cookie: cookie as unknown as boolean }),
      ).rejects.toThrow(/no response/);
      expect(fake.requests).toEqual([]);
    });

    it('signs in and out with { cookie: false }', async () => {
      const service = sessionService();
      const { secret } = await bindAuthFlow(service, post(), null).signInWithPassword(credentials, {
        cookie: false,
      });
      const signedIn = post({ 'x-appwrite-session': secret });

      await bindAuthFlow(service, signedIn, null).signOut({ cookie: false });

      expect(fake.requests.at(-1)).toMatchObject({
        method: 'DELETE',
        path: '/account/sessions/current',
      });
    });
  });

  describe('with sessionCookieName: false', () => {
    const service = () => sessionService({ sessionCookieName: false });

    it.each(cookieCalls.filter(([name]) => !/signOut|createOAuthUrl/.test(name)))(
      'refuses %s before calling Appwrite',
      async (_name, call) => {
        const { cookies, response } = recorder();

        await expect(call(bindAuthFlow(service(), post(), response))).rejects.toThrow(
          /"sessionCookieName" is false.*\{ cookie: false \}/,
        );
        expect(fake.requests).toEqual([]);
        expect(cookies).toEqual([]);
      },
    );

    it('returns the secret with { cookie: false }', async () => {
      const session = await bindAuthFlow(service(), post(), null).signInWithPassword(credentials, {
        cookie: false,
      });

      expect(session.secret).toMatch(/^session-/);
    });

    it('signs out without a response, as there is no cookie to clear', async () => {
      const request = post({ 'x-appwrite-session': fake.createSession('ana') });

      await bindAuthFlow(service(), request, null).signOut();

      expect(fake.requests.map((r) => r.method)).toEqual(['DELETE']);
    });
  });

  it('returns nothing from the methods that send mail, so no token can leak', async () => {
    fake.addUser({ $id: 'cy', email: 'cy@example.com', emailVerification: false });
    const request = post({ 'x-appwrite-session': fake.createSession('cy') });
    const flow = bindAuthFlow(sessionService(), request);
    const url = callbackUrl;

    await expect(flow.sendRecoveryLink({ email: 'cy@example.com', url })).resolves.toBeUndefined();
    await expect(flow.sendRecoveryCode('cy@example.com')).resolves.toBeUndefined();
    await expect(flow.sendEmailVerification({ url })).resolves.toBeUndefined();
    expect(fake.emails).toHaveLength(3);
  });

  it('keeps working when a method is taken off the flow', async () => {
    const { signInWithPassword } = bindAuthFlow(sessionService(), post(), recorder().response);

    await expect(signInWithPassword(credentials)).resolves.toMatchObject({ secret: '' });
  });
});

describe('@AuthFlow() outside HTTP', () => {
  /** Runs the decorator's factory and then its pipe, as Nest would. */
  function resolve(context: object): AppwriteAuthFlow {
    class Target {
      handler(_flow: unknown) {}
    }
    AuthFlow()(Target.prototype, 'handler', 0);
    const [param] = Object.values(
      Reflect.getMetadata(ROUTE_ARGS_METADATA, Target, 'handler') as Record<
        string,
        {
          factory: (data: unknown, ctx: ExecutionContext) => unknown;
          data: unknown;
          pipes: (new (sessions: AppwriteSessionService) => PipeTransform)[];
        }
      >,
    );
    const value = param!.factory(param!.data, context as ExecutionContext);
    const Pipe = param!.pipes[0]!;
    return new Pipe(sessionService()).transform(value, { type: 'custom' }) as AppwriteAuthFlow;
  }

  const graphql = (context: object) => ({
    getType: (): string => 'graphql',
    getArgByIndex: (index: number) => [undefined, {}, context, {}][index],
  });

  it('uses context.req and context.res of a GraphQL resolver', async () => {
    const { cookies, response } = recorder();
    const flow = resolve(graphql({ req: post(), res: response }));

    await expect(flow.signInWithPassword(credentials)).resolves.toMatchObject({ secret: '' });
    expect(cookies).toHaveLength(1);
  });

  it('uses context.reply of the Fastify GraphQL driver', async () => {
    const headers: string[] = [];
    const reply = {
      request: post(),
      raw: {},
      header: (_name: string, value: string) => headers.push(value),
    };

    await resolve(graphql({ reply })).signInWithPassword(credentials);

    expect(headers).toHaveLength(1);
  });

  it('refuses to use cookies when the GraphQL context has no response', async () => {
    const flow = resolve(graphql({ req: post() }));

    await expect(flow.signInWithPassword(credentials)).rejects.toThrow(
      /context: \(\{ req, res \}\)/,
    );
    expect(fake.requests).toEqual([]);
    await expect(flow.signInWithPassword(credentials, { cookie: false })).resolves.toMatchObject({
      secret: expect.stringMatching(/^session-/),
    });
  });

  it('applies the cross-origin check to a mutation', async () => {
    const request = post({ 'sec-fetch-site': 'cross-site' });
    const flow = resolve(graphql({ req: request, res: recorder().response }));

    await expect(flow.signInWithPassword(credentials)).rejects.toMatchObject({ status: 403 });
    expect(fake.requests).toEqual([]);
  });

  it.each([
    ['a GraphQL subscription', graphql({})],
    [
      'a WebSocket handler',
      {
        getType: (): string => 'ws',
        switchToWs: () => ({ getClient: () => ({ handshake: { headers: {} } }) }),
      },
    ],
    ['a microservice handler', { getType: (): string => 'rpc' }],
  ])('refuses %s', (_name, context) => {
    expect(() => resolve(context)).toThrow(/@AuthFlow\(\) works in HTTP routes and GraphQL/);
  });
});
