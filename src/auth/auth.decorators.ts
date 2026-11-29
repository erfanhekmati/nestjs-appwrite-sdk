import { type ExecutionContext, SetMetadata, createParamDecorator } from '@nestjs/common';
import 'reflect-metadata';
import { type Client, type Models, TablesDB } from 'node-appwrite';
import { TableRepository } from '../tables/table-repository.js';
import type { AppwriteServiceClass } from '../appwrite.constants.js';
import type { AppwriteAuthContext } from './appwrite-auth.service.js';
import { requestFromContext } from './request-context.js';

export const APPWRITE_PUBLIC_KEY = 'nestjs-appwrite-sdk:public';
export const APPWRITE_OPTIONAL_AUTH_KEY = 'nestjs-appwrite-sdk:optional-auth';
export const APPWRITE_PENDING_MFA_KEY = 'nestjs-appwrite-sdk:pending-mfa';
export const APPWRITE_LABELS_KEY = 'nestjs-appwrite-sdk:labels';
export const APPWRITE_TEAMS_KEY = 'nestjs-appwrite-sdk:teams';
export const APPWRITE_VERIFIED_EMAIL_KEY = 'nestjs-appwrite-sdk:verified-email';

/** Property under which the guard stores the auth context on the request or socket. */
export const APPWRITE_AUTH_CONTEXT = Symbol.for('nestjs-appwrite-sdk:auth-context');
const PENDING_MFA_CLIENT = Symbol.for('nestjs-appwrite-sdk:pending-mfa-client');

export interface TeamRequirement {
  teamId: string;
  /** Any of these roles qualifies. Empty means any confirmed member. */
  roles: string[];
}

/**
 * Skips authentication. Ignored when the handler or its class has a
 * requirement decorator, so a public controller can't expose a restricted route.
 */
export const Public = (): MethodDecorator & ClassDecorator =>
  SetMetadata(APPWRITE_PUBLIC_KEY, true);

/**
 * Authenticates when credentials are valid and continues as a guest otherwise.
 * Ignored, like `@Public()`, when a requirement decorator applies.
 */
export const OptionalAuth = (): MethodDecorator & ClassDecorator =>
  SetMetadata(APPWRITE_OPTIONAL_AUTH_KEY, true);

/**
 * For the routes that finish multi-factor sign-in: also lets in a session whose
 * second factor is pending. Such a request has no user, so only
 * `@AppwriteSession()` has a value.
 *
 * Credentials are still required and the cross-origin check applies, even
 * alongside `@Public()` or `@OptionalAuth()`. Ignored when a requirement
 * decorator applies, since those need a complete sign-in.
 */
export const AllowPendingMfa = (): MethodDecorator & ClassDecorator =>
  SetMetadata(APPWRITE_PENDING_MFA_KEY, true);

/**
 * Like `SetMetadata`, but adds to the list already there. Overwriting it would
 * enforce only one of two stacked requirements, and let a subclass drop its
 * parent's.
 */
function appendRequirement<T>(key: string, requirement: T): MethodDecorator & ClassDecorator {
  return (target: object, _property?: string | symbol, descriptor?: PropertyDescriptor) => {
    const holder: object = descriptor?.value ?? target;
    const existing: T[] = Reflect.getMetadata(key, holder) ?? [];
    Reflect.defineMetadata(key, [...existing, requirement], holder);
  };
}

/** Requires any one of the labels. Every `@RequireLabels()` that applies must pass. */
export const RequireLabels = (...labels: string[]): MethodDecorator & ClassDecorator =>
  appendRequirement(APPWRITE_LABELS_KEY, labels);

/**
 * Requires a confirmed team membership, with any one of `roles` if given.
 * Every `@RequireTeam()` that applies must pass.
 */
export const RequireTeam = (teamId: string, ...roles: string[]): MethodDecorator & ClassDecorator =>
  appendRequirement<TeamRequirement>(APPWRITE_TEAMS_KEY, { teamId, roles });

export const RequireVerifiedEmail = (): MethodDecorator & ClassDecorator =>
  SetMetadata(APPWRITE_VERIFIED_EMAIL_KEY, true);

type RequestWithAuth = {
  [APPWRITE_AUTH_CONTEXT]?: AppwriteAuthContext | null;
  [PENDING_MFA_CLIENT]?: Client;
};

/** `null` for a guest or a pending second factor, `undefined` when the guard did not run. */
export function getAppwriteAuthContext(request: object): AppwriteAuthContext | null | undefined {
  return (request as RequestWithAuth)[APPWRITE_AUTH_CONTEXT];
}

export function setAppwriteAuthContext(
  request: object,
  context: AppwriteAuthContext | null,
  pendingMfaClient?: Client,
): void {
  const holder = request as RequestWithAuth;
  holder[APPWRITE_AUTH_CONTEXT] = context;
  // Always written: a WebSocket keeps its holder from one message to the next.
  holder[PENDING_MFA_CLIENT] = pendingMfaClient;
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

function pendingClientFrom(ctx: ExecutionContext): Client | undefined {
  const holder = requestFromContext(ctx)?.holder as RequestWithAuth | undefined;
  return holder?.[PENDING_MFA_CLIENT];
}

/** The signed-in user, or one field of it: `@CurrentUser('$id')`. `undefined` for guests. */
export const CurrentUser: (field?: keyof Models.User) => ParameterDecorator = createParamDecorator(
  (field: keyof Models.User | undefined, ctx: ExecutionContext) => {
    const user = contextFrom(ctx, 'CurrentUser')?.user;
    return field && user ? user[field] : user;
  },
);

/**
 * A client acting as the signed-in user, or a service built on it:
 * `@AppwriteSession(TablesDB) tables: TablesDB`. `undefined` for guests. On an
 * `@AllowPendingMfa()` route it also acts for a session still owing a factor.
 */
export const AppwriteSession: (service?: AppwriteServiceClass) => ParameterDecorator =
  createParamDecorator((service: AppwriteServiceClass | undefined, ctx: ExecutionContext) => {
    const client = contextFrom(ctx, 'AppwriteSession')?.client ?? pendingClientFrom(ctx);
    return client && service ? new service(client) : client;
  });

/** `null` for guests. */
export const AppwriteAuth = createParamDecorator((_: unknown, ctx: ExecutionContext) =>
  contextFrom(ctx, 'AppwriteAuth'),
);

/** A `TableRepository` acting as the signed-in user. `undefined` for guests. */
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
