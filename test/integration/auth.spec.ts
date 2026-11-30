import { Controller, Delete, Get, type INestApplication, Module, Param } from '@nestjs/common';
import {
  AppwriteAuth,
  type AppwriteAuthContext,
  AppwriteAuthService,
  AppwriteModule,
  AppwriteSession,
  CurrentUser,
  DenyAnonymous,
  OptionalAuth,
  Public,
  RequireLabels,
  RequireRecentSignIn,
  RequireTeam,
  RequireTeamFromParam,
  RequireVerifiedEmail,
} from '../../src/index.js';
import { Account, ID, type Models, Teams, Users } from 'node-appwrite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  adminClient,
  bootApp,
  createUser,
  deleteCreatedUsers,
  env,
  type Person,
  sessionFor,
  teams,
  track,
  users,
} from './support/app.js';

const TEAM = `editors-${Date.now()}`;

@Controller()
class RoutesController {
  @Get('me')
  me(@CurrentUser() user: Models.User) {
    return { id: user.$id, email: user.email };
  }

  @Get('my-id')
  myId(@CurrentUser('$id') id: string) {
    return { id };
  }

  @Get('sessions')
  async sessions(@AppwriteSession(Account) account: Account) {
    return { total: (await account.listSessions()).total };
  }

  @Get('context')
  async context(@AppwriteAuth() auth: AppwriteAuthContext) {
    const [memberships, session] = await Promise.all([auth.memberships(), auth.session()]);
    return {
      teams: memberships.map((m) => m.teamId),
      provider: session.provider,
      credential: auth.credentials,
    };
  }

  @Public()
  @Get('open')
  open() {
    return { ok: true };
  }

  @OptionalAuth()
  @Get('feed')
  feed(@CurrentUser() user?: Models.User) {
    return { id: user?.$id ?? null };
  }

  @RequireLabels('admin', 'staff')
  @Get('labels')
  labels() {
    return {};
  }

  @RequireTeam(TEAM)
  @Get('team')
  team() {
    return {};
  }

  @RequireTeam(TEAM, 'owner')
  @Get('team-owner')
  teamOwner() {
    return {};
  }

  @RequireTeamFromParam('teamId', 'owner')
  @Delete('orgs/:teamId')
  org(@Param('teamId') teamId: string) {
    return { teamId };
  }

  @RequireVerifiedEmail()
  @Get('verified')
  verified() {
    return {};
  }

  @RequireRecentSignIn({ minutes: 10 })
  @Get('recent')
  recent() {
    return {};
  }

  @RequireRecentSignIn({ minutes: 0.05 })
  @Get('very-recent')
  veryRecent() {
    return {};
  }

  @DenyAnonymous()
  @Get('registered')
  registered() {
    return {};
  }
}

@Module({ imports: [AppwriteModule.forFeature([Users, Teams])], exports: [AppwriteModule] })
class FeatureModule {
  constructor(
    readonly users: Users,
    readonly teams: Teams,
  ) {}
}

let app: INestApplication;
let auth: AppwriteAuthService;
let person: Person;
let secret: string;

const http = () => request(app.getHttpServer());
const as = (path: string, session = secret) => http().get(path).set('X-Appwrite-Session', session);

beforeAll(async () => {
  app = await bootApp({ controllers: [RoutesController], imports: [FeatureModule] });
  auth = app.get(AppwriteAuthService);
  person = await createUser();
  secret = await sessionFor(person);
});

afterAll(async () => {
  await teams()
    .delete({ teamId: TEAM })
    .catch(() => {});
  await deleteCreatedUsers();
  await app?.close();
});

describe('injected services', () => {
  it('forFeature() services act with the API key', async () => {
    const feature = app.get(FeatureModule);
    expect((await feature.users.get({ userId: person.id })).email).toBe(person.email);
    expect((await feature.teams.list()).total).toBeGreaterThanOrEqual(0);
  });
});

describe('guard and credentials', () => {
  it('refuses a request without credentials', async () => {
    await http().get('/me').expect(401);
  });

  // Appwrite treats a bad session as a guest (general_unauthorized_scope), a type
  // the package keeps to itself. A bad JWT has a type of its own.
  it('refuses an invalid session, without a type', async () => {
    const res = await as('/me', 'not-a-session').expect(401);
    expect(res.body.appwriteType).toBeUndefined();
  });

  it('refuses an invalid JWT and names the Appwrite error type', async () => {
    const res = await http().get('/me').set('X-Appwrite-JWT', 'a.b.c').expect(401);
    expect(res.body.appwriteType).toBe('user_jwt_invalid');
  });

  it('accepts the session header', async () => {
    const res = await as('/me').expect(200);
    expect(res.body).toEqual({ id: person.id, email: person.email });
  });

  it('accepts the session cookie', async () => {
    await http().get('/me').set('Cookie', `a_session_${env.projectId}=${secret}`).expect(200);
  });

  it('createJwt() works in X-Appwrite-JWT and as a bearer token', async () => {
    const { jwt } = await auth.createJwt(person.id);
    await http().get('/me').set('X-Appwrite-JWT', jwt).expect(200);
    await http().get('/me').set('Authorization', `Bearer ${jwt}`).expect(200);
  });

  it('createJwt() accepts a session ID and duration', async () => {
    const { sessions } = await users().listSessions({ userId: person.id });
    const { jwt } = await auth.createJwt(person.id, { sessionId: sessions[0]!.$id, duration: 60 });
    await http().get('/me').set('X-Appwrite-JWT', jwt).expect(200);
  });

  it('@Public and @OptionalAuth let guests in', async () => {
    await http().get('/open').expect(200);
    expect((await http().get('/feed').expect(200)).body).toEqual({ id: null });
    expect((await as('/feed').expect(200)).body).toEqual({ id: person.id });
  });

  it('parameter decorators give the user, a field and a user client', async () => {
    expect((await as('/my-id').expect(200)).body).toEqual({ id: person.id });
    expect((await as('/sessions').expect(200)).body.total).toBeGreaterThanOrEqual(1);
    const context = (await as('/context').expect(200)).body;
    expect(context.provider).toBe('email');
  });
});

describe('access rules', () => {
  it('@RequireLabels', async () => {
    await as('/labels').expect(403);
    await users().updateLabels({ userId: person.id, labels: ['staff'] });
    await as('/labels').expect(200);
  });

  it('@RequireVerifiedEmail', async () => {
    await as('/verified').expect(403);
    await users().updateEmailVerification({ userId: person.id, emailVerification: true });
    await as('/verified').expect(200);
  });

  it('@RequireTeam, roles, memberships() and @RequireTeamFromParam', async () => {
    await as('/team').expect(403);
    await teams().create({ teamId: TEAM, name: 'Editors' });
    const membership = await teams().createMembership({
      teamId: TEAM,
      userId: person.id,
      roles: ['writer'],
    });
    await as('/team').expect(200);
    await as('/team-owner').expect(403);
    const remove = () => http().delete(`/orgs/${TEAM}`).set('X-Appwrite-Session', secret);
    await remove().expect(403);
    await teams().updateMembership({
      teamId: TEAM,
      membershipId: membership.$id,
      roles: ['owner'],
    });
    await as('/team-owner').expect(200);
    expect((await remove().expect(200)).body).toEqual({ teamId: TEAM });
    expect((await as('/context')).body.teams).toContain(TEAM);
  });

  it('memberships() reads past the first page of 25', async () => {
    const other = await createUser();
    const ids = Array.from({ length: 27 }, (_, i) => `many-${Date.now()}-${i}`);
    try {
      for (const teamId of ids) {
        await teams().create({ teamId, name: teamId });
        await teams().createMembership({ teamId, userId: other.id, roles: ['member'] });
      }
      const res = await as('/context', await sessionFor(other)).expect(200);
      expect(res.body.teams).toHaveLength(27);
    } finally {
      // Some may not exist, if creating them failed part way.
      for (const teamId of ids) {
        await teams()
          .delete({ teamId })
          .catch(() => {});
      }
    }
  });

  it('@RequireRecentSignIn allows a fresh session, refuses an old one and a JWT', async () => {
    const fresh = await sessionFor(person);
    await as('/recent', fresh).expect(200);
    await new Promise((resolve) => setTimeout(resolve, 4500));
    const old = await as('/very-recent', fresh).expect(403);
    expect(old.body.code).toBe('recent_sign_in_required');
    const { jwt } = await auth.createJwt(person.id);
    await http().get('/recent').set('X-Appwrite-JWT', jwt).expect(403);
  });

  it('@DenyAnonymous refuses a guest account', async () => {
    const guest = await new Account(adminClient()).createAnonymousSession();
    track(guest.userId);
    await as('/me', guest.secret).expect(200);
    await as('/registered', guest.secret).expect(403);
    await as('/registered').expect(200);
  });
});

describe('losing access', () => {
  it('a deleted session is refused at once without a cache', async () => {
    const other = await createUser();
    const session = await sessionFor(other);
    await as('/me', session).expect(200);
    await users().deleteSessions({ userId: other.id });
    await as('/me', session).expect(401);
  });

  it('auth.cacheTtl keeps a user until forgetUser()', async () => {
    const cached = await bootApp({
      controllers: [RoutesController],
      module: { auth: { cacheTtl: 60_000 } },
    });
    const other = await createUser();
    const session = await sessionFor(other);
    const get = () => request(cached.getHttpServer()).get('/me').set('X-Appwrite-Session', session);
    await get().expect(200);
    await users().deleteSessions({ userId: other.id });
    await get().expect(200);
    await cached.get(AppwriteAuthService).forgetUser(other.id);
    await get().expect(401);
    await cached.close();
  });

  it('signOutAllUsers() ends sessions and JWTs', async () => {
    const other = await createUser();
    const session = await sessionFor(other);
    const { jwt } = await auth.createJwt(other.id);
    // Appwrite compares by timestamp; leave a gap so these are older than the sign-out.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await auth.signOutAllUsers();
    await as('/me', session).expect(401);
    await http().get('/me').set('X-Appwrite-JWT', jwt).expect(401);
  });

  it('an ID that was never issued gets 401, not 500', async () => {
    await as(
      '/me',
      Buffer.from(JSON.stringify({ id: ID.unique(), secret: 'x' })).toString('base64'),
    ).expect(401);
  });
});
