import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resolveAppwriteOptions } from '../src/core/appwrite.options.js';
import {
  AppwriteAuthGuard,
  AllowPendingMfa,
  AppwriteAuthService,
  AppwriteClientFactory,
  OptionalAuth,
  RequireLabels,
  RequireTeamFromParam,
  getAppwriteAuthContext,
} from '../src/index.js';
import { FakeAppwrite } from '../src/testing/index.js';

class Handlers {
  open() {}
  admin() {}
  mfa() {}
  feed() {}
  team() {}
}
for (const [name, decorator] of [
  ['mfa', AllowPendingMfa()],
  ['feed', OptionalAuth()],
  ['team', RequireTeamFromParam('teamId')],
] as const) {
  decorator(Handlers.prototype, name, Object.getOwnPropertyDescriptor(Handlers.prototype, name)!);
}
RequireLabels('admin')(
  Handlers.prototype,
  'admin',
  Object.getOwnPropertyDescriptor(Handlers.prototype, 'admin')!,
);

function contextOf(
  type: string,
  args: unknown[],
  handler: Function = Handlers.prototype.open,
): ExecutionContext {
  return {
    getType: () => type,
    getHandler: () => handler,
    getClass: () => Handlers,
    getArgs: () => args,
    getArgByIndex: (i: number) => args[i],
    switchToHttp: () => ({
      getRequest: () => args[0],
      getResponse: () => args[1],
      getNext: () => args[2],
    }),
    switchToWs: () => ({
      getClient: () => args[0],
      getData: () => args[1],
      getPattern: () => 'message',
    }),
    switchToRpc: () => ({ getData: () => args[0], getContext: () => args[1] }),
  } as unknown as ExecutionContext;
}

describe('AppwriteAuthGuard on other transports', () => {
  let fake: FakeAppwrite;
  let guard: AppwriteAuthGuard;
  let secret: string;
  const cookieName = () => `a_session_${fake.projectId}`;

  beforeAll(async () => {
    fake = await FakeAppwrite.start();
    const clients = new AppwriteClientFactory(
      resolveAppwriteOptions(fake.moduleOptions(), 'default'),
      'default',
    );
    guard = new AppwriteAuthGuard(new Reflector(), new AppwriteAuthService(clients));
  });
  afterAll(() => fake.close());
  beforeEach(() => {
    fake.reset();
    fake.addUser({ $id: 'gus', labels: [] });
    secret = fake.createSession('gus');
  });

  describe('GraphQL', () => {
    it('reads credentials from context.req and stores the user there', async () => {
      const req = { headers: { 'x-appwrite-session': secret }, method: 'POST' };
      await expect(guard.canActivate(contextOf('graphql', [{}, {}, { req }, {}]))).resolves.toBe(
        true,
      );
      expect(getAppwriteAuthContext(req)?.user.$id).toBe('gus');
    });

    it('supports the Fastify driver (context.reply.request)', async () => {
      const request = { headers: { 'x-appwrite-session': secret }, method: 'POST' };
      const ctx = contextOf('graphql', [{}, {}, { reply: { request } }, {}]);
      await expect(guard.canActivate(ctx)).resolves.toBe(true);
    });

    it('throws HTTP errors, which GraphQL reports', async () => {
      const req = { headers: {}, method: 'POST' };
      await expect(
        guard.canActivate(contextOf('graphql', [{}, {}, { req }, {}])),
      ).rejects.toMatchObject({
        status: 401,
      });
    });

    it('applies CSRF protection to cookie-authenticated mutations', async () => {
      const req = {
        headers: { cookie: `${cookieName()}=${secret}`, 'sec-fetch-site': 'cross-site' },
        method: 'POST',
      };
      await expect(
        guard.canActivate(contextOf('graphql', [{}, {}, { req }, {}])),
      ).rejects.toMatchObject({
        status: 403,
      });
    });
  });

  describe('WebSocket', () => {
    const socketIo = (headers: Record<string, string>) => ({
      handshake: { headers, address: '10.0.0.1' },
    });

    it('reads a team ID from the message payload or GraphQL arguments', async () => {
      fake.addMembership('gus', 'acme');
      const socket = () => ({ handshake: { headers: { 'x-appwrite-session': secret } } });
      const ws = (data: unknown) =>
        guard.canActivate(contextOf('ws', [socket(), data], Handlers.prototype.team));
      await expect(ws({ teamId: 'acme' })).resolves.toBe(true);
      for (const data of [{ teamId: 'globex' }, { teamId: ['acme'] }, {}, 'acme', undefined]) {
        await expect(ws(data)).resolves.toBe(false);
      }

      const gql = (args: object) => {
        const req = { headers: { 'x-appwrite-session': secret } };
        return guard.canActivate(
          contextOf('graphql', [undefined, args, { req }], Handlers.prototype.team),
        );
      };
      await expect(gql({ teamId: 'acme' })).resolves.toBe(true);
      await expect(gql({ teamId: 'globex' })).rejects.toThrow(ForbiddenException);
      await expect(gql({ input: { teamId: 'acme' } })).rejects.toThrow(ForbiddenException);
    });

    it('drops a pending MFA client when the socket’s next message is checked', async () => {
      fake.addUser({ $id: 'mia', mfa: true });
      const socket: object = {
        handshake: { headers: { 'x-appwrite-session': fake.createSession('mia') } },
      };
      const pendingClient = () =>
        (socket as Record<symbol, unknown>)[Symbol.for('nestjs-appwrite-sdk:pending-mfa-client')];

      await guard.canActivate(contextOf('ws', [socket], Handlers.prototype.mfa));
      expect(pendingClient()).toBeDefined();
      await guard.canActivate(contextOf('ws', [socket], Handlers.prototype.feed));
      expect(pendingClient()).toBeUndefined();
    });

    it('reads the Socket.IO handshake and stores the user on the socket', async () => {
      const socket = socketIo({ 'x-appwrite-session': secret });
      await expect(guard.canActivate(contextOf('ws', [socket, {}]))).resolves.toBe(true);
      expect(getAppwriteAuthContext(socket)?.user.$id).toBe('gus');
    });

    it('reads the upgrade request of a ws socket', async () => {
      const socket = { request: { headers: { 'x-appwrite-jwt': fake.createJwt('gus') } } };
      await expect(guard.canActivate(contextOf('ws', [socket, {}]))).resolves.toBe(true);
    });

    it('answers false (Nest\'s "Forbidden resource") instead of throwing', async () => {
      await expect(guard.canActivate(contextOf('ws', [socketIo({}), {}]))).resolves.toBe(false);
      const plain = socketIo({ 'x-appwrite-session': secret });
      await expect(
        guard.canActivate(contextOf('ws', [plain, {}], Handlers.prototype.admin)),
      ).resolves.toBe(false);
    });

    it('blocks cross-site WebSocket hijacking with the session cookie', async () => {
      const hijack = socketIo({
        cookie: `${cookieName()}=${secret}`,
        origin: 'https://evil.example',
        host: 'api.example.com',
      });
      await expect(guard.canActivate(contextOf('ws', [hijack, {}]))).resolves.toBe(false);
      const sameOrigin = socketIo({
        cookie: `${cookieName()}=${secret}`,
        origin: 'https://api.example.com',
        host: 'api.example.com',
      });
      await expect(guard.canActivate(contextOf('ws', [sameOrigin, {}]))).resolves.toBe(true);
    });
  });

  it('still denies microservice contexts', async () => {
    await expect(guard.canActivate(contextOf('rpc', [{}, {}]))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});
