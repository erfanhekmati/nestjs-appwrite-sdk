import { type INestApplication, type Type } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  AppwriteAuthGuard,
  AppwriteExceptionFilter,
  AppwriteModule,
  type AppwriteModuleOptions,
} from '../../../src/index.js';
import { Account, Client, ID, Teams, Users } from 'node-appwrite';
import { randomBytes } from 'node:crypto';
import { env } from './env.js';

export { env };

export const options = (extra: Partial<AppwriteModuleOptions> = {}): AppwriteModuleOptions => ({
  endpoint: env.endpoint,
  projectId: env.projectId,
  apiKey: env.apiKey,
  ...extra,
});

export const adminClient = () =>
  new Client().setEndpoint(env.endpoint).setProject(env.projectId).setKey(env.apiKey);

export const users = () => new Users(adminClient());
export const teams = () => new Teams(adminClient());

const created: string[] = [];

export interface Person {
  id: string;
  email: string;
  password: string;
}

export async function createUser(): Promise<Person> {
  const email = `suite-${randomBytes(6).toString('hex')}@example.com`;
  const password = `Aa1!-${randomBytes(12).toString('hex')}`;
  const user = await users().create({ userId: ID.unique(), email, password, name: 'Suite' });
  created.push(user.$id);
  return { id: user.$id, email, password };
}

export const track = (userId: string) => created.push(userId);

/** A real session secret, as a client that stores it would hold. */
export async function sessionFor(person: Person): Promise<string> {
  const session = await new Account(adminClient()).createEmailPasswordSession({
    email: person.email,
    password: person.password,
  });
  return session.secret;
}

export const clientFor = (secret: string) =>
  new Client().setEndpoint(env.endpoint).setProject(env.projectId).setSession(secret);

export async function deleteCreatedUsers() {
  for (const userId of created.splice(0)) {
    await users()
      .delete({ userId })
      .catch(() => {});
  }
}

/** An app with the guard and the filter registered globally, as in the README. */
export async function bootApp(config: {
  imports?: any[];
  controllers?: Type[];
  providers?: any[];
  module?: Partial<AppwriteModuleOptions>;
  rawBody?: boolean;
}): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    imports: [AppwriteModule.forRoot(options(config.module)), ...(config.imports ?? [])],
    controllers: config.controllers ?? [],
    providers: [
      { provide: APP_GUARD, useClass: AppwriteAuthGuard },
      { provide: APP_FILTER, useClass: AppwriteExceptionFilter },
      ...(config.providers ?? []),
    ],
  }).compile();
  const app = moduleRef.createNestApplication({ rawBody: config.rawBody ?? false });
  await app.init();
  return app;
}
