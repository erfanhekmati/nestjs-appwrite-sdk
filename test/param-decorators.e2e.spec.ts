import {
  type ExecutionContext,
  Controller,
  Get,
  type INestApplication,
  Module,
  UseGuards,
} from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants.js';
import { Test } from '@nestjs/testing';
import { type Models, Query, TablesDB, Users } from 'node-appwrite';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AppwriteAdmin,
  AppwriteAuthGuard,
  AppwriteModule,
  OptionalAuth,
  PageQuery,
  UserRow,
} from '../src/index.js';
import { FakeAppwrite } from '../src/testing/index.js';

type Note = Models.Row & { title: string };

/** No guard: `@AppwriteAdmin()` and `@PageQuery()` don't need one. */
@Controller()
class OpenController {
  @Get('admin/users/:id')
  async user(@AppwriteAdmin(Users) users: Users) {
    const user = await users.get({ userId: 'ana' });
    return { id: user.$id };
  }

  @Get('admin/second')
  async second(@AppwriteAdmin(Users, 'second') users: Users) {
    return { id: (await users.get({ userId: 'bea' })).$id };
  }

  @Get('admin/keyless')
  keyless(@AppwriteAdmin(Users, 'keyless') _users: Users) {
    return {};
  }

  @Get('page')
  page(@PageQuery() queries: string[]) {
    return { queries };
  }

  @Get('page/small')
  small(@PageQuery({ max: 10 }) queries: string[]) {
    return { queries };
  }

  @Get('page/custom')
  custom(@PageQuery({ defaultLimit: 2, max: 3 }) queries: string[]) {
    return { queries };
  }

  @Get('page/rows')
  async rows(@AppwriteAdmin(TablesDB) tables: TablesDB, @PageQuery() queries: string[]) {
    const { rows } = await tables.listRows({ databaseId: 'main', tableId: 'notes', queries });
    return rows.map((row) => row.$id);
  }

  @Get('unguarded/:id')
  unguarded(@UserRow('main', 'notes') note: Note) {
    return note;
  }
}

@UseGuards(AppwriteAuthGuard)
@Controller('notes')
class NotesController {
  @Get(':id')
  one(@UserRow('main', 'notes') note: Note) {
    return { title: note.title };
  }

  @Get(':noteId/copy/:otherId')
  two(
    @UserRow('main', 'notes', 'noteId') first: Note,
    @UserRow('main', 'notes', 'otherId') second: Note,
  ) {
    return [first.title, second.title];
  }

  @OptionalAuth()
  @Get(':id/maybe')
  maybe(@UserRow('main', 'notes') note?: Note) {
    return { found: note !== undefined };
  }

  @Get(':id/misnamed')
  misnamed(@UserRow('main', 'notes', 'noteId') note: Note) {
    return note;
  }
}

describe('parameter decorators', () => {
  let fake: FakeAppwrite;
  let second: FakeAppwrite;
  let app: INestApplication;
  let secret: string;

  beforeAll(async () => {
    fake = await FakeAppwrite.start();
    second = await FakeAppwrite.start({ projectId: 'second', apiKey: 'second-key' });

    @Module({
      imports: [
        AppwriteModule.forRoot(fake.moduleOptions()),
        AppwriteModule.forRoot({ ...second.moduleOptions(), connection: 'second' }),
        AppwriteModule.forRoot({
          endpoint: fake.endpoint,
          projectId: fake.projectId,
          connection: 'keyless',
        }),
      ],
      controllers: [OpenController, NotesController],
    })
    class AppModule {}

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  beforeEach(() => {
    fake.reset();
    second.reset();
    fake.addUser({ $id: 'ana' });
    second.addUser({ $id: 'bea' });
    secret = fake.createSession('ana');
  });

  afterAll(async () => {
    await app.close();
    await fake.close();
    await second.close();
  });

  const get = (path: string) => request(app.getHttpServer()).get(path);
  const signedIn = (path: string) => get(path).set('X-Appwrite-Session', secret);

  describe('@AppwriteAdmin()', () => {
    it('uses the API key and passes on the caller’s user agent, never their session', async () => {
      await get('/admin/users/1')
        .set('User-Agent', 'Phone')
        .set('X-Appwrite-Session', secret)
        .expect(200, { id: 'ana' });
      await get('/admin/users/1').set('User-Agent', 'Laptop').expect(200);

      expect(fake.requests.map((r) => r.headers['x-forwarded-user-agent'])).toEqual([
        'Phone',
        'Laptop',
      ]);
      for (const { headers } of fake.requests) {
        expect(headers['x-appwrite-key']).toBe(fake.apiKey);
        expect(headers['x-appwrite-session']).toBeUndefined();
      }
    });

    it('uses a named connection', async () => {
      await get('/admin/second').expect(200, { id: 'bea' });
      expect(fake.requests).toHaveLength(0);
      expect(second.requests[0]?.headers['x-appwrite-key']).toBe('second-key');
    });

    it('fails when the connection has no API key', async () => {
      await get('/admin/keyless').expect(500);
      expect(fake.requests).toHaveLength(0);
    });
  });

  describe('@PageQuery()', () => {
    const queries = async (path: string) => (await get(path).expect(200)).body.queries;

    it('asks for 25 rows by default', async () => {
      expect(await queries('/page')).toEqual([Query.limit(25)]);
    });

    it('turns limit and cursor into queries', async () => {
      expect(await queries('/page?limit=5&cursor=abc')).toEqual([
        Query.limit(5),
        Query.cursorAfter('abc'),
      ]);
    });

    it('caps the limit, including the default', async () => {
      expect(await queries('/page?limit=1000000000000000000000')).toEqual([Query.limit(100)]);
      expect(await queries('/page/small')).toEqual([Query.limit(10)]);
      expect(await queries('/page/custom')).toEqual([Query.limit(2)]);
      expect(await queries('/page/custom?limit=50')).toEqual([Query.limit(3)]);
    });

    it('ignores any other query the client sends', async () => {
      const sneaky = encodeURIComponent(Query.select(['secret']));
      expect(await queries(`/page?queries[]=${sneaky}&offset=9`)).toEqual([Query.limit(25)]);
    });

    it('rejects bad values', async () => {
      for (const query of [
        'limit=0',
        'limit=-1',
        'limit=1.5',
        'limit=abc',
        'limit=',
        'limit=1&limit=2',
        'cursor=',
        'cursor=_x',
        'cursor=a%22)',
        'cursor=a&cursor=b',
      ]) {
        await get(`/page?${query}`).expect(400);
      }
    });

    it('pages through rows', async () => {
      for (const $id of ['a', 'b', 'c']) fake.addRow('main', 'notes', { $id });
      await get('/page/rows?limit=2').expect(200, ['a', 'b']);
      await get('/page/rows?limit=2&cursor=b').expect(200, ['c']);
    });

    it('rejects options that make no sense', () => {
      for (const options of [
        { max: 0 },
        { max: 1.5 },
        { defaultLimit: 0 },
        { defaultLimit: 20, max: 10 },
      ]) {
        expect(() => PageQuery(options)).toThrow(/PageQuery/);
      }
    });
  });

  describe('@UserRow()', () => {
    beforeEach(() => {
      fake.addRow('main', 'notes', { $id: 'n1', title: 'One' });
      fake.addRow('main', 'notes', { $id: 'n2', title: 'Two' });
    });

    it('loads the row as the user', async () => {
      await signedIn('/notes/n1').expect(200, { title: 'One' });
      const read = fake.requests.find((r) => r.path.endsWith('/rows/n1'));
      expect(read?.headers['x-appwrite-session']).toBe(secret);
      expect(read?.headers['x-appwrite-key']).toBeUndefined();
    });

    it('takes the parameter name, and can be used twice', async () => {
      await signedIn('/notes/n1/copy/n2').expect(200, ['One', 'Two']);
      await signedIn('/notes/n1/copy/nope').expect(404);
    });

    it('answers 404 without needing the exception filter', async () => {
      const res = await signedIn('/notes/nope').expect(404);
      expect(res.body.appwriteType).toBe('row_not_found');
    });

    it('answers 404 for a malformed ID without asking Appwrite for it', async () => {
      const res = await signedIn('/notes/_bad').expect(404);
      expect(res.body.appwriteType).toBe('row_not_found');
      expect(fake.requests.some((r) => r.path.startsWith('/tablesdb/'))).toBe(false);
    });

    it('does not pass an outage off as a missing row', async () => {
      fake.fail({ path: '/tablesdb/main/tables/notes/rows/n1', status: 503 });
      await signedIn('/notes/n1').expect(502);
    });

    it('gives a guest nothing', async () => {
      await get('/notes/n1/maybe').expect(200, { found: false });
      await signedIn('/notes/n1/maybe').expect(200, { found: true });
      await get('/notes/n1').expect(401);
    });

    it('fails on a route without the parameter, or without the guard', async () => {
      await signedIn('/notes/n1/misnamed').expect(500);
      await signedIn('/unguarded/n1').expect(500);
    });

    it('needs a database and table', () => {
      expect(() => UserRow('', 'notes')).toThrow(/UserRow/);
      expect(() => UserRow('main', '')).toThrow(/UserRow/);
    });
  });

  describe('outside HTTP', () => {
    /** Runs a custom decorator's factory, as Nest would. */
    function resolve(decorator: ParameterDecorator, context: Partial<ExecutionContext>) {
      class Target {
        handler(_value: unknown) {}
      }
      decorator(Target.prototype, 'handler', 0);
      const [param] = Object.values(
        Reflect.getMetadata(ROUTE_ARGS_METADATA, Target, 'handler') as Record<
          string,
          { factory: (data: unknown, ctx: ExecutionContext) => unknown; data: unknown }
        >,
      );
      return param!.factory(param!.data, context as ExecutionContext);
    }

    it('refuses @PageQuery()', () => {
      expect(() => resolve(PageQuery(), { getType: () => 'ws' as never })).toThrow(/HTTP/);
    });
  });
});
