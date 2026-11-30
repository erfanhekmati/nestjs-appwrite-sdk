import { randomUUID } from 'node:crypto';
import { Body, Controller, type INestApplication, Logger, Module, Post, Req } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { Request } from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppwriteExceptionFilter,
  AppwriteModule,
  type AppwriteModuleOptions,
  AppwriteSessionService,
  type LimitStore,
} from '../../src/index.js';
import { RedisLimitStore } from '../../src/redis/index.js';
import { MemoryLimitStore } from '../../src/session/rate-limit/memory-limit-store.js';
import { FakeAppwrite } from '../../src/testing/index.js';
import { TestRedis, redisUrl } from '../support/redis.js';

@Controller('auth')
class AuthController {
  constructor(private readonly sessions: AppwriteSessionService) {}

  @Post('login')
  login(@Req() req: Request, @Body() body: { email: string; password: string }) {
    return this.sessions.signInWithPassword(req, body);
  }

  @Post('signup')
  signUp(@Req() req: Request, @Body() body: { email: string; password: string }) {
    return this.sessions.signUp(req, body);
  }

  @Post('recovery')
  recover(@Req() req: Request, @Body() body: { email: string }) {
    return this.sessions.sendRecoveryCode(req, body.email);
  }

  @Post('reset')
  reset(@Req() req: Request, @Body() body: { email: string; code: string; password: string }) {
    return this.sessions.completeRecoveryWithCode(req, body);
  }
}

describe('limitStore', () => {
  let fake: FakeAppwrite;
  const apps: INestApplication[] = [];

  beforeAll(async () => {
    fake = await FakeAppwrite.start();
  });

  afterAll(() => fake?.close());

  beforeEach(() => {
    fake.reset();
    fake.addUser({ $id: 'ana', email: 'ana@example.com' }, { password: 'right' });
  });

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  async function start(options: Partial<AppwriteModuleOptions>): Promise<INestApplication> {
    @Module({
      imports: [AppwriteModule.forRoot({ ...fake.moduleOptions(), ...options })],
      controllers: [AuthController],
      providers: [{ provide: APP_FILTER, useClass: AppwriteExceptionFilter }],
    })
    class AppModule {}

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const app = moduleRef.createNestApplication();
    apps.push(app);
    await app.listen(0);
    return app;
  }

  const post = (app: INestApplication, path: string, body: object) =>
    request(app.getHttpServer()).post(`/auth/${path}`).send(body);
  const login = (app: INestApplication, password: string) =>
    post(app, 'login', { email: 'ana@example.com', password });

  for (const [name, available] of [
    ['one store in memory', true],
    ['a real Redis', redisUrl !== undefined],
  ] as const) {
    describe.skipIf(!available)(`two instances with ${name}`, () => {
      let redis: TestRedis | undefined;
      let store: LimitStore;

      beforeEach(async () => {
        if (name === 'a real Redis') {
          redis = await TestRedis.connect(redisUrl!);
          store = new RedisLimitStore(redis, { prefix: `test-${randomUUID()}` });
        } else {
          store = new MemoryLimitStore();
        }
      });

      afterEach(() => redis?.close());

      const startTwo = async (options: Partial<AppwriteModuleOptions> = {}) =>
        [
          await start({ limitStore: store, ...options }),
          await start({ limitStore: store, ...options }),
        ] as const;

      it('share the limit, also for parallel guesses', async () => {
        const two = await startTwo();

        const responses = await Promise.all(
          Array.from({ length: 100 }, (_, i) => login(two[i % 2]!, 'wrong')),
        );

        expect(responses.filter(({ status }) => status === 401)).toHaveLength(10);
        expect(responses.filter(({ status }) => status === 429)).toHaveLength(90);
        expect(fake.requests.filter((r) => r.path === '/account/sessions/email')).toHaveLength(10);
      });

      it('clear the failures everywhere after a correct sign-in', async () => {
        const [one, two] = await startTwo();
        for (let i = 0; i < 9; i++) await login(one, 'wrong').expect(401);
        await login(two, 'right').expect(201);

        for (let i = 0; i < 10; i++) await login(one, 'wrong').expect(401);
        const refused = await login(two, 'right').expect(429);
        expect(refused.body.retryAfter).toBeGreaterThan(800);
      });

      it('share the limits on messages, sign-ups and reset codes', async () => {
        const [one, two] = await startTwo({
          signInLimit: { maxFailures: 1 },
          accountLimit: { maxSends: 1, maxSignUps: 1 },
        });
        const recovery = { email: 'ana@example.com' };
        const reset = { ...recovery, code: '000000', password: 'new-password' };

        await post(one, 'recovery', recovery).expect(201);
        await post(two, 'recovery', recovery).expect(429);
        await post(one, 'signup', { email: 'x@example.com', password: 'password1' }).expect(201);
        await post(two, 'signup', { email: 'y@example.com', password: 'password1' }).expect(429);
        await post(one, 'reset', reset).expect(401);
        await post(two, 'reset', reset).expect(429);
        // Counted apart from the reset codes.
        await login(two, 'wrong').expect(401);
      });

      it('keep projects apart', async () => {
        const [one] = await startTwo();
        const other = await start({ limitStore: store, projectId: 'another-project' });
        for (let i = 0; i < 10; i++) await login(one, 'wrong').expect(401);
        await login(one, 'wrong').expect(429);

        expect((await login(other, 'wrong')).status).not.toBe(429);
      });
    });
  }

  it('gets neither addresses nor emails', async () => {
    const store = new MemoryLimitStore();
    const count = vi.spyOn(store, 'count');
    const app = await start({ limitStore: store });

    await login(app, 'wrong').expect(401);
    await post(app, 'recovery', { email: 'ana@example.com' }).expect(201);

    const counters = count.mock.calls.flatMap(([given]) => given);
    expect(counters).toHaveLength(4);
    for (const { key, group } of counters) {
      expect(key).toMatch(/^[0-9a-f]{64}$/);
      expect(group).toMatch(/:(sign-in:address|recipient|sender)$/);
    }
  });

  describe('when it fails', () => {
    let store: MemoryLimitStore;
    let down: boolean;
    let logged: ReturnType<typeof spyOnErrors>;
    const spyOnErrors = () => vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});

    beforeEach(() => {
      logged = spyOnErrors();
      vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
      down = true;
      store = new MemoryLimitStore();
      const count = store.count.bind(store);
      vi.spyOn(store, 'count').mockImplementation(async (counters) => {
        if (down) throw new Error('redis://10.0.0.5 refused the connection');
        return count(counters);
      });
    });

    const limitErrors = () =>
      logged.mock.calls
        .map(([message]) => String(message))
        .filter((m) => m.includes('limit store'));

    it('refuses limited calls with 503, and never asks Appwrite', async () => {
      const app = await start({ limitStore: store });

      const refused = await login(app, 'right').expect(503);
      await post(app, 'signup', { email: 'x@example.com', password: 'password1' }).expect(503);
      await post(app, 'recovery', { email: 'ana@example.com' }).expect(503);
      await post(app, 'reset', { email: 'ana@example.com', code: '1', password: 'p' }).expect(503);

      expect(JSON.stringify(refused.body)).not.toContain('10.0.0.5');
      expect(fake.requests).toHaveLength(0);
    });

    it('logs the error once per outage', async () => {
      const app = await start({ limitStore: store });
      for (let i = 0; i < 3; i++) await login(app, 'right').expect(503);
      expect(limitErrors()).toHaveLength(1);
      expect(limitErrors()[0]).toContain('10.0.0.5');

      down = false;
      await login(app, 'right').expect(201);
      down = true;
      await login(app, 'right').expect(503);
      expect(limitErrors()).toHaveLength(2);
    });

    it('counts in memory when told to, and returns to the store afterwards', async () => {
      const app = await start({ limitStore: store, limitStoreFailure: 'memory' });
      for (let i = 0; i < 10; i++) await login(app, 'wrong').expect(401);
      await login(app, 'right').expect(429);

      down = false;
      await login(app, 'right').expect(201);
    });

    it('does not fail a sign-in that Appwrite accepted before the store went down', async () => {
      down = false;
      const app = await start({ limitStore: store });
      vi.spyOn(store, 'takeBack').mockRejectedValue(new Error('down'));
      vi.spyOn(store, 'reset').mockImplementation(() => {
        throw new Error('down');
      });

      await login(app, 'right').expect(201);
      expect(limitErrors()).toHaveLength(1);
    });

    it('still answers with the error of Appwrite when a count cannot be taken back', async () => {
      down = false;
      const app = await start({ limitStore: store });
      vi.spyOn(store, 'takeBack').mockRejectedValue(new Error('down'));
      fake.fail({ path: '/account/sessions/email', status: 503, times: 1 });

      await login(app, 'right').expect(502);
    });

    it('is not asked when the limits are off', async () => {
      const app = await start({ limitStore: store, signInLimit: false, accountLimit: false });

      await login(app, 'right').expect(201);
      await post(app, 'recovery', { email: 'ana@example.com' }).expect(201);
    });
  });
});
