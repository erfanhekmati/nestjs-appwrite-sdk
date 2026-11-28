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
project ID stops the app from booting instead of failing on the first request. The module also
logs a warning at startup when the endpoint uses plain `http` on a public host, or when
`selfSigned` is on with `NODE_ENV=production`.

| Option                 | Default                 | Description                                                                             |
| ---------------------- | ----------------------- | --------------------------------------------------------------------------------------- |
| `endpoint`             | required                | API endpoint, including `/v1`.                                                          |
| `projectId`            | required                | Project ID.                                                                             |
| `apiKey`               | —                       | Server API key. Needed for the admin client and for services that act as the project.   |
| `selfSigned`           | `false`                 | Accept a self-signed certificate (self-hosted development).                             |
| `locale`               | —                       | Locale sent with every request.                                                         |
| `sessionCookieName`    | `a_session_<projectId>` | Cookie that holds the session secret. `false` never reads a cookie.                     |
| `csrf`                 | on                      | Rejects cross-origin writes signed in by the cookie. `false` turns it off.              |
| `csrf.trustedOrigins`  | `[]`                    | Origins of your own frontends that may send the cookie, e.g. `https://app.example.com`. |
| `trustProxy`           | `false`                 | Forward `req.ip` to Appwrite. Only turn on when your adapter trusts its proxy.          |
| `auth.cacheTtl`        | `0`                     | Milliseconds to trust a verified session before asking Appwrite again.                  |
| `auth.cacheMaxEntries` | `1000`                  | Size of that cache.                                                                     |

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

`@RequireLabels()`, `@RequireTeam()` and `@RequireVerifiedEmail()` always apply, whether they are
on the handler or the class. A route with any of them needs a signed-in user who meets them, even
when the route or its class is also `@Public()` or `@OptionalAuth()`. Put routes that must stay
open in a controller without requirements.

`AppwriteAuthService` covers the rest:

- `authenticate(req)` and `verify(credentials)` do the guard's checks anywhere in your code.
- `createJwt(userId)` creates a JWT with the API key. Since node-appwrite 28, servers cannot use
  `account.createJWT()`.
- `signOutAllUsers()` ends every session and JWT in the project (Appwrite 2.7+).

The guard handles HTTP only, and it denies WebSocket and microservice contexts unless the route is
`@Public()`. It uses the default connection.

### Cookie sessions and CSRF

A browser sends cookies with requests that other sites start, so a session cookie alone does not
prove the user meant to send a request. When credentials come from the session cookie, POST, PUT,
PATCH and DELETE requests from another origin get `403`. The check reads `Sec-Fetch-Site`, which
all current browsers send, and falls back to comparing `Origin` with `Host`. Sessions and JWTs in
headers are not checked, because a browser never adds those by itself.

- A frontend on another origin that sends the cookie on purpose goes in `csrf.trustedOrigins`.
- An API that only takes tokens in headers should set `sessionCookieName: false`.
- Set the cookie yourself with `HttpOnly`, `Secure` and `SameSite=Lax` (or `Strict`) as well.
- Keep GET routes free of side effects, since the check leaves them alone.

### Rate limiting

Every request with credentials makes one call to Appwrite, including requests with made-up
tokens. Add [`@nestjs/throttler`](https://docs.nestjs.com/security/rate-limiting) and register
its guard before this one, so floods are stopped before they reach Appwrite:

```ts
providers: [
  { provide: APP_GUARD, useClass: ThrottlerGuard },
  { provide: APP_GUARD, useClass: AppwriteAuthGuard },
],
```

### Caching verified users

`auth.cacheTtl` saves the call to Appwrite for a user it has already verified. While an entry is
fresh, a user whose session was deleted, who was blocked, or who lost a label keeps the access they
had. The cache lives in each process: `forget()` and `signOutAllUsers()` clear it only in the
process that calls them. Keep the TTL to a few seconds, and leave it at `0` where losing access must
take effect at once.

## Errors

`AppwriteExceptionFilter` answers an `AppwriteException` with its own 4xx status and message, for
example `404` with `"appwriteType": "row_not_found"`, instead of a 500. A 5xx from Appwrite, or no
response at all, becomes `502 Bad Gateway` with a generic message, so internal details don't reach
clients. The same goes for errors that come from the server's own setup, such as an API key that
is missing a scope or has expired (`general_unauthorized_scope`, `project_key_expired`, and the
others in `APPWRITE_SERVER_SETUP_ERROR_TYPES`). Their messages name the key's role and scopes, and
a `401` would tell a frontend to sign the user out. Use `toHttpException(error)` and
`isAppwriteException(error)` to do the same yourself.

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

The check calls Appwrite's `/ping`, which needs no API key. When it fails, the response says
"Appwrite did not answer the ping", and the real error goes to the server log, because health
endpoints are often public. Pass `{ exposeError: true }` to put the real message in the response.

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
