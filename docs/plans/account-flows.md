# Plan: `@AuthFlow()` and account flows

Status: implemented. The real-server check has **not** been run, so not ready for a stable release. Based on commit `2bd6eff`, node-appwrite 32.5.0, and the
Appwrite server source for 2.7.0 to 2.7.4.

## Goal

Controllers sign users in and out, sign them up, verify emails, recover passwords and use passkeys
without `@Req()` or `@Res()`, and with the security work done inside the package.

```ts
import { AuthFlow, type AppwriteAuthFlow, Public } from 'nestjs-appwrite-sdk';

@Public()
@Post('sign-in')
signIn(@AuthFlow() flow: AppwriteAuthFlow, @Body() body: SignInDto) {
  return flow.signInWithPassword(body);
}
```

`AppwriteSessionService` keeps every current method and signature.

## What was checked

| Question                                                   | Finding                                                                                                                                                     | Effect on the plan                                                                                                |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Does a custom decorator keep Nest's response handling?     | Yes. A prototype kept interceptors working and set the cookie.                                                                                              | `@AuthFlow()` is a parameter decorator with a pipe, like `@AppwriteAdmin()`.                                      |
| Does `@Redirect()` work with a returned URL and a cookie?  | Yes: `302`, `Location` and `Set-Cookie` all sent.                                                                                                           | OAuth recipes drop `@Res()`.                                                                                      |
| Do global pipes see the parameter?                         | Yes. A class type reaches them as its metatype; an interface reaches them as `Object`.                                                                      | `AppwriteAuthFlow` is an **interface**, so a validation pipe has no class to transform it into.                   |
| Can parallel requests beat `signInLimit`?                  | **Yes.** 200 parallel wrong passwords: 97 reached Appwrite, limit 10.                                                                                       | Fixed first (phase 0).                                                                                            |
| Are the SDK methods in 32.3.0, our minimum?                | Yes.                                                                                                                                                        | Peer range unchanged.                                                                                             |
| Does Appwrite rate-limit code checks made with an API key? | No in 2.7.0 and 2.7.1. Yes from 2.7.2 for token sign-in, verification and recovery completion (10 per user). Password sign-in and sending mail stay exempt. | Completion calls send **no** key, so Appwrite's per-user limit applies on every 2.7 version. Local limits remain. |
| Does recovery reveal unknown emails?                       | Not by an error. It returns a random user ID for unknown emails and the real one otherwise, so returning the ID would reveal them.                          | Methods return nothing.                                                                                           |
| Does a reset end other sessions?                           | Yes by default (`invalidateSessions`).                                                                                                                      | No extra call, no `users.write` scope. Only our cache needs clearing.                                             |
| Do passkeys need the browser's `Origin`?                   | Only for `localhost` development. Otherwise the project's relying party ID decides. The SDK does forward an `Origin` header.                                | Forward it only when its host is `localhost`.                                                                     |

Not checked against a running Appwrite: everything in the last five rows comes from reading its
source. Phase 6 covers that.

## Public API

```ts
interface FlowOptions {
  /** `false` sets no cookie and returns the full session, secret included. Default `true`. */
  cookie?: boolean;
}

interface AppwriteAuthFlow {
  // Existing behavior, bound to the request
  signInWithPassword(body: PasswordSignIn, options?: FlowOptions): Promise<Models.Session>;
  signInWithToken(body: TokenSignIn, options?: FlowOptions): Promise<Models.Session>;
  createOAuthUrl(start: OAuthStart): Promise<string>;
  completeOAuth(): Promise<Models.Session>;
  signOut(): Promise<void>;

  // New
  signUp(body: SignUp, options?: FlowOptions): Promise<Models.Session>;
  signInAsGuest(options?: FlowOptions): Promise<Models.Session>;
  sendEmailVerification(start: { url: string }): Promise<void>;
  completeEmailVerification(body: { userId: string; secret: string }): Promise<void>;
  sendRecoveryLink(start: { email: string; url: string }): Promise<void>;
  completeRecovery(body: { userId: string; secret: string; password: string }): Promise<void>;
  sendRecoveryCode(email: string): Promise<void>;
  completeRecoveryWithCode(body: { email: string; code: string; password: string }): Promise<void>;
  startPasskeySignIn(options?: FlowOptions): Promise<PasskeyStart>;
  completePasskeySignIn(body: PasskeyFinish, options?: FlowOptions): Promise<Models.Session>;
}
```

- `SignUp` is `{ email, password, name? }`, `PasskeyStart` is `{ challengeId, publicKey, expire }`, and
  `PasskeyFinish` is `{ credential, challengeId? }`. `challengeId` is used only with `cookie: false`.
- `@AuthFlow('analytics')` uses a named connection.
- Each new method also exists on `AppwriteSessionService`, taking the request first and the response
  last. The flow only binds them.

## Rules every method follows

1. **No silent downgrade.** Today, leaving out the response returns the session secret. If the flow
   is in cookie mode and finds no response (a GraphQL context without `res`), it must throw. It must
   never fall back to returning the secret.
2. **Origin first.** Methods called by unsafe HTTP methods check cross-origin before any Appwrite call.
3. **Pick fields.** Never spread a body into an SDK call. The user ID always comes from `ID.unique()`.
4. **Same answer.** Recovery responses don't depend on whether the account exists.
5. **No tokens out.** Methods that send mail return nothing.

## Phases

Each phase is one commit that passes `typecheck`, `lint`, `format:check` and `test`.

### Phase 0: fix what exists

- [x] `src/session/attempt-limiter.ts`: replace check-then-`fail()` with a synchronous
      `reserve()` that counts the attempt up front and returns a refund function.
- [x] `limited()` in `appwrite-session.service.ts`: reserve before the call. Refund on success and on
      errors that say nothing about the credentials (network, 5xx, and
      `APPWRITE_SERVER_SETUP_ERROR_TYPES`, which count as failures today).
- [x] `signInWithToken`: also count failures per account across all IP addresses, since a one-time
      code has only 6 digits. Passwords don't get this, or anyone could lock a user out.
- [x] README sign-up recipe (line 846): pass `email`, `password` and `name` explicitly.
      `{ userId: ID.unique(), ...body }` lets the client choose its own user ID.
- [x] README brute-force section: state the 2.7.2 change. README Notes: node-appwrite 32.5 sends
      the project ID on the account calls too, not only on `ping()`.

Tests: 200 parallel wrong passwords make exactly 10 calls; a 503 and a bad API key use up no attempts;
a correct sign-in resets the account's count; changing IP doesn't give more code attempts.

Changed while building:

- The per-account count is applied where all token sign-ins meet, so the OAuth2 callback is covered.
  With only `signInWithToken` limited, codes could be guessed through the callback.
- It applies to any secret that isn't 32 or more letters and digits, so magic links and OAuth2 can't
  be locked out.
- A correct code takes back only its own attempt from the per-account count; earlier failures stay.
- `user_unauthorized`, Appwrite's answer to an unknown API key, isn't counted either.

### Phase 1: `@AuthFlow()`

- [x] `src/auth/request-context.ts`: add `responseFromContext()`. HTTP: the response. GraphQL:
      `context.res` or `context.reply`. Otherwise `null`.
- [x] `src/session/auth-flow.ts`: the interface, the bound implementation and a `bindAuthFlow()` helper.
- [x] `src/session/auth-flow.decorator.ts`: the decorator and pipe. It injects
      `getAppwriteSessionServiceToken(connection)`.
- [x] Export from `src/index.ts`. Use in WebSocket and microservice handlers throws a setup error.

Tests: interceptors still run; `@Redirect()` with a cookie; a global pipe sees `Object`; GraphQL with
and without `res`; a named connection; cookie mode without a response throws and leaks no secret; a
Fastify app, since CI runs only Express today (adds `@nestjs/platform-fastify` as a dev dependency).

Changed while building:

- `signOut()` takes `FlowOptions` too. In cookie mode without a response it throws like the others;
  with `{ cookie: false }`, or with `sessionCookieName: false`, it needs no response.
- With `sessionCookieName: false`, a cookie sign-in throws before Appwrite is called. The service
  creates the session first and then fails.
- CI's NestJS 11 job installs `@nestjs/platform-fastify@^11` as well.
- README examples still show `@Req()` and `@Res()` until phase 6.

### Phase 2: limits and cache eviction

- [x] New option `accountLimit: { maxSends, maxSignUps, windowMs } | false`. Defaults: 5 sends per
      email, 20 sign-ups per IP address, 1 hour. Sends also get an IP limit of 5 times `maxSends`.
      Validated like `signInLimit`.
- [x] These count every attempt, not only failures, and answer `429` with `retryAfter`.
- [x] `UserCache.deleteUser(userId)` and `AppwriteAuthService.forgetUser(userId)`, this process only.

Tests: invalid options stop startup; limits are separate per email and per IP address; `forgetUser`
removes every cached credential of that user and nobody else's.

Changed while building:

- `accountLimit` is validated and `AccountLimiter` works, but nothing calls it until phases 3 and 4.
  Its README and changelog entries wait for them.
- The window counting moved to `fixed-windows.ts`, which both limiters use.
- A user lookup that was under way during an eviction is no longer cached. Without this,
  `forgetUser()` and `signOutAllUsers()` could be undone.
- Sign-out and a replacing sign-in evict again after deleting the session, for the same reason.

### Phase 3: email verification and recovery

| Method                                 | Client                    | Notes                                              |
| -------------------------------------- | ------------------------- | -------------------------------------------------- |
| `sendEmailVerification`                | the caller's session      | `401` without one                                  |
| `completeEmailVerification`            | no key                    | then `forgetUser()`                                |
| `sendRecoveryLink`, `sendRecoveryCode` | admin                     | keyless would share one IP limit across all users  |
| `completeRecovery`                     | no key                    | then `forgetUser()`                                |
| `completeRecoveryWithCode`             | admin lookup, then no key | looks up the lower-cased email, needs `users.read` |

- [x] Swallow `user_not_found` and `user_blocked` when sending.
- [x] An unknown email at completion gets the same `401 user_invalid_token` as a wrong code, and
      counts as a failure.
- [x] Codes are limited per account across IP addresses. Errors about the new password, such as
      `user_password_personal_data`, don't count as failures.

Tests: known and unknown emails give identical status, headers and body; no response contains a secret
or user ID; completion calls carry no `X-Appwrite-Key`; cross-origin posts get `403` before any
Appwrite call; with `cacheTtl` on, `@RequireVerifiedEmail()` passes right after verifying.

Changed while building:

- An unknown address is not answered locally. `completeRecoveryWithCode` sends Appwrite a made-up
  user ID, derived from the address with the API key, and maps `user_not_found` and
  `user_invalid_token` to one error. Appwrite checks the new password and applies its rate limit
  before it looks for the user, so a local `401` would have told accounts apart.
- Wrong codes use `signInLimit` with a count of their own, so failed passwords don't block a reset.
- All fields from a request body must be non-blank strings, or the answer is `400`.
- `sendEmailVerification` verifies the caller through `AppwriteAuthService.authenticate()`.
- The two README recipes for these flows still call the SDK directly, until phase 6.

### Phase 4: sign-up and guests

- [x] `signUp`: origin check, limit, `account.create`, then password sign-in. A taken email stays
      `409`. If the second call fails, the account exists and the user can sign in normally.
- [x] `signInAsGuest`: origin check, sign-up limit, anonymous session. Replaces the README recipe at
      line 979, which skips the origin check.

Tests: a `userId` or `labels` field in the body never reaches Appwrite; cross-origin requests create no
account; the previous cookie session is ended.

Changed while building:

- The sign-in after `account.create` doesn't count against `signInLimit`, so earlier failed attempts
  for the address can't block the new account. The password was just set, so nothing is guessed.
- Missing or non-text fields get `400` without using up the sign-up limit.
- `FakeAppwrite` creates accounts.
- The README guest recipe uses `@AuthFlow()` now. The sign-up recipe waits for phase 6.

### Phase 5: passkey sign-in

- [x] `startPasskeySignIn`: admin client. Stores the challenge ID in an `HttpOnly` cookie
      `a_passkey_<projectId>` for 5 minutes, or returns it only when `cookie: false`.
- [x] `completePasskeySignIn`: reads and clears that cookie, ignores `body.challengeId` in cookie mode,
      calls `updatePasskeyToken`, then reuses the token sign-in.
- [x] Forward `Origin` on both calls only when its host is `localhost`.
- [x] Document registering and deleting passkeys with `@AppwriteSession(Account)`. No new API.

Tests: no cookie means `400`; another browser's challenge is refused; a challenge works once; failures
count per IP address; a non-localhost `Origin` is not forwarded.

Changed while building:

- The new session is created straight from Appwrite's token, so the limit on guesses at codes can't
  block a passkey.
- Refused passkeys count toward the sign-in limit of 50 per IP address, shared with other sign-ins.
- In cookie mode, `startPasskeySignIn` returns an empty `challengeId`.
- Registering on `localhost` with another relying party ID needs the `Origin` header added by hand.
  The README says how.

### Phase 6: fake, docs, real server

- [x] `FakeAppwrite`: the new endpoints, built in the phase that needs them, plus `recoveryCode` and
      a way to read the links "sent". It mirrors the decoy user ID for unknown emails. Passkeys accept
      a canned credential; the fake doesn't do WebAuthn.
- [x] README: move every recipe to `@AuthFlow()`, keep one section on the service for middleware, list
      the API key scopes (`sessions.write`, plus `users.read` for recovery codes).
- [x] CHANGELOG entries, including the limiter fix as a security fix.
- [ ] Run each flow once against Appwrite 2.7.0 and 2.7.4 and record the result here. Needs a test
      project with SMTP, and an API key you enter yourself. **Not done means not released as stable.**

To run the real-server check, once for each server version:

1. Create a throwaway project with email sending, and a web platform for `localhost`. Set its passkey
   relying party ID to `localhost`.
2. Copy `.env.example` to `.env.verify` and fill it in. Git ignores that file.
3. Run `npm run build`, then `node --env-file=.env.verify scripts/verify-appwrite.mjs`, and paste the
   emailed links and code when asked.
4. The report lands in `docs/plans/appwrite-<version>.md`.

The script was tried against `FakeAppwrite` only. 13 of its 18 checks pass there; the other 5 need
endpoints or limits the fake doesn't have: creating a user token, deleting users, rate limits and
passkey registration (2 checks). Its software passkey has never been checked by a real server.

Changed while building:

- Sending magic links and email codes isn't a flow method, so the passwordless recipe still uses
  `@AppwriteAdmin()` to send, and says to rate-limit those routes.
- Every other README sign-in example uses `@AuthFlow()`. The middleware section uses the service.
- Removing each rule in turn showed that nothing tested the cross-origin check of `signInWithToken`
  and `signOut`. Tests were added for those, for `userId` in a code reset, for
  `sendEmailVerification` on an unguarded route, and for mail methods returning nothing.

## Known limits

- **Timing:** sending to a known email may take slightly longer than to an unknown one. Not hidden.
  Completing with a code makes the same calls for both.
- **Sign-up** reveals taken emails, because it signs the user in at once.
- **Passkey challenges:** starting a sign-in isn't limited, by Appwrite or the package.
- **Local limits** are per process until the shared store exists. For completions, Appwrite's own
  per-user limit covers all instances, unless the server has `_APP_OPTIONS_ABUSE=disabled`.
- **Lockout:** someone can use up a user's code attempts. The user can wait out the window or use the
  link flow, though Appwrite's own limit applies to that too.
- **Blocked messages:** someone can use up the messages for an email address, so its owner gets no
  recovery email until the window ends.
- **Caches** in other processes keep a user until `auth.cacheTtl` ends.
- **Unknown API key:** clients still get Appwrite's `401 user_unauthorized`, not `502`. Appwrite
  uses the same type for denied file access, so mapping it needs its own decision.

## Not in this plan

Shared Redis store, phone verification, magic-link and email-code sending, MFA recovery codes, LDAP
and ID-token sign-in, and guards for named connections.

## Done when

| Condition                                                                                    | State                                    |
| -------------------------------------------------------------------------------------------- | ---------------------------------------- |
| No README example for these flows uses `@Req()` or `@Res()`, except the middleware section.  | Met. No example uses them at all.        |
| All five rules above have tests that fail when the rule is removed.                          | Met: 27 of 27 removals made a test fail. |
| Existing tests pass without edits, apart from tests that assert the old limiter's internals. | Met.                                     |
| The real-server results are recorded in this file.                                           | **Not met.**                             |
