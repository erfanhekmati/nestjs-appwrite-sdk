import {
  Body,
  Controller,
  Get,
  type INestApplication,
  Injectable,
  Module,
  Post,
} from '@nestjs/common';
import {
  AppwriteModule,
  CurrentUser,
  InjectTable,
  OptionalAuth,
  PageQuery,
  TableRepository,
  UserRow,
  UserTable,
  listAll,
  ownerPermissions,
  paginate,
  publicReadPermissions,
  signedInReadPermissions,
  teamPermissions,
  withTransaction,
} from '../../src/index.js';
import { Client, ID, type Models, Query, TablesDB, Users } from 'node-appwrite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bootApp,
  clientFor,
  createUser,
  deleteCreatedUsers,
  env,
  type Person,
  sessionFor,
  teams,
} from './support/app.js';
import { DATABASE } from './support/env.js';

type Note = Models.Row & { title: string; done: boolean };
type Wallet = Models.Row & { balance: number };

@Controller('notes')
class NotesController {
  @Get()
  list(@UserTable(DATABASE, 'notes') notes: TableRepository<Note>, @PageQuery() page: string[]) {
    return notes.list([Query.orderDesc('$createdAt'), ...page]);
  }

  @Get(':id')
  one(@UserRow(DATABASE, 'notes') note: Note) {
    return note;
  }

  @Get('archive/:noteId')
  other(@UserRow(DATABASE, 'notes', 'noteId') note: Note) {
    return note;
  }

  @OptionalAuth()
  @Get('maybe/:id')
  maybe(@UserRow(DATABASE, 'notes') note?: Note) {
    return { found: note?.$id ?? null };
  }

  @Post()
  create(
    @UserTable(DATABASE, 'notes') notes: TableRepository<Note>,
    @CurrentUser('$id') userId: string,
    @Body() body: { title: string },
  ) {
    return notes.create(
      { title: body.title, done: false },
      { permissions: ownerPermissions(userId) },
    );
  }
}

@Injectable()
class Repositories {
  constructor(
    @InjectTable(DATABASE, 'notes') readonly notes: TableRepository<Note>,
    @InjectTable(DATABASE, 'wallets') readonly wallets: TableRepository<Wallet>,
    readonly tables: TablesDB,
    readonly users: Users,
  ) {}
}

@Module({
  imports: [
    AppwriteModule.forTables([
      { databaseId: DATABASE, tableId: 'notes' },
      { databaseId: DATABASE, tableId: 'wallets' },
    ]),
    AppwriteModule.forFeature([TablesDB, Users]),
  ],
  providers: [Repositories],
})
class DataModule {}

let app: INestApplication;
let repo: Repositories;
let ana: Person & { secret: string };
let ben: Person & { secret: string };
const http = () => request(app.getHttpServer());
const header = (who: { secret: string }) => ({ 'X-Appwrite-Session': who.secret });

const note = (title: string, permissions?: string[]) =>
  repo.notes.create({ title, done: false }, { permissions });

beforeAll(async () => {
  app = await bootApp({ imports: [DataModule], controllers: [NotesController] });
  repo = app.get(Repositories, { strict: false });
  const first = await createUser();
  const second = await createUser();
  ana = { ...first, secret: await sessionFor(first) };
  ben = { ...second, secret: await sessionFor(second) };
  // Start from an empty table.
  for (const row of await repo.notes.listAll([])) await repo.notes.delete(row.$id);
});

afterAll(async () => {
  if (repo) {
    for (const row of await repo.notes.listAll([])) await repo.notes.delete(row.$id);
    for (const row of await repo.wallets.listAll([])) await repo.wallets.delete(row.$id);
  }
  await deleteCreatedUsers();
  await app?.close();
});

describe('TableRepository', () => {
  it('creates, reads, updates, upserts and deletes', async () => {
    const created = await note('first');
    expect((await repo.notes.get(created.$id)).title).toBe('first');
    expect((await repo.notes.update(created.$id, { done: true })).done).toBe(true);
    expect((await repo.notes.findFirst([Query.equal('done', true)]))?.$id).toBe(created.$id);
    const id = ID.unique();
    await repo.notes.upsert(id, { title: 'upserted', done: false });
    await repo.notes.upsert(id, { title: 'again', done: false });
    expect((await repo.notes.get(id)).title).toBe('again');
    await repo.notes.delete(id);
    expect(await repo.notes.find(id)).toBeNull();
    await expect(repo.notes.get(id)).rejects.toMatchObject({ code: 404, type: 'row_not_found' });
    expect(await repo.notes.findFirst([Query.equal('title', 'nothing')])).toBeNull();
    await repo.notes.delete(created.$id);
  });

  it('get() takes queries, and list() can skip the total', async () => {
    const created = await note('select');
    const picked = await repo.notes.get(created.$id, { queries: [Query.select(['title'])] });
    expect(picked.title).toBe('select');
    expect(picked.done).toBeUndefined();
    const page = await repo.notes.list([Query.limit(1)], { total: false });
    expect(page.rows).toHaveLength(1);
    await repo.notes.delete(created.$id);
  });

  it('paginates every row, and listAll() stops at max', async () => {
    for (let i = 0; i < 7; i++) await note(`page-${i}`);
    const seen: string[] = [];
    for await (const row of repo.notes.paginate([], { pageSize: 3 })) seen.push(row.title);
    expect(new Set(seen).size).toBe(7);
    expect(await repo.notes.listAll([])).toHaveLength(7);
    await expect(repo.notes.listAll([], { max: 5 })).rejects.toThrow();
  });

  it('paginate() and listAll() work with any list method', async () => {
    const ids: string[] = [];
    for await (const user of paginate((paging) => repo.users.list({ queries: paging }), {
      pageSize: 1,
    })) {
      ids.push(user.$id);
    }
    expect(ids).toEqual(expect.arrayContaining([ana.id, ben.id]));
    const rows = await listAll((paging) =>
      repo.tables.listRows({ databaseId: DATABASE, tableId: 'notes', queries: paging }),
    );
    expect(rows).toHaveLength(7);
  });
});

describe('acting as the user', () => {
  it("one user cannot read another's row", async () => {
    const res = await http().post('/notes').set(header(ana)).send({ title: 'private' }).expect(201);
    const id = res.body.$id;
    await http().get(`/notes/${id}`).set(header(ana)).expect(200);
    await http().get(`/notes/archive/${id}`).set(header(ana)).expect(200);
    const other = await http().get(`/notes/${id}`).set(header(ben)).expect(404);
    expect(other.body.appwriteType).toBe('row_not_found');
    const list = await http().get('/notes').set(header(ben)).expect(200);
    expect(list.body.rows.map((r: Note) => r.$id)).not.toContain(id);
    await expect(repo.notes.asUser(clientFor(ben.secret)).delete(id)).rejects.toBeDefined();
    await expect(repo.notes.get(id)).resolves.toBeDefined();
  });

  it('answers 404 for a malformed ID, and nothing to a guest on @OptionalAuth', async () => {
    await http().get('/notes/bad%20id!').set(header(ana)).expect(404);
    expect((await http().get('/notes/maybe/whatever').expect(200)).body).toEqual({ found: null });
  });

  it('@PageQuery reads limit and cursor only', async () => {
    for (let i = 0; i < 3; i++) {
      await http()
        .post('/notes')
        .set(header(ana))
        .send({ title: `mine-${i}` })
        .expect(201);
    }
    const first = await http().get('/notes?limit=2').set(header(ana)).expect(200);
    expect(first.body.rows).toHaveLength(2);
    const next = await http()
      .get(`/notes?limit=2&cursor=${first.body.rows[1].$id}`)
      .set(header(ana))
      .expect(200);
    expect(next.body.rows[0].$id).not.toBe(first.body.rows[1].$id);
    await http().get('/notes?limit=abc').set(header(ana)).expect(400);
    await http().get('/notes?cursor=bad%20id!').set(header(ana)).expect(400);
  });
});

describe('permission helpers on a real server', () => {
  const reads = async (client: Client, id: string) =>
    (await repo.notes.asUser(client).find(id)) !== null;
  const guest = () => new Client().setEndpoint(env.endpoint).setProject(env.projectId);

  it('owner, signed-in and public read', async () => {
    const own = await note('own', ownerPermissions(ana.id, { write: false }));
    const signedIn = await note('signed-in', signedInReadPermissions());
    const open = await note('public', publicReadPermissions());
    expect(await reads(clientFor(ana.secret), own.$id)).toBe(true);
    expect(await reads(clientFor(ben.secret), own.$id)).toBe(false);
    await expect(
      repo.notes.asUser(clientFor(ana.secret)).update(own.$id, { done: true }),
    ).rejects.toBeDefined();
    expect(await reads(clientFor(ben.secret), signedIn.$id)).toBe(true);
    expect(await reads(guest(), signedIn.$id)).toBe(false);
    expect(await reads(guest(), open.$id)).toBe(true);
  });

  it('team read, and write for one role', async () => {
    const teamId = `data-${Date.now()}`;
    await teams().create({ teamId, name: 'Data' });
    try {
      await teams().createMembership({ teamId, userId: ana.id, roles: ['owner'] });
      await teams().createMembership({ teamId, userId: ben.id, roles: ['reader'] });
      const row = await note('team', [
        ...teamPermissions(teamId),
        ...teamPermissions(teamId, { role: 'owner', write: true }),
      ]);
      expect(await reads(clientFor(ben.secret), row.$id)).toBe(true);
      await expect(
        repo.notes.asUser(clientFor(ben.secret)).update(row.$id, { done: true }),
      ).rejects.toBeDefined();
      await repo.notes.asUser(clientFor(ana.secret)).update(row.$id, { done: true });
    } finally {
      await teams().delete({ teamId });
    }
  });
});

describe('transactions', () => {
  const wallets = async () => {
    const from = await repo.wallets.create({ balance: 100 });
    const to = await repo.wallets.create({ balance: 0 });
    return { from: from.$id, to: to.$id };
  };
  const balances = async (ids: { from: string; to: string }) => [
    (await repo.wallets.get(ids.from)).balance,
    (await repo.wallets.get(ids.to)).balance,
  ];

  it('commits when the function resolves', async () => {
    const ids = await wallets();
    await withTransaction(repo.wallets, async (tx) => {
      const table = tx.use(repo.wallets);
      await table.update(ids.from, { balance: 60 });
      await table.update(ids.to, { balance: 40 });
      expect((await table.get(ids.from)).balance).toBe(60);
      expect((await repo.wallets.get(ids.from)).balance).toBe(100);
    });
    expect(await balances(ids)).toEqual([60, 40]);
  });

  it('rolls back when it throws, and rethrows the original error', async () => {
    const ids = await wallets();
    const boom = new Error('Not enough money');
    await expect(
      withTransaction(repo.tables, async (tx) => {
        await repo.tables.updateRow({
          databaseId: DATABASE,
          tableId: 'wallets',
          rowId: ids.from,
          data: { balance: 1 },
          transactionId: tx.id,
        });
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(await balances(ids)).toEqual([100, 0]);
  });

  it('fails the commit on a conflicting write', async () => {
    const ids = await wallets();
    await expect(
      withTransaction(
        repo.wallets,
        async (tx) => {
          await tx.use(repo.wallets).update(ids.from, { balance: 10 });
          await repo.wallets.update(ids.from, { balance: 99 });
        },
        { ttl: 60 },
      ),
    ).rejects.toMatchObject({ code: 409 });
    expect((await repo.wallets.get(ids.from)).balance).toBe(99);
  });

  it('works for a signed-in user', async () => {
    const mine = repo.notes.asUser(clientFor(ana.secret));
    const row = await mine.create(
      { title: 'tx', done: false },
      { permissions: ownerPermissions(ana.id) },
    );
    await withTransaction(mine, async (tx) => {
      await tx.use(mine).update(row.$id, { done: true });
    });
    expect((await mine.get(row.$id)).done).toBe(true);
  });
});
