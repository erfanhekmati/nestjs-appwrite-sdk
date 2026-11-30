import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resolveAppwriteOptions } from '../../src/core/appwrite.options.js';
import {
  type AppwriteCredentials,
  type AppwriteInstrumentation,
  AppwriteAuthService,
  AppwriteClientFactory,
  AppwriteSessionService,
  type RequestLike,
} from '../../src/index.js';
import { FakeAppwrite } from '../../src/testing/index.js';

/** Pauses one call to Appwrite until the test lets it go on. */
function gate(method: string, path: RegExp, when: 'before' | 'after') {
  let arrive!: () => void;
  let open!: () => void;
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  const opened = new Promise<void>((resolve) => (open = resolve));
  let used = false;

  const instrument: AppwriteInstrumentation = async (call, run) => {
    const held = !used && call.method === method && path.test(call.path);
    if (held) used = true;
    const pause = async (moment: typeof when) => {
      if (!held || moment !== when) return;
      arrive();
      await opened;
    };
    await pause('before');
    try {
      return await run();
    } finally {
      await pause('after');
    }
  };
  return { instrument, arrived, open };
}

describe('the verified-user cache', () => {
  let fake: FakeAppwrite;

  beforeAll(async () => {
    fake = await FakeAppwrite.start();
  });

  afterAll(() => fake.close());

  beforeEach(() => {
    fake.reset();
    fake.addUser({ $id: 'ana', email: 'ana@example.com' }, { password: 'right' });
    fake.addUser({ $id: 'ben', email: 'ben@example.com' });
  });

  function services(instrument?: AppwriteInstrumentation) {
    const clients = new AppwriteClientFactory(
      resolveAppwriteOptions(
        { ...fake.moduleOptions(), auth: { cacheTtl: 60_000 }, instrument },
        'default',
      ),
      'default',
    );
    const auth = new AppwriteAuthService(clients);
    return { auth, sessions: new AppwriteSessionService(clients, auth) };
  }

  const sessionOf = (userId: string): AppwriteCredentials => ({
    type: 'session',
    secret: fake.createSession(userId),
  });
  const lookups = () => fake.requests.filter((r) => r.method === 'GET' && r.path === '/account');

  describe('forgetUser()', () => {
    it('drops every cached session and JWT of the user, and nobody else’s', async () => {
      const { auth } = services();
      const all: AppwriteCredentials[] = [
        sessionOf('ana'),
        sessionOf('ana'),
        { type: 'jwt', token: fake.createJwt('ana') },
        sessionOf('ben'),
      ];
      const verifyAll = async () => {
        for (const credentials of all) await auth.verify(credentials);
      };
      await verifyAll();
      await verifyAll();
      expect(lookups()).toHaveLength(4);

      await auth.forgetUser('ana');
      await verifyAll();

      expect(lookups()).toHaveLength(7);
    });

    it.each<[string, (auth: AppwriteAuthService) => unknown]>([
      ['forgetUser()', (auth) => auth.forgetUser('ana')],
      ['signOutAllUsers()', (auth) => auth.signOutAllUsers()],
    ])('is not undone by a lookup under way during %s', async (_name, evict) => {
      const { instrument, arrived, open } = gate('GET', /\/account$/, 'after');
      const { auth } = services(instrument);
      const credentials = sessionOf('ana');
      const underWay = auth.verify(credentials);
      await arrived;

      await evict(auth);
      open();
      await underWay;
      await auth.verify(credentials).catch(() => undefined);

      expect(lookups()).toHaveLength(2);
    });

    it('still caches a lookup under way when other credentials are refused', async () => {
      const { instrument, arrived, open } = gate('GET', /\/account$/, 'after');
      const { auth } = services(instrument);
      const credentials = sessionOf('ana');
      const underWay = auth.verify(credentials);
      await arrived;

      await expect(auth.verify({ type: 'session', secret: 'wrong' })).rejects.toMatchObject({
        status: 401,
      });
      open();
      await underWay;
      await auth.verify(credentials);

      expect(lookups()).toHaveLength(2);
    });
  });

  describe('forget()', () => {
    it('drops only the credentials it is given', async () => {
      const { auth } = services();
      const [first, second] = [sessionOf('ana'), sessionOf('ana')];
      await auth.verify(first);
      await auth.verify(second);

      await expect(auth.forget(first)).resolves.toBeUndefined();
      await auth.verify(first);
      await auth.verify(second);

      expect(lookups()).toHaveLength(3);
    });
  });

  describe('sessions that end', () => {
    it('are not kept when verified while sign-out is deleting them', async () => {
      const { instrument, arrived, open } = gate('DELETE', /\/sessions\/current$/, 'before');
      const { auth, sessions } = services(instrument);
      const secret = fake.createSession('ana');
      const credentials = { type: 'session', secret } as const;
      const signingOut = sessions.signOut({
        headers: { 'x-appwrite-session': secret },
        method: 'POST',
      });
      await arrived;

      await auth.verify(credentials);
      open();
      await signingOut;

      await expect(auth.verify(credentials)).rejects.toMatchObject({ status: 401 });
    });

    it('are not kept when verified while a new sign-in is replacing them', async () => {
      const { instrument, arrived, open } = gate('DELETE', /\/sessions\/current$/, 'before');
      const { auth, sessions } = services(instrument);
      const secret = fake.createSession('ana');
      const credentials = { type: 'session', secret } as const;
      const request: RequestLike = {
        headers: { cookie: `a_session_fake-project=${secret}` },
        method: 'POST',
        ip: '10.0.0.1',
      };
      const signingIn = sessions.signInWithPassword(
        request,
        { email: 'ana@example.com', password: 'right' },
        { append: () => undefined },
      );
      await arrived;

      await auth.verify(credentials);
      open();
      await signingIn;

      await expect(auth.verify(credentials)).rejects.toMatchObject({ status: 401 });
    });
  });
});
