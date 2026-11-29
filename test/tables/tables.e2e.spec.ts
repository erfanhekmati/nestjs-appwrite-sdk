import {
  Body,
  Controller,
  Get,
  type INestApplication,
  Injectable,
  Module,
  Param,
  Post,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { type Models, Query } from 'node-appwrite';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import {
  AppwriteAuthGuard,
  AppwriteExceptionFilter,
  AppwriteModule,
  CurrentUser,
  InjectTable,
  TableRepository,
  UserTable,
  ownerPermissions,
  withTransaction,
} from '../../src/index.js';
import { FakeAppwrite } from '../../src/testing/index.js';

type Account = Models.Row & { owner: string; balance: number };

@Injectable()
class Bank {
  constructor(@InjectTable('main', 'accounts') readonly accounts: TableRepository<Account>) {}

  transfer(from: string, to: string, amount: number, failMidway = false) {
    return withTransaction(this.accounts, async (tx) => {
      const accounts = tx.use(this.accounts);
      const a = await this.accounts.get(from);
      const b = await this.accounts.get(to);
      await accounts.update(from, { balance: a.balance - amount });
      if (failMidway) throw new Error('card declined');
      await accounts.update(to, { balance: b.balance + amount });
      return { ok: true };
    });
  }
}

@Controller('accounts')
class AccountsController {
  @Get()
  mine(@UserTable('main', 'accounts') accounts: TableRepository<Account>) {
    return accounts.list();
  }

  @Post()
  open(
    @UserTable('main', 'accounts') accounts: TableRepository<Account>,
    @CurrentUser('$id') userId: string,
    @Body() body: { balance: number },
  ) {
    return accounts.create(
      { owner: userId, balance: body.balance },
      { permissions: ownerPermissions(userId) },
    );
  }

  @Get(':id')
  async one(
    @UserTable('main', 'accounts') accounts: TableRepository<Account>,
    @Param('id') id: string,
  ) {
    return (await accounts.find(id)) ?? { missing: id };
  }
}

describe('tables and transactions', () => {
  let fake: FakeAppwrite;
  let app: INestApplication;
  let bank: Bank;
  let secret: string;

  beforeAll(async () => {
    fake = await FakeAppwrite.start();
    @Module({
      imports: [
        AppwriteModule.forRoot(fake.moduleOptions()),
        AppwriteModule.forTables([{ databaseId: 'main', tableId: 'accounts' }]),
      ],
      controllers: [AccountsController],
      providers: [
        Bank,
        { provide: APP_GUARD, useClass: AppwriteAuthGuard },
        { provide: APP_FILTER, useClass: AppwriteExceptionFilter },
      ],
    })
    class AppModule {}
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    bank = app.get(Bank);
  });
  afterAll(async () => {
    await app?.close();
    await fake?.close();
  });
  beforeEach(() => {
    fake.reset();
    fake.addUser({ $id: 'ivy' });
    secret = fake.createSession('ivy');
    fake.addRow('main', 'accounts', { $id: 'a', owner: 'ivy', balance: 100 });
    fake.addRow('main', 'accounts', { $id: 'b', owner: 'ivy', balance: 0 });
  });

  const balances = () => fake.rows('main', 'accounts').map((r) => [r.$id, (r as Account).balance]);

  it('injects typed repositories that use the API key', async () => {
    const row = await bank.accounts.get('a');
    expectTypeOf(row.balance).toEqualTypeOf<number>();
    expect(row.balance).toBe(100);
    const call = fake.requests.at(-1)!;
    expect(call.headers['x-appwrite-key']).toBe(fake.apiKey);
  });

  it('finds, lists and pages', async () => {
    expect(await bank.accounts.find('nope')).toBeNull();
    expect((await bank.accounts.findFirst([Query.equal('balance', 0)]))?.$id).toBe('b');
    expect((await bank.accounts.listAll()).map((r) => r.$id)).toEqual(['a', 'b']);
    const ids: string[] = [];
    for await (const row of bank.accounts.paginate([], { pageSize: 1 })) ids.push(row.$id);
    expect(ids).toEqual(['a', 'b']);
  });

  it('commits a transaction when the work succeeds', async () => {
    await expect(bank.transfer('a', 'b', 30)).resolves.toEqual({ ok: true });
    expect(balances()).toEqual([
      ['a', 70],
      ['b', 30],
    ]);
  });

  it('rolls back when the work throws, and rethrows the original error', async () => {
    await expect(bank.transfer('a', 'b', 30, true)).rejects.toThrow('card declined');
    expect(balances()).toEqual([
      ['a', 100],
      ['b', 0],
    ]);
    const patch = fake.requests.filter(
      (r) => r.method === 'PATCH' && r.path.startsWith('/tablesdb/transactions/'),
    );
    expect(patch.at(-1)?.body).toMatchObject({ rollback: true });
  });

  it('rolls back and reports the error when the commit fails', async () => {
    fake.fail({
      method: 'PATCH',
      path: /^\/tablesdb\/transactions\//,
      status: 409,
      type: 'transaction_conflict',
    });
    await expect(bank.transfer('a', 'b', 30)).rejects.toMatchObject({ code: 409 });
  });

  it('acts as the signed-in user with @UserTable()', async () => {
    const res = await request(app.getHttpServer())
      .post('/accounts')
      .set('X-Appwrite-Session', secret)
      .send({ balance: 5 })
      .expect(201);
    expect(res.body.$permissions).toEqual([
      'read("user:ivy")',
      'update("user:ivy")',
      'delete("user:ivy")',
    ]);
    const create = fake.requests.find((r) => r.method === 'POST' && r.path.endsWith('/rows'))!;
    expect(create.headers['x-appwrite-session']).toBe(secret);
    expect(create.headers['x-appwrite-key']).toBeUndefined();
    await request(app.getHttpServer())
      .get('/accounts/zzz')
      .set('X-Appwrite-Session', secret)
      .expect(200, { missing: 'zzz' });
  });

  it('rejects tables without IDs', () => {
    expect(() => AppwriteModule.forTables([{ databaseId: '', tableId: 'x' }])).toThrow(
      /databaseId/,
    );
  });
});
