/**
 * Real webhook deliveries. Skipped unless `APPWRITE_WEBHOOKS` is set, as the server
 * has to be allowed to call this machine: see `.env.example`.
 */
import { Controller, type INestApplication, Injectable, Post } from '@nestjs/common';
import { ID, TablesDB, Webhooks } from 'node-appwrite';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AppwriteEventDispatcher,
  AppwriteEventsModule,
  AppwriteWebhook,
  type AppwriteWebhookEvent,
  OnAppwriteEvent,
  WebhookEvent,
} from '../../src/index.js';
import {
  adminClient,
  bootApp,
  clientFor,
  createUser,
  deleteCreatedUsers,
  env,
  sessionFor,
} from './support/app.js';
import { DATABASE } from './support/env.js';

// A name that resolves to this machine inside the Appwrite worker only.
const HOST = 'hooks.example.com';

const hooks = () => new Webhooks(adminClient());

afterAll(deleteCreatedUsers);

describe.skipIf(!env.webhooks)('webhooks and events', () => {
  const port = 3999;
  const url = `http://${HOST}:${port}/hooks/appwrite`;
  const signatureKey = randomBytes(32).toString('hex');
  const webhookId = `suite-${Date.now()}`;
  const onNote: AppwriteWebhookEvent<any>[] = [];
  const onUser: AppwriteWebhookEvent<any>[] = [];

  @Injectable()
  class Listener {
    @OnAppwriteEvent(`databases.${DATABASE}.tables.notes.rows.*.create`)
    note(event: AppwriteWebhookEvent<any>) {
      onNote.push(event);
    }

    @OnAppwriteEvent('users.*.create', 'users.*.delete')
    user(event: AppwriteWebhookEvent<any>) {
      onUser.push(event);
    }
  }

  @Controller('hooks')
  class HooksController {
    constructor(private readonly events: AppwriteEventDispatcher) {}

    @Post('appwrite')
    @AppwriteWebhook()
    receive(@WebhookEvent() event: AppwriteWebhookEvent<any>) {
      return this.events.dispatch(event);
    }
  }

  let app: INestApplication;
  const until = async (done: () => unknown) => {
    for (let i = 0; i < 50 && !done(); i++) await new Promise((r) => setTimeout(r, 1000));
  };

  beforeAll(async () => {
    app = await bootApp({
      imports: [AppwriteEventsModule],
      controllers: [HooksController],
      providers: [Listener],
      module: { webhooks: { default: { url, signatureKey } } },
      rawBody: true,
    });
    await app.listen(port, '127.0.0.1');
    await hooks().create({
      webhookId,
      url,
      name: 'Suite',
      events: ['databases.*.tables.*.rows.*.create', 'users.*.create', 'users.*.delete'],
      secret: signatureKey,
    });
  });

  afterAll(async () => {
    await hooks()
      .delete({ webhookId })
      .catch(() => {});
    await app?.close();
  });

  it('a real delivery passes the signature check and reaches its handlers', async () => {
    const tables = new TablesDB(adminClient());
    const rowId = ID.unique();
    const target = { databaseId: DATABASE, tableId: 'notes', rowId };
    const person = await createUser();
    await tables.createRow({ ...target, data: { title: 'hooked' } });
    await until(() => onNote.some((e) => e.payload.$id === rowId) && onUser.length);
    await tables.deleteRow(target);

    const hook = await hooks().get({ webhookId });
    const note = onNote.find((e) => e.payload.$id === rowId);
    expect(note, `no delivery; webhook state: ${JSON.stringify(hook)}`).toBeDefined();
    expect(note!.projectId).toBe(env.projectId);
    expect(note!.webhookId).toBe(webhookId);
    expect(note!.payload.title).toBe('hooked');
    expect(note!.events).toContain(`databases.${DATABASE}.tables.notes.rows.${rowId}.create`);
    expect(onUser.some((e) => e.payload.$id === person.id)).toBe(true);
  });

  it('reports the user who caused the event', async () => {
    const person = await createUser();
    const tables = new TablesDB(clientFor(await sessionFor(person)));
    const target = { databaseId: DATABASE, tableId: 'notes', rowId: ID.unique() };
    await tables.createRow({ ...target, data: { title: 'by a user' } });
    try {
      await until(() => onNote.some((e) => e.payload.$id === target.rowId));
      expect(onNote.find((e) => e.payload.$id === target.rowId)?.userId).toBe(person.id);
    } finally {
      await new TablesDB(adminClient()).deleteRow(target);
    }
  });

  it('refuses an unsigned request', async () => {
    await request(app.getHttpServer()).post('/hooks/appwrite').send({ $id: 'x' }).expect(401);
  });
});

describe.skipIf(!env.webhooks)('named webhook with rotating keys', () => {
  const port = 3997;
  const url = `http://${HOST}:${port}/hooks/audit`;
  const keys = {
    old: randomBytes(32).toString('hex'),
    new: randomBytes(32).toString('hex'),
    unknown: randomBytes(32).toString('hex'),
  };
  const run = Date.now();
  const id = (name: string) => `rotate-${name}-${run}`;
  const received: string[] = [];

  @Controller('hooks')
  class AuditController {
    @Post('audit')
    @AppwriteWebhook('audit')
    receive(@WebhookEvent() event: AppwriteWebhookEvent) {
      received.push(event.webhookId);
    }
  }

  let app: INestApplication;

  beforeAll(async () => {
    app = await bootApp({
      controllers: [AuditController],
      module: { webhooks: { audit: { url, signatureKey: [keys.new, keys.old] } } },
      rawBody: true,
    });
    await app.listen(port, '127.0.0.1');
    for (const [name, secret] of Object.entries(keys)) {
      await hooks().create({ webhookId: id(name), url, name, events: ['users.*.create'], secret });
    }
  });

  afterAll(async () => {
    for (const name of Object.keys(keys)) {
      await hooks()
        .delete({ webhookId: id(name) })
        .catch(() => {});
    }
    await app?.close();
  });

  it('accepts the new and the old key, and refuses any other', async () => {
    await createUser();
    let refused = '';
    for (let i = 0; i < 50 && !(received.length >= 2 && refused); i++) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const hook = await hooks().get({ webhookId: id('unknown') });
      refused = (hook as unknown as { logs: string }).logs;
    }
    expect([...received].sort()).toEqual([id('new'), id('old')]);
    expect(refused).toContain('401');
  });
});
