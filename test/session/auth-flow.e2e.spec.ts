import {
  type ArgumentMetadata,
  Body,
  type CallHandler,
  Controller,
  type ExecutionContext,
  Get,
  HttpCode,
  type INestApplication,
  Module,
  type NestInterceptor,
  type PipeTransform,
  Post,
  Redirect,
  UseInterceptors,
} from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { map } from 'rxjs';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type AppwriteAuthFlow,
  AppwriteExceptionFilter,
  AppwriteModule,
  AuthFlow,
  type TokenSignIn,
} from '../../src/index.js';
import { FakeAppwrite } from '../../src/testing/index.js';

class Envelope implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler) {
    return next.handle().pipe(map((data) => ({ data })));
  }
}

class RecordingPipe implements PipeTransform {
  readonly seen: ArgumentMetadata[] = [];

  transform(value: unknown, metadata: ArgumentMetadata) {
    this.seen.push(metadata);
    return value;
  }
}

interface Credentials {
  email: string;
  password: string;
}

@Controller('auth')
class AuthController {
  @Post('sign-in')
  @UseInterceptors(Envelope)
  signIn(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: Credentials) {
    return flow.signInWithPassword(body);
  }

  @Post('sign-in/app')
  signInApp(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: Credentials) {
    return flow.signInWithPassword(body, { cookie: false });
  }

  @Post('sign-in/token')
  signInWithToken(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: TokenSignIn) {
    return flow.signInWithToken(body);
  }

  @Post('sign-out')
  @HttpCode(204)
  signOut(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.signOut();
  }

  @Get('github')
  @Redirect()
  async github(@AuthFlow() flow: AppwriteAuthFlow) {
    return {
      url: await flow.createOAuthUrl({
        provider: 'github',
        callbackUrl: 'https://api.example.com/auth/callback',
      }),
    };
  }

  @Get('callback')
  @Redirect('https://app.example.com')
  async callback(@AuthFlow() flow: AppwriteAuthFlow) {
    await flow.completeOAuth();
  }
}

@Controller('partner')
class PartnerController {
  @Post('sign-in')
  signIn(@AuthFlow('partner') flow: AppwriteAuthFlow, @Body() body: Credentials) {
    return flow.signInWithPassword(body);
  }
}

describe.each([
  ['Express', undefined],
  ['Fastify', () => new FastifyAdapter()],
])('@AuthFlow() on %s', (_name, adapter) => {
  let fake: FakeAppwrite;
  let partner: FakeAppwrite;
  let app: INestApplication;
  const pipe = new RecordingPipe();
  const server = () => app.getHttpServer();

  beforeAll(async () => {
    fake = await FakeAppwrite.start();
    partner = await FakeAppwrite.start({ projectId: 'partner-project' });

    @Module({
      imports: [
        AppwriteModule.forRoot(fake.moduleOptions()),
        AppwriteModule.forRoot({ ...partner.moduleOptions(), connection: 'partner' }),
      ],
      controllers: [AuthController, PartnerController],
      providers: [{ provide: APP_FILTER, useClass: AppwriteExceptionFilter }],
    })
    class AppModule {}

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = adapter ? moduleRef.createNestApplication(adapter()) : moduleRef.createNestApplication();
    app.useGlobalPipes(pipe);
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
    await fake?.close();
    await partner?.close();
  });

  beforeEach(() => {
    for (const project of [fake, partner]) {
      project.reset();
      project.addUser({ $id: 'ana', email: 'ana@example.com' }, { password: 'right' });
    }
    pipe.seen.length = 0;
  });

  const cookiesOf = (res: request.Response): string[] =>
    [res.headers['set-cookie'] ?? []].flat() as string[];
  const cookie = (res: request.Response, name: string) =>
    cookiesOf(res).find((c) => c.startsWith(`${name}=`));
  const signIn = (path = '/auth/sign-in') =>
    request(server()).post(path).send({ email: 'ana@example.com', password: 'right' });

  it('signs in with a cookie, and interceptors still shape the response', async () => {
    const res = await signIn().expect(201);

    expect(res.body.data).toMatchObject({ userId: 'ana', secret: '' });
    expect(cookie(res, 'a_session_fake-project')).toMatch(/HttpOnly; Secure; SameSite=Lax$/);
  });

  it('returns the secret and no cookie when asked to', async () => {
    const res = await signIn('/auth/sign-in/app').expect(201);

    expect(res.body.secret).toMatch(/^session-/);
    expect(cookiesOf(res)).toEqual([]);
  });

  it('rejects a cross-origin sign-in before calling Appwrite', async () => {
    await signIn().set('Sec-Fetch-Site', 'cross-site').expect(403);

    expect(fake.requests).toEqual([]);
  });

  it.each(['/auth/sign-in/token', '/auth/sign-out'])(
    'rejects a cross-origin POST to %s before calling Appwrite or touching cookies',
    async (path) => {
      const res = await request(server())
        .post(path)
        .set('Cookie', `a_session_fake-project=${fake.createSession('ana')}`)
        .set('Sec-Fetch-Site', 'cross-site')
        .send({ userId: 'ana', secret: fake.createToken('ana') })
        .expect(403);

      expect(cookiesOf(res)).toEqual([]);
      expect(fake.requests).toEqual([]);
    },
  );

  it('shows global pipes a plain object, not a class to transform it into', async () => {
    await signIn().expect(201);

    expect(pipe.seen.find((m) => m.type === 'custom')?.metatype).toBe(Object);
  });

  it('signs out and clears the cookie', async () => {
    const session = fake.createSession('ana');
    const res = await request(server())
      .post('/auth/sign-out')
      .set('Cookie', `a_session_fake-project=${session}`)
      .expect(204);

    expect(cookie(res, 'a_session_fake-project')).toMatch(/Max-Age=0/);
    expect(fake.requests.map((r) => r.method)).toEqual(['DELETE']);
  });

  it('runs OAuth2 with @Redirect(), setting cookies on both legs', async () => {
    const start = await request(server()).get('/auth/github').expect(302);
    const state = cookie(start, 'a_oauth_state_fake-project')!;
    expect(new URL(start.headers.location!).origin).toBe('https://oauth.fake');

    const done = await request(server())
      .get('/auth/callback')
      .query({
        state: state.split(';')[0]!.split('=')[1],
        userId: 'ana',
        secret: fake.createToken('ana'),
      })
      .set('Cookie', state.split(';')[0]!)
      .expect(302);

    expect(done.headers.location).toBe('https://app.example.com');
    expect(cookie(done, 'a_oauth_state_fake-project')).toMatch(/Max-Age=0/);
    expect(cookie(done, 'a_session_fake-project')).toBeDefined();
  });

  it('uses the connection it names', async () => {
    const res = await signIn('/partner/sign-in').expect(201);

    expect(cookie(res, 'a_session_partner-project')).toBeDefined();
    expect(partner.requests).toHaveLength(1);
    expect(fake.requests).toEqual([]);
  });
});
