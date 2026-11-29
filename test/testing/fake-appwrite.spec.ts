import { Account, AuthenticationFactor, Client, ID, Query, TablesDB } from 'node-appwrite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
