# Changelog

All notable changes to this package. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## Unreleased

## 1.0.1 - 2026-12-28

### Added

- An AI assistant skill for applications that use the package, in
  `.claude/skills/nestjs-appwrite-sdk/SKILL.md`.

### Fixed

- CommonJS TypeScript applications could not type-check code that passed `node-appwrite` classes or
  objects to the package, such as `forFeature([Users])`, `@AppwriteSession(Account)` or
  `withTransaction(tables, …)`. The package now ships CommonJS declarations (`.d.cts`) for them.

### Documentation

- In a CommonJS application, `instanceof AppwriteException` is `false` for errors from injected
  services. Use `isAppwriteException()`.

## 1.0.0 - 2026-11-30

The first stable release, and the first on npm. The changes below are since the 1.0.0-alpha.0
preview.

### Added

- `limitStore` option and `RedisLimitStore`, in `nestjs-appwrite-sdk/redis`: every instance shares the
  counts of `signInLimit` and `accountLimit`. `limitStoreFailure` says whether limited calls are
  refused while the store fails, or counted in memory.
- `AppwriteSessionService`: server-side sign-in with email and password, one-time tokens and
  OAuth2, and sign-out, with hardened session cookies (`cookie` option).
- Failed sign-ins are limited per IP address and account (`signInLimit` option), and guesses at
  one-time codes also per user across IP addresses. Attempts sent in parallel can't get past the
  limit.
- `@AuthFlow()` signs users in and out without `@Req()` or `@Res()`, in HTTP routes (Express and
  Fastify) and GraphQL resolvers. `bindAuthFlow()` does the same for middleware and the like.
- Email verification and password recovery, by link or by code, on `AppwriteSessionService` and
  `@AuthFlow()`. Recovery doesn't reveal which addresses have accounts, sent messages are limited
  (`accountLimit` option), and wrong codes are limited by `signInLimit`.
- `signUp()` and `signInAsGuest()`, on the same two. New accounts are limited per IP address
  (`accountLimit.maxSignUps`).
- Passkey sign-in (`startPasskeySignIn()`, `completePasskeySignIn()`), with the challenge tied to
  the browser by a cookie. Refused passkeys count toward `signInLimit`.
- `@AppwriteSession(Service)` builds an SDK service that acts as the signed-in user.
- `paginate()` and `listAll()` for cursor pagination of any list method.
- The auth guard and its decorators work in GraphQL resolvers and WebSocket gateways.
- `TableRepository`, `AppwriteModule.forTables()`, `@InjectTable()` and `@UserTable()` for typed
  tables.
- `withTransaction()` for TablesDB transactions.
- `uploadFile()` and `downloadFile()` for Storage.
- `ownerPermissions()`, `teamPermissions()`, `signedInReadPermissions()` and
  `publicReadPermissions()`.
- `@AppwriteWebhook()` and `@WebhookEvent()` verify Appwrite webhook signatures (`webhooks`
  option).
- `retry` option: retries failed reads with backoff.
- `instrument` option: wraps every Appwrite call, for tracing and metrics.
- `FakeAppwrite` in `nestjs-appwrite-sdk/testing`: an in-memory Appwrite server for integration
  tests.
- NestJS 11 support.
- `@AllowPendingMfa()` for the routes that finish multi-factor sign-in.
- `@RequireTeamFromParam()` checks membership of a team named by the request.
- `@RequireRecentSignIn()` asks for a fresh session before sensitive actions.
- `@DenyAnonymous()` refuses anonymous accounts.
- `@AppwriteAdmin(Service)` builds a service with the API key for the current caller.
- `@UserRow()` loads the row named in the request with the user's permissions.
- `@PageQuery()` turns `limit` and `cursor` from the query string into Appwrite queries.
- `@OnAppwriteEvent()`, `AppwriteEventsModule` and `AppwriteEventDispatcher` route webhook events
  to methods.
- `auth.session()` on the auth context loads the current session.
- `AppwriteAuthService.forgetUser(userId)` drops every cached session and JWT of a user. It returns
  a promise.
- `AppwriteTestingModule` takes a `session`; `createMockSession()` builds one.
- `FakeAppwrite` handles pending MFA, MFA factors and challenges, anonymous sessions and reading the
  current session.
- `FakeAppwrite.createToken()` takes the secret to issue.
- `FakeAppwrite` handles email verification, password recovery and listing users, and records the
  emails in `emails`.
- `FakeAppwrite.addPasskey()` and passkey sign-in on the fake.
- `FakeAppwrite` follows Appwrite 2.7.4 more closely. `select` picks columns, `cursorBefore` gives the
  rows just before the cursor, reads in a transaction see its own writes, and a commit fails with
  `409 transaction_conflict` when a row it writes has changed since. Reading with an unknown
  transaction, or staging a change to a missing row, is a `404`. A `limit` of 0, and any query but
  `select` on a single row, are a `400`.
- Cross-origin protection for cookie sessions (`csrf` option), and `sessionCookieName: false`.
- Startup warnings for plain `http` endpoints on public hosts, and for `selfSigned` in production.
- `exposeError` option for the health check.

### Changed

- `AppwriteAuthService.forget()` now returns a promise. Await it.
- `@RequireLabels()`, `@RequireTeam()` and `@RequireVerifiedEmail()` now always apply, even on
  routes or classes marked `@Public()` or `@OptionalAuth()`. Before, a guest could reach such a
  route.
- POST, PUT, PATCH and DELETE requests that are signed in by the session cookie and come from
  another origin now get `403`. Add your own frontends to `csrf.trustedOrigins`.
- Errors caused by the server's API key or project setup (`general_unauthorized_scope`,
  `project_key_expired` and others) now become `502` instead of reaching the client.
- Team checks read every page of memberships, not only the first 25.
- A failed health check reports a generic message; the real error is logged.
- The guard's `401` names Appwrite's error type in `appwriteType`, and says when more factors are
  required.
- A controller that extends another now adds its `@RequireLabels()` and `@RequireTeam()` to the
  parent's, instead of replacing them.

### Fixed

- Stacking `@RequireLabels()` or `@RequireTeam()` on one handler or controller enforced only the
  top one, so users who met just that one got in. All of them now apply.
- `withTransaction()` tried to roll back a transaction that Appwrite had closed already, and logged
  "Could not roll back transaction" for every commit conflict.
- With `auth.cacheTtl` on, a session could stay cached after sign-out or `signOutAllUsers()` when
  another request was verifying it at that moment.

### Security

For anyone who used `AppwriteSessionService` from the repository before this release:

- Sign-ins sent in parallel could get past `signInLimit`: of 200 wrong passwords sent at once, 97
  reached Appwrite with a limit of 10.
- One-time codes could be guessed from many IP addresses, including through the OAuth2 callback.

## 1.0.0-alpha.0

First preview: `AppwriteModule` (`forRoot`, `forRootAsync`, `forFeature`, named connections),
`AppwriteClientFactory`, `AppwriteAuthGuard` with `@Public()`, `@OptionalAuth()`,
`@RequireLabels()`, `@RequireTeam()` and `@RequireVerifiedEmail()`, `AppwriteExceptionFilter`,
the Terminus health indicator, and `AppwriteTestingModule`.
