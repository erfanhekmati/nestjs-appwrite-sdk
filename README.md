# nestjs-appwrite-sdk

[Appwrite](https://appwrite.io) for [NestJS](https://nestjs.com): a dynamic module that makes the
`node-appwrite` SDK injectable, verifies Appwrite sessions and JWTs, turns Appwrite errors into the
right HTTP responses, and adds a health check.

> **Status: 1.0.0 alpha.** The API may still change before 1.0.0.
>
> This is a community package. It is not made by Appwrite, and it is not related to the
> `nestjs-appwrite` package on npm.

## Compatibility

| nestjs-appwrite-sdk | NestJS | node-appwrite | Appwrite server | Node.js   |
| ------------------- | ------ | ------------- | --------------- | --------- |
| 1.0.x               | 12.x   | 32.3 – 32.x   | 2.7.x           | ≥ 20.19.0 |

The package is ESM, like NestJS 12. CommonJS apps (the default `nest new` template) load it with
`require()`, which Node.js supports from 20.19.

## Install

```bash
npm install nestjs-appwrite-sdk node-appwrite
# for the health check
npm install @nestjs/terminus
```

## Register the module

```ts
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AppwriteModule } from 'nestjs-appwrite-sdk';

@Module({
  imports: [
    ConfigModule.forRoot(),
    AppwriteModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        endpoint: config.getOrThrow('APPWRITE_ENDPOINT'), // https://fra.cloud.appwrite.io/v1
        projectId: config.getOrThrow('APPWRITE_PROJECT_ID'),
        apiKey: config.getOrThrow('APPWRITE_API_KEY'),
      }),
    }),
  ],
})
export class AppModule {}
```

The module is global; register it once. Options are checked at startup, so a missing endpoint or
project ID stops the app from booting instead of failing on the first request.

| Option                 | Default                 | Description                                                                           |
| ---------------------- | ----------------------- | ------------------------------------------------------------------------------------- |
| `endpoint`             | required                | API endpoint, including `/v1`.                                                        |
| `projectId`            | required                | Project ID.                                                                           |
| `apiKey`               | —                       | Server API key. Needed for the admin client and for services that act as the project. |
| `selfSigned`           | `false`                 | Accept a self-signed certificate (self-hosted development).                           |
| `locale`               | —                       | Locale sent with every request.                                                       |
| `sessionCookieName`    | `a_session_<projectId>` | Cookie that holds the session secret.                                                 |
| `trustProxy`           | `false`                 | Forward `req.ip` to Appwrite. Only turn on when your adapter trusts its proxy.        |
| `auth.cacheTtl`        | `0`                     | Milliseconds to trust a verified session before asking Appwrite again.                |
| `auth.cacheMaxEntries` | `1000`                  | Size of that cache.                                                                   |

## Inject SDK services

List the services a feature module uses, then inject them by class:

```ts
import { Injectable, Module } from '@nestjs/common';
import { TablesDB, Users } from 'node-appwrite';
import { AppwriteModule } from 'nestjs-appwrite-sdk';

@Injectable()
export class MembersService {
  constructor(
    private readonly users: Users,
    private readonly tables: TablesDB,
  ) {}

  list() {
    return this.users.list();
  }
}

@Module({
  imports: [AppwriteModule.forFeature([Users, TablesDB])],
  providers: [MembersService],
})
export class MembersModule {}
```

Any service class from `node-appwrite` works, including ones released after this package
(`Analytics`, `Videos`, `Monitors`, …). These services share one client that carries the API key,
so they act with the project's rights, not the user's.

Use the clients directly with `AppwriteClientFactory`:

```ts
constructor(private readonly appwrite: AppwriteClientFactory) {}

this.appwrite.createClient();             // endpoint + project only
this.appwrite.createAdminClient(req);     // API key; records the user's user agent (and IP with trustProxy)
this.appwrite.createSessionClient(secret);
this.appwrite.createJwtClient(jwt);
```

Create a client per request whenever it carries a user's session or their user agent and IP.
Never store those on a shared client.

## Authentication

Register the guard globally, so every route needs a signed-in user unless it opts out:

```ts
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { AppwriteAuthGuard, AppwriteExceptionFilter } from 'nestjs-appwrite-sdk';

@Module({
  providers: [
    { provide: APP_GUARD, useClass: AppwriteAuthGuard },
    { provide: APP_FILTER, useClass: AppwriteExceptionFilter },
  ],
})
export class AppModule {}
```

The guard reads the user's credentials from, in order: the `X-Appwrite-JWT` header, the
`X-Appwrite-Session` header, `Authorization: Bearer <JWT>`, and the session cookie. It asks Appwrite
for the account and stores the result for the route:

```ts
import { Controller, Get } from '@nestjs/common';
import { type Client, type Models, TablesDB } from 'node-appwrite';
import {
  AppwriteSession,
  CurrentUser,
  OptionalAuth,
  Public,
  RequireLabels,
  RequireTeam,
  RequireVerifiedEmail,
} from 'nestjs-appwrite-sdk';

@Controller('notes')
export class NotesController {
  @Public()
  @Get('status')
  status() {
    return { ok: true };
  }

  @Get()
  list(@AppwriteSession() client: Client) {
    // Runs with the user's own permissions.
    return new TablesDB(client).listRows({ databaseId: 'main', tableId: 'notes' });
  }

  @Get('me')
  me(@CurrentUser() user: Models.User, @CurrentUser('$id') id: string) {
    return { id, name: user.name };
  }

  @OptionalAuth() // guests get user === undefined
  @Get('feed')
  feed(@CurrentUser() user?: Models.User) {}

  @RequireLabels('admin', 'staff') // any of these labels
  @RequireTeam('editors', 'owner', 'editor') // confirmed member with one of these roles
  @RequireVerifiedEmail()
  @Get('admin')
  admin() {}
}
```

`AppwriteAuthService` covers the rest:

- `authenticate(req)` and `verify(credentials)` do the guard's checks anywhere in your code.
- `createJwt(userId)` creates a JWT with the API key. Since node-appwrite 28, servers cannot use
  `account.createJWT()`.
- `signOutAllUsers()` ends every session and JWT in the project (Appwrite 2.7+).

The guard handles HTTP only, and it denies WebSocket and microservice contexts unless the route is
`@Public()`. It uses the default connection.

## Errors

`AppwriteExceptionFilter` answers an `AppwriteException` with its own 4xx status and message, for
example `404` with `"appwriteType": "row_not_found"`, instead of a 500. A 5xx from Appwrite, or no
response at all, becomes `502 Bad Gateway` with a generic message, so internal details don't reach
clients. Use `toHttpException(error)` and `isAppwriteException(error)` to do the same yourself.

## Health check

```ts
import { Controller, Get, Module } from '@nestjs/common';
import { HealthCheck, HealthCheckService } from '@nestjs/terminus';
import { AppwriteHealthIndicator, AppwriteHealthModule } from 'nestjs-appwrite-sdk/health';

@Controller('health')
class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly appwrite: AppwriteHealthIndicator,
  ) {}

  @Get()
  @HealthCheck()
  check() {
    return this.health.check([() => this.appwrite.pingCheck('appwrite').withTimeout('2s')]);
  }
}

@Module({ imports: [AppwriteHealthModule], controllers: [HealthController] })
export class HealthModule {}
```

The check calls Appwrite's `/ping`, which needs no API key.

## Several projects

Give each extra connection a name:

```ts
AppwriteModule.forRoot({ endpoint, projectId: 'main', apiKey }),
AppwriteModule.forRoot({ endpoint, projectId: 'analytics', apiKey: analyticsKey, connection: 'analytics' }),

// in a feature module
AppwriteModule.forFeature([Users], 'analytics'),

// in a provider
constructor(@InjectAppwrite(Users, 'analytics') private readonly analyticsUsers: Users) {}
```

Also available: `@InjectAppwriteClient(name)`, `@InjectAppwriteClientFactory(name)`,
`@InjectAppwriteAuth(name)` and `@InjectAppwriteOptions(name)`.

## Testing

`nestjs-appwrite-sdk/testing` stands in for `forRoot()` with a client that never calls Appwrite:

```ts
import { Test } from '@nestjs/testing';
import { Users } from 'node-appwrite';
import { AppwriteTestingModule } from 'nestjs-appwrite-sdk/testing';

const moduleRef = await Test.createTestingModule({
  imports: [
    AppwriteTestingModule.forRoot({
      user: { $id: 'u1', labels: ['admin'] }, // every request is signed in as this user
      memberships: [{ teamId: 'editors', roles: ['owner'] }],
    }),
    MembersModule,
  ],
})
  .overrideProvider(Users)
  .useValue({ list: vi.fn().mockResolvedValue({ total: 0, users: [] }) })
  .compile();
```

Pass `user: null` to make every request a guest. `createMockUser()` and `createMockMembership()`
build complete model objects.

## Notes

- `node-appwrite` ships separate CommonJS and ESM builds. This package constructs the service
  classes you pass to `forFeature()` and checks errors by shape, not with `instanceof`, so it works
  with either build.
- The Node SDK sends the project ID only with `ping()`. On every other request Appwrite finds the
  project from the API key, session or JWT.

## License

MIT
