import { Controller, type INestApplication, Module, Post } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Client, ID, TablesDB } from 'node-appwrite';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveAppwriteOptions } from '../src/core/appwrite.options.js';
import {
  type AppwriteCallInfo,
  AppwriteAuthGuard,
  AppwriteClientFactory,
  AppwriteModule,
  AppwriteWebhook,
  type AppwriteWebhookEvent,
  WebhookEvent,
  signAppwriteWebhook,
} from '../src/index.js';
import { FakeAppwrite } from '../src/testing/index.js';

const URL_ROWS = 'https://api.example.com/hooks/rows';
const KEY = 'old-signature-key';
const NEW_KEY = 'new-signature-key';

@Controller('hooks')
class HooksController {
  @Post('rows')
  @AppwriteWebhook('rows')
  rows(@WebhookEvent() event: AppwriteWebhookEvent<{ $id: string }>) {
    return event;
  }

  @Post('unknown')
  @AppwriteWebhook('not-configured')
  unknown() {
    return {};
  }
}

describe('webhooks', () => {
  let app: INestApplication;
  let noRawBody: INestApplication;

  beforeAll(async () => {
    @Module({
      imports: [
        AppwriteModule.forRoot({
          endpoint: 'http://appwrite.test/v1',
          projectId: 'p1',
          webhooks: { rows: { url: URL_ROWS, signatureKey: [KEY, NEW_KEY] } },
        }),
      ],
      controllers: [HooksController],
      providers: [{ provide: APP_GUARD, useClass: AppwriteAuthGuard }],
    })
    class AppModule {}
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ rawBody: true });
    await app.init();
    noRawBody = (
      await Test.createTestingModule({ imports: [AppModule] }).compile()
    ).createNestApplication();
    await noRawBody.init();
  });
  afterAll(async () => {
    await app?.close();
    await noRawBody?.close();
  });

  const body = JSON.stringify({ $id: 'row1', title: 'Hi' });
  const deliver = (target = app, signature = signAppwriteWebhook(URL_ROWS, body, KEY)) =>
    request(target.getHttpServer())
      .post('/hooks/rows')
      .set('Content-Type', 'application/json')
      .set('X-Appwrite-Webhook-Signature', signature)
      .set('X-Appwrite-Webhook-Id', 'wh1')
      .set('X-Appwrite-Webhook-Name', 'Rows')
      .set('X-Appwrite-Webhook-Events', 'databases.main.tables.notes.rows.row1.create, databases.*')
      .set('X-Appwrite-Webhook-Project-Id', 'p1')
      .set('X-Appwrite-Webhook-User-Id', '')
      .send(body);

  it('accepts a correctly signed delivery past the global auth guard', async () => {
    const res = await deliver().expect(201);
    expect(res.body).toEqual({
      webhookId: 'wh1',
      webhookName: 'Rows',
      events: ['databases.main.tables.notes.rows.row1.create', 'databases.*'],
      projectId: 'p1',
      payload: { $id: 'row1', title: 'Hi' },
    });
  });

  it('accepts the new key while rotating', async () => {
    await deliver(app, signAppwriteWebhook(URL_ROWS, body, NEW_KEY)).expect(201);
  });

  it('rejects wrong, missing and tampered signatures', async () => {
    await deliver(app, signAppwriteWebhook(URL_ROWS, body, 'some-other-key')).expect(401);
    await deliver(app, signAppwriteWebhook('https://evil.example/hooks/rows', body, KEY)).expect(
      401,
    );
    await deliver(app, 'short').expect(401);
    await request(app.getHttpServer()).post('/hooks/rows').send(body).expect(401);
    await request(app.getHttpServer())
      .post('/hooks/rows')
      .set('Content-Type', 'application/json')
      .set('X-Appwrite-Webhook-Signature', signAppwriteWebhook(URL_ROWS, body, KEY))
      .send(JSON.stringify({ $id: 'row1', title: 'Changed' }))
      .expect(401);
  });

  it('rejects deliveries for another project', async () => {
    await deliver().set('X-Appwrite-Webhook-Project-Id', 'other').expect(401);
  });

  it('fails loudly when the app is misconfigured', async () => {
    await deliver(noRawBody).expect(500);
    await request(app.getHttpServer()).post('/hooks/unknown').send({}).expect(500);
  });

  it('validates the webhook options at startup', () => {
    const base = { endpoint: 'http://appwrite.test/v1', projectId: 'p1' };
    expect(() =>
      resolveAppwriteOptions(
        { ...base, webhooks: { a: { url: '/hooks', signatureKey: KEY } } },
        'd',
      ),
    ).toThrow(/url/);
    expect(() =>
      resolveAppwriteOptions(
        { ...base, webhooks: { a: { url: URL_ROWS, signatureKey: 'short' } } },
        'd',
      ),
    ).toThrow(/signatureKey/);
  });
});

describe('retries and instrumentation', () => {
  let fake: FakeAppwrite;
  beforeAll(async () => {
    fake = await FakeAppwrite.start();
  });
  afterAll(() => fake.close());
  beforeEach(() => fake.reset());

  const db = { databaseId: 'main', tableId: 'notes' };
  const tablesWith = (options: object) =>
    new TablesDB(
      new AppwriteClientFactory(
        resolveAppwriteOptions({ ...fake.moduleOptions(), ...options }, 'default'),
        'default',
      ).createAdminClient(),
    );
  const rowCalls = () => fake.requests.filter((r) => r.path === '/tablesdb/main/tables/notes/rows');

  it('retries reads that hit an outage or a rate limit', async () => {
    fake.fail({ method: 'GET', path: '/tablesdb/main/tables/notes/rows', status: 503, times: 1 });
    fake.fail({ method: 'GET', path: '/tablesdb/main/tables/notes/rows', status: 429, times: 1 });
    const tables = tablesWith({ retry: { attempts: 2, minDelay: 1, maxDelay: 2 } });
    await expect(tables.listRows(db)).resolves.toMatchObject({ total: 0 });
    expect(rowCalls()).toHaveLength(3);
  });

  it('gives up after the configured attempts', async () => {
    fake.fail({ method: 'GET', path: '/tablesdb/main/tables/notes/rows', status: 503, times: 5 });
    await expect(
      tablesWith({ retry: { attempts: 1, minDelay: 1, maxDelay: 1 } }).listRows(db),
    ).rejects.toMatchObject({ code: 503 });
    expect(rowCalls()).toHaveLength(2);
  });

  it('never retries writes or client errors', async () => {
    const tables = tablesWith({ retry: { minDelay: 1, maxDelay: 1 } });
    fake.fail({ method: 'POST', path: '/tablesdb/main/tables/notes/rows', status: 503 });
    await expect(tables.createRow({ ...db, rowId: ID.unique(), data: {} })).rejects.toMatchObject({
      code: 503,
    });
    fake.fail({ method: 'GET', path: '/tablesdb/main/tables/notes/rows', status: 400 });
    await expect(tables.listRows(db)).rejects.toMatchObject({ code: 400 });
    expect(rowCalls()).toHaveLength(2);
  });

  it('is off by default', async () => {
    fake.fail({ method: 'GET', path: '/tablesdb/main/tables/notes/rows', status: 503 });
    await expect(tablesWith({}).listRows(db)).rejects.toMatchObject({ code: 503 });
    expect(rowCalls()).toHaveLength(1);
  });

  it('reports every attempt to the instrument hook, without query strings', async () => {
    const seen: AppwriteCallInfo[] = [];
    const outcomes: string[] = [];
    const instrument = vi.fn(async <T>(call: AppwriteCallInfo, run: () => Promise<T>) => {
      seen.push(call);
      try {
        const result = await run();
        outcomes.push('ok');
        return result;
      } catch (error) {
        outcomes.push('error');
        throw error;
      }
    });
    fake.fail({ method: 'GET', path: '/tablesdb/main/tables/notes/rows', status: 502 });
    await tablesWith({ instrument, retry: { minDelay: 1, maxDelay: 1 } }).listRows({
      ...db,
      queries: ['{"method":"limit","values":[1]}'],
    });
    expect(seen).toEqual([
      {
        connection: 'default',
        method: 'GET',
        path: '/v1/tablesdb/main/tables/notes/rows',
        attempt: 1,
      },
      {
        connection: 'default',
        method: 'GET',
        path: '/v1/tablesdb/main/tables/notes/rows',
        attempt: 2,
      },
    ]);
    expect(outcomes).toEqual(['error', 'ok']);
  });

  it('validates retry options', () => {
    expect(() =>
      resolveAppwriteOptions({ ...fake.moduleOptions(), retry: { attempts: 99 } }, 'd'),
    ).toThrow(/attempts/);
    expect(() =>
      resolveAppwriteOptions({ ...fake.moduleOptions(), instrument: 'x' as never }, 'd'),
    ).toThrow(/instrument/);
  });

  it('leaves clients untouched when neither is configured', () => {
    const client = new AppwriteClientFactory(
      resolveAppwriteOptions(fake.moduleOptions(), 'd'),
      'd',
    ).createClient();
    expect(client.call).toBe(Client.prototype.call);
  });
});
