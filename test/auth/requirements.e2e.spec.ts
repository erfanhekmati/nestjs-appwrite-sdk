import { Controller, Get, type INestApplication, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { AppwriteAuthGuard, AppwriteModule, RequireLabels, RequireTeam } from '../../src/index.js';
import { FakeAppwrite } from '../../src/testing/index.js';

@Controller('stacked')
class StackedController {
  @RequireTeam('editors')
  @RequireTeam('billing')
  @Get('teams')
  teams() {
    return { ok: true };
  }

  @RequireLabels('admin')
  @RequireLabels('staff')
  @Get('labels')
  labels() {
    return { ok: true };
  }
}

@RequireTeam('editors')
@RequireTeam('billing')
@Controller('class-stacked')
class ClassStackedController {
  @Get()
  index() {
    return { ok: true };
  }
}

@RequireLabels('staff')
@RequireTeam('editors')
class StaffBase {
  @Get('inherited')
  inherited() {
    return { ok: true };
  }
}

/** Adds to what the parent requires; it must not replace it. */
@RequireLabels('admin')
@RequireTeam('billing')
@Controller('child')
class ChildController extends StaffBase {}

@Controller('parent')
class ParentController extends StaffBase {}

describe('stacked requirement decorators', () => {
  let fake: FakeAppwrite;
  let app: INestApplication;
  const sessions: Record<string, string> = {};

  /** Each user holds the labels and teams in their name. */
  const users = {
    'editors-only': { labels: [], teams: ['editors'] },
    'billing-only': { labels: [], teams: ['billing'] },
    'both-teams': { labels: [], teams: ['editors', 'billing'] },
    'admin-only': { labels: ['admin'], teams: [] },
    'staff-only': { labels: ['staff'], teams: [] },
    'both-labels': { labels: ['admin', 'staff'], teams: [] },
    'staff-editor': { labels: ['staff'], teams: ['editors'] },
    'admin-billing': { labels: ['admin'], teams: ['billing'] },
    everything: { labels: ['admin', 'staff'], teams: ['editors', 'billing'] },
  };

  beforeAll(async () => {
    fake = await FakeAppwrite.start();
    for (const [id, { labels, teams }] of Object.entries(users)) {
      fake.addUser({ $id: id, email: `${id}@example.com`, labels });
      for (const team of teams) fake.addMembership(id, team);
      sessions[id] = fake.createSession(id);
    }

    @Module({
      imports: [AppwriteModule.forRoot(fake.moduleOptions())],
      controllers: [StackedController, ClassStackedController, ChildController, ParentController],
      providers: [{ provide: APP_GUARD, useClass: AppwriteAuthGuard }],
    })
    class AppModule {}

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    await fake.close();
  });

  const get = (path: string, user: keyof typeof users) =>
    request(app.getHttpServer()).get(path).set('X-Appwrite-Session', sessions[user]!);

  it('needs every stacked team on a handler', async () => {
    await get('/stacked/teams', 'editors-only').expect(403);
    await get('/stacked/teams', 'billing-only').expect(403);
    await get('/stacked/teams', 'both-teams').expect(200);
  });

  it('needs a label from every stacked set on a handler', async () => {
    await get('/stacked/labels', 'admin-only').expect(403);
    await get('/stacked/labels', 'staff-only').expect(403);
    await get('/stacked/labels', 'both-labels').expect(200);
  });

  it('needs every stacked team on a controller', async () => {
    await get('/class-stacked', 'editors-only').expect(403);
    await get('/class-stacked', 'billing-only').expect(403);
    await get('/class-stacked', 'both-teams').expect(200);
  });

  it('adds a subclass controller’s requirements to the parent’s', async () => {
    await get('/child/inherited', 'staff-editor').expect(403);
    await get('/child/inherited', 'admin-billing').expect(403);
    await get('/child/inherited', 'everything').expect(200);
  });

  it('leaves the parent’s requirements unchanged', async () => {
    await get('/parent/inherited', 'staff-editor').expect(200);
    await get('/parent/inherited', 'admin-billing').expect(403);
  });
});
