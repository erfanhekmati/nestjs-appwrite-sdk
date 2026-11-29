/** The Fastify adapter, with real credentials. */
import { Body, Controller, Get, Module, Post } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import {
  AppwriteAuthGuard,
  type AppwriteAuthFlow,
  AppwriteModule,
  AuthFlow,
  CurrentUser,
  Public,
} from '../../src/index.js';
import { createUser, deleteCreatedUsers, options } from './support/app.js';

afterAll(deleteCreatedUsers);

describe('Fastify', () => {
  @Controller()
  class FastifyController {
    @Public()
    @Post('sign-in')
    signIn(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: { email: string; password: string }) {
      return flow.signInWithPassword(body);
    }

    @Get('me')
    me(@CurrentUser('$id') id: string) {
      return { id };
    }
  }

  @Module({
    imports: [AppwriteModule.forRoot(options())],
    controllers: [FastifyController],
    providers: [{ provide: APP_GUARD, useClass: AppwriteAuthGuard }],
  })
  class App {}

  it('signs in by cookie and authenticates', async () => {
    const person = await createUser();
    const moduleRef = await Test.createTestingModule({ imports: [App] }).compile();
    const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    try {
      await app.init();
      await app.getHttpAdapter().getInstance().ready();
      const res = await request(app.getHttpServer()).post('/sign-in').send(person).expect(201);
      const cookie = ([] as string[]).concat(res.headers['set-cookie'] ?? [])[0]!;
      const me = await request(app.getHttpServer())
        .get('/me')
        .set('Cookie', cookie.split(';')[0]!)
        .expect(200);
      expect(me.body).toEqual({ id: person.id });
    } finally {
      await app.close();
    }
  });
});
