import { type ExecutionContext, SetMetadata, createParamDecorator } from '@nestjs/common';
import { type Models, TablesDB } from 'node-appwrite';
import { TableRepository } from '../tables/table-repository.js';
import type { AppwriteServiceClass } from '../appwrite.constants.js';
import type { AppwriteAuthContext } from './appwrite-auth.service.js';
import { requestFromContext } from './request-context.js';

export const APPWRITE_PUBLIC_KEY = 'nestjs-appwrite-sdk:public';
export const APPWRITE_OPTIONAL_AUTH_KEY = 'nestjs-appwrite-sdk:optional-auth';
export const APPWRITE_LABELS_KEY = 'nestjs-appwrite-sdk:labels';
export const APPWRITE_TEAMS_KEY = 'nestjs-appwrite-sdk:teams';
export const APPWRITE_VERIFIED_EMAIL_KEY = 'nestjs-appwrite-sdk:verified-email';

/** Where the guard stores the auth context on the request. */
export const APPWRITE_AUTH_CONTEXT = Symbol.for('nestjs-appwrite-sdk:auth-context');

export interface TeamRequirement {
  teamId: string;
  /** Roles that qualify. Empty means any confirmed member. */
  roles: string[];
}

/**
 * Lets a route through `AppwriteAuthGuard` without checking credentials.
 *
 * Ignored when the handler or its class also has `@RequireLabels()`,
 * `@RequireTeam()` or `@RequireVerifiedEmail()`: those always need a
 * signed-in user who meets them.
 */
export const Public = (): MethodDecorator & ClassDecorator =>
  SetMetadata(APPWRITE_PUBLIC_KEY, true);

/**
 * Signs the user in when the request has valid credentials, and lets it
 * through as a guest when it has none or they are invalid.
 * `@CurrentUser()` is then `undefined` for guests.
 *
 * Like `@Public()`, it is ignored on routes with a requirement decorator.
 */
export const OptionalAuth = (): MethodDecorator & ClassDecorator =>
  SetMetadata(APPWRITE_OPTIONAL_AUTH_KEY, true);

/**
 * Requires one of these user labels (set with `users.updateLabels()`).
 * Several `@RequireLabels()` on a class and its handler must all be met.
 */
export const RequireLabels = (...labels: string[]): MethodDecorator & ClassDecorator =>
  SetMetadata(APPWRITE_LABELS_KEY, [labels]);

/**
 * Requires a confirmed membership of a team, optionally with one of the
 * given roles. Several `@RequireTeam()` on a class and its handler must all be met.
 */
export const RequireTeam = (teamId: string, ...roles: string[]): MethodDecorator & ClassDecorator =>
  SetMetadata(APPWRITE_TEAMS_KEY, [{ teamId, roles } satisfies TeamRequirement]);

/** Requires a verified email address. */
export const RequireVerifiedEmail = (): MethodDecorator & ClassDecorator =>
  SetMetadata(APPWRITE_VERIFIED_EMAIL_KEY, true);

type RequestWithAuth = { [APPWRITE_AUTH_CONTEXT]?: AppwriteAuthContext | null };

/** The auth context the guard stored on a request: `null` for a guest, `undefined` if the guard did not run. */
export function getAppwriteAuthContext(request: object): AppwriteAuthContext | null | undefined {
  return (request as RequestWithAuth)[APPWRITE_AUTH_CONTEXT];
}

export function setAppwriteAuthContext(request: object, context: AppwriteAuthContext | null): void {
  (request as RequestWithAuth)[APPWRITE_AUTH_CONTEXT] = context;
}

function contextFrom(ctx: ExecutionContext, decorator: string): AppwriteAuthContext | null {
  const holder = requestFromContext(ctx)?.holder;
  const auth = holder ? getAppwriteAuthContext(holder) : undefined;
  if (auth === undefined) {
    throw new Error(
      `nestjs-appwrite-sdk: @${decorator}() needs AppwriteAuthGuard on this route (with @UseGuards() or as APP_GUARD).`,
    );
  }
  return auth;
}

/**
 * The signed-in Appwrite user, or one of its fields: `@CurrentUser('$id') id: string`.
 * `undefined` for guests on `@OptionalAuth()` routes.
 */
export const CurrentUser: (field?: keyof Models.User) => ParameterDecorator = createParamDecorator(
  (field: keyof Models.User | undefined, ctx: ExecutionContext) => {
    const user = contextFrom(ctx, 'CurrentUser')?.user;
    return field && user ? user[field] : user;
  },
);

/**
 * A `Client` acting as the signed-in user, so Appwrite applies that user's
 * permissions. Pass a service class to get that service built on the client:
 *
 * ```ts
 * list(@AppwriteSession(TablesDB) tables: TablesDB) {}
 * raw(@AppwriteSession() client: Client) {}
 * ```
 *
 * `undefined` for guests on `@OptionalAuth()` routes.
 */
export const AppwriteSession: (service?: AppwriteServiceClass) => ParameterDecorator =
  createParamDecorator((service: AppwriteServiceClass | undefined, ctx: ExecutionContext) => {
    const client = contextFrom(ctx, 'AppwriteSession')?.client;
    return client && service ? new service(client) : client;
  });

/** The full `AppwriteAuthContext`, or `null` for guests on `@OptionalAuth()` routes. */
export const AppwriteAuth = createParamDecorator((_: unknown, ctx: ExecutionContext) =>
  contextFrom(ctx, 'AppwriteAuth'),
);

/**
 * A `TableRepository` acting as the signed-in user, so Appwrite applies the
 * user's row permissions: `list(@UserTable('main', 'notes') notes: TableRepository<Note>)`.
 * `undefined` for guests on `@OptionalAuth()` routes.
 */
export const UserTable: (databaseId: string, tableId: string) => ParameterDecorator = (
  databaseId,
  tableId,
) => UserTableDecorator({ databaseId, tableId });

const UserTableDecorator = createParamDecorator(
  (table: { databaseId: string; tableId: string }, ctx: ExecutionContext) => {
    const client = contextFrom(ctx, 'UserTable')?.client;
    return client
      ? new TableRepository(new TablesDB(client), table.databaseId, table.tableId)
      : undefined;
  },
);
