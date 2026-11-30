/** Service and factory helpers, the user cache, and @PageQuery settings. */
import { Controller, ForbiddenException, Get } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  AppwriteAuthService,
  AppwriteClientFactory,
  AppwriteModule,
  AppwriteSessionService,
  PageQuery,
  TableRepository,
  UserTable,
  bindAuthFlow,
  ownerPermissions,
} from '../../src/index.js';
import { Account, ID, TablesDB } from 'node-appwrite';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import {
  adminClient,
  bootApp,
  createUser,
  deleteCreatedUsers,
  env,
  options,
  sessionFor,
  track,
  users,
} from './support/app.js';
import { DATABASE } from './support/env.js';

afterAll(deleteCreatedUsers);

const start = async (extra = {}) => {
  const moduleRef = await Test.createTestingModule({
    imports: [AppwriteModule.forRoot(options(extra))],
  }).compile();
  await moduleRef.init();
  return moduleRef;
};

describe('AppwriteClientFactory', () => {
  it('createClientFromRequest() acts as the caller, or is null', async () => {
    const app = await start();
    const factory = app.get(AppwriteClientFactory);
    const person = await createUser();
    const secret = await sessionFor(person);
    const client = factory.createClientFromRequest({ headers: { 'x-appwrite-session': secret } })!;
    await expect(new Account(client).get()).resolves.toMatchObject({ $id: person.id });
    expect(factory.createClientFromRequest({ headers: {} })).toBeNull();
    expect(() =>
      factory.createClientFromRequest({
        method: 'POST',
        headers: {
          cookie: `a_session_${env.projectId}=${secret}`,
          'sec-fetch-site': 'cross-site',
          origin: 'https://evil.example',
        },
      }),
    ).toThrow(ForbiddenException);
    await app.close();
  });

  it('createSessionClient() and createJwtClient() act as the user', async () => {
    const app = await start();
    const factory = app.get(AppwriteClientFactory);
    const person = await createUser();
    const secret = await sessionFor(person);
    const { jwt } = await app.get(AppwriteAuthService).createJwt(person.id);
    for (const client of [factory.createSessionClient(secret), factory.createJwtClient(jwt)]) {
      await expect(new Account(client).get()).resolves.toMatchObject({ $id: person.id });
    }
    await expect(new Account(factory.createClient()).get()).rejects.toMatchObject({ code: 401 });
    await app.close();
  });
});

describe('AppwriteSessionService outside a route', () => {
  it('returns the secret when there is no response', async () => {
    const app = await start();
    const sessions = app.get(AppwriteSessionService);
    const person = await createUser();
    const session = await sessions.signInWithPassword({ headers: {} }, person);
    expect(session.secret).toBeTruthy();
    const guest = await sessions.signInAsGuest({ headers: {} });
    track(guest.userId);
    expect(guest.secret).toBeTruthy();
    expect(() =>
      sessions.setSessionCookie({ append: () => {} }, { ...session, secret: '' }),
    ).toThrow(/no secret/);
    await app.close();
  });

  it('bindAuthFlow() works from middleware', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppwriteModule.forRoot(options())],
    }).compile();
    const app = moduleRef.createNestApplication();
    const sessions = app.get(AppwriteSessionService);
    app.use('/mw', async (req: any, res: any) => {
      const flow = bindAuthFlow(sessions, req, res);
      if (req.url === '/in') track((await flow.signInAsGuest()).userId);
      else await flow.signOut();
      res.end('done');
    });
    await app.init();
    const http = () => request(app.getHttpServer());
    const signedIn = await http().post('/mw/in').expect(200);
    const cookie = String(signedIn.headers['set-cookie']).split(';')[0]!;
    const secret = decodeURIComponent(cookie.split('=')[1]!);
    const auth = app.get(AppwriteAuthService);
    await expect(auth.verify({ type: 'session', secret })).resolves.toBeDefined();
    const signedOut = await http().post('/mw/out').set('Cookie', cookie).expect(200);
    expect(String(signedOut.headers['set-cookie'])).toContain('Max-Age=0');
    await expect(auth.verify({ type: 'session', secret })).rejects.toMatchObject({ status: 401 });

    const noResponse = bindAuthFlow(sessions, { headers: {} });
    await expect(noResponse.signInAsGuest()).rejects.toThrow(/no response/);
    await app.close();
  });
});

describe('the user cache', () => {
  it('forget() drops one session', async () => {
    const app = await start({ auth: { cacheTtl: 60_000 } });
    const auth = app.get(AppwriteAuthService);
    const person = await createUser();
    const [first, second] = [await sessionFor(person), await sessionFor(person)];
    const verify = (secret: string) => auth.verify({ type: 'session', secret });
    await verify(first);
    await verify(second);
    await users().deleteSessions({ userId: person.id });
    await auth.forget({ type: 'session', secret: first });
    await expect(verify(first)).rejects.toMatchObject({ status: 401 });
    await expect(verify(second)).resolves.toBeDefined();
    await app.close();
  });

  it('cacheMaxEntries bounds it', async () => {
    const app = await start({ auth: { cacheTtl: 60_000, cacheMaxEntries: 1 } });
    const auth = app.get(AppwriteAuthService);
    const people = [await createUser(), await createUser()];
    const secrets = [await sessionFor(people[0]!), await sessionFor(people[1]!)];
    const verify = (secret: string) => auth.verify({ type: 'session', secret });
    await verify(secrets[0]!);
    await verify(secrets[1]!);
    for (const person of people) await users().deleteSessions({ userId: person.id });
    await expect(verify(secrets[1]!)).resolves.toBeDefined();
    await expect(verify(secrets[0]!)).rejects.toMatchObject({ status: 401 });
    await app.close();
  });
});

describe('@PageQuery settings', () => {
  @Controller('paged')
  class PagedController {
    @Get()
    list(
      @UserTable(DATABASE, 'notes') notes: TableRepository,
      @PageQuery({ defaultLimit: 2, max: 3 }) page: string[],
    ) {
      return notes.list(page);
    }
  }

  it('uses defaultLimit and lowers a limit to max', async () => {
    const app = await bootApp({ controllers: [PagedController] });
    const person = await createUser();
    const secret = await sessionFor(person);
    const tables = new TablesDB(adminClient());
    const ids = Array.from({ length: 5 }, () => ID.unique());
    for (const rowId of ids) {
      await tables.createRow({
        databaseId: DATABASE,
        tableId: 'notes',
        rowId,
        data: { title: 'paged' },
        permissions: ownerPermissions(person.id),
      });
    }
    try {
      const get = (query: string) =>
        request(app.getHttpServer()).get(`/paged${query}`).set('X-Appwrite-Session', secret);
      expect((await get('').expect(200)).body.rows).toHaveLength(2);
      expect((await get('?limit=10').expect(200)).body.rows).toHaveLength(3);
      expect((await get('?limit=1').expect(200)).body.rows).toHaveLength(1);
    } finally {
      for (const rowId of ids) {
        await tables.deleteRow({ databaseId: DATABASE, tableId: 'notes', rowId });
      }
      await app.close();
    }
  });
});
