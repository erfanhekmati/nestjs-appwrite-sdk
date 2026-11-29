import { Controller, Get, type INestApplication, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AllowPendingMfa,
  AppwriteAuthGuard,
  AppwriteExceptionFilter,
  AppwriteModule,
  DenyAnonymous,
  Public,
  RequireRecentSignIn,
  RequireTeam,
  RequireTeamFromParam,
} from '../../src/index.js';
import { FakeAppwrite } from '../../src/testing/index.js';

const OK = { ok: true };

@Public()
@Controller('orgs')
class OrgsController {
  @RequireTeamFromParam('teamId')
  @Get(':teamId')
  member() {
    return OK;
  }

  @RequireTeamFromParam('teamId', 'owner', 'admin')
  @Get(':teamId/settings')
  settings() {
    return OK;
  }

  @RequireTeamFromParam('teamId')
  @RequireTeamFromParam('partnerId')
  @Get(':teamId/partners/:partnerId')
  partners() {
    return OK;
  }

  @RequireTeam('staff')
  @RequireTeamFromParam('teamId')
  @Get(':teamId/support')
  support() {
    return OK;
  }

  @RequireTeamFromParam('orgId')
  @Get(':teamId/misnamed')
  misnamed() {
    return OK;
  }
}

@Public()
@DenyAnonymous()
@Controller('members')
class MembersController {
  @Get()
  index() {
    return OK;
  }

  @AllowPendingMfa()
  @Get('mfa')
  mfa() {
    return OK;
  }
}

@RequireRecentSignIn({ minutes: 60 })
@Controller('account')
class AccountController {
  @Get('profile')
  profile() {
    return OK;
  }

  @RequireRecentSignIn({ minutes: 5 })
  @Get('delete')
  remove() {
    return OK;
  }

  /** A looser rule on the handler must not relax the class's. */
  @RequireRecentSignIn({ minutes: 600 })
  @Get('export')
  export() {
    return OK;
  }
}

@Public()
@Controller('public')
class PublicController {
  @RequireRecentSignIn({ minutes: 5 })
  @Get('recent')
  recent() {
    return OK;
  }
}

describe('access rules', () => {
  let fake: FakeAppwrite;
  let app: INestApplication;

  beforeAll(async () => {
    fake = await FakeAppwrite.start();

    @Module({
      imports: [AppwriteModule.forRoot(fake.moduleOptions())],
      controllers: [OrgsController, MembersController, AccountController, PublicController],
      providers: [
        { provide: APP_GUARD, useClass: AppwriteAuthGuard },
        { provide: APP_FILTER, useClass: AppwriteExceptionFilter },
      ],
    })
    class AppModule {}

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  beforeEach(() => fake.reset());

  afterAll(async () => {
    await app.close();
    await fake.close();
  });

  const get = (path: string, secret?: string) => {
    const req = request(app.getHttpServer()).get(path);
    return secret ? req.set('X-Appwrite-Session', secret) : req;
  };

  const signIn = (user: Parameters<FakeAppwrite['addUser']>[0] = {}, session = {}) => {
    const { $id } = fake.addUser(user);
    return { id: $id, secret: fake.createSession($id, undefined, session) };
  };

  const minutesAgo = (minutes: number) => ({
    $createdAt: new Date(Date.now() - minutes * 60_000).toISOString(),
  });

  const sessionReads = () =>
    fake.requests.filter((r) => r.path === '/account/sessions/current').length;

  describe('@RequireTeamFromParam()', () => {
    it('needs membership of the team named in the URL', async () => {
      const { id, secret } = signIn();
      fake.addMembership(id, 'acme');
      await get('/orgs/acme').expect(401);
      await get('/orgs/acme', secret).expect(200);
      await get('/orgs/globex', secret).expect(403);
    });

    it('needs one of the listed roles', async () => {
      const { id, secret } = signIn();
      fake.addMembership(id, 'acme', ['member']);
      fake.addMembership(id, 'globex', ['admin']);
      await get('/orgs/acme/settings', secret).expect(403);
      await get('/orgs/globex/settings', secret).expect(200);
    });

    it('ignores an unconfirmed invitation', async () => {
      const { id, secret } = signIn();
      fake.addMembership(id, 'acme', [], { confirm: false });
      await get('/orgs/acme', secret).expect(403);
    });

    it('needs every stacked team', async () => {
      const { id, secret } = signIn();
      fake.addMembership(id, 'acme');
      await get('/orgs/acme/partners/globex', secret).expect(403);
      await get('/orgs/acme/support', secret).expect(403);
      fake.addMembership(id, 'globex');
      fake.addMembership(id, 'staff');
      await get('/orgs/acme/partners/globex', secret).expect(200);
      await get('/orgs/acme/support', secret).expect(200);
    });

    it('denies an ID that is not an Appwrite ID without looking up teams', async () => {
      const { secret } = signIn();
      for (const id of ['_acme', 'a%20b', 'x'.repeat(37)]) {
        await get(`/orgs/${id}`, secret).expect(403);
      }
      expect(fake.requests.some((r) => r.path === '/account/memberships')).toBe(false);
    });

    it('fails closed when the route has no such parameter', async () => {
      const { id, secret } = signIn();
      fake.addMembership(id, 'acme');
      await get('/orgs/acme/misnamed', secret).expect(500);
    });

    it('rejects an empty parameter name', () => {
      expect(() => RequireTeamFromParam('')).toThrow(/parameter/);
    });
  });

  describe('@DenyAnonymous()', () => {
    const noContact = { email: '', phone: '' };

    it('overrides @Public() and needs a user', async () => {
      await get('/members').expect(401);
    });

    it('denies an anonymous account', async () => {
      const { secret } = signIn(noContact, { provider: 'anonymous' });
      await get('/members', secret).expect(403);
    });

    it('lets in a user with an email or phone without reading the session', async () => {
      await get('/members', signIn({ email: 'a@example.com' }).secret).expect(200);
      await get('/members', signIn({ email: '', phone: '+15550100' }).secret).expect(200);
      expect(sessionReads()).toBe(0);
    });

    it('lets in an upgraded anonymous account, whose session is still anonymous', async () => {
      const { secret } = signIn({ email: 'new@example.com' }, { provider: 'anonymous' });
      await get('/members', secret).expect(200);
    });

    it('lets in an OAuth user whose provider shares no email', async () => {
      await get('/members', signIn(noContact, { provider: 'github' }).secret).expect(200);
    });

    it('denies when the session cannot be read', async () => {
      const { secret } = signIn(noContact, { provider: 'github' });
      fake.fail({ path: '/account/sessions/current', status: 404 });
      await get('/members', secret).expect(403);
      fake.fail({ path: '/account/sessions/current', status: 503 });
      await get('/members', secret).expect(502);
    });

    it('needs a complete sign-in, even with @AllowPendingMfa()', async () => {
      const { secret } = signIn({ mfa: true });
      await get('/members/mfa', secret).expect(401);
    });
  });

  describe('@RequireRecentSignIn()', () => {
    const stale = {
      statusCode: 403,
      error: 'Forbidden',
      message: 'Sign in again to continue',
      code: 'recent_sign_in_required',
    };

    it('lets a fresh session through', async () => {
      await get('/account/delete', signIn().secret).expect(200);
    });

    it('asks an older session to sign in again', async () => {
      const { secret } = signIn({}, minutesAgo(10));
      await get('/account/profile', secret).expect(200);
      await get('/account/delete', secret).expect(403, stale);
    });

    it('applies the strictest of the class and handler', async () => {
      const { secret } = signIn({}, minutesAgo(90));
      await get('/account/export', secret).expect(403, stale);
    });

    it('overrides @Public()', async () => {
      await get('/public/recent').expect(401);
      await get('/public/recent', signIn({}, minutesAgo(10)).secret).expect(403);
    });

    it('denies a JWT, whose sign-in time is unknown', async () => {
      const { $id } = fake.addUser();
      await request(app.getHttpServer())
        .get('/account/delete')
        .set('X-Appwrite-JWT', fake.createJwt($id))
        .expect(403, stale);
      expect(sessionReads()).toBe(0);
    });

    it('reads the session on every request', async () => {
      const { secret } = signIn();
      await get('/account/delete', secret).expect(200);
      await get('/account/delete', secret).expect(200);
      expect(sessionReads()).toBe(2);
    });

    it('denies when the session is gone or has no usable date', async () => {
      const { secret } = signIn();
      fake.fail({ path: '/account/sessions/current', status: 401 });
      await get('/account/delete', secret).expect(403, stale);
      await get('/account/delete', signIn({}, { $createdAt: '' }).secret).expect(403, stale);
    });

    it('does not pass an outage off as a stale session', async () => {
      fake.fail({ path: '/account/sessions/current', status: 503 });
      await get('/account/delete', signIn().secret).expect(502);
    });

    it('rejects a limit that is not a positive number', () => {
      for (const minutes of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => RequireRecentSignIn({ minutes })).toThrow(/minutes/);
      }
    });
  });
});
