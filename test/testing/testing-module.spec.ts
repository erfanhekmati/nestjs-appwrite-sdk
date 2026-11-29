import { Controller, Get, type INestApplication, Injectable, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { type Models, Users } from 'node-appwrite';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AppwriteAuth,
  type AppwriteAuthContext,
  AppwriteAuthGuard,
  AppwriteModule,
  CurrentUser,
  RequireTeam,
} from '../../src/index.js';
import { AppwriteTestingModule } from '../../src/testing/index.js';

@Injectable()
class UserDirectory {
  constructor(private readonly users: Users) {}

  async count(): Promise<number> {
    return (await this.users.list()).total;
  }
}

@Controller()
class MeController {
  @Get('me')
  me(@CurrentUser() user: Models.User) {
    return { id: user.$id, labels: user.labels };
  }

  @Get('session')
  async session(@AppwriteAuth() auth: AppwriteAuthContext) {
    const { userId, provider } = await auth.session();
    return { userId, provider };
  }

  @RequireTeam('admins')
  @Get('admin')
  admin() {
    return { ok: true };
  }
}

@Module({
  imports: [AppwriteModule.forFeature([Users])],
  providers: [UserDirectory],
  exports: [UserDirectory],
})
class DirectoryModule {}

describe('AppwriteTestingModule', () => {
  let app: INestApplication | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function start(options: Parameters<typeof AppwriteTestingModule.forRoot>[0]) {
    const moduleRef = await Test.createTestingModule({
      imports: [AppwriteTestingModule.forRoot(options)],
      controllers: [MeController],
      providers: [{ provide: APP_GUARD, useClass: AppwriteAuthGuard }],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    return app.getHttpServer();
  }

  it('lets feature modules be tested with overridden services', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppwriteTestingModule.forRoot(), DirectoryModule],
    })
      .overrideProvider(Users)
      .useValue({ list: vi.fn().mockResolvedValue({ total: 3, users: [] }) })
      .compile();

    await expect(moduleRef.get(UserDirectory).count()).resolves.toBe(3);
  });

  it('never reaches the network with services it did not replace', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppwriteTestingModule.forRoot(), DirectoryModule],
    }).compile();

    await expect(moduleRef.get(UserDirectory).count()).rejects.toThrow(
      /network calls are disabled/,
    );
  });

  it('signs every request in as the given user', async () => {
    const server = await start({ user: { $id: 'tester', labels: ['beta'] } });
    await request(server)
      .get('/me')
      .expect(200, { id: 'tester', labels: ['beta'] });
  });

  it('uses the given memberships for team checks', async () => {
    let server = await start({ user: {}, memberships: [{ teamId: 'admins' }] });
    await request(server).get('/admin').expect(200);
    await app?.close();
    server = await start({ user: {}, memberships: [{ teamId: 'others' }] });
    await request(server).get('/admin').expect(403);
  });

  it('gives the user a session, which can be overridden', async () => {
    let server = await start({ user: { $id: 'tester' } });
    await request(server).get('/session').expect(200, { userId: 'tester', provider: 'email' });
    await app?.close();
    server = await start({ user: { $id: 'tester' }, session: { provider: 'google' } });
    await request(server).get('/session').expect(200, { userId: 'tester', provider: 'google' });
  });

  it('treats every request as a guest with user: null', async () => {
    const server = await start({ user: null });
    await request(server).get('/me').expect(401);
  });
});
