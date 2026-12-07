---
name: nestjs-appwrite-sdk
description: Use when integrating nestjs-appwrite-sdk into a NestJS application, writing Appwrite-backed routes, choosing user or admin clients, or testing those integrations.
---

# Using nestjs-appwrite-sdk

Check the installed package version, peer dependencies and README before choosing an API. In a consuming app these live under `node_modules/nestjs-appwrite-sdk/`. For a chat without filesystem access, request the installed version and relevant README excerpt if the signature is uncertain.

## Set up the connection

- Register `AppwriteModule.forRoot({ endpoint, projectId, apiKey })` once for the default connection. Read values from server configuration. Use `forRootAsync` when configuration comes from an injected provider.
- Import Nest integration classes and decorators from `nestjs-appwrite-sdk`. Import SDK service classes, `Models`, `ID` and `Query` from `node-appwrite`. Keep service classes used as injection tokens available at runtime.
- Register `AppwriteAuthGuard` as an `APP_GUARD` for an application with protected-by-default routes, or apply it to the relevant controller or handler. The guard populates the authentication context consumed by the user decorators. Register `AppwriteExceptionFilter` as an `APP_FILTER` when the app needs the package's HTTP error mapping.

## Choose whose permissions apply

For an authenticated user's operation, use a handler parameter such as `@AppwriteSession(Account)` or `@UserTable(databaseId, tableId)`. For example, with the auth guard installed and a table named `notes` in database `main`:

```ts
import { Controller, Get } from '@nestjs/common';
import { PageQuery, type TableRepository, UserTable } from 'nestjs-appwrite-sdk';
import type { Models } from 'node-appwrite';

type Note = Models.Row & { title: string };

@Controller('notes')
export class NotesController {
  @Get()
  list(@UserTable('main', 'notes') notes: TableRepository<Note>, @PageQuery() page: string[]) {
    return notes.list(page);
  }
}
```

For private rows, enable row security in Appwrite, check the table's grants, and use `ownerPermissions(userId)` when creating a row for its owner. Take the owner ID from `@CurrentUser('$id')`. A table-wide read grant can expose rows even when row grants are restrictive.

For administrative jobs, inject the SDK service registered by `AppwriteModule.forFeature([ServiceClass])`. It uses the connection's project credentials. A protected HTTP route still needs authorization for any privileged operation it exposes. Keep the API key on the server.

## Handle sessions and integrations

- For server-side sign-in and recovery, use `@AuthFlow() flow: AppwriteAuthFlow`. A password sign-in handler can return `flow.signInWithPassword({ email, password })`. Mark the sign-in endpoint `@Public()` when using a global guard. Let the flow manage the session cookie.
- For webhooks, preserve the raw request body and follow the README's **Webhooks** section for signature verification, including the configured public webhook URL.
- For unit tests, import `AppwriteTestingModule` from `nestjs-appwrite-sdk/testing`. Use `FakeAppwrite` from the same entry point when a test needs supported Appwrite HTTP behavior on localhost.
- For health checks and Redis-backed limits, consult the **Health checks** and **Sharing limits between instances** sections. Their entry points are `nestjs-appwrite-sdk/health` and `nestjs-appwrite-sdk/redis`.

Use the package README's **Database**, **Transactions**, **File storage**, and **Multiple projects** sections for feature-specific examples. Check exact option names against the installed declarations and type-check the consuming app after adapting an example.
