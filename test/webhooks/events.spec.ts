import {
  Controller,
  type INestApplication,
  Injectable,
  Module,
  NotFoundException,
  Post,
  Scope,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AppwriteException } from 'node-appwrite';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AppwriteAuthGuard,
  AppwriteEventDispatcher,
  AppwriteEventsModule,
  AppwriteExceptionFilter,
  AppwriteModule,
  AppwriteWebhook,
  type AppwriteWebhookEvent,
  OnAppwriteEvent,
  WebhookEvent,
  signAppwriteWebhook,
} from '../../src/index.js';

const URL = 'https://api.example.com/hooks/appwrite';
const KEY = 'event-signature-key';

/** Every call, as `[handler, payload ID]`. */
const calls: [string, string][] = [];
const failures = new Map<string, () => unknown>();

function record(handler: string, event: AppwriteWebhookEvent): unknown {
  calls.push([handler, String(event.payload.$id)]);
  return failures.get(handler)?.();
}

class BaseListener {
  @OnAppwriteEvent('users.*.create')
  inherited(event: AppwriteWebhookEvent) {
    record('inherited', event);
  }
}

@Injectable()
class NotesListener extends BaseListener {
  private readonly name = 'notes';

  @OnAppwriteEvent('databases.main.tables.notes.rows.*.create')
  async created(event: AppwriteWebhookEvent) {
    // Proves the handler runs on its instance.
    await record(`${this.name}.created`, event);
  }

  @OnAppwriteEvent('databases.*.tables.*.rows.*.create')
  @OnAppwriteEvent('databases.*.tables.*.rows.*.delete', 'teams.*')
  changed(event: AppwriteWebhookEvent) {
    return record('changed', event);
  }

  @OnAppwriteEvent('databases.main.tables.notes.rows.special.update')
  special(event: AppwriteWebhookEvent) {
    return record('special', event);
  }

  get dangerous(): never {
    throw new Error('Discovery must not read getters');
  }
}

@Controller('hooks')
class HooksController {
  constructor(private readonly events: AppwriteEventDispatcher) {}

  @Post('appwrite')
  @AppwriteWebhook()
  receive(@WebhookEvent() event: AppwriteWebhookEvent) {
    return this.events.dispatch(event);
  }

  @OnAppwriteEvent('buckets.*.create')
  onBucket(event: AppwriteWebhookEvent) {
    record('controller', event);
  }
}

@Module({
  // An alias and the class share one instance, which must run once.
  providers: [NotesListener, { provide: 'ALIAS', useExisting: NotesListener }],
})
class ListenerModule {}

@Module({
  imports: [
    AppwriteModule.forRoot({
      endpoint: 'http://appwrite.test/v1',
      projectId: 'p1',
      webhooks: { default: { url: URL, signatureKey: KEY } },
    }),
    AppwriteEventsModule,
    ListenerModule,
  ],
  controllers: [HooksController],
  providers: [
    { provide: APP_GUARD, useClass: AppwriteAuthGuard },
    { provide: APP_FILTER, useClass: AppwriteExceptionFilter },
  ],
})
class AppModule {}

const eventsFor = (name: string) => {
  const parts = name.split('.');
  // Appwrite lists the event along with versions that have IDs replaced by `*`.
  const wildcard = parts.map((part, i) => (i % 2 === 1 && i < parts.length - 1 ? '*' : part));
  return [name, wildcard.join('.')];
};

describe('@OnAppwriteEvent()', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ rawBody: true });
    await app.init();
  });
  afterAll(() => app.close());
  beforeEach(() => {
    calls.length = 0;
    failures.clear();
  });

  const deliver = (events: string[], signature?: string) => {
    const body = JSON.stringify({ $id: 'r1' });
    return request(app.getHttpServer())
      .post('/hooks/appwrite')
      .set('Content-Type', 'application/json')
      .set('X-Appwrite-Webhook-Signature', signature ?? signAppwriteWebhook(URL, body, KEY))
      .set('X-Appwrite-Webhook-Events', events.join(','))
      .set('X-Appwrite-Webhook-Project-Id', 'p1')
      .send(body);
  };
  const handlers = () => calls.map(([handler]) => handler).sort();

  it('runs each matching handler once per delivery', async () => {
    const res = await deliver(eventsFor('databases.main.tables.notes.rows.r1.create')).expect(201);
    expect(res.text).toBe('');
    expect(handlers()).toEqual(['changed', 'notes.created']);
    expect(calls.every(([, id]) => id === 'r1')).toBe(true);
  });

  it('matches any one of a handler’s patterns', async () => {
    await deliver(eventsFor('databases.other.tables.t.rows.r1.delete')).expect(201);
    expect(handlers()).toEqual(['changed']);
    calls.length = 0;
    await deliver(['teams.t1']).expect(201);
    expect(handlers()).toEqual(['changed']);
  });

  it('matches a named segment only against that name', async () => {
    await deliver(['databases.main.tables.notes.rows.r1.update']).expect(201);
    await deliver(['databases.*.tables.*.rows.*.update']).expect(201);
    expect(calls).toHaveLength(0);
    await deliver(eventsFor('databases.main.tables.notes.rows.special.update')).expect(201);
    expect(handlers()).toEqual(['special']);
  });

  it('matches whole events only', async () => {
    await deliver(['users.u1.create.extra', 'users.u1', 'teams.t1.update']).expect(201);
    expect(calls).toHaveLength(0);
  });

  it('finds inherited and controller methods', async () => {
    await deliver(['users.u1.create', 'buckets.b1.create']).expect(201);
    expect(handlers()).toEqual(['controller', 'inherited']);
  });

  it('does nothing for an event without handlers', async () => {
    await deliver(['functions.f1.create']).expect(201);
    expect(calls).toHaveLength(0);
  });

  it('runs nothing for an unsigned delivery', async () => {
    await deliver(['users.u1.create'], 'forged').expect(401);
    expect(calls).toHaveLength(0);
  });

  it.each([
    [
      'a thrown error',
      () => {
        throw new Error('boom');
      },
    ],
    ['a rejected promise', () => Promise.reject(new Error('boom'))],
    [
      'an HTTP exception',
      () => {
        throw new NotFoundException();
      },
    ],
    [
      'an Appwrite error',
      () => {
        throw new AppwriteException('Row not found', 404);
      },
    ],
  ])('answers 500 after %s, having run every handler', async (_, fail) => {
    failures.set('changed', fail);
    await deliver(eventsFor('databases.main.tables.notes.rows.r1.create')).expect(500);
    expect(handlers()).toEqual(['changed', 'notes.created']);
  });

  it('waits for slow handlers even when another fails', async () => {
    let finished = false;
    failures.set('changed', () => Promise.reject(new Error('boom')));
    failures.set(
      'notes.created',
      () => new Promise<void>((done) => setTimeout(() => done(void (finished = true)), 30)),
    );
    await deliver(eventsFor('databases.main.tables.notes.rows.r1.create')).expect(500);
    expect(finished).toBe(true);
  });

  it('dispatches before the app has finished starting', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await moduleRef.get(AppwriteEventDispatcher).dispatch({
      webhookId: '',
      webhookName: '',
      projectId: 'p1',
      events: ['users.u1.create'],
      payload: { $id: 'u1' },
    });
    expect(calls).toEqual([['inherited', 'u1']]);
    await moduleRef.close();
  });

  it.each([
    ['request', Scope.REQUEST],
    ['transient', Scope.TRANSIENT],
  ])('refuses a %s-scoped listener at startup', async (_, scope) => {
    @Injectable({ scope })
    class ScopedListener {
      @OnAppwriteEvent('users.*.create')
      handle() {}
    }
    const moduleRef = await Test.createTestingModule({
      imports: [AppwriteEventsModule],
      providers: [ScopedListener],
    }).compile();
    await expect(moduleRef.init()).rejects.toThrow(/ScopedListener.*singleton/);
  });

  it('rejects missing and empty patterns', () => {
    for (const patterns of [[], [''], ['users..create'], ['users.*.']] as const) {
      expect(() => OnAppwriteEvent(...(patterns as unknown as [string]))).toThrow(
        /OnAppwriteEvent/,
      );
    }
  });
});
