import {
  Account,
  AuthenticationFactor,
  Client,
  ID,
  type Models,
  Query,
  TablesDB,
} from 'node-appwrite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TableRepository, withTransaction } from '../../src/index.js';
import { FakeAppwrite } from '../../src/testing/index.js';

describe('FakeAppwrite', () => {
  let fake: FakeAppwrite;
  let admin: Client;

  beforeAll(async () => {
    fake = await FakeAppwrite.start();
  });
  afterAll(() => fake.close());
  beforeEach(() => {
    fake.reset();
    admin = new Client().setEndpoint(fake.endpoint).setProject(fake.projectId).setKey(fake.apiKey);
  });

  const db = { databaseId: 'main', tableId: 'notes' };

  it('creates, reads, updates, upserts and deletes rows', async () => {
    const tables = new TablesDB(admin);
    const created = await tables.createRow({ ...db, rowId: 'n1', data: { title: 'One' } });
    expect(created).toMatchObject({ $id: 'n1', title: 'One', $tableId: 'notes' });
    await tables.updateRow({ ...db, rowId: 'n1', data: { title: 'Uno' } });
    expect((await tables.getRow({ ...db, rowId: 'n1' })).title).toBe('Uno');
    await tables.upsertRow({ ...db, rowId: 'n2', data: { title: 'Two' } });
    expect(fake.rows('main', 'notes').map((r) => r.$id)).toEqual(['n1', 'n2']);
    await tables.deleteRow({ ...db, rowId: 'n1' });
    await expect(tables.getRow({ ...db, rowId: 'n1' })).rejects.toMatchObject({
      code: 404,
      type: 'row_not_found',
    });
  });

  it('filters, orders and pages rows', async () => {
    for (const [i, status] of ['open', 'done', 'open', 'open'].entries()) {
      fake.addRow('main', 'notes', { $id: `n${i}`, status, rank: i });
    }
    const tables = new TablesDB(admin);
    const open = await tables.listRows({
      ...db,
      queries: [Query.equal('status', 'open'), Query.orderDesc('rank'), Query.limit(2)],
    });
    expect(open.total).toBe(3);
    expect(open.rows.map((r) => r.$id)).toEqual(['n3', 'n2']);
    const next = await tables.listRows({
      ...db,
      queries: [
        Query.equal('status', 'open'),
        Query.orderDesc('rank'),
        Query.cursorAfter('n2'),
        Query.limit(2),
      ],
    });
    expect(next.rows.map((r) => r.$id)).toEqual(['n0']);
  });

  it('rejects queries it does not support instead of ignoring them', async () => {
    await expect(
      new TablesDB(admin).listRows({ ...db, queries: [Query.search('title', 'x')] }),
    ).rejects.toMatchObject({ code: 400, message: expect.stringContaining('search') });
  });

  it('applies a transaction only when it is committed', async () => {
    const tables = new TablesDB(admin);
    const tx = await tables.createTransaction();
    await tables.createRow({ ...db, rowId: 'a', data: {}, transactionId: tx.$id });
    expect(fake.rows('main', 'notes')).toHaveLength(0);
    await tables.updateTransaction({ transactionId: tx.$id, commit: true });
    expect(fake.rows('main', 'notes')).toHaveLength(1);

    const rolledBack = await tables.createTransaction();
    await tables.createRow({ ...db, rowId: 'b', data: {}, transactionId: rolledBack.$id });
    await tables.updateTransaction({ transactionId: rolledBack.$id, rollback: true });
    expect(fake.rows('main', 'notes').map((r) => r.$id)).toEqual(['a']);
  });

  it('commits all or nothing', async () => {
    fake.addRow('main', 'notes', { $id: 'taken' });
    const tables = new TablesDB(admin);
    const tx = await tables.createTransaction();
    await tables.createRow({ ...db, rowId: 'fresh', data: {}, transactionId: tx.$id });
    await tables.createRow({ ...db, rowId: 'taken', data: {}, transactionId: tx.$id });
    await expect(
      tables.updateTransaction({ transactionId: tx.$id, commit: true }),
    ).rejects.toMatchObject({ code: 409 });
    expect(fake.rows('main', 'notes').map((r) => r.$id)).toEqual(['taken']);
  });

  describe('select', () => {
    const tables = () => new TablesDB(admin);
    const columns = (row: object) => Object.keys(row).filter((key) => !key.startsWith('$'));
    beforeEach(() => {
      fake.addRow('main', 'notes', { $id: 'a', title: 'A', rank: 1, done: true }, ['read("any")']);
      fake.addRow('main', 'notes', { $id: 'b', title: 'B', rank: 2, done: true });
    });

    it('keeps the chosen columns and the $ fields', async () => {
      const row = await tables().getRow({ ...db, rowId: 'a', queries: [Query.select(['title'])] });
      expect(columns(row)).toEqual(['title']);
      expect(row).toMatchObject({
        $id: 'a',
        $tableId: 'notes',
        $databaseId: 'main',
        $permissions: ['read("any")'],
        $sequence: expect.any(String),
        $createdAt: expect.any(String),
        $updatedAt: expect.any(String),
      });
      const queries = [Query.select(['$id']), Query.select(['rank', 'title'])];
      const list = await tables().listRows({ ...db, queries });
      expect(list.rows.map(columns)).toEqual([
        ['title', 'rank'],
        ['title', 'rank'],
      ]);
    });

    it('can filter and order by a column it leaves out', async () => {
      const { rows } = await tables().listRows({
        ...db,
        queries: [Query.select(['title']), Query.greaterThan('rank', 0), Query.orderDesc('rank')],
      });
      expect(rows.map((r) => [r.title, r.rank])).toEqual([
        ['B', undefined],
        ['A', undefined],
      ]);
    });

    it('takes * for every column, and refuses an empty list', async () => {
      const get = (queries: string[]) => tables().getRow({ ...db, rowId: 'a', queries });
      expect(columns(await get([Query.select(['*'])]))).toEqual(['title', 'rank', 'done']);
      const invalid = { code: 400, type: 'general_query_invalid' };
      await expect(get([Query.select([])])).rejects.toMatchObject(invalid);
      await expect(get([Query.limit(1)])).rejects.toMatchObject(invalid);
    });

    it('leaves the stored row as it is', async () => {
      await tables().getRow({ ...db, rowId: 'a', queries: [Query.select(['title'])] });
      expect(fake.rows('main', 'notes')[0]).toMatchObject({ title: 'A', rank: 1 });
    });
  });

  describe('cursors', () => {
    const page = async (...queries: string[]) => {
      const list = await new TablesDB(admin).listRows({ ...db, queries });
      return [list.rows.map((r) => r.$id).join(), list.total];
    };
    beforeEach(() => {
      for (const n of [1, 2, 3, 4, 5, 6]) fake.addRow('main', 'notes', { $id: `r${n}`, n });
    });

    it('cursorBefore gives the rows just before it, in order', async () => {
      const before = Query.cursorBefore('r5');
      expect(await page(before, Query.limit(2))).toEqual(['r3,r4', 6]);
      expect(await page(before, Query.limit(2), Query.offset(1))).toEqual(['r2,r3', 6]);
      expect(await page(before, Query.limit(2), Query.offset(9))).toEqual(['', 6]);
      expect(await page(before)).toEqual(['r1,r2,r3,r4', 6]);
      expect(await page(Query.cursorBefore('r1'), Query.limit(2))).toEqual(['', 6]);
      expect(await page(Query.orderDesc('n'), Query.cursorBefore('r3'), Query.limit(2))).toEqual([
        'r5,r4',
        6,
      ]);
    });

    it('cursorAfter gives the rows just after it', async () => {
      const after = Query.cursorAfter('r2');
      expect(await page(after, Query.limit(2), Query.offset(1))).toEqual(['r4,r5', 6]);
    });

    it('takes a cursor the filters leave out, and the first of two', async () => {
      const others = Query.notEqual('n', 5);
      expect(await page(others, Query.cursorBefore('r5'), Query.limit(2))).toEqual(['r3,r4', 5]);
      expect(await page(Query.cursorAfter('r4'), Query.cursorBefore('r3'))).toEqual(['r5,r6', 6]);
    });

    it('refuses an unknown cursor and a limit of 0', async () => {
      await expect(page(Query.cursorBefore('zz'))).rejects.toMatchObject({
        type: 'general_cursor_not_found',
      });
      await expect(page(Query.limit(0))).rejects.toMatchObject({ type: 'general_query_invalid' });
    });
  });

  describe('transactions', () => {
    let tables: TablesDB;
    let transactionId: string;
    const get = (rowId: string, inside = true, queries?: string[]) =>
      tables.getRow({ ...db, rowId, queries, ...(inside ? { transactionId } : {}) });
    const create = (rowId: string, data: object, inside = true) =>
      tables.createRow({ ...db, rowId, data, ...(inside ? { transactionId } : {}) });
    const update = (rowId: string, data: object, inside = true) =>
      tables.updateRow({ ...db, rowId, data, ...(inside ? { transactionId } : {}) });
    const upsert = (rowId: string, data: object, inside = true) =>
      tables.upsertRow({ ...db, rowId, data, ...(inside ? { transactionId } : {}) });
    const remove = (rowId: string, inside = true) =>
      tables.deleteRow({ ...db, rowId, ...(inside ? { transactionId } : {}) });
    const list = async (...queries: string[]) => {
      const found = await tables.listRows({ ...db, queries, transactionId });
      return [found.rows.map((r) => r.$id).join(), found.total];
    };
    const commit = (id = transactionId) =>
      tables.updateTransaction({ transactionId: id, commit: true });
    const rollBack = () => tables.updateTransaction({ transactionId, rollback: true });

    const stored = () => (fake.rows('main', 'notes') as Record<string, unknown>[]).map((r) => r.n);

    const missing = { code: 404, type: 'row_not_found' };
    const conflict = { code: 409, type: 'transaction_conflict' };
    const notReady = { code: 400, type: 'transaction_not_ready' };

    beforeEach(async () => {
      tables = new TablesDB(admin);
      for (const n of [1, 2, 3]) fake.addRow('main', 'notes', { $id: `r${n}`, n, s: 's' });
      transactionId = (await tables.createTransaction()).$id;
    });

    it('get() sees its own writes, and nobody else does', async () => {
      await create('c', { n: 10 });
      await update('r1', { n: 100 });
      await update('r1', { s: 'z' });
      await upsert('r2', { n: 200 });
      await remove('r3');
      expect(await get('c')).toMatchObject({ n: 10, $createdAt: expect.any(String) });
      expect(await get('r1')).toMatchObject({ n: 100, s: 'z' });
      expect(await get('r2')).toMatchObject({ n: 200, s: 's' });
      await expect(get('r3')).rejects.toMatchObject(missing);
      expect((await get('r1', true, [Query.select(['s'])])).n).toBeUndefined();

      await expect(get('c', false)).rejects.toMatchObject(missing);
      expect(await get('r1', false)).toMatchObject({ n: 1, s: 's' });
      expect(await get('r3', false)).toMatchObject({ n: 3 });
      expect(stored()).toEqual([1, 2, 3]);
    });

    it('list() filters, orders and pages its own writes', async () => {
      await create('c', { n: 10 });
      await update('r1', { n: 100 });
      await remove('r2');
      const byN = Query.orderAsc('n');
      expect(await list(byN)).toEqual(['r3,c,r1', 3]);
      expect(await list(Query.greaterThan('n', 50))).toEqual(['r1', 1]);
      expect(await list(Query.equal('n', 1))).toEqual(['', 0]);
      expect(await list(byN, Query.cursorAfter('c'))).toEqual(['r1', 3]);
      expect(await list(byN, Query.cursorBefore('r1'), Query.limit(1))).toEqual(['c', 3]);
    });

    it('keeps writes to other tables apart', async () => {
      await tables.createRow({ ...db, tableId: 'other', rowId: 'o', data: {}, transactionId });
      expect(await list()).toEqual(['r1,r2,r3', 3]);
    });

    it('refuses to change or delete a row it does not see', async () => {
      await remove('r1');
      await expect(update('r1', { n: 5 })).rejects.toMatchObject(missing);
      await expect(remove('r1')).rejects.toMatchObject(missing);
      await expect(update('nope', {})).rejects.toMatchObject(missing);
      await create('c', { n: 1 });
      await remove('c');
      await expect(get('c')).rejects.toMatchObject(missing);
      await commit();
      expect(fake.rows('main', 'notes').map((r) => r.$id)).toEqual(['r2', 'r3']);
    });

    it('a deleted row can be created again', async () => {
      await remove('r1');
      await create('r1', { n: 9 });
      expect((await get('r1')).s).toBeUndefined();
      await commit();
      expect((await get('r1', false)).n).toBe(9);
    });

    it('does not bring back a row deleted from outside', async () => {
      await update('r1', { n: 2 });
      await remove('r1', false);
      await expect(get('r1')).rejects.toMatchObject(missing);
    });

    it('reads the stored rows once it is over, but takes no more writes', async () => {
      await update('r1', { n: 100 });
      expect((await rollBack()).status).toBe('failed');
      expect((await get('r1')).n).toBe(1);
      await expect(update('r1', { n: 5 })).rejects.toMatchObject(notReady);
      await expect(commit()).rejects.toMatchObject(notReady);
    });

    it('refuses an unknown transaction', async () => {
      transactionId = 'unknown';
      const unknown = { code: 404, type: 'transaction_not_found' };
      await expect(get('r1')).rejects.toMatchObject(unknown);
      await expect(list()).rejects.toMatchObject(unknown);
      await expect(update('r1', {})).rejects.toMatchObject(unknown);
    });

    it.each<[string, () => Promise<unknown>]>([
      ['update', () => update('r1', { n: 2 })],
      ['upsert', () => upsert('r1', { n: 2 })],
      ['delete', () => remove('r1')],
    ])('fails the commit when the row changed since: %s', async (_, stage) => {
      await create('c', { n: 1 });
      await stage();
      await update('r1', { n: 9 }, false);
      await expect(commit()).rejects.toMatchObject(conflict);
      // Nothing of it is written, and it is over.
      expect(stored()).toEqual([9, 2, 3]);
      await expect(rollBack()).rejects.toMatchObject(notReady);
    });

    it('conflicts over any column, permissions, and a change that was undone', async () => {
      const outside: (() => Promise<unknown>)[] = [
        () => update('r1', { s: 'other' }, false),
        () => tables.updateRow({ ...db, rowId: 'r1', permissions: ['read("any")'] }),
        async () => {
          await update('r1', { n: 50 }, false);
          await update('r1', { n: 1 }, false);
        },
        async () => {
          await remove('r1', false);
          await create('r1', { n: 1 }, false);
        },
      ];
      for (const change of outside) {
        transactionId = (await tables.createTransaction()).$id;
        await update('r1', { n: 2 });
        await change();
        await expect(commit()).rejects.toMatchObject(conflict);
      }
    });

    it('does not conflict over an outside write that changes nothing', async () => {
      const { $updatedAt } = await get('r1', false);
      await update('r1', { n: 2 });
      await update('r1', { n: 1 }, false);
      await upsert('r1', { n: 1, s: 's' }, false);
      expect((await get('r1', false)).$updatedAt).toBe($updatedAt);
      expect((await commit()).status).toBe('committed');
      expect((await get('r1', false)).n).toBe(2);
    });

    it('conflicts over rows it writes, from when it first wrote them', async () => {
      // Read only, so a change to it is no conflict.
      await get('r2');
      // Changed before this transaction wrote it.
      await update('r1', { n: 9 }, false);
      await update('r1', { n: 10 });
      await update('r1', { n: 11 });
      await update('r2', { n: 20 }, false);
      await commit();
      expect(stored()).toEqual([11, 20, 3]);

      transactionId = (await tables.createTransaction()).$id;
      await update('r3', { n: 30 });
      await update('r3', { n: 31 }, false);
      await update('r3', { n: 32 });
      await expect(commit()).rejects.toMatchObject(conflict);
    });

    it('conflicts over a row created from outside', async () => {
      await create('new', { n: 1 });
      await create('new', { n: 9 }, false);
      await expect(commit()).rejects.toMatchObject(conflict);

      transactionId = (await tables.createTransaction()).$id;
      await upsert('newer', { n: 1 });
      await create('newer', { n: 9 }, false);
      await expect(commit()).rejects.toMatchObject(conflict);
    });

    it('answers 404 for a row deleted from outside, unless it can be created', async () => {
      await update('r1', { n: 2 });
      await remove('r1', false);
      await expect(commit()).rejects.toMatchObject(missing);

      transactionId = (await tables.createTransaction()).$id;
      await upsert('r2', { n: 22 });
      await remove('r2', false);
      await commit();
      expect((await get('r2', false)).n).toBe(22);
    });

    it('lets the first of two transactions on a row win', async () => {
      const second = (await tables.createTransaction()).$id;
      await update('r1', { n: 10 });
      await tables.updateRow({ ...db, rowId: 'r1', data: { n: 20 }, transactionId: second });
      await commit();
      await expect(commit(second)).rejects.toMatchObject(conflict);
      expect((await get('r1', false)).n).toBe(10);
    });

    it('withTransaction() reads what it wrote, and rethrows a conflict', async () => {
      const repo = new TableRepository<Models.Row & { n: number }>(tables, 'main', 'notes');
      await withTransaction(repo, async (tx) => {
        const notes = tx.use(repo);
        await notes.update('r1', { n: 2 });
        expect((await notes.get('r1')).n).toBe(2);
      });
      expect((await repo.get('r1')).n).toBe(2);
      await expect(
        withTransaction(repo, async (tx) => {
          await tx.use(repo).update('r1', { n: 3 });
          await repo.update('r1', { n: 4 });
        }),
      ).rejects.toMatchObject(conflict);
      expect((await repo.get('r1')).n).toBe(4);
    });
  });

  it('signs in with email and password, and returns the secret only to a server with a key', async () => {
    fake.addUser({ $id: 'u1', email: 'u1@example.com' }, { password: 'correct horse' });
    const session = await new Account(admin).createEmailPasswordSession({
      email: 'u1@example.com',
      password: 'correct horse',
    });
    expect(session.secret).not.toBe('');
    const asUser = new Client().setEndpoint(fake.endpoint).setSession(session.secret);
    expect((await new Account(asUser).get()).$id).toBe('u1');

    const keyless = new Client().setEndpoint(fake.endpoint).setProject(fake.projectId);
    const withoutKey = await new Account(keyless).createEmailPasswordSession({
      email: 'u1@example.com',
      password: 'correct horse',
    });
    expect(withoutKey.secret).toBe('');
    await expect(
      new Account(admin).createEmailPasswordSession({ email: 'u1@example.com', password: 'nope' }),
    ).rejects.toMatchObject({ code: 401, type: 'user_invalid_credentials' });
  });

  it('turns a one-time token into a session once', async () => {
    fake.addUser({ $id: 'u2' });
    const secret = fake.createToken('u2');
    const account = new Account(admin);
    const session = await account.createSession({ userId: 'u2', secret });
    expect(session.userId).toBe('u2');
    await expect(account.createSession({ userId: 'u2', secret })).rejects.toMatchObject({
      code: 401,
    });
  });

  const asSession = (secret: string) => new Client().setEndpoint(fake.endpoint).setSession(secret);

  it('holds back a session until its second factor', async () => {
    fake.addUser({ $id: 'u3', mfa: true });
    const client = asSession(fake.createSession('u3'));
    const account = new Account(client);
    const pending = { code: 401, type: 'user_more_factors_required' };
    await expect(account.get()).rejects.toMatchObject(pending);
    await expect(account.getSession({ sessionId: 'current' })).rejects.toMatchObject(pending);
    await expect(new TablesDB(client).listRows(db)).rejects.toMatchObject(pending);

    await expect(account.listMFAFactors()).resolves.toMatchObject({ totp: true });
    const challenge = await account.createMFAChallenge({ factor: AuthenticationFactor.Totp });
    const session = await account.updateMFAChallenge({
      challengeId: challenge.$id,
      otp: fake.mfaCode,
    });
    expect(session.factors).toHaveLength(2);
    await expect(account.get()).resolves.toMatchObject({ $id: 'u3' });
  });

  it('creates anonymous sessions', async () => {
    const session = await new Account(admin).createAnonymousSession();
    expect(session.provider).toBe('anonymous');
    const account = new Account(asSession(session.secret));
    await expect(account.get()).resolves.toMatchObject({ email: '', phone: '' });
    await expect(account.getSession({ sessionId: 'current' })).resolves.toMatchObject({
      $id: session.$id,
      secret: '',
    });
  });

  it('refuses rows to guests', async () => {
    const guest = new Client().setEndpoint(fake.endpoint);
    await expect(
      new TablesDB(guest).createRow({ ...db, rowId: ID.unique(), data: {} }),
    ).rejects.toMatchObject({ code: 401 });
  });

  it('fails requests on demand', async () => {
    fake.fail({ path: '/tablesdb/main/tables/notes/rows', status: 503, times: 1 });
    const tables = new TablesDB(admin);
    await expect(tables.listRows(db)).rejects.toMatchObject({ code: 503 });
    await expect(tables.listRows(db)).resolves.toMatchObject({ total: 0 });
  });
});
