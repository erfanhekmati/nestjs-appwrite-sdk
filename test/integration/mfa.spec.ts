/** MFA with an emailed code and with recovery codes. */
import { Body, Controller, Get, HttpCode, type INestApplication, Post } from '@nestjs/common';
import { AllowPendingMfa, AppwriteSession, CurrentUser } from '../../src/index.js';
import { Account, AuthenticationFactor } from 'node-appwrite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codeIn, waitForMail } from './support/mail.js';
import {
  bootApp,
  clientFor,
  createUser,
  deleteCreatedUsers,
  env,
  type Person,
  sessionFor,
  users,
} from './support/app.js';

@Controller()
class MfaController {
  @Get('me')
  me(@CurrentUser('$id') id: string) {
    return { id };
  }

  @AllowPendingMfa()
  @Get('mfa/factors')
  factors(@AppwriteSession(Account) account: Account) {
    return account.listMFAFactors();
  }

  @AllowPendingMfa()
  @Post('mfa/challenge')
  async challenge(
    @AppwriteSession(Account) account: Account,
    @Body() body: { factor: AuthenticationFactor },
  ) {
    return { challengeId: (await account.createMFAChallenge(body)).$id };
  }

  @AllowPendingMfa()
  @Post('mfa/verify')
  @HttpCode(204)
  async verify(
    @AppwriteSession(Account) account: Account,
    @Body() body: { challengeId: string; otp: string },
  ) {
    await account.updateMFAChallenge(body);
  }
}

let app: INestApplication;
let person: Person;
let recoveryCodes: string[];
const http = () => request(app.getHttpServer());

/** A new sign-in that still owes its second factor. */
const pending = async () => {
  const headers = { 'X-Appwrite-Session': await sessionFor(person) };
  const refused = await http().get('/me').set(headers).expect(401);
  expect(refused.body.appwriteType).toBe('user_more_factors_required');
  return headers;
};

const challenge = async (headers: Record<string, string>, factor: AuthenticationFactor) => {
  const res = await http().post('/mfa/challenge').set(headers).send({ factor });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.challengeId as string;
};

beforeAll(async () => {
  app = await bootApp({ controllers: [MfaController] });
  person = await createUser();
  await users().updateEmailVerification({ userId: person.id, emailVerification: true });
  const account = new Account(clientFor(await sessionFor(person)));
  recoveryCodes = (await account.createMFARecoveryCodes()).recoveryCodes;
  await users().updateMfa({ userId: person.id, mfa: true });
});

afterAll(async () => {
  await deleteCreatedUsers();
  await app?.close();
});

describe('second factors', () => {
  it('lists email and recovery codes', async () => {
    const res = await http()
      .get('/mfa/factors')
      .set(await pending())
      .expect(200);
    expect(res.body).toMatchObject({ email: true, recoveryCode: true });
  });

  it('completes with an emailed code', async () => {
    const headers = await pending();
    const challengeId = await challenge(headers, AuthenticationFactor.Email);
    const otp = codeIn(await waitForMail(env.mailpit, person.email, (m) => !!codeIn(m)))!;
    await http().post('/mfa/verify').set(headers).send({ challengeId, otp }).expect(204);
    await http().get('/me').set(headers).expect(200);
  });

  // Known failure on Appwrite 2.7.4: it takes the SDK's "recoverycode" when making the
  // challenge, then looks for "recoveryCode" when checking the code, so a good code is refused.
  // This asserts the refusal. Once it fails, the server accepts the SDK's value.
  it("known on 2.7.4: refuses a good recovery code sent as the SDK's recoverycode", async () => {
    const headers = await pending();
    const challengeId = await challenge(headers, AuthenticationFactor.Recoverycode);
    const otp = recoveryCodes[1]!;
    await http().post('/mfa/verify').set(headers).send({ challengeId, otp }).expect(401);
  });

  const camelCase = 'recoveryCode' as AuthenticationFactor;

  it('completes with a recovery code sent as "recoveryCode", which works once', async () => {
    const headers = await pending();
    const challengeId = await challenge(headers, camelCase);
    const otp = recoveryCodes[0]!;
    await http().post('/mfa/verify').set(headers).send({ challengeId, otp }).expect(204);
    await http().get('/me').set(headers).expect(200);

    const again = await pending();
    const next = await challenge(again, camelCase);
    await http().post('/mfa/verify').set(again).send({ challengeId: next, otp }).expect(401);
    await http().get('/me').set(again).expect(401);
  });
});
