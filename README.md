# nestjs-appwrite-sdk

[Appwrite](https://appwrite.io) for [NestJS](https://nestjs.com). One module gives you:

- **SDK services you can inject**, such as `Users`, `TablesDB` and `Storage`, plus clients that act as
  the signed-in user.
- **An auth guard** for HTTP, GraphQL and WebSockets, with label, team and verified-email checks.
- **Server-side sign-in**: email and password, magic links and OTPs, OAuth2, and sign-out, with
  hardened cookies.
- **Typed tables, transactions, pagination**, and file upload and download helpers.
- **Webhook signature checks** and event routing, mapping of Appwrite errors to HTTP errors, retries, tracing hooks
  and a Terminus health check.
- **Test helpers**: an offline testing module and an in-memory fake Appwrite server.

> **Status: 1.0.0 alpha.** The API may still change before 1.0.0. See the
> [changelog](CHANGELOG.md).
>
> This is a community package. It is not made by Appwrite, and it is not related to the
> `nestjs-appwrite` package on npm.

## Contents

- [Compatibility](#compatibility)
- [Install](#install)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [SDK services and clients](#sdk-services-and-clients)
- [Authentication](#authentication)
- [Signing users in](#signing-users-in)
- [Tables](#tables)
- [Transactions](#transactions)
- [Pagination](#pagination)
- [Files](#files)
- [Permissions](#permissions)
- [Webhooks](#webhooks)
- [Errors](#errors)
- [Health check](#health-check)
- [Retries and tracing](#retries-and-tracing)
- [Several projects](#several-projects)
- [Testing](#testing)
- [Security](#security)
- [Notes](#notes)

## Compatibility

| nestjs-appwrite-sdk | NestJS     | node-appwrite | Appwrite server | Node.js   | @nestjs/terminus (optional) |
| ------------------- | ---------- | ------------- | --------------- | --------- | --------------------------- |
| 1.0.x               | 11.x, 12.x | 32.3 – 32.x   | 2.7.x           | ≥ 20.19.0 | 12.x                        |

The package is ESM. CommonJS apps, such as the default `nest new` template, load it with
`require()`, which Node.js supports from 20.19. CI tests every combination of Node.js 20.19, 22 and
24 with NestJS 11 and 12.

## Install

```bash
npm install nestjs-appwrite-sdk node-appwrite
# only for the health check
npm install @nestjs/terminus
```

## Quick start

```ts
import { Controller, Get, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { type Models } from 'node-appwrite';
import {
  AppwriteAuthGuard,
  AppwriteExceptionFilter,
  AppwriteModule,
  CurrentUser,
  Public,
} from 'nestjs-appwrite-sdk';

@Controller()
class AppController {
  @Public()
  @Get('status')
  status() {
    return { ok: true };
  }

  @Get('me')
  me(@CurrentUser() user: Models.User) {
    return { id: user.$id, name: user.name };
  }
}

@Module({
  imports: [
    AppwriteModule.forRoot({
      endpoint: 'https://fra.cloud.appwrite.io/v1',
      projectId: process.env.APPWRITE_PROJECT_ID!,
      apiKey: process.env.APPWRITE_API_KEY,
    }),
  ],
  controllers: [AppController],
  providers: [
    // Every route needs a signed-in user unless it is @Public().
    { provide: APP_GUARD, useClass: AppwriteAuthGuard },
    // Appwrite errors become proper HTTP errors instead of 500.
    { provide: APP_FILTER, useClass: AppwriteExceptionFilter },
  ],
})
export class AppModule {}
```

## Configuration

`AppwriteModule` is global, so register it once in the root module. Use `forRootAsync()` to read
the options from `ConfigService`:

```ts
AppwriteModule.forRootAsync({
  imports: [ConfigModule],
  inject: [ConfigService],
  useFactory: (config: ConfigService) => ({
    endpoint: config.getOrThrow('APPWRITE_ENDPOINT'),
    projectId: config.getOrThrow('APPWRITE_PROJECT_ID'),
    apiKey: config.getOrThrow('APPWRITE_API_KEY'),
  }),
});
```

`useClass` and `useExisting` work too, with a class that implements `AppwriteOptionsFactory`.

All options:

| Option                 | Default                 | What it does                                                                                                     |
| ---------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `endpoint`             | required                | API endpoint, including `/v1`.                                                                                   |
| `projectId`            | required                | Project ID.                                                                                                      |
| `apiKey`               | —                       | Server API key. Needed for the admin client, `forFeature()` services that act as the project, sign-in and JWTs.  |
| `selfSigned`           | `false`                 | Accept a self-signed TLS certificate. For self-hosted development only.                                          |
| `locale`               | —                       | Locale sent with every request, for example `en-US`.                                                             |
| `sessionCookieName`    | `a_session_<projectId>` | Cookie that holds the session secret. `false` means cookies are never read or set.                               |
| `cookie.domain`        | —                       | `Domain` of the session cookie. Leave it out to keep the cookie on the exact host.                               |
| `cookie.path`          | `/`                     | `Path` of the session cookie.                                                                                    |
| `cookie.secure`        | `true`                  | `Secure` attribute. Safari refuses secure cookies on `http://localhost`; turn this off only for that case.       |
| `cookie.sameSite`      | `lax`                   | `lax`, `strict` or `none`. `none` needs `secure`.                                                                |
| `csrf`                 | on                      | Rejects cross-origin writes signed in by the cookie ([details](#cross-origin-protection)). `false` turns it off. |
| `csrf.trustedOrigins`  | `[]`                    | Origins of your own frontends that may send the cookie, for example `https://app.example.com`.                   |
| `signInLimit`          | 10 per 15 min           | `{ maxFailures, windowMs }` for failed sign-ins per IP address and account. `false` turns it off.                |
| `trustProxy`           | `false`                 | Forward `req.ip` to Appwrite. Turn it on only when your HTTP adapter trusts its proxy.                           |
| `auth.cacheTtl`        | `0`                     | Milliseconds to trust a verified session before asking Appwrite again ([details](#caching-verified-users)).      |
| `auth.cacheMaxEntries` | `1000`                  | Most users that cache holds.                                                                                     |
| `webhooks`             | `{}`                    | Webhooks this app receives, by name: `{ url, signatureKey }` ([details](#webhooks)).                             |
| `retry`                | off                     | `true`, or `{ attempts, minDelay, maxDelay }`, to retry failed reads ([details](#retries-and-tracing)).          |
| `instrument`           | —                       | Function that wraps every call to Appwrite, for tracing and metrics.                                             |

Options are checked at startup, so a bad endpoint, project ID or cookie setting stops the app
from booting rather than failing on the first request. The module also logs a warning at startup
in two cases: when the endpoint uses plain `http` on a public host, and when `selfSigned` is on
with `NODE_ENV=production`.

The resolved options print `[hidden]` instead of the API key and webhook keys when they are
logged or turned into JSON. Code can still read the real values.

## SDK services and clients

List the services a feature module needs, then inject them by class:

```ts
import { Injectable, Module } from '@nestjs/common';
import { Users } from 'node-appwrite';
import { AppwriteModule } from 'nestjs-appwrite-sdk';

@Injectable()
export class MembersService {
  constructor(private readonly users: Users) {}

  list() {
    return this.users.list();
  }
}

@Module({
  imports: [AppwriteModule.forFeature([Users])],
  providers: [MembersService],
})
export class MembersModule {}
```

Any service class from `node-appwrite` works, including ones added after this package was
released. These services share one client that carries the API key, so they act with the
project's rights, not the user's. To act as the user, see
[`@AppwriteSession()`](#reading-the-user-in-a-route).

### A service for the current caller

Services from `forFeature()` are shared, so Appwrite sees your server as the device. For routes
that create a session or send a message, `@AppwriteAdmin()` builds the service per request, with the
API key plus the caller's user agent (and IP with `trustProxy`):

```ts
import { Body, Controller, Post } from '@nestjs/common';
import { Account, ID } from 'node-appwrite';
import { AppwriteAdmin, Public } from 'nestjs-appwrite-sdk';

@Controller('auth')
export class OtpController {
  @Public()
  @Post('otp/send')
  async send(@AppwriteAdmin(Account) account: Account, @Body() body: { email: string }) {
    const token = await account.createEmailToken({ userId: ID.unique(), email: body.email });
    return { userId: token.userId }; // never return token.secret
  }
}
```

Pass a connection name as the second argument to use another project.

> **This service has the project's rights.** No user permissions apply, and the decorator
> authenticates nobody. It also skips the [cross-origin check](#cross-origin-protection), so don't
> act on a session cookie in such a route unless the guard checks it too. Rate-limit public routes.
> To act as the signed-in user, use [`@AppwriteSession()`](#reading-the-user-in-a-route).

### Building clients yourself

`AppwriteClientFactory` builds clients directly:

| Method                         | Client                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `createClient()`               | Endpoint and project only.                                                                                   |
| `createAdminClient(req?)`      | With the API key. Given the request, it records the user's user agent, and their IP when `trustProxy` is on. |
| `createSessionClient(secret)`  | Acts as the user who owns this session.                                                                      |
| `createJwtClient(jwt)`         | Acts as the user this JWT was issued for.                                                                    |
| `createClientFromRequest(req)` | Acts as the user who sent the request, or `null`. It doesn't verify the credentials.                         |
| `getCredentials(req)`          | The session or JWT on the request, or `null`.                                                                |

Clients only hold headers, so creating one per request is cheap. Never keep a user's session on a
shared client.

## Authentication

### The guard

Register `AppwriteAuthGuard` as `APP_GUARD`, as in the [quick start](#quick-start). Every route then
needs a signed-in user unless you open it. The guard reads credentials from these places, in this
order, and asks Appwrite for the account:

1. the `X-Appwrite-JWT` header;
2. the `X-Appwrite-Session` header;
3. `Authorization: Bearer <JWT>` (only a JWT; other bearer tokens are ignored);
4. the session cookie.

Missing or invalid credentials get `401`. An unmet requirement gets `403`. When Appwrite rejects
credentials, the body names its error type in `appwriteType`, such as `user_more_factors_required`
for a [second factor still pending](#multi-factor-sign-in).

### Route decorators

| Decorator                               | Effect                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------- |
| `@Public()`                             | No credentials are checked.                                                                 |
| `@OptionalAuth()`                       | Signs the user in when the credentials are valid; otherwise the request goes on as a guest. |
| `@RequireLabels('admin', 'staff')`      | The user needs at least one of these labels.                                                |
| `@RequireTeam('editors', 'owner')`      | The user needs a confirmed membership of the team, with one of the roles if you list any.   |
| `@RequireVerifiedEmail()`               | The user's email must be verified.                                                          |
| `@RequireTeamFromParam('teamId')`       | Like `@RequireTeam()`, for a team [named by the request](#a-team-from-the-request).         |
| `@RequireRecentSignIn({ minutes: 10 })` | The user must have [signed in recently](#sensitive-actions).                                |
| `@DenyAnonymous()`                      | Refuses [anonymous accounts](#anonymous-accounts).                                          |
| `@AllowPendingMfa()`                    | Also lets in a session whose second factor is pending ([details](#multi-factor-sign-in)).   |

Each decorator works on a handler or on a controller. Every requirement that applies must be met:
those stacked on the same handler or controller, those on both the class and the handler, and
those a controller inherits from its parent class. So two `@RequireTeam()` lines need membership of
both teams. To accept any one of several labels or roles, list them in one decorator.

**Requirements always apply.** The requirements are `@RequireLabels()`, `@RequireTeam()`,
`@RequireTeamFromParam()`, `@RequireVerifiedEmail()`, `@RequireRecentSignIn()` and
`@DenyAnonymous()`. A route with any of them on its handler or its class needs a signed-in user who
meets them. That holds even when the route is also marked `@Public()`, `@OptionalAuth()` or
`@AllowPendingMfa()`. So a public controller can't accidentally open an admin route inside it. Put
routes that must stay open in a controller without requirements.

### Reading the user in a route

```ts
import { Controller, Get } from '@nestjs/common';
import { type Client, type Models, TablesDB } from 'node-appwrite';
import {
  AppwriteAuth,
  type AppwriteAuthContext,
  AppwriteSession,
  CurrentUser,
  OptionalAuth,
} from 'nestjs-appwrite-sdk';

@Controller('notes')
export class NotesController {
  @Get()
  list(@AppwriteSession(TablesDB) tables: TablesDB) {
    // A TablesDB acting as the user, so Appwrite applies their permissions.
    return tables.listRows({ databaseId: 'main', tableId: 'notes' });
  }

  @Get('me')
  me(@CurrentUser() user: Models.User, @CurrentUser('$id') id: string) {
    return { id, email: user.email };
  }

  @Get('raw')
  raw(@AppwriteSession() client: Client, @AppwriteAuth() auth: AppwriteAuthContext) {
    // Also auth.session(). Both are loaded on first use, once per request.
    return auth.memberships();
  }

  @OptionalAuth()
  @Get('feed')
  feed(@CurrentUser() user?: Models.User) {
    // user is undefined for guests
  }
}
```

`@UserTable('main', 'notes')` gives you a [`TableRepository`](#tables) that acts as the user, and
`@UserRow()` loads the row the request names:

```ts
@Get(':id')
one(@UserRow('main', 'notes') note: Note) {
  return note;
}
```

The row ID comes from `id`, or the name you pass as the third argument: a route parameter (HTTP), a
top-level argument (GraphQL) or a message field (WebSocket). It is read with the user's
permissions, so a row they can't see gives `404`, as does a malformed ID. Guests on
`@OptionalAuth()` routes get `undefined`.

All of these throw a clear error if the guard didn't run on the route.

### A team from the request

When each customer is a team, the team ID comes with the request:

```ts
import { Controller, Delete, Param } from '@nestjs/common';
import { RequireTeamFromParam } from 'nestjs-appwrite-sdk';

@Controller('orgs')
export class OrgsController {
  @RequireTeamFromParam('teamId', 'owner') // roles are optional
  @Delete(':teamId')
  remove(@Param('teamId') teamId: string) {
    // The user is a confirmed owner of this team.
  }
}
```

The name is a route parameter for HTTP, a top-level argument for GraphQL, and a field of the message
payload for WebSockets. A missing or malformed ID is refused. An HTTP route without that parameter
is a setup mistake, so it gets `500` with an explanation in the log.

The caller chooses this ID. Act on the same value the guard checked, never on a team ID from the
body. Passing the check doesn't show that a row or file belongs to the team, so keep
[permissions](#permissions) on your data.

### Sensitive actions

`@RequireRecentSignIn()` keeps an old or stolen session from doing lasting damage:

```ts
@RequireRecentSignIn({ minutes: 10 })
@Delete('account')
deleteAccount() {}
```

An older session gets `403` with `"code": "recent_sign_in_required"`. Your frontend then asks the
user to sign in again, which starts a new session. When several limits apply, the strictest wins.

- The age counts from when the session was created. Refreshing it or answering an MFA challenge
  doesn't reset it.
- JWTs are refused, since they don't show when the user signed in.
- Each request to such a route reads the session from Appwrite, even with `auth.cacheTtl` on.

### Anonymous accounts

An anonymous user counts as signed in. `@DenyAnonymous()` refuses them with `403`:

```ts
@DenyAnonymous()
@Post('checkout')
checkout() {}
```

A user with an email or phone passes without an extra call, including a guest who has since added
one. Otherwise the guard reads the session, and refuses it when it's anonymous or can't be read.
With `auth.cacheTtl` on, a guest who adds an email can stay refused for that long.

### Multi-factor sign-in

For a user with MFA on, signing in with a password creates a session that still owes a second
factor. Appwrite refuses almost everything to it, so the guard answers `401` with
`"appwriteType": "user_more_factors_required"`. Your frontend then asks for the code.

Mark the routes that finish the sign-in with `@AllowPendingMfa()`:

```ts
import { Body, Controller, Delete, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Account, AuthenticationFactor } from 'node-appwrite';
import { AllowPendingMfa, AppwriteSession, AppwriteSessionService } from 'nestjs-appwrite-sdk';

@AllowPendingMfa()
@Controller('auth/mfa')
export class MfaController {
  constructor(private readonly sessions: AppwriteSessionService) {}

  @Post('challenge')
  async challenge(@AppwriteSession(Account) account: Account) {
    const challenge = await account.createMFAChallenge({ factor: AuthenticationFactor.Totp });
    return { challengeId: challenge.$id };
  }

  @Post('verify')
  @HttpCode(204)
  async verify(
    @AppwriteSession(Account) account: Account,
    @Body() body: { challengeId: string; otp: string },
  ) {
    await account.updateMFAChallenge(body); // the same session is now complete
  }

  @Delete('session')
  @HttpCode(204)
  cancel(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.sessions.signOut(req, res);
  }
}
```

- While the factor is pending there is no user: `@CurrentUser()` and `@UserTable()` are
  `undefined`, `@AppwriteAuth()` is `null`, and only `@AppwriteSession()` has a value. Appwrite lets
  such a session list its factors, create and answer challenges, and sign out.
- A fully signed-in user gets the usual values on these routes.
- Credentials are always required and the [cross-origin check](#cross-origin-protection) applies,
  even if the route or controller is also `@Public()` or `@OptionalAuth()`.
- On `@OptionalAuth()` routes, a pending session counts as a guest.
- Rate-limit the challenge routes with `@nestjs/throttler`, so codes can't be guessed or sent in
  bulk.

### GraphQL and WebSockets

The same guard and decorators work in GraphQL resolvers and WebSocket gateways. The package doesn't
need `@nestjs/graphql` or `@nestjs/websockets` for this.

- **GraphQL:** credentials come from `context.req`, or with the Fastify driver from
  `context.reply.request`. Errors are reported as GraphQL errors. Subscriptions aren't supported.
- **WebSockets:** credentials come from the Socket.IO handshake, or from a `ws` socket that keeps
  its upgrade request on `socket.request`. The user is stored on the socket. A denied message gets
  Nest's `Forbidden resource` error. The handshake gets the same
  [cross-origin check](#cross-origin-protection) as a form post, which blocks cross-site WebSocket
  hijacking.
- **Microservices** are denied unless the handler is `@Public()`.

### AppwriteAuthService

- `authenticate(req)` and `verify(credentials)` run the guard's checks anywhere in your code.
- `createJwt(userId, { sessionId?, duration? })` creates a JWT with the API key. Since
  node-appwrite 28, servers can't use `account.createJWT()`.
- `signOutAllUsers()` ends every session and JWT in the project (Appwrite 2.7+).
- `forget(credentials)` drops one user from the cache.

### Caching verified users

`auth.cacheTtl` saves the call to Appwrite for a user it has just verified. The cost: while an entry
is fresh, a user whose session was deleted, who was blocked, or who lost a label keeps the access
they had.

The cache also lives in each process. `forget()` and `signOutAllUsers()` clear it only in the
process that calls them. Keep the TTL to a few seconds, and leave it at `0` (the default) where
losing access must take effect at once.

### Cross-origin protection

A browser sends cookies even on requests that other sites start. So when the credentials come from
the session cookie, POST, PUT, PATCH and DELETE requests from another origin get `403`.

- The check reads `Sec-Fetch-Site`, which current browsers send, and falls back to comparing
  `Origin` with `Host`.
- Requests with neither header don't come from a browser page, so they're allowed.
- Credentials in headers aren't checked, because a browser never adds those by itself.
- GET requests aren't checked, so keep them free of side effects.

A frontend on another origin that sends the cookie on purpose goes in `csrf.trustedOrigins`. It
also needs CORS with credentials: `app.enableCors({ origin: [...], credentials: true })`. An API
that only takes tokens in headers should set `sessionCookieName: false`.

## Signing users in

`AppwriteSessionService` follows Appwrite's server-side rendering pattern: the server creates the
session with its API key and keeps the secret in an `HttpOnly` cookie, so browser scripts never see
it. The API key needs the `sessions.write` scope.

```ts
import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AppwriteSessionService, Public } from 'nestjs-appwrite-sdk';

@Controller('auth')
export class AuthController {
  constructor(private readonly sessions: AppwriteSessionService) {}

  @Public()
  @Post('login')
  login(
    @Req() req: Request,
    @Body() body: { email: string; password: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.sessions.signInWithPassword(req, body, res);
  }

  // Magic URL, email OTP or phone OTP: the userId and secret Appwrite sent the user.
  @Public()
  @Post('token')
  token(
    @Req() req: Request,
    @Body() body: { userId: string; secret: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.sessions.signInWithToken(req, body, res);
  }

  @Public()
  @Get('google')
  async google(@Res() res: Response) {
    res.redirect(
      await this.sessions.createOAuthUrl(res, {
        provider: 'google',
        callbackUrl: 'https://api.example.com/auth/callback',
      }),
    );
  }

  @Public()
  @Get('callback')
  async callback(@Req() req: Request, @Res() res: Response) {
    await this.sessions.completeOAuth(req, res);
    res.redirect('https://app.example.com');
  }

  @Public()
  @Post('logout')
  @HttpCode(204)
  logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.sessions.signOut(req, res);
  }
}
```

What the service takes care of:

- **The cookie:** `HttpOnly`, `Secure` and `SameSite=Lax` by default, and it expires with the
  session. See the `cookie` options.
- **The returned session:** it has no secret and no OAuth2 provider tokens, so returning it from a
  route leaks nothing.
- **Login CSRF:** sign-in and sign-out reject cross-origin form posts, so another site can't sign a
  visitor in to an attacker's account. Allowed origins come from `csrf.trustedOrigins`.
- **OAuth2 state:** `createOAuthUrl()` stores a random `state` in a 10-minute cookie, and
  `completeOAuth()` checks it. A callback link that didn't start in the same browser gets `403`.
  The callback URL's host must be a platform of your Appwrite project.
- **The previous session:** signing in again ends the session the browser had before.
- **Brute force:** Appwrite doesn't rate-limit requests that carry an API key, so the service limits
  failed sign-ins itself, with `429` once the limit is hit. By default that's 10 failures per IP
  address and account in 15 minutes, and 50 per IP address across all accounts.
  - The limit uses `req.ip`. Behind a proxy, set Express `trust proxy` (or Fastify `trustProxy`) so
    that `req.ip` is the client's address rather than the proxy's.
  - The counts live in each process, so behind several instances also put `@nestjs/throttler` with
    shared storage on the sign-in routes.

Without a response argument, the sign-in methods set no cookie and return the full session,
secret included. That suits a mobile app that stores the secret itself and sends it back in
`X-Appwrite-Session`.

`setSessionCookie(res, session)` and `clearSessionCookie(res)` are public, for flows of your own.

## Tables

Register tables, then inject typed repositories:

```ts
import { Injectable, Module } from '@nestjs/common';
import { type Models, Query } from 'node-appwrite';
import { AppwriteModule, InjectTable, TableRepository } from 'nestjs-appwrite-sdk';

type Note = Models.Row & { title: string; done: boolean; owner: string };

@Injectable()
export class NotesService {
  constructor(@InjectTable('main', 'notes') private readonly notes: TableRepository<Note>) {}

  open() {
    return this.notes.list([Query.equal('done', false)]);
  }
}

@Module({
  imports: [AppwriteModule.forTables([{ databaseId: 'main', tableId: 'notes' }])],
  providers: [NotesService],
})
export class NotesModule {}
```

Use the row types that `appwrite types` generates, or write your own as above. A repository from
`@InjectTable()` uses the API key. `@UserTable('main', 'notes')` in a route, or `repo.asUser(client)`,
gives one that acts as a user.

| Method                                   | Does                                                         |
| ---------------------------------------- | ------------------------------------------------------------ |
| `get(rowId, { queries? })`               | One row. Throws `404 row_not_found` when it doesn't exist.   |
| `find(rowId)`                            | One row, or `null`.                                          |
| `findFirst(queries)`                     | The first matching row, or `null`.                           |
| `list(queries, { total? })`              | One page, as Appwrite returns it.                            |
| `paginate(queries, { pageSize? })`       | Every matching row, as an async iterator.                    |
| `listAll(queries, { max? })`             | Every matching row in an array. Throws past `max` (10 000).  |
| `create(data, { rowId?, permissions? })` | New row. The ID defaults to `ID.unique()`.                   |
| `update(rowId, data, { permissions? })`  | Changes the given columns.                                   |
| `upsert(rowId, data, { permissions? })`  | Creates the row, or updates it.                              |
| `delete(rowId)`                          | Deletes the row.                                             |
| `asUser(client)` / `inTransaction(id)`   | The same table with another client, or inside a transaction. |

Every method also takes `transactionId`.

## Transactions

`withTransaction()` commits when your function resolves and rolls back when it throws, including
when the commit itself fails. It always rethrows the original error.

```ts
import { withTransaction } from 'nestjs-appwrite-sdk';

await withTransaction(this.accounts, async (tx) => {
  const accounts = tx.use(this.accounts); // every call joins the transaction
  await accounts.update(fromId, { balance: from.balance - amount });
  await accounts.update(toId, { balance: to.balance + amount });
});
```

It accepts a `TablesDB` or a `TableRepository`. Pass `transactionId: tx.id` to SDK calls you make
yourself. Use the same client (key or user) for the transaction and its writes. `{ ttl }` sets how
many seconds Appwrite keeps the transaction open.

## Pagination

`paginate()` walks any list method with cursor pagination, which stays fast on large tables, and
keeps the item type. Add the paging queries it passes you to your own:

```ts
import { listAll, paginate } from 'nestjs-appwrite-sdk';

for await (const user of paginate((paging) => this.users.list({ queries: paging }))) {
  // every user, 100 per request
}

const rows = await listAll(
  (paging) =>
    tables.listRows({ databaseId, tableId, queries: [Query.equal('done', false), ...paging] }),
  { max: 5000 },
);
```

`listAll()` throws once there are more than `max` items (10 000 by default), instead of quietly
filling memory as a table grows. Keep the query order stable, since the cursor is the last item of
each page.

### Pages from the query string

`@PageQuery()` turns `?limit=20&cursor=<last row ID>` into Appwrite queries:

```ts
@Get()
list(
  @UserTable('main', 'notes') notes: TableRepository<Note>,
  @PageQuery({ defaultLimit: 25, max: 100 }) page: string[],
) {
  return notes.list([Query.orderDesc('$createdAt'), ...page]);
}
```

- A `limit` above `max` is lowered to `max`. Without one, `defaultLimit` applies (25 and 100 unless
  you change them).
- A bad `limit` or `cursor` gets `400`.
- Nothing else in the query string is read, so clients can't add Appwrite queries of their own.
- It works for HTTP only.

## Files

```ts
import {
  Controller,
  Get,
  MaxFileSizeValidator,
  Param,
  ParseFilePipe,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Storage } from 'node-appwrite';
import {
  AppwriteSession,
  CurrentUser,
  downloadFile,
  ownerPermissions,
  uploadFile,
} from 'nestjs-appwrite-sdk';

@Controller('files')
export class FilesController {
  @Post()
  @UseInterceptors(FileInterceptor('file'))
  upload(
    @UploadedFile(
      new ParseFilePipe({ validators: [new MaxFileSizeValidator({ maxSize: 5_000_000 })] }),
    )
    file: Express.Multer.File,
    @AppwriteSession(Storage) storage: Storage,
    @CurrentUser('$id') userId: string,
  ) {
    return uploadFile(storage, 'documents', file, { permissions: ownerPermissions(userId) });
  }

  @Get(':id')
  download(@AppwriteSession(Storage) storage: Storage, @Param('id') id: string) {
    return downloadFile(storage, 'documents', id); // Appwrite checks the user's permissions
  }
}
```

- `uploadFile(storage, bucketId, file, { fileId?, filename?, permissions?, onProgress? })` takes a
  file from `FileInterceptor`. It strips paths and control characters from the name. The name and
  type come from the client, so check size and type with `ParseFilePipe` first.
- `downloadFile(storage, bucketId, fileId, { inline?, maxSize? })` returns a `StreamableFile` with
  the type, size and a safe `Content-Disposition`.
  - Files are sent as attachments. `inline: true` is honoured only for types that can't run
    scripts (PNG, JPEG, GIF, WebP, AVIF, PDF and plain text). An uploaded HTML or SVG file is never
    shown inline, so it can't become stored XSS.
  - The whole file is held in memory, so files over `maxSize` (50 MB by default) get `413`.

## Permissions

```ts
import {
  ownerPermissions,
  publicReadPermissions,
  signedInReadPermissions,
  teamPermissions,
} from 'nestjs-appwrite-sdk';

ownerPermissions(userId); // read, update, delete for the user
ownerPermissions(userId, { write: false }); // read only
teamPermissions('editors'); // read for members
teamPermissions('editors', { role: 'owner', write: true });
signedInReadPermissions(); // read for every signed-in user
publicReadPermissions(); // read for anyone
```

IDs and roles are checked against Appwrite's ID format first. So a value like `x"), read("any`
from user input throws instead of adding a role to the permission string.

## Webhooks

```ts
AppwriteModule.forRoot({
  // ...
  webhooks: {
    rows: {
      url: 'https://api.example.com/hooks/rows', // exactly as configured in Appwrite
      signatureKey: process.env.APPWRITE_WEBHOOK_KEY!, // or [newKey, oldKey] while rotating
    },
  },
});
```

```ts
import { Controller, Post } from '@nestjs/common';
import { AppwriteWebhook, type AppwriteWebhookEvent, WebhookEvent } from 'nestjs-appwrite-sdk';

@Controller('hooks')
export class HooksController {
  @Post('rows')
  @AppwriteWebhook('rows')
  onRow(@WebhookEvent() event: AppwriteWebhookEvent<Note>) {
    // event.events, event.payload, event.userId, event.webhookId ...
  }
}
```

Webhook checks need the raw request body: `NestFactory.create(AppModule, { rawBody: true })`.

`@AppwriteWebhook()` skips the user auth guard and accepts only requests signed with that webhook's
key. Appwrite signs with HMAC-SHA1 over the webhook URL followed by the body, and the guard checks
it in constant time. Unsigned or tampered requests, and deliveries for another project, get `401`.
A missing raw body or an unknown webhook name is a setup mistake, so it gets `500` with an
explanation.

Appwrite sends no timestamp, so someone who captures a delivery can replay it. Make handlers
idempotent, for example by remembering the payload's `$id` and `$updatedAt`.
`signAppwriteWebhook(url, body, key)` computes a signature for your own tests.

### Routing events to methods

Instead of checking event names in the route, mark service methods with `@OnAppwriteEvent()` and
pass each delivery to `AppwriteEventDispatcher`:

```ts
import { Controller, Injectable, Module, Post } from '@nestjs/common';
import {
  AppwriteEventDispatcher,
  AppwriteEventsModule,
  AppwriteWebhook,
  type AppwriteWebhookEvent,
  OnAppwriteEvent,
  WebhookEvent,
} from 'nestjs-appwrite-sdk';

@Injectable()
export class NotesListener {
  @OnAppwriteEvent('databases.main.tables.notes.rows.*.create')
  async onCreate(event: AppwriteWebhookEvent<Note>) {}

  @OnAppwriteEvent('users.*.create', 'users.*.delete')
  onUser(event: AppwriteWebhookEvent) {}
}

@Controller('hooks')
export class EventsController {
  constructor(private readonly events: AppwriteEventDispatcher) {}

  @Post('appwrite')
  @AppwriteWebhook() // the webhook named "default" in the `webhooks` option
  receive(@WebhookEvent() event: AppwriteWebhookEvent) {
    return this.events.dispatch(event);
  }
}

@Module({
  imports: [AppwriteEventsModule],
  controllers: [EventsController],
  providers: [NotesListener],
})
export class EventsModule {}
```

- A pattern matches a whole event, segment by segment. `*` stands for any one segment.
- Each matching method runs once per delivery, even when several events or patterns match it.
- Matching methods run at the same time. The dispatcher waits for all of them, logs the ones that
  fail, and then throws, so the route answers `500`.
- Handlers are found in every module, in providers and controllers. They must be singletons; a
  request or transient scope stops the app at startup.
- Only the route calls the handlers. Pass the dispatcher nothing but verified events.
- A delivery can arrive again, so make handlers idempotent. The payload isn't validated, whatever
  type you give it.

## Errors

`AppwriteExceptionFilter` turns `AppwriteException` into the matching HTTP error, instead of `500`:

- **A 4xx from Appwrite** keeps its status and message, plus `appwriteType`, for example `404` with
  `"appwriteType": "row_not_found"`.
- **A 5xx, a redirect or no response** becomes `502 Bad Gateway` with a generic message, so internal
  details don't reach clients.
- **Errors caused by your server's own setup** also become `502`: an API key that lacks a scope or
  has expired, or a wrong project ID. These are the types in `APPWRITE_SERVER_SETUP_ERROR_TYPES`.
  Their messages name the key's role and scopes, and a `401` would make a frontend sign the user
  out.

`toHttpException(error, { exposeType? })` and `isAppwriteException(error)` do the same in your own
code. In GraphQL, WebSocket and microservice contexts the filter rethrows the mapped error for that
transport to handle.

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

The check calls Appwrite's `/ping`, which needs no API key. `pingCheck(key, { connection?,
exposeError? })` returns a Terminus attempt, so `.withTimeout()`, `.cacheFor()` and `.degradedAfter()`
work on it.

A failed check reports "Appwrite did not answer the ping" and logs the real error on the server,
because health endpoints are often public. Pass `exposeError: true` to put the real message in the
response.

node-appwrite 32 has no Health service any more, so there are no checks for Appwrite's database,
cache or queues.

## Retries and tracing

```ts
AppwriteModule.forRoot({
  // ...
  retry: { attempts: 2, minDelay: 100, maxDelay: 2000 }, // or retry: true
  instrument: (call, run) =>
    tracer.startActiveSpan(`appwrite ${call.method}`, async (span) => {
      span.setAttribute('url.path', call.path);
      try {
        return await run();
      } finally {
        span.end();
      }
    }),
});
```

- **`retry`** retries GET requests that fail with `429`, a `5xx` or a network error, with
  exponential backoff and jitter. Writes are never retried, because Appwrite may already have
  applied them. It's off by default.
- **`instrument`** wraps every call, retries included. It gets `{ connection, method, path,
attempt }`, but never query strings or headers, so no secrets reach your traces.

## Several projects

Give every connection after the first a name:

```ts
AppwriteModule.forRoot({ endpoint, projectId: 'main', apiKey }),
AppwriteModule.forRoot({ endpoint, projectId: 'analytics', apiKey: analyticsKey, connection: 'analytics' }),

AppwriteModule.forFeature([Users], 'analytics'),
AppwriteModule.forTables([{ databaseId: 'events', tableId: 'clicks' }], 'analytics'),

constructor(
  @InjectAppwrite(Users, 'analytics') private readonly analyticsUsers: Users,
  @InjectTable('events', 'clicks', 'analytics') private readonly clicks: TableRepository,
) {}
```

These are also available: `@InjectAppwriteClient(name)`, `@InjectAppwriteClientFactory(name)`,
`@InjectAppwriteAuth(name)`, `@InjectAppwriteSessions(name)` and `@InjectAppwriteOptions(name)`.
`@AppwriteWebhook(name, connection)` and `pingCheck(key, { connection })` take a connection too.
The auth guard and its decorators use the default connection.

## Testing

`nestjs-appwrite-sdk/testing` has two tools.

**`AppwriteTestingModule`** stands in for `forRoot()` in unit tests. Its client never reaches the
network, and you replace the services you use:

```ts
import { Test } from '@nestjs/testing';
import { Users } from 'node-appwrite';
import { AppwriteTestingModule } from 'nestjs-appwrite-sdk/testing';

const moduleRef = await Test.createTestingModule({
  imports: [
    AppwriteTestingModule.forRoot({
      user: { $id: 'u1', labels: ['admin'] }, // every request is signed in as this user
      memberships: [{ teamId: 'editors', roles: ['owner'] }],
      session: { provider: 'google' }, // optional; by default signed in just now
    }),
    MembersModule,
  ],
})
  .overrideProvider(Users)
  .useValue({ list: vi.fn().mockResolvedValue({ total: 0, users: [] }) })
  .compile();
```

Services from `@AppwriteAdmin()` and `@AppwriteSession()` are built per request, so
`overrideProvider()` doesn't replace them. Test those routes with `FakeAppwrite`.

Pass `user: null` to make every request a guest. Leave `user` out to read credentials as usual.
`createMockUser()`, `createMockMembership()` and `createMockSession()` build complete model objects.

**`FakeAppwrite`** is an in-memory Appwrite server for integration tests. It runs the real SDK
calls end to end:

```ts
import { FakeAppwrite } from 'nestjs-appwrite-sdk/testing';

const fake = await FakeAppwrite.start(); // listens on 127.0.0.1, on a free port
fake.addUser({ $id: 'ana', email: 'ana@example.com' }, { password: 'secret' });
const session = fake.createSession('ana');
fake.addMembership('ana', 'editors', ['owner']);
// For a user with `mfa: true`, a session that has both factors:
fake.createSession('ana', undefined, { factors: ['password', 'totp'] });
fake.addRow('main', 'notes', { $id: 'n1', title: 'Hello' });

AppwriteModule.forRoot(fake.moduleOptions()); // in your test module

fake.fail({ method: 'GET', path: '/tablesdb/main/tables/notes/rows', status: 503 }); // next call fails
fake.requests; // every request it received
fake.reset();
await fake.close();
```

What the fake supports:

- **Endpoints:** `/ping`; the account (get, memberships, email and password, token and anonymous
  sign-in, OAuth2 tokens, getting and deleting a session, MFA factors and challenges); users (get,
  create a JWT); deleting all project sessions; TablesDB rows (create, get, list, update, upsert,
  delete) with transactions.
- **MFA:** a session of a user with `mfa: true` is pending until it has two factors.
  `fake.mfaCode` answers any challenge.
- **Queries:** `equal`, `notEqual`, `lessThan`, `lessThanEqual`, `greaterThan`,
  `greaterThanEqual`, `between`, `isNull`, `isNotNull`, `startsWith`, `endsWith`, `contains`,
  `limit`, `offset`, `cursorAfter`, `cursorBefore`, `orderAsc`, `orderDesc` and `select`.
  Unsupported queries fail with `400` rather than being ignored.
- **Not supported:** row permissions are stored but not enforced, and Storage isn't implemented.

## Security

Defaults that are on without any setup:

- **Routes:** every route needs a signed-in user unless it is `@Public()`, and requirements always
  apply.
- **Cookies:** cookie sessions get [cross-origin protection](#cross-origin-protection), including
  WebSocket handshakes. Session cookies are `HttpOnly`, `Secure` and `SameSite=Lax`.
- **Sign-in:** it rejects login CSRF, binds OAuth2 to the browser with `state`, limits failed
  attempts, and never returns the secret to the browser.
- **Errors:** Appwrite 5xx errors and errors from the server's own setup reach clients as a generic
  `502`.
- **Webhooks and files:** webhook signatures are checked in constant time. Downloads are only shown
  inline when the type can't run scripts.
- **Secrets:** they're hidden when the options are logged. The health check hides error details.

What your app still has to do:

- Use `helmet()` and an explicit CORS setup.
- Set `trust proxy` correctly behind a load balancer, so `req.ip` is the client's address.
- Rate-limit sign-in and other costly routes with `@nestjs/throttler`, especially behind several
  instances. Register its guard before `AppwriteAuthGuard`.
- Keep the API key in the environment, and give it only the scopes you use.
- Keep GET routes free of side effects.
- Make webhook handlers idempotent.
- Leave `auth.cacheTtl` at `0` unless you accept that losing access will lag.

## Notes

- `node-appwrite` ships separate CommonJS and ESM builds. This package constructs the service
  classes you pass it and checks errors by shape rather than with `instanceof`, so it works with
  either build. Uploads use the `InputFile` class from the same build as your `Storage`.
- The Node SDK sends the project ID only with `ping()`. On every other request Appwrite finds the
  project from the API key, session or JWT.

## License

[MIT](LICENSE)
