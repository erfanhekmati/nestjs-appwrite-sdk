# nestjs-appwrite-sdk

The [Appwrite](https://appwrite.io) integration for [NestJS](https://nestjs.com). It brings Appwrite
into your application the Nest way: modules, dependency injection, guards, decorators, pipes,
exception filters and testing utilities.

> **Status: 1.0.0 alpha.** The API may still change before 1.0.0. See the
> [changelog](CHANGELOG.md).
>
> This is a community package. It is not made by Appwrite, and it is not related to the
> `nestjs-appwrite` package on npm.

## Table of contents

**Getting started**

- [Introduction](#introduction)
- [Installation](#installation)
- [Quick start](#quick-start)
- [Core concepts](#core-concepts)
- [Configuration](#configuration)
- [Using the Appwrite SDK](#using-the-appwrite-sdk)

**Users**

- [Authentication](#authentication)
- [Authorization](#authorization)
- [Sessions](#sessions)
- [Authentication recipes](#authentication-recipes)
- [Multi-factor authentication](#multi-factor-authentication)

**Data**

- [Database](#database)
- [Pagination](#pagination)
- [Transactions](#transactions)
- [Permissions](#permissions)
- [File storage](#file-storage)

**Integrations**

- [Webhooks](#webhooks)
- [GraphQL and WebSockets](#graphql-and-websockets)
- [Exception handling](#exception-handling)
- [Health checks](#health-checks)
- [Retries and tracing](#retries-and-tracing)
- [Multiple projects](#multiple-projects)

**Shipping**

- [Testing](#testing)
- [Security](#security)
- [Troubleshooting](#troubleshooting)
- [API reference](#api-reference)

## Introduction

[Appwrite](https://appwrite.io/docs) is a backend platform with authentication, databases, file
storage, webhooks and more. Its official Node.js SDK,
[`node-appwrite`](https://github.com/appwrite/sdk-for-node), works in any server. This package adds
what a NestJS application needs around it:

| You need to…                   | This package gives you                                              |
| ------------------------------ | ------------------------------------------------------------------- |
| Call Appwrite from a service   | SDK classes you [inject](#using-the-appwrite-sdk) like any provider |
| Know who sent a request        | A [guard](#authentication) and `@CurrentUser()`                     |
| Restrict routes                | [Decorators](#authorization) for labels, teams, verified email      |
| Sign users in from your server | A [session service](#sessions) with secure cookies and OAuth2       |
| Work with tables               | Typed [repositories](#database), pagination and transactions        |
| Handle uploads and downloads   | Safe [file helpers](#file-storage)                                  |
| React to Appwrite events       | Verified [webhooks](#webhooks) routed to your methods               |
| Return sensible errors         | An [exception filter](#exception-handling)                          |
| Monitor the connection         | A [health indicator](#health-checks), retries and tracing hooks     |
| Test without a server          | A [testing module and a fake Appwrite](#testing)                    |

## Installation

```bash
npm install nestjs-appwrite-sdk@alpha node-appwrite
```

Only if you use the [health check](#health-checks):

```bash
npm install @nestjs/terminus
```

### Compatibility

| nestjs-appwrite-sdk | NestJS     | node-appwrite | Appwrite server | Node.js   | @nestjs/terminus (optional) |
| ------------------- | ---------- | ------------- | --------------- | --------- | --------------------------- |
| 1.0.x               | 11.x, 12.x | 32.3 – 32.x   | 2.7.x           | ≥ 20.19.0 | 12.x                        |

The package is published as ESM. CommonJS applications, such as the default `nest new` template, can
load it with `require()`, which Node.js supports from version 20.19. CI tests every combination of
Node.js 20.19, 22 and 24 with NestJS 11 and 12.

## Quick start

This section builds a small API where each user sees only their own notes.

### Step 1: Prepare Appwrite

In your [Appwrite console](https://cloud.appwrite.io):

1. Create a project and copy its **endpoint** and **project ID**.
2. Create an **API key** with the `sessions.write` scope, plus the scopes of any admin calls you
   make. Resetting passwords with an emailed code also needs `users.read`.
3. Create a database `main` with a table `notes` that has a `title` (string) and a `done` (boolean)
   column. Turn **row security** on and let the `users` role create rows. Or
   [create them from code](#creating-tables).

Put the values in your environment:

```bash
# .env
APPWRITE_ENDPOINT=https://fra.cloud.appwrite.io/v1
APPWRITE_PROJECT_ID=your-project-id
APPWRITE_API_KEY=your-api-key
```

> **Warning** The API key has full access within its scopes. Never commit it or send it to a
> browser.

### Step 2: Register the module

Import `AppwriteModule` once, in the root module. Register the guard so that every route needs a
signed-in user, and the filter so that Appwrite errors become HTTP errors.

```ts
// app.module.ts
import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { AppwriteAuthGuard, AppwriteExceptionFilter, AppwriteModule } from 'nestjs-appwrite-sdk';
import { AuthController } from './auth.controller.js';
import { NotesController } from './notes.controller.js';

@Module({
  imports: [
    AppwriteModule.forRoot({
      endpoint: process.env.APPWRITE_ENDPOINT!,
      projectId: process.env.APPWRITE_PROJECT_ID!,
      apiKey: process.env.APPWRITE_API_KEY!,
    }),
  ],
  controllers: [AuthController, NotesController],
  providers: [
    { provide: APP_GUARD, useClass: AppwriteAuthGuard },
    { provide: APP_FILTER, useClass: AppwriteExceptionFilter },
  ],
})
export class AppModule {}
```

### Step 3: Sign users in

`AppwriteSessionService` creates the session and stores it in a secure, `HttpOnly` cookie.

```ts
// auth.controller.ts
import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AppwriteSessionService, CurrentUser, Public } from 'nestjs-appwrite-sdk';
import type { Models } from 'node-appwrite';

@Controller('auth')
export class AuthController {
  constructor(private readonly sessions: AppwriteSessionService) {}

  @Public() // no sign-in needed to sign in
  @Post('sign-in')
  signIn(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: { email: string; password: string },
  ) {
    return this.sessions.signInWithPassword(req, body, res);
  }

  @Post('sign-out')
  @HttpCode(204)
  signOut(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.sessions.signOut(req, res);
  }

  @Get('me')
  me(@CurrentUser() user: Models.User) {
    return { id: user.$id, name: user.name, email: user.email };
  }
}
```

### Step 4: Read and write data

`@UserTable()` gives you a typed table that acts **as the signed-in user**, so Appwrite enforces
their permissions.

```ts
// notes.controller.ts
import { Body, Controller, Get, Post } from '@nestjs/common';
import {
  CurrentUser,
  PageQuery,
  TableRepository,
  UserRow,
  UserTable,
  ownerPermissions,
} from 'nestjs-appwrite-sdk';
import { type Models, Query } from 'node-appwrite';

type Note = Models.Row & { title: string; done: boolean };

@Controller('notes')
export class NotesController {
  @Get() // GET /notes?limit=10&cursor=<id>
  list(@UserTable('main', 'notes') notes: TableRepository<Note>, @PageQuery() page: string[]) {
    return notes.list([Query.orderDesc('$createdAt'), ...page]);
  }

  @Get(':id') // 404 when the note isn't the user's
  one(@UserRow('main', 'notes') note: Note) {
    return note;
  }

  @Post()
  create(
    @UserTable('main', 'notes') notes: TableRepository<Note>,
    @CurrentUser('$id') userId: string,
    @Body() body: { title: string },
  ) {
    return notes.create(
      { title: body.title, done: false },
      { permissions: ownerPermissions(userId) }, // only this user can see it
    );
  }
}
```

### Step 5: Try it

Create a user in the console, start your application, and call the routes:

```bash
curl -c cookies.txt -H "Content-Type: application/json" \
  -d '{"email":"ana@example.com","password":"your-password"}' \
  http://localhost:3000/auth/sign-in

curl -b cookies.txt http://localhost:3000/notes
```

> **Hint** Validate request bodies with DTOs and a
> [`ValidationPipe`](https://docs.nestjs.com/techniques/validation). The inline body types above
> check nothing at runtime.

## Core concepts

### Who is calling Appwrite?

Every call to Appwrite is made by someone, and that decides what is allowed.

| Acting as                  | Rights                                | How to get it                                      | Use it for                       |
| -------------------------- | ------------------------------------- | -------------------------------------------------- | -------------------------------- |
| **The user**               | The user's own permissions            | `@AppwriteSession()`, `@UserTable()`, `@UserRow()` | Most routes                      |
| **Your app**               | Everything the API key's scopes allow | Injected services, `@InjectTable()`                | Background jobs, admin features  |
| **Your app, for a caller** | Same, and records the caller's device | `@AppwriteAdmin()`                                 | Sign-up, sending codes and links |

> **Hint** When in doubt, act as the user. Appwrite then enforces permissions for you.

### How a request flows

1. `AppwriteAuthGuard` reads the session or JWT from the request and asks Appwrite who it is.
2. It checks the route's [access rules](#authorization).
3. [Parameter decorators](#reading-the-user) give your handler the user, a client or a row.
4. `AppwriteExceptionFilter` turns any Appwrite error into an HTTP response.

## Configuration

`AppwriteModule` is [global](https://docs.nestjs.com/modules#global-modules): register it once in the
root module.

### Static configuration

```ts
AppwriteModule.forRoot({
  endpoint: 'https://fra.cloud.appwrite.io/v1',
  projectId: process.env.APPWRITE_PROJECT_ID!,
  apiKey: process.env.APPWRITE_API_KEY!,
});
```

### Async configuration

Use `forRootAsync()` to read options from
[`ConfigService`](https://docs.nestjs.com/techniques/configuration) or any other provider:

```ts
// app.module.ts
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
        endpoint: config.getOrThrow('APPWRITE_ENDPOINT'),
        projectId: config.getOrThrow('APPWRITE_PROJECT_ID'),
        apiKey: config.getOrThrow('APPWRITE_API_KEY'),
      }),
    }),
  ],
})
export class AppModule {}
```

`useClass` and `useExisting` work too, with a class that implements `AppwriteOptionsFactory`:

```ts
// appwrite-config.service.ts
import { Injectable } from '@nestjs/common';
import {
  AppwriteModule,
  type AppwriteModuleOptions,
  type AppwriteOptionsFactory,
} from 'nestjs-appwrite-sdk';

@Injectable()
export class AppwriteConfigService implements AppwriteOptionsFactory {
  createAppwriteOptions(): AppwriteModuleOptions {
    return {
      endpoint: process.env.APPWRITE_ENDPOINT!,
      projectId: process.env.APPWRITE_PROJECT_ID!,
      apiKey: process.env.APPWRITE_API_KEY!,
    };
  }
}

export const appwrite = AppwriteModule.forRootAsync({ useClass: AppwriteConfigService });
```

### Options

**Connection**

| Option       | Default  | What it does                                                                      |
| ------------ | -------- | --------------------------------------------------------------------------------- |
| `endpoint`   | required | API endpoint, including `/v1`.                                                    |
| `projectId`  | required | Project ID.                                                                       |
| `apiKey`     | —        | Server API key. Needed for acting as your app, for sign-in and for creating JWTs. |
| `selfSigned` | `false`  | Accept a self-signed TLS certificate. For self-hosted development only.           |
| `locale`     | —        | Locale sent with every request, for example `en-US`.                              |

**Cookies and sign-in**

| Option                | Default                 | What it does                                                                                           |
| --------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `sessionCookieName`   | `a_session_<projectId>` | Cookie that holds the session secret. `false` means cookies are never read or set.                     |
| `cookie.domain`       | —                       | `Domain` of the session cookie. Leave it out to keep the cookie on the exact host.                     |
| `cookie.path`         | `/`                     | `Path` of the session cookie.                                                                          |
| `cookie.secure`       | `true`                  | `Secure` attribute. Safari refuses secure cookies on `http://localhost`; turn this off only for that.  |
| `cookie.sameSite`     | `lax`                   | `lax`, `strict` or `none`. `none` needs `secure`.                                                      |
| `csrf`                | on                      | [Rejects cross-origin writes](#cross-origin-protection) signed in by the cookie. `false` turns it off. |
| `csrf.trustedOrigins` | `[]`                    | Origins of your own frontends that may send the cookie, for example `https://app.example.com`.         |
| `signInLimit`         | 10 per 15 min           | `{ maxFailures, windowMs }` for [failed sign-ins](#brute-force-protection). `false` turns it off.      |
| `accountLimit`        | 5 / 20 per hour         | `{ maxSends, maxSignUps, windowMs }`: emails per recipient, new accounts per IP. `false`: off.         |
| `trustProxy`          | `false`                 | Forward `req.ip` to Appwrite. Turn it on only when your HTTP adapter trusts its proxy.                 |

**Behaviour**

| Option                 | Default | What it does                                                                                   |
| ---------------------- | ------- | ---------------------------------------------------------------------------------------------- |
| `auth.cacheTtl`        | `0`     | Milliseconds to [trust a verified user](#caching-verified-users) before asking Appwrite again. |
| `auth.cacheMaxEntries` | `1000`  | Most users that cache holds.                                                                   |
| `webhooks`             | `{}`    | [Webhooks](#webhooks) this app receives, by name: `{ url, signatureKey }`.                     |
| `retry`                | off     | `true`, or `{ attempts, minDelay, maxDelay }`, to [retry failed reads](#retries-and-tracing).  |
| `instrument`           | —       | Function that [wraps every call](#retries-and-tracing) to Appwrite, for tracing and metrics.   |

Options are checked at startup, so a bad endpoint, project ID or cookie setting stops the
application from booting rather than failing on the first request. The module also logs a warning
when the endpoint uses plain `http` on a public host, and when `selfSigned` is on with
`NODE_ENV=production`.

The resolved options print `[hidden]` instead of the API key and webhook keys when they are logged or
turned into JSON. Your code can still read the real values.

## Using the Appwrite SDK

### Injecting services

List the services a feature module needs with `forFeature()`, then inject them by class:

```ts
// members.module.ts
import { Injectable, Module } from '@nestjs/common';
import { AppwriteModule } from 'nestjs-appwrite-sdk';
import { Teams, Users } from 'node-appwrite';

@Injectable()
export class MembersService {
  constructor(
    private readonly users: Users,
    private readonly teams: Teams,
  ) {}

  async overview() {
    const [users, teams] = await Promise.all([this.users.list(), this.teams.list()]);
    return { users: users.total, teams: teams.total };
  }
}

@Module({
  imports: [AppwriteModule.forFeature([Users, Teams])],
  providers: [MembersService],
})
export class MembersModule {}
```

Any service class from `node-appwrite` works, including ones released after this package.

> **Warning** These services share one client that carries the API key. They act with **your
> project's** rights, not the user's.

### Acting as the user

In a route, `@AppwriteSession()` gives you a client, or a service built on it, for the signed-in
user:

```ts
// profile.controller.ts
import { Controller, Get } from '@nestjs/common';
import { AppwriteSession } from 'nestjs-appwrite-sdk';
import { Account, type Client, TablesDB } from 'node-appwrite';

@Controller('profile')
export class ProfileController {
  @Get('sessions')
  sessions(@AppwriteSession(Account) account: Account) {
    return account.listSessions(); // only this user's sessions
  }

  @Get('notes')
  notes(@AppwriteSession() client: Client) {
    return new TablesDB(client).listRows({ databaseId: 'main', tableId: 'notes' });
  }
}
```

### Acting for the current caller

Public routes that create a session or send a message should tell Appwrite who is really asking.
`@AppwriteAdmin()` builds a service per request, with the API key plus the caller's user agent (and
IP address with `trustProxy`):

```ts
// otp.controller.ts
import { Body, Controller, Post } from '@nestjs/common';
import { AppwriteAdmin, Public } from 'nestjs-appwrite-sdk';
import { Account, ID } from 'node-appwrite';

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

Pass a connection name as the second argument to use [another project](#multiple-projects).

> **Warning** This service has the project's rights. No user permissions apply, and the decorator
> authenticates nobody. It also skips the [cross-origin check](#cross-origin-protection). Rate-limit
> public routes that use it.

### Building clients yourself

Inject `AppwriteClientFactory` when you need a client outside these cases:

| Method                              | Returns a client that…                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------- |
| `createClient()`                    | has the endpoint and project only                                                           |
| `createAdminClient(req?)`           | uses the API key; given a request, records the user agent (and IP with `trustProxy`)        |
| `createSessionClient(secret)`       | acts as the owner of this session                                                           |
| `createJwtClient(jwt)`              | acts as the user this JWT was issued for                                                    |
| `createClientForCredentials(creds)` | acts as the user behind a session or JWT                                                    |
| `createClientFromRequest(req)`      | acts as the user who sent the request, or is `null`. It does **not** verify the credentials |

`getCredentials(req)` returns the session or JWT on a request, or `null`.

> **Hint** A client is little more than a set of headers, so creating one per request is cheap.
> Never put a user's session on a shared client.

## Authentication

### The guard

Register `AppwriteAuthGuard` as `APP_GUARD`, as in the [quick start](#quick-start). Every route then
needs a signed-in user unless you open it. You can also use it on selected routes with
`@UseGuards(AppwriteAuthGuard)`.

The guard reads credentials from these places, in this order, and asks Appwrite for the account:

1. the `X-Appwrite-JWT` header;
2. the `X-Appwrite-Session` header;
3. `Authorization: Bearer <JWT>` (only a JWT; other bearer tokens are ignored);
4. the session cookie.

Missing or invalid credentials get `401`. An unmet [access rule](#authorization) gets `403`. When
Appwrite rejects credentials, the response names its error type in `appwriteType`.

### Public and optional routes

```ts
// feed.controller.ts
import { Controller, Get } from '@nestjs/common';
import { CurrentUser, OptionalAuth, Public } from 'nestjs-appwrite-sdk';
import type { Models } from 'node-appwrite';

@Controller()
export class FeedController {
  @Public() // credentials are not checked at all
  @Get('status')
  status() {
    return { ok: true };
  }

  @OptionalAuth() // works for guests, personalised for users
  @Get('feed')
  feed(@CurrentUser() user?: Models.User) {
    return { personalised: user !== undefined };
  }
}
```

### Reading the user

| Decorator                     | Gives your handler                                                            |
| ----------------------------- | ----------------------------------------------------------------------------- |
| `@CurrentUser()`              | The user (`Models.User`)                                                      |
| `@CurrentUser('$id')`         | One field of the user                                                         |
| `@AppwriteSession()`          | A client acting as the user                                                   |
| `@AppwriteSession(Storage)`   | An SDK service acting as the user                                             |
| `@AppwriteAuth()`             | The context: `user`, `client`, `credentials`, `memberships()` and `session()` |
| `@UserTable('main', 'notes')` | A [table repository](#table-repositories) acting as the user                  |
| `@UserRow('main', 'notes')`   | The [row named in the request](#loading-one-row), read as the user            |

For guests on `@OptionalAuth()` routes these are `undefined` (`@AppwriteAuth()` is `null`). All of
them throw a clear error if the guard didn't run on the route.

`memberships()` and `session()` are loaded on first use, once per request:

```ts
// context.controller.ts
import { Controller, Get } from '@nestjs/common';
import { AppwriteAuth, type AppwriteAuthContext } from 'nestjs-appwrite-sdk';

@Controller('context')
export class ContextController {
  @Get()
  async show(@AppwriteAuth() auth: AppwriteAuthContext) {
    const [teams, session] = await Promise.all([auth.memberships(), auth.session()]);
    return { teams: teams.map((team) => team.teamName), device: session.deviceName };
  }
}
```

### Using authentication in a service

`AppwriteAuthService` runs the same checks anywhere in your code:

| Method                                         | What it does                                                          |
| ---------------------------------------------- | --------------------------------------------------------------------- |
| `authenticate(req)`                            | Returns the auth context of a request, or `null` without credentials. |
| `verify(credentials)`                          | Verifies a session or JWT.                                            |
| `createJwt(userId, { sessionId?, duration? })` | Creates a JWT with the API key.                                       |
| `signOutAllUsers()`                            | Ends every session and JWT in the project (Appwrite 2.7+).            |
| `forget(credentials)`                          | Drops one session or JWT from the cache.                              |
| `forgetUser(userId)`                           | Drops every cached session and JWT of a user.                         |

> **Hint** Since node-appwrite 28, servers can't use `account.createJWT()`. Use `createJwt()`.

### Caching verified users

`auth.cacheTtl` saves the call to Appwrite for a user it has just verified. The cost: while an entry
is fresh, a user whose session was deleted, who was blocked, or who lost a label keeps the access
they had.

After you change what a user may do, such as their labels, call `forgetUser(userId)`.

The cache lives in each process, so `forget()`, `forgetUser()` and `signOutAllUsers()` clear it only
in the process that calls them. Keep the TTL to a few seconds, and leave it at `0` (the default) where
losing access must take effect at once.

## Authorization

Access rules are decorators. Put them on a handler or on a whole controller.

| Decorator                               | The user must…                                                          |
| --------------------------------------- | ----------------------------------------------------------------------- |
| `@RequireLabels('admin', 'staff')`      | have **at least one** of these labels                                   |
| `@RequireTeam('editors', 'owner')`      | be a confirmed member of the team, with one of the roles if listed      |
| `@RequireTeamFromParam('teamId')`       | be a member of the [team named in the request](#teams-from-the-request) |
| `@RequireVerifiedEmail()`               | have a verified email address                                           |
| `@RequireRecentSignIn({ minutes: 10 })` | have [signed in recently](#sensitive-actions)                           |
| `@DenyAnonymous()`                      | not be an [anonymous account](#anonymous-accounts)                      |

```ts
// admin.controller.ts
import { Controller, Delete, Get, Param } from '@nestjs/common';
import { RequireLabels, RequireTeam, RequireVerifiedEmail } from 'nestjs-appwrite-sdk';

@RequireVerifiedEmail() // applies to every route below
@Controller('admin')
export class AdminController {
  @RequireLabels('admin', 'staff') // admin OR staff
  @Get('reports')
  reports() {
    return [];
  }

  @RequireTeam('editors') // editors AND billing owners
  @RequireTeam('billing', 'owner')
  @Delete('invoices/:id')
  remove(@Param('id') id: string) {
    return { id };
  }
}
```

### Combining rules

- **Every rule that applies must pass:** rules stacked on a method, rules on both the class and the
  method, and rules a controller inherits from its parent class.
- **"Any of" goes in one decorator:** `@RequireLabels('admin', 'staff')`.
- **Rules beat openness:** a route with any rule needs a signed-in user who meets it, even when it is
  also marked `@Public()`, `@OptionalAuth()` or `@AllowPendingMfa()`. A public controller can't
  accidentally open an admin route inside it.

### Teams from the request

When each customer is a team, the team ID comes with the request:

```ts
// orgs.controller.ts
import { Controller, Delete, Param } from '@nestjs/common';
import { RequireTeamFromParam } from 'nestjs-appwrite-sdk';

@Controller('orgs')
export class OrgsController {
  @RequireTeamFromParam('teamId', 'owner') // roles are optional
  @Delete(':teamId')
  remove(@Param('teamId') teamId: string) {
    return { removed: teamId }; // the user is a confirmed owner of this team
  }
}
```

The name is a route parameter for HTTP, a top-level argument for GraphQL, and a field of the message
payload for WebSockets. A missing or malformed ID is refused. An HTTP route without that parameter is
a setup mistake, so it gets `500` with an explanation in the log.

> **Warning** The caller chooses this ID. Act on the same value the guard checked, never on a team ID
> from the body. Passing the check doesn't show that a row or file belongs to the team, so keep
> [permissions](#permissions) on your data.

### Sensitive actions

`@RequireRecentSignIn()` stops an old or stolen session from doing lasting damage:

```ts
// danger.controller.ts
import { Controller, Delete } from '@nestjs/common';
import { RequireRecentSignIn } from 'nestjs-appwrite-sdk';

@Controller('account')
export class DangerController {
  @RequireRecentSignIn({ minutes: 10 })
  @Delete()
  deleteAccount() {}
}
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
// checkout.controller.ts
import { Controller, Post } from '@nestjs/common';
import { DenyAnonymous } from 'nestjs-appwrite-sdk';

@Controller('checkout')
export class CheckoutController {
  @DenyAnonymous()
  @Post()
  checkout() {}
}
```

A user with an email or phone passes without an extra call, including a guest who has since added
one. Otherwise the guard reads the session, and refuses it when it is anonymous or can't be read.
With `auth.cacheTtl` on, a guest who adds an email can stay refused for that long.

## Sessions

`AppwriteSessionService` follows Appwrite's server-side rendering pattern: your server creates the
session with its API key and keeps the secret in an `HttpOnly` cookie, so browser scripts never see
it. The API key needs the `sessions.write` scope.

| Method                                | What it does                                                    |
| ------------------------------------- | --------------------------------------------------------------- |
| `signInWithPassword(req, body, res?)` | Email and password. `body.duration` sets the length in seconds. |
| `signInWithToken(req, body, res?)`    | `userId` and `secret` from a magic link or a one-time code.     |
| `createOAuthUrl(res, options)`        | Starts an OAuth2 sign-in and returns the provider's URL.        |
| `completeOAuth(req, res)`             | Finishes the OAuth2 sign-in on your callback route.             |
| `signOut(req, res?)`                  | Ends the session and clears the cookie.                         |
| `setSessionCookie(res, session)`      | Sets the cookie, for flows of your own.                         |
| `clearSessionCookie(res)`             | Clears the cookie.                                              |

### OAuth2 sign-in

```ts
// oauth.controller.ts
import { Controller, Get, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AppwriteSessionService, Public } from 'nestjs-appwrite-sdk';

@Public()
@Controller('auth')
export class OAuthController {
  constructor(private readonly sessions: AppwriteSessionService) {}

  @Get('google')
  async google(@Res() res: Response) {
    const url = await this.sessions.createOAuthUrl(res, {
      provider: 'google',
      callbackUrl: 'https://api.example.com/auth/callback',
      // failureUrl and scopes are optional
    });
    res.redirect(url);
  }

  @Get('callback')
  async callback(@Req() req: Request, @Res() res: Response) {
    await this.sessions.completeOAuth(req, res);
    res.redirect('https://app.example.com');
  }
}
```

> **Hint** Enable the provider in the Appwrite console, and add the callback URL's host as a platform
> of your project.

### Mobile and API clients

Call a sign-in method **without** a response argument. No cookie is set, and you get the full
session, secret included. The client stores it and sends it back in `X-Appwrite-Session`.

### What the service protects

- **The cookie** is `HttpOnly`, `Secure` and `SameSite=Lax` by default, and expires with the session.
- **The returned session** has no secret and no OAuth2 provider tokens when a response is passed, so
  returning it from a route leaks nothing.
- **Login CSRF:** sign-in and sign-out reject cross-origin form posts, so another site can't sign a
  visitor in to an attacker's account.
- **OAuth2 state:** a random `state` is stored in a 10-minute cookie and checked on the callback. A
  link that didn't start in the same browser gets `403`.
- **The previous session:** signing in again ends the session the browser had before.

### Brute-force protection

Appwrite doesn't rate-limit password sign-ins that carry an API key, so the service limits failed
sign-ins itself and answers `429` once the limit is hit. By default, in 15 minutes, that is:

- 10 failures per IP address and account;
- 50 failures per IP address across all accounts;
- 10 failures per user across all IP addresses for secrets short enough to guess, such as 6-digit
  codes, so changing address buys no more guesses.

How the counting works:

- An attempt counts from the moment it starts, so sending many at once doesn't get past the limit. It
  is taken back when the sign-in succeeds, or fails for a reason unrelated to what the caller sent,
  such as an outage or a problem with your API key. So more than 10 sign-ins in progress at once for
  one account and address are refused too.
- A correct sign-in clears the failures of that account at that address.
- The per-user count means that someone who knows a user ID can block that user's code sign-ins until
  the window ends. Passwords, magic links and OAuth2 aren't affected.
- Wrong password reset codes have the same limits, counted apart from sign-ins.
- Refused passkeys count toward the 50 per IP address.
- From version 2.7.2, Appwrite also limits some code checks itself, token sign-in among them, even
  with an API key. Earlier versions don't.
- The limit uses `req.ip`. Behind a proxy, tell your adapter to trust it (Express `trust proxy`,
  Fastify `trustProxy`), so `req.ip` is the client's address rather than the proxy's.
- The counts live in each process's memory, which holds a limited number of them. With several
  instances, also put
  [`@nestjs/throttler`](https://docs.nestjs.com/security/rate-limiting) with shared storage on the
  sign-in routes.

### Cross-origin protection

A browser sends cookies even on requests that other sites start. So when the credentials come from
the session cookie, `POST`, `PUT`, `PATCH` and `DELETE` requests from another origin get `403`.

- The check reads `Sec-Fetch-Site`, which current browsers send, and falls back to comparing `Origin`
  with `Host`.
- Requests with neither header don't come from a browser page, so they are allowed.
- Credentials in headers aren't checked, because a browser never adds those by itself.
- `GET` requests aren't checked, so keep them free of side effects.

A frontend on another origin goes in `csrf.trustedOrigins`, and needs CORS with credentials:

```ts
// main.ts
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

const app = await NestFactory.create(AppModule);
app.enableCors({ origin: ['https://app.example.com'], credentials: true });
await app.listen(3000);
```

An API that only takes tokens in headers should set `sessionCookieName: false`.

## Authentication recipes

Other account journeys use the Appwrite SDK directly. These recipes show how to combine it with the
decorators above. Your Appwrite project must be able to send email (or SMS), and the hosts of any
redirect URLs must be platforms of the project.

> **Warning** Every public route here can be abused to create accounts or send messages. Rate-limit
> them with [`@nestjs/throttler`](https://docs.nestjs.com/security/rate-limiting).

### Sign-up

```ts
// sign-up.controller.ts
import { Body, Controller, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AppwriteAdmin, AppwriteSessionService, Public } from 'nestjs-appwrite-sdk';
import { Account, ID } from 'node-appwrite';

@Controller('auth')
export class SignUpController {
  constructor(private readonly sessions: AppwriteSessionService) {}

  @Public()
  @Post('sign-up')
  async signUp(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @AppwriteAdmin(Account) account: Account,
    @Body() body: { email: string; password: string; name: string },
  ) {
    // Name the fields. Spreading the body would let the client choose `userId`.
    const { email, password, name } = body;
    await account.create({ userId: ID.unique(), email, password, name });
    return this.sessions.signInWithPassword(req, body, res);
  }
}
```

### Passwordless sign-in

Send a link or a code, then exchange `userId` and `secret` for a session. The same route finishes
magic links, email codes and phone codes.

```ts
// passwordless.controller.ts
import { Body, Controller, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AppwriteAdmin, AppwriteSessionService, Public } from 'nestjs-appwrite-sdk';
import { Account, ID } from 'node-appwrite';

@Public()
@Controller('auth')
export class PasswordlessController {
  constructor(private readonly sessions: AppwriteSessionService) {}

  @Post('magic-link')
  async magicLink(@AppwriteAdmin(Account) account: Account, @Body() body: { email: string }) {
    const token = await account.createMagicURLToken({
      userId: ID.unique(),
      email: body.email,
      url: 'https://app.example.com/magic', // receives ?userId=…&secret=…
    });
    return { userId: token.userId };
  }

  @Post('email-code') // for SMS, use createPhoneToken({ userId, phone })
  async emailCode(@AppwriteAdmin(Account) account: Account, @Body() body: { email: string }) {
    const token = await account.createEmailToken({ userId: ID.unique(), email: body.email });
    return { userId: token.userId };
  }

  @Post('token') // body: { userId, secret: <the code or the link's secret> }
  token(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: { userId: string; secret: string },
  ) {
    return this.sessions.signInWithToken(req, body, res);
  }
}
```

> **Warning** These calls **create a new account** for an unknown email or phone. Appwrite can include
> the secret in responses to API key calls, so return only the `userId`. Finish a magic link with a
> `POST` from your page, not with a `GET` route.

### Email verification

```ts
// verification.controller.ts
import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { AppwriteSession } from 'nestjs-appwrite-sdk';
import { Account } from 'node-appwrite';

@Controller('auth/verify-email')
export class VerificationController {
  @Post('send')
  @HttpCode(204)
  async send(@AppwriteSession(Account) account: Account) {
    await account.createEmailVerification({ url: 'https://app.example.com/verify' });
  }

  @Post('confirm')
  @HttpCode(204)
  async confirm(
    @AppwriteSession(Account) account: Account,
    @Body() body: { userId: string; secret: string },
  ) {
    await account.updateEmailVerification(body);
  }
}
```

The user must be signed in on both routes. Then protect others with `@RequireVerifiedEmail()`.

### Password recovery

```ts
// recovery.controller.ts
import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { AppwriteAdmin, Public, isAppwriteException } from 'nestjs-appwrite-sdk';
import { Account } from 'node-appwrite';

@Public()
@Controller('auth/recovery')
export class RecoveryController {
  @Post('send')
  @HttpCode(204)
  async send(@AppwriteAdmin(Account) account: Account, @Body() body: { email: string }) {
    try {
      await account.createRecovery({ email: body.email, url: 'https://app.example.com/reset' });
    } catch (error) {
      // Answer the same either way, so nobody learns which emails have accounts.
      if (!(isAppwriteException(error) && error.type === 'user_not_found')) throw error;
    }
  }

  @Post('confirm')
  @HttpCode(204)
  async confirm(
    @AppwriteAdmin(Account) account: Account,
    @Body() body: { userId: string; secret: string; password: string },
  ) {
    await account.updateRecovery(body);
  }
}
```

### Guest sign-in

```ts
// guest.controller.ts
import { Controller, Post } from '@nestjs/common';
import { type AppwriteAuthFlow, AuthFlow, Public } from 'nestjs-appwrite-sdk';

@Controller('auth')
export class GuestController {
  @Public()
  @Post('guest')
  signIn(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.signInAsGuest(); // sets the session cookie
  }
}
```

It refuses cross-origin requests and allows 20 new accounts per IP address per hour
(`accountLimit.maxSignUps`, shared with `signUp()`). Each call creates a new guest.

A guest keeps their data when they later add an email and password with `account.updateEmail()` on a
signed-in route.

### Passkeys

Signing in takes two routes. Registering and removing passkeys uses the SDK as the signed-in user.

```ts
// passkeys.controller.ts
import { Body, Controller, Delete, Get, HttpCode, Param, Post } from '@nestjs/common';
import {
  type AppwriteAuthFlow,
  AppwriteSession,
  AuthFlow,
  type PasskeyFinish,
  Public,
  RequireRecentSignIn,
} from 'nestjs-appwrite-sdk';
import { Account, ID } from 'node-appwrite';

@Controller('auth/passkeys')
export class PasskeysController {
  @Public()
  @Post('sign-in/start')
  startSignIn(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.startPasskeySignIn(); // sets the challenge cookie
  }

  @Public()
  @Post('sign-in')
  signIn(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: PasskeyFinish) {
    return flow.completePasskeySignIn(body); // sets the session cookie
  }

  @Get()
  list(@AppwriteSession(Account) account: Account) {
    return account.listPasskeys();
  }

  @RequireRecentSignIn({ minutes: 10 }) // Appwrite asks for a sign-in in the last 10 minutes
  @Post('register/start')
  startRegistration(@AppwriteSession(Account) account: Account, @Body('name') name: string) {
    return account.createPasskey({ passkeyId: ID.unique(), name });
  }

  @Post('register')
  register(
    @AppwriteSession(Account) account: Account,
    @Body() body: { passkeyId: string; credential: object },
  ) {
    const { passkeyId, credential } = body;
    return account.updatePasskeyVerification({ passkeyId, credential });
  }

  @RequireRecentSignIn({ minutes: 10 })
  @Delete(':passkeyId')
  @HttpCode(204)
  async remove(@AppwriteSession(Account) account: Account, @Param('passkeyId') passkeyId: string) {
    await account.deletePasskey({ passkeyId });
  }
}
```

In the browser, turn `publicKey` into a credential and send it back. Here `post()` stands for your
own JSON request that includes cookies:

```ts
const { publicKey } = await post('/auth/passkeys/sign-in/start');
const credential = (await navigator.credentials.get({
  publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(publicKey),
})) as PublicKeyCredential;
await post('/auth/passkeys/sign-in', { credential: credential.toJSON() });
```

To register, pass the `publicKey` from `register/start` to
`PublicKeyCredential.parseCreationOptionsFromJSON()` and `navigator.credentials.create()`, then send
`passkeyId` and `credential.toJSON()` to `register`.

- **Setup:** set a relying party ID in the project's passkey policy, and add your web app's domain as
  a platform.
- **Challenge:** it lives in an `HttpOnly` cookie for 5 minutes, works once and only in the browser
  that started it. Apps without cookies pass `{ cookie: false }` to both calls and send back the
  `challengeId` themselves.
- **Limits:** refused passkeys count toward the [limit](#brute-force-protection) of 50 failures per IP
  address. Starting a sign-in isn't limited, so put `ThrottlerGuard` on that route.
- **MFA:** a passkey sign-in satisfies it.
- **Localhost:** the sign-in routes pass a `localhost` page's `Origin` to Appwrite. The registration
  routes don't. If your relying party ID isn't `localhost`, add it there while developing:
  `account.client.addHeader('Origin', 'http://localhost:3000')`.

## Multi-factor authentication

### Signing in with a second factor

For a user with MFA on, signing in with a password creates a session that still owes a second factor.
Appwrite refuses almost everything to it, so the guard answers `401` with
`"appwriteType": "user_more_factors_required"`. Your frontend then asks for the code.

Mark the routes that finish the sign-in with `@AllowPendingMfa()`:

```ts
// mfa.controller.ts
import { Body, Controller, Delete, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AllowPendingMfa, AppwriteSession, AppwriteSessionService } from 'nestjs-appwrite-sdk';
import { Account, AuthenticationFactor } from 'node-appwrite';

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

- While the factor is pending there is no user: `@CurrentUser()` and `@UserTable()` are `undefined`,
  `@AppwriteAuth()` is `null`, and only `@AppwriteSession()` has a value. Appwrite lets such a session
  list its factors, create and answer challenges, and sign out.
- A fully signed-in user gets the usual values on these routes.
- Credentials are always required and the [cross-origin check](#cross-origin-protection) applies,
  even if the route or controller is also `@Public()` or `@OptionalAuth()`.
- On `@OptionalAuth()` routes, a pending session counts as a guest.
- Rate-limit these routes, so codes can't be guessed or sent in bulk.

### Turning MFA on

A signed-in user sets up an authenticator app:

```ts
// mfa-setup.controller.ts
import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { AppwriteSession, RequireRecentSignIn } from 'nestjs-appwrite-sdk';
import { Account, AuthenticatorType } from 'node-appwrite';

@RequireRecentSignIn({ minutes: 10 })
@Controller('auth/mfa/setup')
export class MfaSetupController {
  @Post('start')
  async start(@AppwriteSession(Account) account: Account) {
    const { recoveryCodes } = await account.createMFARecoveryCodes();
    const { uri } = await account.createMFAAuthenticator({ type: AuthenticatorType.Totp });
    return { recoveryCodes, uri }; // show the codes once, and the URI as a QR code
  }

  @Post('finish')
  @HttpCode(204)
  async finish(@AppwriteSession(Account) account: Account, @Body() body: { otp: string }) {
    await account.updateMFAAuthenticator({ type: AuthenticatorType.Totp, otp: body.otp });
    await account.updateMFA({ mfa: true });
  }
}
```

## Database

### Creating tables

This package works with the rows of your tables; it doesn't manage the schema. Create tables in the
console, with the [Appwrite CLI](https://appwrite.io/docs/tooling/command-line/installation), or with
the SDK's `TablesDB` service:

```ts
// setup-schema.ts: run once, with a key that may create databases, tables and columns
import { Client, Permission, Role, TablesDB } from 'node-appwrite';

const client = new Client()
  .setEndpoint(process.env.APPWRITE_ENDPOINT!)
  .setProject(process.env.APPWRITE_PROJECT_ID!)
  .setKey(process.env.APPWRITE_API_KEY!);
const tables = new TablesDB(client);
const notes = { databaseId: 'main', tableId: 'notes' };

await tables.create({ databaseId: 'main', name: 'Main' });
await tables.createTable({
  ...notes,
  name: 'Notes',
  permissions: [Permission.create(Role.users())], // signed-in users may add rows
  rowSecurity: true, // each row has its own permissions
});
await tables.createVarcharColumn({ ...notes, key: 'title', size: 255, required: true });
await tables.createBooleanColumn({ ...notes, key: 'done', required: false, xdefault: false });
```

> **Hint** Appwrite builds columns in the background. Wait until a column's status is `available`
> before you index it or write to it.

### Table repositories

Register tables with `forTables()`, then inject typed repositories:

```ts
// notes.service.ts
import { Injectable, Module } from '@nestjs/common';
import { AppwriteModule, InjectTable, TableRepository } from 'nestjs-appwrite-sdk';
import { type Models, Query } from 'node-appwrite';

type Note = Models.Row & { title: string; done: boolean };

@Injectable()
export class NotesService {
  constructor(@InjectTable('main', 'notes') private readonly notes: TableRepository<Note>) {}

  open() {
    return this.notes.list([Query.equal('done', false)]);
  }

  finish(id: string) {
    return this.notes.update(id, { done: true });
  }
}

@Module({
  imports: [AppwriteModule.forTables([{ databaseId: 'main', tableId: 'notes' }])],
  providers: [NotesService],
  exports: [NotesService],
})
export class NotesModule {}
```

Use the row types that `appwrite types` generates, or write your own as above.

> **Warning** A repository from `@InjectTable()` uses the API key. In routes, prefer `@UserTable()`,
> or call `repository.asUser(client)`.

| Method                                   | Does                                                         |
| ---------------------------------------- | ------------------------------------------------------------ |
| `get(rowId, { queries? })`               | One row. Throws `404 row_not_found` when it doesn't exist.   |
| `find(rowId)`                            | One row, or `null`.                                          |
| `findFirst(queries)`                     | The first matching row, or `null`.                           |
| `list(queries, { total? })`              | One page, as Appwrite returns it.                            |
| `paginate(queries, { pageSize? })`       | Every matching row, as an async iterator.                    |
| `listAll(queries, { max? })`             | Every matching row in an array. Throws past `max` (10 000).  |
| `create(data, { rowId?, permissions? })` | A new row. The ID defaults to `ID.unique()`.                 |
| `update(rowId, data, { permissions? })`  | Changes the given columns.                                   |
| `upsert(rowId, data, { permissions? })`  | Creates the row, or updates it.                              |
| `delete(rowId)`                          | Deletes the row.                                             |
| `asUser(client)` / `inTransaction(id)`   | The same table with another client, or inside a transaction. |

`get`, `find`, `list` and the methods that write also take a `transactionId`.

### Loading one row

`@UserRow()` loads the row the request names, with the user's permissions:

```ts
// note.controller.ts
import { Controller, Get } from '@nestjs/common';
import { UserRow } from 'nestjs-appwrite-sdk';
import type { Models } from 'node-appwrite';

type Note = Models.Row & { title: string };

@Controller()
export class NoteController {
  @Get('notes/:id')
  one(@UserRow('main', 'notes') note: Note) {
    return note;
  }

  @Get('archive/:noteId') // a different parameter name
  archived(@UserRow('main', 'archive', 'noteId') note: Note) {
    return note;
  }
}
```

The ID comes from a route parameter (HTTP), a top-level argument (GraphQL) or a message field
(WebSocket). A row the user can't see gives `404`, as does a malformed ID. Guests on
`@OptionalAuth()` routes get `undefined`.

## Pagination

### From the query string

`@PageQuery()` turns `?limit=20&cursor=<last row ID>` into Appwrite queries:

```ts
// list.controller.ts
import { Controller, Get } from '@nestjs/common';
import { PageQuery, TableRepository, UserTable } from 'nestjs-appwrite-sdk';
import { type Models, Query } from 'node-appwrite';

type Note = Models.Row & { title: string };

@Controller('notes')
export class ListController {
  @Get()
  list(
    @UserTable('main', 'notes') notes: TableRepository<Note>,
    @PageQuery({ defaultLimit: 25, max: 100 }) page: string[],
  ) {
    return notes.list([Query.orderDesc('$createdAt'), ...page]);
  }
}
```

- A `limit` above `max` is lowered to `max`. Without one, `defaultLimit` applies (25 and 100 unless
  you change them).
- A bad `limit` or `cursor` gets `400`.
- Nothing else in the query string is read, so clients can't add Appwrite queries of their own.
- It works for HTTP only.

### Walking every page

`paginate()` and `listAll()` work with **any** Appwrite list method. They use cursor pagination,
which stays fast on large tables, and keep the item type. Add the paging queries they pass you to
your own:

```ts
// export.service.ts
import { Injectable } from '@nestjs/common';
import { listAll, paginate } from 'nestjs-appwrite-sdk';
import { Query, TablesDB, Users } from 'node-appwrite';

@Injectable()
export class ExportService {
  constructor(
    private readonly users: Users,
    private readonly tables: TablesDB,
  ) {}

  async emails() {
    const emails: string[] = [];
    // One request per 100 users; memory stays flat.
    for await (const user of paginate((paging) => this.users.list({ queries: paging }))) {
      emails.push(user.email);
    }
    return emails;
  }

  openNotes() {
    return listAll(
      (paging) =>
        this.tables.listRows({
          databaseId: 'main',
          tableId: 'notes',
          queries: [Query.equal('done', false), ...paging],
        }),
      { max: 5000 },
    );
  }
}
```

`listAll()` throws once there are more than `max` items (10 000 by default), instead of quietly
filling memory as a table grows. Keep the query order stable, since the cursor is the last item of
each page.

## Transactions

`withTransaction()` commits when your function resolves and rolls back when it throws, including when
the commit itself fails. It always rethrows the original error.

```ts
// bank.service.ts
import { Injectable } from '@nestjs/common';
import { InjectTable, TableRepository, withTransaction } from 'nestjs-appwrite-sdk';
import type { Models } from 'node-appwrite';

type Wallet = Models.Row & { balance: number };

@Injectable()
export class BankService {
  constructor(@InjectTable('main', 'wallets') private readonly wallets: TableRepository<Wallet>) {}

  async transfer(fromId: string, toId: string, amount: number) {
    await withTransaction(this.wallets, async (tx) => {
      const wallets = tx.use(this.wallets); // every call joins the transaction
      const from = await wallets.get(fromId);
      const to = await wallets.get(toId);
      if (from.balance < amount) throw new Error('Not enough money');
      await wallets.update(fromId, { balance: from.balance - amount });
      await wallets.update(toId, { balance: to.balance + amount });
    });
  }
}
```

It accepts a `TablesDB` or a `TableRepository`. Pass `transactionId: tx.id` to SDK calls you make
yourself. Use the same client (key or user) for the transaction and its writes. The `{ ttl }` option
sets how many seconds Appwrite keeps the transaction open.

## Permissions

These helpers build Appwrite permission strings for rows and files:

| Call                                                         | Grants                                   |
| ------------------------------------------------------------ | ---------------------------------------- |
| `ownerPermissions(userId)`                                   | Read, update and delete to one user      |
| `ownerPermissions(userId, { write: false })`                 | Read to one user                         |
| `teamPermissions('editors')`                                 | Read to team members                     |
| `teamPermissions('editors', { role: 'owner', write: true })` | Read, update and delete to one team role |
| `signedInReadPermissions()`                                  | Read to every signed-in user             |
| `publicReadPermissions()`                                    | Read to anyone, including guests         |

Combine them by spreading:
`permissions: [...ownerPermissions(userId), ...teamPermissions('editors')]`.

IDs and roles are checked against Appwrite's ID format first. So a value like `x"), read("any` from
user input throws instead of adding a role to the permission string.

## File storage

```ts
// files.controller.ts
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
import {
  AppwriteSession,
  CurrentUser,
  type UploadedFileLike,
  downloadFile,
  ownerPermissions,
  uploadFile,
} from 'nestjs-appwrite-sdk';
import { Storage } from 'node-appwrite';

@Controller('files')
export class FilesController {
  @Post() // multipart form field "file"
  @UseInterceptors(FileInterceptor('file'))
  upload(
    @UploadedFile(
      new ParseFilePipe({ validators: [new MaxFileSizeValidator({ maxSize: 5_000_000 })] }),
    )
    file: UploadedFileLike,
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

**`uploadFile(storage, bucketId, file, options?)`**

- Options: `fileId`, `filename`, `permissions`, `onProgress`.
- Strips paths and control characters from the file name.
- The name and type come from the client, so check size and type with `ParseFilePipe` first.

**`downloadFile(storage, bucketId, fileId, options?)`**

- Returns a `StreamableFile` with the type, size and a safe `Content-Disposition`.
- Files are sent as attachments. `inline: true` is honoured only for types that can't run scripts
  (PNG, JPEG, GIF, WebP, AVIF, PDF and plain text). An uploaded HTML or SVG file is never shown
  inline, so it can't become stored XSS.
- The whole file is held in memory, so files over `maxSize` (50 MB by default) get `413`.

## Webhooks

Appwrite can call your application when something happens. The package verifies that each call really
came from Appwrite.

### Step 1: Configure the webhook

```ts
AppwriteModule.forRoot({
  endpoint: process.env.APPWRITE_ENDPOINT!,
  projectId: process.env.APPWRITE_PROJECT_ID!,
  webhooks: {
    default: {
      url: 'https://api.example.com/hooks/appwrite', // exactly as configured in Appwrite
      signatureKey: process.env.APPWRITE_WEBHOOK_KEY!, // or [newKey, oldKey] while rotating
    },
  },
});
```

### Step 2: Keep the raw body

Signature checks need the raw request body:

```ts
// main.ts
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

const app = await NestFactory.create(AppModule, { rawBody: true });
await app.listen(3000);
```

### Step 3: Receive events

```ts
// hooks.controller.ts
import { Controller, Post } from '@nestjs/common';
import { AppwriteWebhook, type AppwriteWebhookEvent, WebhookEvent } from 'nestjs-appwrite-sdk';

@Controller('hooks')
export class HooksController {
  @Post('appwrite')
  @AppwriteWebhook() // the webhook named "default"; or @AppwriteWebhook('name')
  receive(@WebhookEvent() event: AppwriteWebhookEvent) {
    console.log(event.events, event.payload, event.userId, event.webhookId);
  }
}
```

`@AppwriteWebhook()` skips the user guard and accepts only requests signed with that webhook's key.
Appwrite signs with HMAC-SHA1 over the webhook URL followed by the body, and the check runs in
constant time. Unsigned or tampered requests, and deliveries for another project, get `401`. A
missing raw body or an unknown webhook name is a setup mistake, so it gets `500`, with an
explanation in the log.

> **Warning** Appwrite sends no timestamp, so someone who captures a delivery can replay it. Make
> handlers idempotent, for example by remembering the payload's `$id` and `$updatedAt`. The payload
> isn't validated, whatever type you give it.

`signAppwriteWebhook(url, body, key)` computes a signature for your own tests.

### Routing events to methods

Instead of checking event names yourself, mark methods with `@OnAppwriteEvent()` and pass each
delivery to `AppwriteEventDispatcher`:

```ts
// events.module.ts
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
  onNote(event: AppwriteWebhookEvent) {}

  @OnAppwriteEvent('users.*.create', 'users.*.delete')
  onUser(event: AppwriteWebhookEvent) {}
}

@Controller('hooks')
export class EventsController {
  constructor(private readonly events: AppwriteEventDispatcher) {}

  @Post('appwrite')
  @AppwriteWebhook()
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
  request or transient scope stops the application at startup.
- Pass the dispatcher nothing but verified events.

## GraphQL and WebSockets

The same guard and decorators work in GraphQL resolvers and WebSocket gateways. The package doesn't
depend on `@nestjs/graphql` or `@nestjs/websockets`.

```ts
// me.resolver.ts
import { Query, Resolver } from '@nestjs/graphql';
import { CurrentUser } from 'nestjs-appwrite-sdk';
import type { Models } from 'node-appwrite';

@Resolver()
export class MeResolver {
  @Query(() => String)
  myName(@CurrentUser() user: Models.User) {
    return user.name;
  }
}
```

- **GraphQL:** credentials come from `context.req`, or with the Fastify driver from
  `context.reply.request`. Subscriptions aren't supported.
- **WebSockets:** credentials come from the Socket.IO handshake, or from a `ws` socket that keeps its
  upgrade request on `socket.request`. A denied message gets Nest's `Forbidden resource` error. The
  handshake gets the same [cross-origin check](#cross-origin-protection) as a form post, which blocks
  cross-site WebSocket hijacking.
- **Microservices** are denied unless the handler is `@Public()`.

`@PageQuery()` and webhooks work over HTTP only.

## Exception handling

`AppwriteExceptionFilter` turns an `AppwriteException` into the matching HTTP error instead of a
`500`:

| Appwrite answers with                               | Your client gets                                 |
| --------------------------------------------------- | ------------------------------------------------ |
| A `4xx`                                             | The same status and message, plus `appwriteType` |
| A `5xx`, a redirect, or nothing                     | `502 Bad Gateway` with a generic message         |
| An error caused by your setup (key, scope, project) | `502 Bad Gateway` with a generic message         |

The last row matters: those messages name your key's role and scopes, and a `401` would make a
frontend sign the user out. The error types are listed in `APPWRITE_SERVER_SETUP_ERROR_TYPES`.

A `4xx` response looks like this:

```json
{
  "statusCode": 404,
  "error": "Not Found",
  "message": "Row with the requested ID could not be found.",
  "appwriteType": "row_not_found"
}
```

To map errors yourself:

```ts
// reports.service.ts
import { Injectable } from '@nestjs/common';
import { isAppwriteException, toHttpException } from 'nestjs-appwrite-sdk';
import { Users } from 'node-appwrite';

@Injectable()
export class ReportsService {
  constructor(private readonly users: Users) {}

  async name(userId: string) {
    try {
      return (await this.users.get({ userId })).name;
    } catch (error) {
      if (!isAppwriteException(error)) throw error;
      if (error.code === 404) return 'Unknown';
      throw toHttpException(error, { exposeType: false });
    }
  }
}
```

Outside HTTP, the filter rethrows the mapped error for the transport to handle.

## Health checks

The health indicator works with [`@nestjs/terminus`](https://docs.nestjs.com/recipes/terminus):

```ts
// health.module.ts
import { Controller, Get, Module } from '@nestjs/common';
import { HealthCheck, HealthCheckService } from '@nestjs/terminus';
import { Public } from 'nestjs-appwrite-sdk';
import { AppwriteHealthIndicator, AppwriteHealthModule } from 'nestjs-appwrite-sdk/health';

@Public()
@Controller('health')
export class HealthController {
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

- The check calls Appwrite's `/ping`, which needs no API key.
- `pingCheck(key, { connection?, exposeError? })` returns a Terminus attempt, so `.withTimeout()`,
  `.cacheFor()` and `.degradedAfter()` work on it.
- A failed check reports "Appwrite did not answer the ping" and logs the real error on the server,
  because health endpoints are often public. Pass `exposeError: true` to put the real message in the
  response.
- node-appwrite 32 has no Health service, so there are no checks for Appwrite's database, cache or
  queues.

## Retries and tracing

```ts
// appwrite.config.ts
import type { AppwriteModuleOptions } from 'nestjs-appwrite-sdk';

export const appwriteOptions: AppwriteModuleOptions = {
  endpoint: process.env.APPWRITE_ENDPOINT!,
  projectId: process.env.APPWRITE_PROJECT_ID!,
  retry: { attempts: 2, minDelay: 100, maxDelay: 2000 }, // or retry: true
  instrument: async (call, run) => {
    const started = Date.now();
    try {
      return await run(); // call it exactly once
    } finally {
      console.log(`${call.method} ${call.path} #${call.attempt}: ${Date.now() - started} ms`);
    }
  },
};
```

- **`retry`** retries `GET` and `HEAD` requests that fail with `429`, a `5xx` or a network error,
  with exponential backoff and jitter. Writes are never retried, because Appwrite may already have
  applied them. It is off by default.
- **`instrument`** wraps every call, retries included. It receives
  `{ connection, method, path, attempt }`, but never query strings or headers, so no secrets reach
  your logs or traces.

## Multiple projects

Give every connection after the first a name:

```ts
// app.module.ts
import { Injectable, Module } from '@nestjs/common';
import { AppwriteModule, InjectAppwrite, InjectTable, TableRepository } from 'nestjs-appwrite-sdk';
import { Users } from 'node-appwrite';

const endpoint = process.env.APPWRITE_ENDPOINT!;

@Injectable()
export class AnalyticsService {
  constructor(
    @InjectAppwrite(Users, 'analytics') private readonly users: Users,
    @InjectTable('events', 'clicks', 'analytics') private readonly clicks: TableRepository,
  ) {}
}

@Module({
  imports: [
    AppwriteModule.forRoot({ endpoint, projectId: 'main', apiKey: process.env.MAIN_KEY! }),
    AppwriteModule.forRoot({
      endpoint,
      projectId: 'analytics',
      apiKey: process.env.ANALYTICS_KEY!,
      connection: 'analytics',
    }),
    AppwriteModule.forFeature([Users], 'analytics'),
    AppwriteModule.forTables([{ databaseId: 'events', tableId: 'clicks' }], 'analytics'),
  ],
  providers: [AnalyticsService],
})
export class AppModule {}
```

A connection name is also accepted by `@InjectAppwriteClient()`, `@InjectAppwriteClientFactory()`,
`@InjectAppwriteAuth()`, `@InjectAppwriteSessions()`, `@InjectAppwriteOptions()`,
`@AppwriteAdmin()`, `@AppwriteWebhook()` and `pingCheck()`.

> **Warning** The auth guard, its decorators, `@UserTable()` and `@UserRow()` use the default
> connection.

## Testing

`nestjs-appwrite-sdk/testing` has two tools.

| Tool                    | Use it for                       | Network                          |
| ----------------------- | -------------------------------- | -------------------------------- |
| `AppwriteTestingModule` | Unit tests with mocked services  | None                             |
| `FakeAppwrite`          | Integration and end-to-end tests | An in-memory server on localhost |

### Unit tests

`AppwriteTestingModule` stands in for `forRoot()`. Its client never reaches the network, and you
replace the services you use:

```ts
// members.spec.ts
import { Injectable, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppwriteModule } from 'nestjs-appwrite-sdk';
import { AppwriteTestingModule } from 'nestjs-appwrite-sdk/testing';
import { Users } from 'node-appwrite';
import { expect, it, vi } from 'vitest';

@Injectable()
class MembersService {
  constructor(private readonly users: Users) {}

  async count() {
    return (await this.users.list()).total;
  }
}

@Module({
  imports: [AppwriteModule.forFeature([Users])],
  providers: [MembersService],
})
class MembersModule {}

it('counts members', async () => {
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
    .useValue({ list: vi.fn().mockResolvedValue({ total: 3, users: [] }) })
    .compile();

  await expect(moduleRef.get(MembersService).count()).resolves.toBe(3);
});
```

- `user: null` makes every request a guest. Leave `user` out to read credentials as usual.
- `createMockUser()`, `createMockMembership()` and `createMockSession()` build complete model objects.
- Services from `@AppwriteAdmin()` and `@AppwriteSession()` are built per request, so
  `overrideProvider()` doesn't replace them. Test those routes with `FakeAppwrite`.

### End-to-end tests

`FakeAppwrite` is an in-memory Appwrite server. Your application makes real SDK calls to it:

```ts
// me.e2e-spec.ts
import { Controller, Get, type INestApplication, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AppwriteAuthGuard, AppwriteModule, CurrentUser } from 'nestjs-appwrite-sdk';
import { FakeAppwrite } from 'nestjs-appwrite-sdk/testing';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';

@Controller()
class MeController {
  @Get('me')
  me(@CurrentUser('$id') id: string) {
    return { id };
  }
}

let fake: FakeAppwrite;
let app: INestApplication;

beforeAll(async () => {
  fake = await FakeAppwrite.start(); // listens on 127.0.0.1, on a free port

  @Module({
    imports: [AppwriteModule.forRoot(fake.moduleOptions())],
    controllers: [MeController],
    providers: [{ provide: APP_GUARD, useClass: AppwriteAuthGuard }],
  })
  class TestModule {}

  const moduleRef = await Test.createTestingModule({ imports: [TestModule] }).compile();
  app = moduleRef.createNestApplication();
  await app.init();
});

afterAll(async () => {
  await app.close();
  await fake.close();
});

it('knows the caller', async () => {
  fake.addUser({ $id: 'ana' });
  const session = fake.createSession('ana');

  const res = await request(app.getHttpServer()).get('/me').set('X-Appwrite-Session', session);

  expect(res.body).toEqual({ id: 'ana' });
});
```

| On the fake                                  | What it does                                                  |
| -------------------------------------------- | ------------------------------------------------------------- |
| `addUser(user, { password? })`               | Adds a user; a password enables email sign-in                 |
| `createSession(userId, secret?, overrides?)` | Returns a session secret, e.g. with `$createdAt` or `factors` |
| `createJwt(userId)`                          | Returns a JWT                                                 |
| `createToken(userId, secret?)`               | Returns a one-time token secret                               |
| `addPasskey(userId)`                         | Returns a credential that signs the user in                   |
| `emails` / `recoveryCode`                    | The verification and recovery emails "sent", and their code   |
| `addMembership(userId, teamId, roles?)`      | Adds a team membership                                        |
| `addRow(db, table, data, permissions?)`      | Seeds a row; `rows(db, table)` reads them back                |
| `fail({ method?, path, status, type? })`     | Makes the next matching call fail                             |
| `requests`                                   | Every request the fake received                               |
| `mfaCode`                                    | The code that answers any MFA challenge                       |
| `reset()` / `close()`                        | Clears the state, or stops the server                         |

What the fake supports:

- **Endpoints:** `/ping`; the account (create, get, memberships, email and password, token and
  anonymous sign-in, passkey and OAuth2 tokens, getting and deleting a session, MFA factors and
  challenges, email verification, password recovery); users (get, list, create a JWT); deleting all
  project sessions; TablesDB rows (create, get, list, update, upsert, delete) with transactions.
- **MFA:** a session of a user with `mfa: true` is pending until it has two factors.
- **Queries:** `equal`, `notEqual`, `lessThan`, `lessThanEqual`, `greaterThan`, `greaterThanEqual`,
  `between`, `isNull`, `isNotNull`, `startsWith`, `endsWith`, `contains`, `limit`, `offset`,
  `cursorAfter`, `cursorBefore`, `orderAsc`, `orderDesc` and `select`. Other queries fail with `400`
  rather than being ignored.

> **Warning** The fake stores row permissions but doesn't enforce them, and has no Storage. Test your
> access rules against a real Appwrite server too.

## Security

### On by default

- **Routes:** every route under the global guard needs a signed-in user unless it is `@Public()` or
  `@OptionalAuth()`, and access rules always apply.
- **Cookies:** session cookies are `HttpOnly`, `Secure` and `SameSite=Lax`, with
  [cross-origin protection](#cross-origin-protection), including WebSocket handshakes.
- **Sign-in:** rejects login CSRF, binds OAuth2 to the browser with `state`, limits failed attempts,
  and never returns the secret to a browser.
- **Errors:** Appwrite `5xx` errors and setup errors reach clients as a generic `502`.
- **Webhooks and files:** signatures are checked in constant time. Downloads are shown inline only
  when the type can't run scripts.
- **Secrets:** hidden when the options are logged. The health check hides error details.

### Your checklist

- [ ] Use [`helmet`](https://docs.nestjs.com/security/helmet) and an explicit CORS setup.
- [ ] Set `trust proxy` correctly behind a load balancer, so `req.ip` is the client's address.
- [ ] Rate-limit sign-in, sign-up, the start of a passkey sign-in and every route that sends email or
      SMS. Register `ThrottlerGuard` **before** `AppwriteAuthGuard`, since each request with
      credentials calls Appwrite.
- [ ] Keep the API key in the environment, with only the scopes you use.
- [ ] Validate request bodies with a `ValidationPipe`.
- [ ] Keep `GET` routes free of side effects.
- [ ] Make webhook handlers idempotent.
- [ ] Leave `auth.cacheTtl` at `0` unless you accept that losing access will lag.

## Troubleshooting

| You see                                                       | Cause and fix                                                                                              |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `401 Sign in to continue`                                     | No credentials arrived. Send them, or mark the route `@Public()`.                                          |
| `401` with `user_more_factors_required`                       | A second factor is pending. See [multi-factor authentication](#multi-factor-authentication).               |
| `403 Cross-origin request with a session cookie was rejected` | Add your frontend to `csrf.trustedOrigins`.                                                                |
| `502 The Appwrite service did not complete the request`       | Appwrite failed, or your setup did. Check the key's scopes and expiry, the project ID and the endpoint.    |
| `429 Too many failed sign-in attempts`                        | The [sign-in limit](#brute-force-protection). Behind a proxy, check that `req.ip` is the client's address. |
| `@CurrentUser() needs AppwriteAuthGuard on this route`        | Register the guard as `APP_GUARD`, or add `@UseGuards(AppwriteAuthGuard)`.                                 |
| `an admin client needs "apiKey"`                              | Set `apiKey` in the module options.                                                                        |
| `the session has no secret`                                   | The API key is missing, or lacks the `sessions.write` scope.                                               |
| `webhook verification needs the raw body`                     | Create the application with `{ rawBody: true }`.                                                           |
| `401 Invalid webhook signature`                               | `url` or `signatureKey` differs from the webhook in Appwrite.                                              |
| Nest can't resolve dependencies for an SDK service            | Import `AppwriteModule.forFeature([TheService])` in that module.                                           |
| The cookie isn't saved on `http://localhost` in Safari        | Set `cookie.secure: false` in development only.                                                            |

## API reference

### From `nestjs-appwrite-sdk`

| Group              | Exports                                                                                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Module and clients | `AppwriteModule`, `AppwriteClientFactory`, `AppwriteAdmin`                                                                                                          |
| Injection          | `InjectAppwrite`, `InjectAppwriteClient`, `InjectAppwriteClientFactory`, `InjectAppwriteAuth`, `InjectAppwriteSessions`, `InjectAppwriteOptions`, `InjectTable`     |
| Guard and auth     | `AppwriteAuthGuard`, `AppwriteAuthService`                                                                                                                          |
| Route access       | `Public`, `OptionalAuth`, `AllowPendingMfa`, `RequireLabels`, `RequireTeam`, `RequireTeamFromParam`, `RequireVerifiedEmail`, `RequireRecentSignIn`, `DenyAnonymous` |
| Request data       | `CurrentUser`, `AppwriteSession`, `AppwriteAuth`, `UserTable`, `UserRow`, `PageQuery`                                                                               |
| Sessions           | `AppwriteSessionService`                                                                                                                                            |
| Data               | `TableRepository`, `withTransaction`, `paginate`, `listAll`, `ownerPermissions`, `teamPermissions`, `signedInReadPermissions`, `publicReadPermissions`              |
| Files              | `uploadFile`, `downloadFile`, `cleanFileName`, `contentDisposition`                                                                                                 |
| Webhooks           | `AppwriteWebhook`, `WebhookEvent`, `AppwriteWebhookGuard`, `signAppwriteWebhook`, `OnAppwriteEvent`, `AppwriteEventsModule`, `AppwriteEventDispatcher`              |
| Errors             | `AppwriteExceptionFilter`, `toHttpException`, `isAppwriteException`, `isRetryableError`, `APPWRITE_SERVER_SETUP_ERROR_TYPES`                                        |

### Lower-level helpers

For custom guards, adapters and providers:

| Group            | Exports                                                                                                                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth context     | `createAuthContext`, `getAppwriteAuthContext`, `APPWRITE_AUTH_CONTEXT`                                                                                                                                                          |
| Requests         | `extractCredentials`, `findCredentials`, `readCookie`, `isCrossOriginRequest`                                                                                                                                                   |
| Cookies          | `serializeCookie`, `appendSetCookie`                                                                                                                                                                                            |
| Injection tokens | `DEFAULT_CONNECTION`, `getAppwriteOptionsToken`, `getAppwriteClientToken`, `getAppwriteClientFactoryToken`, `getAppwriteAuthServiceToken`, `getAppwriteSessionServiceToken`, `getAppwriteServiceToken`, `getAppwriteTableToken` |

### From the other entry points

| Entry point                   | Exports                                                                                                                 |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `nestjs-appwrite-sdk/health`  | `AppwriteHealthModule`, `AppwriteHealthIndicator`                                                                       |
| `nestjs-appwrite-sdk/testing` | `AppwriteTestingModule`, `FakeAppwrite`, `OfflineClient`, `createMockUser`, `createMockMembership`, `createMockSession` |

## Notes

- `node-appwrite` ships separate CommonJS and ESM builds. This package constructs the service classes
  you pass it and checks errors by shape rather than with `instanceof`, so it works with either
  build. Uploads use the `InputFile` class from the same build as your `Storage`.

## License

[MIT](LICENSE)
