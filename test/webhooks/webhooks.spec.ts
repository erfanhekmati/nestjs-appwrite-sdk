import { Controller, type INestApplication, Module, Post } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveAppwriteOptions } from '../../src/core/appwrite.options.js';
import {
  AppwriteAuthGuard,
  AppwriteModule,
  AppwriteWebhook,
  type AppwriteWebhookEvent,
  WebhookEvent,
  signAppwriteWebhook,
} from '../../src/index.js';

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
