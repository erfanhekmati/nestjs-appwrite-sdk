# nestjs-appwrite-sdk

The [Appwrite](https://appwrite.io) integration for [NestJS](https://nestjs.com). It brings Appwrite
into your application the Nest way: modules, dependency injection, guards, decorators, pipes,
exception filters and testing utilities.

> This is a community package. It is not made by Appwrite, and it is not related to the
> `nestjs-appwrite` package on npm. Changes are listed in the [changelog](CHANGELOG.md).

## Table of contents

**Getting started**

- [Introduction](#introduction)
- [Installation](#installation)
- [AI assistant skill](#ai-assistant-skill)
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
| Sign users in from your server | [`@AuthFlow()`](#sessions): sessions, sign-up, recovery, passkeys   |
| Work with tables               | Typed [repositories](#database), pagination and transactions        |
| Handle uploads and downloads   | Safe [file helpers](#file-storage)                                  |
| React to Appwrite events       | Verified [webhooks](#webhooks) routed to your methods               |
| Return sensible errors         | An [exception filter](#exception-handling)                          |
| Monitor the connection         | A [health indicator](#health-checks), retries and tracing hooks     |
| Test without a server          | A [testing module and a fake Appwrite](#testing)                    |

## Installation

```bash
npm install nestjs-appwrite-sdk node-appwrite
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

TypeScript has to read the package's `exports`, so set `moduleResolution` to `node16`, `nodenext` or
`bundler`. In a CommonJS application, check errors with `isAppwriteException()` rather than
`instanceof AppwriteException`: see [Notes](#notes).

## AI assistant skill

The [SDK usage skill](.claude/skills/nestjs-appwrite-sdk/SKILL.md) gives AI assistants project-specific guidance on NestJS setup, user and admin permissions, sessions, and testing.

- **Claude Code** can use the skill in this checkout. To share it with another application, copy the `nestjs-appwrite-sdk` skill folder into that project's `.claude/skills/`.
- **Codex and Cursor** users can copy the same folder into their application's `.agents/skills/`.
- **ChatGPT, Claude chat, or another assistant** can use the same instructions as context. Attach `SKILL.md` or paste its contents, then ask, for example, “Use this skill to add a guarded endpoint that lists the signed-in user's notes.”

In an npm installation that includes the skill, its source folder is `node_modules/nestjs-appwrite-sdk/.claude/skills/nestjs-appwrite-sdk/`. Commit the copied folder in your application to share it with teammates.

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

`@AuthFlow()` signs users in and keeps the session in a secure, `HttpOnly` cookie.

```ts
// auth.controller.ts
import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { type AppwriteAuthFlow, AuthFlow, CurrentUser, Public } from 'nestjs-appwrite-sdk';
import type { Models } from 'node-appwrite';

@Controller('auth')
export class AuthController {
  @Public() // no sign-in needed to sign in
  @Post('sign-in')
  signIn(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: { email: string; password: string }) {
    return flow.signInWithPassword(body);
  }

  @Post('sign-out')
  @HttpCode(204)
  signOut(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.signOut();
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

| Acting as                  | Rights                                | How to get it                                      | Use it for                      |
| -------------------------- | ------------------------------------- | -------------------------------------------------- | ------------------------------- |
| **The user**               | The user's own permissions            | `@AppwriteSession()`, `@UserTable()`, `@UserRow()` | Most routes                     |
| **Your app**               | Everything the API key's scopes allow | Injected services, `@InjectTable()`                | Background jobs, admin features |
| **Your app, for a caller** | Same, and records the caller's device | `@AppwriteAdmin()`                                 | Sending sign-in codes and links |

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

`forRootAsync()` also takes `connection`, to name [another project](#multiple-projects), and
`extraProviders`, for providers that only your factory or options class needs.

### Options

**Connection**

| Option       | Default  | What it does                                                                                                                                           |
| ------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `endpoint`   | required | API endpoint, including `/v1`.                                                                                                                         |
| `projectId`  | required | Project ID.                                                                                                                                            |
| `apiKey`     | —        | Server API key. Needed for acting as your app, for sign-in and for creating JWTs. [Without it](#injecting-services), injected services act as a guest. |
| `selfSigned` | `false`  | Accept a self-signed TLS certificate. For self-hosted development only.                                                                                |
| `locale`     | —        | Locale sent with every request, for example `en-US`.                                                                                                   |

**Cookies and sign-in**

| Option                | Default                 | What it does                                                                                                        |
| --------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `sessionCookieName`   | `a_session_<projectId>` | Cookie that holds the session secret. `false` means cookies are never read or set.                                  |
| `cookie.domain`       | —                       | `Domain` of the session cookie. Leave it out to keep the cookie on the exact host.                                  |
| `cookie.path`         | `/`                     | `Path` of the session cookie.                                                                                       |
| `cookie.secure`       | `true`                  | `Secure` attribute. Safari refuses secure cookies on `http://localhost`; turn this off only for that.               |
| `cookie.sameSite`     | `lax`                   | `lax`, `strict` or `none`. `none` needs `secure`.                                                                   |
| `csrf`                | on                      | [Rejects cross-origin writes](#cross-origin-protection) signed in by the cookie. `false` turns it off.              |
| `csrf.trustedOrigins` | `[]`                    | Origins of your own frontends that may send the cookie, for example `https://app.example.com`.                      |
| `signInLimit`         | 10 per 15 min           | `{ maxFailures, windowMs }` for [failed sign-ins](#brute-force-protection). `false` turns it off.                   |
| `accountLimit`        | 5 / 20 per hour         | `{ maxSends, maxSignUps, windowMs }`: see [limits](#limits-on-messages-and-accounts). `false` turns it off.         |
| `limitStore`          | this process's memory   | Where both limits keep their counts, such as a Redis [shared by every instance](#sharing-limits-between-instances). |
| `limitStoreFailure`   | `refuse`                | While that store fails: `refuse` answers `503`, `memory` counts in each process.                                    |
| `trustProxy`          | `false`                 | Send `req.ip` to Appwrite ([ignored by 2.7.4](#known-limits)). Only if your adapter trusts its proxy.               |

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

Without an `apiKey` in the options, the application still starts, but these services, `@InjectTable()`
and `@InjectAppwriteClient()` act as a guest. Calls that need a key then fail, usually with `502`
through the [exception filter](#exception-handling).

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
`@AppwriteAdmin()` builds a service per request, with the API key plus the caller's user agent. With
`trustProxy` it also sends the IP address, which [not every server reads](#known-limits):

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
> public routes that use it. For sign-in, sign-up and recovery, use [`@AuthFlow()`](#sessions).

### Building clients yourself

Inject `AppwriteClientFactory` when you need a client outside these cases:

| Method                              | Returns a client that…                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------- |
| `createClient()`                    | has the endpoint and project only                                                           |
| `createAdminClient(req?)`           | uses the API key; given a request, forwards the user agent (and IP with `trustProxy`)       |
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

Missing or invalid credentials get `401`. An unmet [access rule](#authorization) gets `403`.

Where Appwrite's error type tells a client something, the response names it in `appwriteType`, for
example `user_jwt_invalid` or `user_more_factors_required`. An invalid, expired or deleted session
has none: Appwrite treats it as a guest, and that error type (`general_unauthorized_scope`) also
means a setup mistake, so the package doesn't pass it on. A blocked user isn't a `401`: the
[exception filter](#exception-handling) answers `403` with `user_blocked`.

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

- **`@Public()`** routes have no user to read, even for someone who is signed in.
  [Decorators that read the user](#reading-the-user) throw there, and the client gets `500`.
- **`@OptionalAuth()`** counts an invalid or expired session as a guest, rather than answering `401`.
  A cross-origin write with the session cookie still gets `403`.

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
them throw a clear error when the guard isn't registered, or when it skipped the route because it is
`@Public()`. Use `@OptionalAuth()` on routes open to both guests and users.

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

| Method                                         | What it does                                                                              |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `authenticate(req)`                            | Returns the auth context of a request, or `null` without credentials.                     |
| `verify(credentials)`                          | Verifies a session or JWT.                                                                |
| `createJwt(userId, { sessionId?, duration? })` | Creates a JWT with the API key. Needs the `users.write` scope.                            |
| `signOutAllUsers()`                            | Ends every session and JWT in the project (Appwrite 2.7+). Needs the `users.write` scope. |
| `forget(credentials)`                          | Drops one session or JWT from the cache.                                                  |
| `forgetUser(userId)`                           | Drops every cached session and JWT of a user.                                             |

> **Hint** Since node-appwrite 28, servers can't use `account.createJWT()`. Use `createJwt()`.

### Caching verified users

`auth.cacheTtl` saves the call to Appwrite for a user it has just verified. The cost: while an entry
is fresh, a user whose session was deleted, who was blocked, or who lost a label keeps the access
they had.

After you change what a user may do, such as their labels, call `await forgetUser(userId)`. Await
`forget()` too: both return a promise.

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

`@AuthFlow()` gives a route the sign-in and account methods for the current request. Sessions follow
Appwrite's server-side rendering pattern: your server creates them with its API key and keeps the
secret in an `HttpOnly` cookie, so browser scripts never see it.

| Method                                                      | What it does                                        |
| ----------------------------------------------------------- | --------------------------------------------------- |
| `signInWithPassword(body)`                                  | Email and password. `duration` sets the length (s). |
| `signInWithToken(body)`                                     | `userId` and `secret` from a magic link or a code   |
| `startPasskeySignIn()`, `completePasskeySignIn(body)`       | [Passkey](#passkeys) sign-in                        |
| `createOAuthUrl(options)`, `completeOAuth()`                | [OAuth2](#oauth2-sign-in) sign-in                   |
| `signOut()`                                                 | Ends the session and clears the cookie              |
| `signUp(body)`                                              | Creates an account and signs it in                  |
| `signInAsGuest()`                                           | Signs in a new anonymous user                       |
| `sendEmailVerification(link)`                               | Emails the signed-in user a verification link       |
| `completeEmailVerification(body)`                           | Verifies the address from that link                 |
| `sendRecoveryLink(link)`, `completeRecovery(body)`          | Password reset by link                              |
| `sendRecoveryCode(email)`, `completeRecoveryWithCode(body)` | Password reset by code                              |

**API key scopes:** `sessions.write`. `completeRecoveryWithCode()` also needs `users.read`.

- Import the type with `type`, as in `import { AuthFlow, type AppwriteAuthFlow }`. TypeScript requires
  it for a decorated parameter.
- It authenticates nobody, so mark sign-in routes `@Public()`.
- It works in HTTP routes, on Express and Fastify, and in [GraphQL](#graphql-and-websockets) queries
  and mutations. WebSocket and microservice handlers get an error.
- `@AuthFlow('name')` uses [another project](#multiple-projects).

### OAuth2 sign-in

```ts
// oauth.controller.ts
import { Controller, Get, Redirect } from '@nestjs/common';
import { type AppwriteAuthFlow, AuthFlow, Public } from 'nestjs-appwrite-sdk';

@Public()
@Controller('auth')
export class OAuthController {
  @Get('google')
  @Redirect()
  async google(@AuthFlow() flow: AppwriteAuthFlow) {
    const url = await flow.createOAuthUrl({
      provider: 'google',
      callbackUrl: 'https://api.example.com/auth/callback',
      // failureUrl and scopes are optional
    });
    return { url };
  }

  @Get('callback')
  @Redirect('https://app.example.com')
  async callback(@AuthFlow() flow: AppwriteAuthFlow) {
    await flow.completeOAuth();
  }
}
```

> **Hint** Enable the provider in the Appwrite console, and add the callback URL's host as a platform
> of your project.

- A cancelled or failed sign-in comes back to `failureUrl`, which is `callbackUrl` unless you set it.
  There, `completeOAuth()` throws `400`, so catch it if you want to redirect the user instead.
- Both URLs must be absolute, and get a `state` parameter added to their query.
- The `state` cookie is `SameSite=Lax` even when `cookie.sameSite` is `strict`, since the provider's
  redirect back would drop a strict cookie.

### Mobile and API clients

Pass `{ cookie: false }` to a sign-in method. No cookie is set, and you get the full session, secret
included. The client stores it and sends it back in `X-Appwrite-Session`.

```ts
// app-auth.controller.ts
import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { type AppwriteAuthFlow, AuthFlow, Public } from 'nestjs-appwrite-sdk';

@Controller('app/auth')
export class AppAuthController {
  @Public()
  @Post('sign-in')
  signIn(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: { email: string; password: string }) {
    return flow.signInWithPassword(body, { cookie: false });
  }

  @Post('sign-out')
  @HttpCode(204)
  signOut(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.signOut({ cookie: false });
  }
}
```

Without `{ cookie: false }`, a method that uses cookies throws when there is no response to set them
on, or when `sessionCookieName` is `false`. It never returns the secret by accident. OAuth2 needs
cookies.

### What the service protects

- **The cookie** is `HttpOnly`, `Secure` and `SameSite=Lax` by default, and expires with the session.
- **The returned session** has no secret and no OAuth2 provider tokens when a cookie is set, so
  returning it from a route leaks nothing.
- **Cross-site requests:** sign-in, sign-out, sign-up, passkey and recovery calls refuse cross-origin
  form posts, so another site can't sign a visitor in to an attacker's account.
- **OAuth2 state:** a random `state` is stored in a 10-minute cookie and checked on the callback. A
  link that didn't start in the same browser gets `403`.
- **Passkey challenges** are kept in a cookie, so only the browser that started a sign-in can finish
  it.
- **The previous session:** signing in again ends the session the browser had before.
- **Accounts stay hidden** during [password recovery](#password-recovery): known and unknown emails
  get the same answers.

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
  instances, [share them](#sharing-limits-between-instances).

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

### Limits on messages and accounts

The `accountLimit` option caps what callers can make Appwrite do before they sign in:

- 5 recovery or verification emails per recipient per hour, and 25 per IP address;
- 20 new accounts per IP address per hour, counting sign-ups and guests together.

Every attempt counts, whatever comes of it, and the next one gets `429` with `retryAfter`. Like the
sign-in limit, it uses `req.ip` and counts in each process's memory, unless you
[share the counts](#sharing-limits-between-instances).

### Sharing limits between instances

In memory, every instance of your application counts for itself: with four of them, an attacker gets up
to four times the guesses, and a restart clears the counts. Keep the counts of `signInLimit` and
`accountLimit` in Redis (4 or later) or Valkey instead:

```ts
// app.module.ts
import { Module } from '@nestjs/common';
import { AppwriteModule } from 'nestjs-appwrite-sdk';
import { RedisLimitStore } from 'nestjs-appwrite-sdk/redis';
import { Redis } from 'ioredis';

const redis = new Redis(process.env.REDIS_URL!);

@Module({
  imports: [
    AppwriteModule.forRoot({
      endpoint: process.env.APPWRITE_ENDPOINT!,
      projectId: process.env.APPWRITE_PROJECT_ID!,
      apiKey: process.env.APPWRITE_API_KEY!,
      limitStore: new RedisLimitStore(redis),
    }),
  ],
})
export class AppModule {}
```

`RedisLimitStore` takes the client you already use: `ioredis` or `iovalkey`, or `redis` (node-redis,
which you connect yourself). For any other, pass a function `(script, keys, args) => reply` that runs a
Lua script. You keep control of the client, so close it when the application stops. The second argument
has these options:

| Option    | Default           | What it does                                                      |
| --------- | ----------------- | ----------------------------------------------------------------- |
| `prefix`  | `nestjs-appwrite` | Starts every key. Set it to keep staging and production apart.    |
| `timeout` | `1000`            | Milliseconds to wait for Redis before the store counts as failed. |

- **Atomic:** checking and counting is one script, so attempts sent at once to different instances
  don't get past the limit.
- **Projects** are counted apart, so [connections](#multiple-projects) can share a store.
- **Privacy:** keys hold SHA-256 hashes instead of addresses and emails. Whoever can read Redis can
  still check whether an address they know is there.
- **Cluster:** all keys are in one slot, which scripts need.
- **Eviction:** a Redis that evicts keys when it is full forgets counts. Use one that doesn't.

**When Redis fails**, sign-in, sign-up, guest sign-in, recovery and verification emails and resets by
code answer `503`, and the error is logged once per outage. Requests that are signed in already aren't
affected. To stay available with weaker limits, set `limitStoreFailure: 'memory'`: each process then
counts for itself until Redis answers again.

For another database, implement `LimitStore`: `count()`, `takeBack()` and `reset()`. `count()` has to
be atomic.

### Using the service in middleware

`AppwriteSessionService` has the same methods, taking the request first and, where cookies are
involved, the response last. Use it where you already hold both, such as middleware.
`bindAuthFlow(sessions, req, res)` binds them into the object `@AuthFlow()` gives.

```ts
// logout.middleware.ts
import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { AppwriteSessionService } from 'nestjs-appwrite-sdk';

@Injectable()
export class LogoutMiddleware implements NestMiddleware {
  constructor(private readonly sessions: AppwriteSessionService) {}

  async use(req: Request, res: Response, next: NextFunction) {
    await this.sessions.signOut(req, res);
    next();
  }
}
```

> **Warning** Called **without** a response, the service's sign-in methods return the session with its
> secret. `@AuthFlow()` does that only for `{ cookie: false }`.

`setSessionCookie(res, session)` and `clearSessionCookie(res)` are there for flows of your own. The
names of the two short-lived cookies are in `oauthStateCookieName` and `passkeyCookieName`, for a
proxy or cookie policy that has to list them.

## Authentication recipes

Complete controllers for the other account journeys. Your Appwrite project must be able to send email
(or SMS), and the hosts of any redirect URLs must be platforms of the project.

> **Warning** Public routes like these invite abuse. The package limits failed attempts, emails and
> new accounts in each process. When you run several instances,
> [share the limits](#sharing-limits-between-instances). Add
> [`@nestjs/throttler`](https://docs.nestjs.com/security/rate-limiting) on routes it doesn't limit.

### Sign-up

```ts
// sign-up.controller.ts
import { Body, Controller, Post } from '@nestjs/common';
import { type AppwriteAuthFlow, AuthFlow, Public, type SignUp } from 'nestjs-appwrite-sdk';

@Controller('auth')
export class SignUpController {
  @Public()
  @Post('sign-up')
  signUp(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: SignUp) {
    return flow.signUp(body); // creates the account and signs it in
  }
}
```

- Only `email`, `password` and `name` reach Appwrite, and the user ID is always generated for you.
- A taken email gets `409`, so this route does show which emails have accounts.
- If only the sign-in step fails, the account exists and the user can sign in.

### Passwordless sign-in

Send a link or a code, then exchange `userId` and `secret` for a session. The same route finishes
magic links, email codes and phone codes.

```ts
// passwordless.controller.ts
import { Body, Controller, Post } from '@nestjs/common';
import { AppwriteAdmin, type AppwriteAuthFlow, AuthFlow, Public } from 'nestjs-appwrite-sdk';
import { Account, ID } from 'node-appwrite';

@Public()
@Controller('auth')
export class PasswordlessController {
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
  token(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: { userId: string; secret: string }) {
    return flow.signInWithToken(body);
  }
}
```

> **Warning** The package doesn't limit or origin-check the two sending routes, so put
> `ThrottlerGuard` on them. These calls **create a new account** for an unknown email or phone.
> Appwrite can include the secret in responses to API key calls, so return only the `userId`. Finish a
> magic link with a `POST` from your page, not with a `GET` route.

### Email verification

```ts
// verification.controller.ts
import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import {
  type AppwriteAuthFlow,
  AuthFlow,
  type EmailConfirmation,
  Public,
} from 'nestjs-appwrite-sdk';

@Controller('auth/verify-email')
export class VerificationController {
  @Post('send') // for the signed-in user
  @HttpCode(204)
  send(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.sendEmailVerification({ url: 'https://app.example.com/verify' });
  }

  @Public() // the link may open in another browser
  @Post('confirm')
  @HttpCode(204)
  confirm(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: EmailConfirmation) {
    return flow.completeEmailVerification(body);
  }
}
```

Your page at `url` reads `userId` and `secret` from its query and posts them to `confirm`. Then
`@RequireVerifiedEmail()` lets the user through at once, even with `auth.cacheTtl` on (in the process
that handled the request).

### Password recovery

```ts
// recovery.controller.ts
import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import {
  type AppwriteAuthFlow,
  AuthFlow,
  type PasswordReset,
  type PasswordResetByCode,
  Public,
} from 'nestjs-appwrite-sdk';

@Public()
@Controller('auth/recovery')
export class RecoveryController {
  @Post('link') // your page at `url` receives ?userId=…&secret=…
  @HttpCode(204)
  sendLink(@AuthFlow() flow: AppwriteAuthFlow, @Body('email') email: string) {
    return flow.sendRecoveryLink({ email, url: 'https://app.example.com/reset' });
  }

  @Post('link/confirm')
  @HttpCode(204)
  confirmLink(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: PasswordReset) {
    return flow.completeRecovery(body);
  }

  @Post('code') // or a code to type in, for apps without a reset page
  @HttpCode(204)
  sendCode(@AuthFlow() flow: AppwriteAuthFlow, @Body('email') email: string) {
    return flow.sendRecoveryCode(email);
  }

  @Post('code/confirm')
  @HttpCode(204)
  confirmCode(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: PasswordResetByCode) {
    return flow.completeRecoveryWithCode(body);
  }
}
```

- Sending answers the same for known and unknown emails, and never returns the token. So does a
  wrong code.
- Set `url` in your code, never from the request.
- Wrong codes are [limited](#brute-force-protection) per account, across IP addresses.
- Appwrite ends the user's sessions after a reset, unless the project turns that off.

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

It refuses cross-origin requests and counts toward the [account limit](#limits-on-messages-and-accounts).
Each call creates a new guest and replaces the browser's session, so don't call it for someone who is
signed in.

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

- **Setup:** turn on the **Passkey** auth method in your project (it's off in a new one), set a
  relying party ID in the passkey policy, and add your web app's domain as a platform.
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
import { Body, Controller, Delete, HttpCode, Post } from '@nestjs/common';
import {
  AllowPendingMfa,
  AppwriteSession,
  type AppwriteAuthFlow,
  AuthFlow,
} from 'nestjs-appwrite-sdk';
import { Account, AuthenticationFactor } from 'node-appwrite';

@AllowPendingMfa()
@Controller('auth/mfa')
export class MfaController {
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
  cancel(@AuthFlow() flow: AppwriteAuthFlow) {
    return flow.signOut();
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
- **Recovery codes:** on Appwrite 2.7.4, create the challenge with
  `factor: 'recoveryCode' as AuthenticationFactor`. With `AuthenticationFactor.Recoverycode` the
  challenge is created, but a correct code gets `401`.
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
| `listAll(queries, { max?, pageSize? })`  | Every matching row in an array. Throws past `max` (10 000).  |
| `create(data, { rowId?, permissions? })` | A new row. The ID defaults to `ID.unique()`.                 |
| `update(rowId, data, { permissions? })`  | Changes the given columns.                                   |
| `upsert(rowId, data, { permissions? })`  | Creates the row, or updates it.                              |
| `delete(rowId)`                          | Deletes the row.                                             |
| `asUser(client)` / `inTransaction(id)`   | The same table with another client, or inside a transaction. |

`get`, `find`, `list` and the methods that write also take a `transactionId`. `find` takes `queries`,
as `get` does. `pageSize` is how many rows each request reads (100 by default).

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

`withTransaction()` commits when your function resolves and rolls back when it throws. If the commit
fails, nothing more is needed when Appwrite refused it, since that closes the transaction. After a
rate limit, an outage or a network error it rolls back too. It always rethrows the original error.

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

A commit fails with `409 transaction_conflict` when a row the transaction writes was changed from
outside after that write. Nothing is saved then, so you can run the whole transaction again.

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
- Needs the file in memory. Multer's default storage keeps it there. Files from `diskStorage` or a
  `dest` option have no `buffer`, so they throw.
- Any object with a `buffer` works. On Fastify, for example, build one from a `@fastify/multipart`
  part: `{ buffer: await part.toBuffer(), originalname: part.filename }`.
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

> **Hint** Appwrite can't call `localhost`: a webhook URL needs a public domain, and a self-hosted
> server doesn't deliver to private addresses. While developing, use a tunnel with a public URL. Or,
> on a development server only, point a domain at your machine inside the `appwrite-worker`
> container (Docker's `extra_hosts`) and add that address to its `_APP_ALLOWED_INTERNAL_ADDRESSES`.
> This lets Appwrite reach that address, so list nothing more than you need.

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

The event has:

| Field         | Holds                                                               |
| ------------- | ------------------------------------------------------------------- |
| `events`      | The event names, such as `users.*.create`                           |
| `payload`     | The parsed body. Type it with `AppwriteWebhookEvent<Note>`          |
| `userId`      | Who triggered it, or `undefined` for an API key or a guest          |
| `webhookId`   | The webhook's ID in Appwrite                                        |
| `webhookName` | Its name in Appwrite, which can differ from the one in your options |
| `projectId`   | The project it came from                                            |

`@AppwriteWebhook()` skips the user guard and accepts only requests signed with that webhook's key.
Appwrite signs with HMAC-SHA1 over the webhook URL followed by the body, and the check runs in
constant time. Unsigned or tampered requests, and deliveries for another project, get `401`. A
missing raw body or an unknown webhook name is a setup mistake, so it gets `500`, with an
explanation in the log. It also works on a controller, for all its routes.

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

### GraphQL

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

- **Credentials** come from `req` or `request` in the GraphQL context, or with the Fastify driver from
  `reply.request`. Subscriptions aren't supported.
- **`@AuthFlow()`** works in queries and mutations. To use cookies, put the response in the context:
  `context: ({ req, res }) => ({ req, res })`. With the Fastify driver, `reply` in the context does.
  Make sign-ins mutations, since the cross-origin check skips `GET` requests.

### WebSockets

```ts
// chat.gateway.ts
import { SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';
import { CurrentUser } from 'nestjs-appwrite-sdk';

@WebSocketGateway()
export class ChatGateway {
  @SubscribeMessage('whoami')
  whoami(@CurrentUser('$id') userId: string) {
    return { event: 'whoami', data: userId };
  }
}
```

- **Credentials** come from the headers of the Socket.IO handshake, or from a `ws` socket that keeps
  its upgrade request on `socket.request` or `socket.upgradeReq`.
- **Each message** is authenticated, and gets the same [cross-origin check](#cross-origin-protection)
  as a form post. A denied message gets Nest's `Forbidden resource` error.

> **Warning** Nest runs guards on messages, not on connections. Anyone can connect, from any site, and
> **receives what you broadcast** without sending a message. `handleConnection()` isn't guarded either.
> If you push anything private, check the connection too.

With Socket.IO, refuse the connection in a middleware:

```ts
// private.gateway.ts
import { type OnGatewayInit, WebSocketGateway } from '@nestjs/websockets';
import { AppwriteAuthService } from 'nestjs-appwrite-sdk';
import type { Namespace, Server } from 'socket.io';

@WebSocketGateway({ namespace: 'private' })
export class PrivateGateway implements OnGatewayInit {
  constructor(private readonly auth: AppwriteAuthService) {}

  afterInit(server: Server | Namespace) {
    server.use((socket, next) => {
      const { headers, address } = socket.handshake;
      // The method makes the cross-origin check apply, as it does to messages.
      this.auth.authenticate({ headers, method: 'WEBSOCKET', ip: address }).then(
        (user) => next(user ? undefined : new Error('Unauthorized')),
        () => next(new Error('Unauthorized')),
      );
    });
  }
}
```

A middleware covers one namespace, so add it to each. It runs once: a user who loses access later
stays connected, and is refused only on the messages they send.

### Other transports

**Microservices** are denied unless the handler is `@Public()`.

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

`toHttpException()` keeps the original error as `cause`, for your logs. `exposeType: false` leaves
`appwriteType` out of the response.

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

- **`retry`** retries `GET` and `HEAD` requests that fail with `429`, `500`, `502`, `503`, `504` or a
  network error, with exponential backoff and jitter. Writes are never retried, because Appwrite may
  already have applied them. It is off by default. `true` means the values above: 2 retries after the
  first attempt (at most 10), waiting up to 100 ms, then up to twice as long each time, never over
  2000 ms. `isRetryableError(error)` makes the same decision for retries of your own.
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

- `user: null` makes every request a guest. Leave `user` out to read credentials as usual; since
  nothing reaches the network, checking them fails.
- `options` overrides the module options, for example `options: { csrf: false }`. `connection` names
  the [connection](#multiple-projects) it stands in for.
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

| On the fake                                                | What it does                                                              |
| ---------------------------------------------------------- | ------------------------------------------------------------------------- |
| `FakeAppwrite.start(options?)`                             | Starts the server. Takes `projectId` and `apiKey`                         |
| `moduleOptions()`                                          | The options for `AppwriteModule.forRoot()`                                |
| `endpoint`, `projectId`, `apiKey`                          | The same values, for clients of your own                                  |
| `addUser(user, { password? })`                             | Adds a user; a password enables email sign-in                             |
| `createSession(userId, secret?, overrides?)`               | Returns a session secret, e.g. with `$createdAt` or `factors`             |
| `createJwt(userId, jwt?)`                                  | Returns a JWT                                                             |
| `createToken(userId, secret?)`                             | Returns a one-time token secret                                           |
| `addPasskey(userId)`                                       | Returns a credential that signs the user in                               |
| `emails` / `recoveryCode`                                  | The verification and recovery emails "sent", and their code               |
| `addMembership(userId, teamId, roles?, overrides?)`        | Adds a team membership, confirmed unless overridden: `{ confirm: false }` |
| `addRow(db, table, data, permissions?)`                    | Seeds a row; `rows(db, table)` reads them back                            |
| `fail({ method?, path, status, type?, message?, times? })` | Makes the next matching call, or the next `times` calls, fail             |
| `requests`                                                 | Every request the fake received                                           |
| `mfaCode`                                                  | The code that answers any MFA challenge                                   |
| `reset()` / `close()`                                      | Clears the state, or stops the server                                     |

In `fail()`, `path` leaves out `/v1`, and is a string or a regular expression:
`fake.fail({ path: /^\/tablesdb\//, status: 503, times: 2 })`.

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

Where the fake differs from Appwrite:

- **Permissions:** row permissions are stored but not enforced.
- **Storage:** there is none.
- **Schema:** there is none, so any column is accepted. A column you never set is missing, where
  Appwrite gives `null`, and selecting one that doesn't exist isn't refused.
- **`select`** applies to rows only, not to users or memberships.
- **Transactions** don't expire.

> **Warning** Test your access rules against a real Appwrite server too, and any logic that depends on
> these differences.

## Security

### On by default

- **Routes:** every route under the global guard needs a signed-in user unless it is `@Public()` or
  `@OptionalAuth()`, and access rules always apply.
- **Cookies:** session cookies are `HttpOnly`, `Secure` and `SameSite=Lax`, with
  [cross-origin protection](#cross-origin-protection), WebSocket messages included.
- **Sign-in:** rejects login CSRF, binds OAuth2 and passkeys to the browser, limits failed attempts,
  and returns the secret only when asked to with `{ cookie: false }`.
- **Account journeys:** emails and new accounts are limited, and password recovery doesn't show which
  emails have accounts.
- **Errors:** Appwrite `5xx` errors and setup errors reach clients as a generic `502`.
- **Webhooks and files:** signatures are checked in constant time. Downloads are shown inline only
  when the type can't run scripts.
- **Secrets:** hidden when the options are logged. The health check hides error details.

### Your checklist

- [ ] Use [`helmet`](https://docs.nestjs.com/security/helmet) and an explicit CORS setup.
- [ ] Set `trust proxy` correctly behind a load balancer, so `req.ip` is the client's address.
- [ ] [Share the limits](#sharing-limits-between-instances) if you run several instances.
- [ ] Add `ThrottlerGuard` on the start of a passkey sign-in, and on routes that send sign-in links or
      codes. Register it **before** `AppwriteAuthGuard`, since each request with credentials calls
      Appwrite.
- [ ] Keep the API key in the environment, with only the scopes you use.
- [ ] Validate request bodies with a `ValidationPipe`.
- [ ] Keep `GET` routes free of side effects.
- [ ] Make webhook handlers idempotent.
- [ ] Check WebSocket [connections](#websockets), not only messages, if you broadcast private data.
- [ ] Leave `auth.cacheTtl` at `0` unless you accept that losing access will lag.

### Known limits

- **Real servers:** `npm test` uses the fake server. In the repository, `npm run test:integration`
  (set up with `test/integration/.env.example`) and `scripts/verify-appwrite.mjs` run against a real
  one. The script checks the account flows, and passes on Appwrite 2.7.4. It hasn't been run on
  earlier 2.7 releases, and doesn't cover OAuth2.
- **Caller's address:** self-hosted Appwrite 2.7.4 ignores the address that `trustProxy` sends, so
  sessions record the address your server calls from. The user agent does arrive. Appwrite Cloud
  hasn't been tested. The package's own limits use `req.ip` and aren't affected.
- **Per process:** the user cache isn't shared between instances, and neither are the limits without a
  [`limitStore`](#sharing-limits-between-instances). Appwrite's own limit on completing a recovery or
  verification does cover them all, unless the server runs with `_APP_OPTIONS_ABUSE=disabled`.
- **Redis clients:** `RedisLimitStore` has been run with `ioredis` 5, on Redis 7 and 8 and on a cluster.
  node-redis, `iovalkey` and Valkey haven't been tried.
- **Reset codes:** someone who knows an email address can use up its code attempts. The user can wait
  15 minutes, or reset by link.
- **Emails:** they can also use up its hourly recovery and verification emails, so no more arrive
  until the window ends.
- **Visible accounts:** sign-up answers `409` for a taken email. Sending a recovery email to a known
  address may also take slightly longer than to an unknown one.
- **Passkeys:** neither Appwrite nor the package limits starting a sign-in.
- **Unknown API key:** clients get Appwrite's `401 user_unauthorized`, not `502`, because Appwrite
  uses the same error type for denied file access.

## Troubleshooting

| You see                                                       | Cause and fix                                                                                                                     |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `401 Sign in to continue`                                     | No credentials arrived. Send them, or mark the route `@Public()`.                                                                 |
| `401` with `user_more_factors_required`                       | A second factor is pending. See [multi-factor authentication](#multi-factor-authentication).                                      |
| `403 Cross-origin request with a session cookie was rejected` | Add your frontend to `csrf.trustedOrigins`.                                                                                       |
| `502 The Appwrite service did not complete the request`       | Appwrite failed, or your setup did. Check the key's scopes and expiry, the project ID and the endpoint.                           |
| `429 Too many failed sign-in attempts`                        | The [sign-in limit](#brute-force-protection). Behind a proxy, check that `req.ip` is the client's address.                        |
| `429 Too many messages requested` or `sign-ups`               | The [account limit](#limits-on-messages-and-accounts). Check `req.ip` behind a proxy too.                                         |
| `503 This is not available at the moment`                     | The [limit store](#sharing-limits-between-instances) failed. The log has its error.                                               |
| `403 Cross-origin sign-in or account request was rejected`    | Add your frontend to `csrf.trustedOrigins`.                                                                                       |
| `there is no response to set cookies on`                      | In GraphQL, add `res` to the context. Or pass `{ cookie: false }`.                                                                |
| `"sessionCookieName" is false`                                | Pass `{ cookie: false }` to the sign-in method.                                                                                   |
| `502` when a passkey sign-in starts                           | Set up passkeys in the project: a relying party ID and a web platform.                                                            |
| `502` when a user registers a passkey                         | Turn on the Passkey auth method in the project. It's off in a new one.                                                            |
| `@CurrentUser() needs AppwriteAuthGuard on this route`        | Register the guard as `APP_GUARD`, or add `@UseGuards(AppwriteAuthGuard)`. On a `@Public()` route, use `@OptionalAuth()` instead. |
| `an admin client needs "apiKey"`                              | Set `apiKey` in the module options.                                                                                               |
| `the session has no secret`                                   | The API key is missing, or lacks the `sessions.write` scope.                                                                      |
| `webhook verification needs the raw body`                     | Create the application with `{ rawBody: true }`.                                                                                  |
| `401 Invalid webhook signature`                               | `url` or `signatureKey` differs from the webhook in Appwrite.                                                                     |
| `400 Sign-in was cancelled or failed`                         | The user or the provider stopped an [OAuth2 sign-in](#oauth2-sign-in).                                                            |
| `uploadFile() needs a file with a buffer`                     | Keep uploads in memory: remove `dest` or `diskStorage` from the Multer options.                                                   |
| `error instanceof AppwriteException` is `false`               | Use `isAppwriteException(error)`: see [Notes](#notes).                                                                            |
| Nest can't resolve dependencies for an SDK service            | Import `AppwriteModule.forFeature([TheService])` in that module.                                                                  |
| The cookie isn't saved on `http://localhost` in Safari        | Set `cookie.secure: false` in development only.                                                                                   |

## API reference

### From `nestjs-appwrite-sdk`

| Group              | Exports                                                                                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Module and clients | `AppwriteModule`, `AppwriteClientFactory`, `AppwriteAdmin`                                                                                                          |
| Injection          | `InjectAppwrite`, `InjectAppwriteClient`, `InjectAppwriteClientFactory`, `InjectAppwriteAuth`, `InjectAppwriteSessions`, `InjectAppwriteOptions`, `InjectTable`     |
| Guard and auth     | `AppwriteAuthGuard`, `AppwriteAuthService`                                                                                                                          |
| Route access       | `Public`, `OptionalAuth`, `AllowPendingMfa`, `RequireLabels`, `RequireTeam`, `RequireTeamFromParam`, `RequireVerifiedEmail`, `RequireRecentSignIn`, `DenyAnonymous` |
| Request data       | `CurrentUser`, `AppwriteSession`, `AppwriteAuth`, `UserTable`, `UserRow`, `PageQuery`                                                                               |
| Sessions           | `AuthFlow`, `bindAuthFlow`, `AppwriteSessionService`                                                                                                                |
| Data               | `TableRepository`, `withTransaction`, `paginate`, `listAll`, `ownerPermissions`, `teamPermissions`, `signedInReadPermissions`, `publicReadPermissions`              |
| Files              | `uploadFile`, `downloadFile`, `cleanFileName`, `contentDisposition`                                                                                                 |
| Webhooks           | `AppwriteWebhook`, `WebhookEvent`, `AppwriteWebhookGuard`, `signAppwriteWebhook`, `OnAppwriteEvent`, `AppwriteEventsModule`, `AppwriteEventDispatcher`              |
| Errors             | `AppwriteExceptionFilter`, `toHttpException`, `isAppwriteException`, `isRetryableError`, `APPWRITE_SERVER_SETUP_ERROR_TYPES`                                        |

### Lower-level helpers

For custom guards, adapters and providers:

| Export                                         | What it does                                                                                                                                  |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `getAppwriteAuthContext(req)`                  | What the guard stored on a request or socket: the context, `null` for a guest, or `undefined` if it didn't run or skipped a `@Public()` route |
| `APPWRITE_AUTH_CONTEXT`                        | The property it is stored under                                                                                                               |
| `createAuthContext(user, client, credentials)` | Builds a context, for a guard of your own                                                                                                     |
| `extractCredentials(req, cookieName)`          | The session or JWT on a request, or `null`. No cross-origin check                                                                             |
| `findCredentials(req, cookieName)`             | The same, and whether they came from a header or the cookie                                                                                   |
| `isCrossOriginRequest(req, trustedOrigins)`    | The [cross-origin check](#cross-origin-protection); `trustedOrigins` is a `Set`                                                               |
| `readCookie(header, name)`                     | One value from a `Cookie` header                                                                                                              |
| `serializeCookie(name, value, options)`        | A `Set-Cookie` value, `HttpOnly` unless you turn it off                                                                                       |
| `appendSetCookie(res, cookie)`                 | Adds a cookie to a response, on Express, Fastify or plain Node.js, keeping earlier ones                                                       |
| `cleanFileName(name, fallback?)`               | A file name without paths, quotes and control characters, up to 255 long                                                                      |
| `contentDisposition(type, name)`               | A safe `Content-Disposition` header, for downloads you stream yourself                                                                        |
| `isRetryableError(error)`                      | Whether [`retry`](#retries-and-tracing) would try a read again                                                                                |
| `AppwriteWebhookGuard`                         | What `@AppwriteWebhook()` applies. It needs that decorator on the route                                                                       |

**Injection tokens**, for `useFactory` providers and `overrideProvider()`. Each takes an optional
connection name last, and `DEFAULT_CONNECTION` is the name of the default one:

| Token                              | Provides                           |
| ---------------------------------- | ---------------------------------- |
| `getAppwriteServiceToken(Users)`   | A service from `forFeature()`      |
| `getAppwriteTableToken(db, table)` | A repository from `forTables()`    |
| `getAppwriteClientToken()`         | The shared client                  |
| `getAppwriteClientFactoryToken()`  | `AppwriteClientFactory`            |
| `getAppwriteAuthServiceToken()`    | `AppwriteAuthService`              |
| `getAppwriteSessionServiceToken()` | `AppwriteSessionService`           |
| `getAppwriteOptionsToken()`        | The options, with defaults applied |

### Types

Import them with `type`. Your editor shows the fields of each.

| Group      | Types                                                                                                                                                                                                                                                                                                                         |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Options    | `AppwriteModuleOptions`, `AppwriteModuleAsyncOptions`, `AppwriteOptionsFactory`, `AppwriteConnectionOptions`, `AppwriteAuthOptions`, `AppwriteCookieOptions`, `AppwriteCsrfOptions`, `AppwriteRetryOptions`, `AppwriteInstrumentation`, `AppwriteCallInfo`, `ResolvedAppwriteOptions` (what `@InjectAppwriteOptions()` gives) |
| Auth       | `AppwriteAuthContext`, `AppwriteCredentials`, `CredentialSource`, `TeamRequirement`, `TeamParamRequirement`                                                                                                                                                                                                                   |
| Sessions   | `AppwriteAuthFlow`, `FlowOptions` (`{ cookie: false }`), `PasswordSignIn`, `TokenSignIn`, `SignUp`, `OAuthStart`, `PasskeyStart`, `PasskeyFinish`, `VerificationLink`, `EmailConfirmation`, `RecoveryLink`, `PasswordReset`, `PasswordResetByCode`                                                                            |
| Data       | `RowData` (a row's own columns, without Appwrite's `$` fields), `RowReadOptions`, `RowCreateOptions`, `RowWriteOptions`, `TransactionScope`, `TransactionOptions`, `PaginateOptions`, `ListAllOptions`, `PageFetcher`, `ItemOf`, `PageQueryOptions`, `PermissionOptions`                                                      |
| Files      | `UploadedFileLike`, `UploadOptions`, `DownloadOptions`                                                                                                                                                                                                                                                                        |
| Webhooks   | `AppwriteWebhookEvent`                                                                                                                                                                                                                                                                                                        |
| Errors     | `AppwriteExceptionLike`, `ToHttpExceptionOptions`                                                                                                                                                                                                                                                                             |
| Limits     | `LimitStore`, `LimitCounter`, `LimitResult`, `LimitStoreFailure`                                                                                                                                                                                                                                                              |
| Structural | `RequestLike`, `RequestHeaders` and `ResponseLike` (Express, Fastify and Node.js objects all fit), `AppwriteServiceClass`                                                                                                                                                                                                     |
| `/health`  | `AppwritePingCheckOptions`                                                                                                                                                                                                                                                                                                    |
| `/redis`   | `RedisLimitStoreOptions`, `RedisEval`, `IoredisLike`, `NodeRedisLike`                                                                                                                                                                                                                                                         |
| `/testing` | `AppwriteTestingModuleOptions`, `FakeAppwriteOptions`, `FakeFailure`, `FakeEmail`, `RecordedRequest`                                                                                                                                                                                                                          |

### From the other entry points

| Entry point                   | Exports                                                                                                                 |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `nestjs-appwrite-sdk/health`  | `AppwriteHealthModule`, `AppwriteHealthIndicator`                                                                       |
| `nestjs-appwrite-sdk/redis`   | `RedisLimitStore`                                                                                                       |
| `nestjs-appwrite-sdk/testing` | `AppwriteTestingModule`, `FakeAppwrite`, `OfflineClient`, `createMockUser`, `createMockMembership`, `createMockSession` |

`OfflineClient` is the client `AppwriteTestingModule` uses. It rejects every call, so you can pass it
to an SDK service you build in a test.

## Notes

- `node-appwrite` ships separate CommonJS and ESM builds. This package constructs the service classes
  you pass it and checks errors by shape rather than with `instanceof`, so it works with either
  build. Uploads use the `InputFile` class from the same build as your `Storage`.
- The clients the package builds come from the ESM build, so in a CommonJS application the errors of
  injected services, `@AppwriteSession()` services and table repositories are not instances of the
  `AppwriteException` you import. `isAppwriteException(error)` is true for both.
- The type declarations come in both formats (`.d.ts` and `.d.cts`), so the SDK types match the ones
  your own code sees.

## License

[MIT](LICENSE)
