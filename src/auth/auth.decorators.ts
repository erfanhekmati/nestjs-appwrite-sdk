import {
  type ExecutionContext,
  NotFoundException,
  SetMetadata,
  createParamDecorator,
} from '@nestjs/common';
import 'reflect-metadata';
import { type Client, type Models, TablesDB } from 'node-appwrite';
import { TableRepository } from '../tables/table-repository.js';
import type { AppwriteServiceClass } from '../core/appwrite.constants.js';
import type { AppwriteAuthContext } from './appwrite-auth.service.js';
import { requestFromContext, requestParam } from '../http/request-context.js';
import { isAppwriteException, toHttpException } from '../errors/appwrite-exception.utils.js';
import { isAppwriteId } from '../common/ids.js';

export const APPWRITE_PUBLIC_KEY = 'nestjs-appwrite-sdk:public';
export const APPWRITE_OPTIONAL_AUTH_KEY = 'nestjs-appwrite-sdk:optional-auth';
export const APPWRITE_PENDING_MFA_KEY = 'nestjs-appwrite-sdk:pending-mfa';
export const APPWRITE_LABELS_KEY = 'nestjs-appwrite-sdk:labels';
export const APPWRITE_TEAMS_KEY = 'nestjs-appwrite-sdk:teams';
export const APPWRITE_VERIFIED_EMAIL_KEY = 'nestjs-appwrite-sdk:verified-email';
export const APPWRITE_TEAM_PARAMS_KEY = 'nestjs-appwrite-sdk:team-params';
export const APPWRITE_DENY_ANONYMOUS_KEY = 'nestjs-appwrite-sdk:deny-anonymous';
export const APPWRITE_RECENT_SIGN_IN_KEY = 'nestjs-appwrite-sdk:recent-sign-in';

/** Property under which the guard stores the auth context on the request or socket. */
export const APPWRITE_AUTH_CONTEXT = Symbol.for('nestjs-appwrite-sdk:auth-context');
const PENDING_MFA_CLIENT = Symbol.for('nestjs-appwrite-sdk:pending-mfa-client');

export interface TeamRequirement {
  teamId: string;
  /** Any of these roles qualifies. Empty means any confirmed member. */
  roles: string[];
}

export interface TeamParamRequirement {
  /** Name of the route parameter, GraphQL argument or message field holding the team ID. */
  param: string;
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

/**
 * Like `@RequireTeam()`, for a team named by the request: `param` is a route
 * parameter (HTTP), a top-level argument (GraphQL) or a field of the message
 * (WebSocket). The caller chooses that value, so the handler must act on this
 * same one, and rows still need their own permissions.
 */
export function RequireTeamFromParam(
  param: string,
  ...roles: string[]
): MethodDecorator & ClassDecorator {
  if (!param) {
    throw new Error('nestjs-appwrite-sdk: @RequireTeamFromParam() needs a parameter name.');
  }
  return appendRequirement<TeamParamRequirement>(APPWRITE_TEAM_PARAMS_KEY, { param, roles });
}

/**
 * Refuses anonymous accounts: those with no email or phone whose session is
 * anonymous, or can't be read.
 */
export const DenyAnonymous = (): MethodDecorator & ClassDecorator =>
  SetMetadata(APPWRITE_DENY_ANONYMOUS_KEY, true);

/**
 * Requires a session created within the last `minutes`; the strictest limit that
 * applies wins. JWTs are refused, as they don't show when the user signed in.
 */
export function RequireRecentSignIn(options: {
  minutes: number;
}): MethodDecorator & ClassDecorator {
  const { minutes } = options;
  // A limit such as NaN would otherwise surface only when a request arrives.
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new Error('nestjs-appwrite-sdk: @RequireRecentSignIn() needs a positive "minutes".');
  }
  return appendRequirement(APPWRITE_RECENT_SIGN_IN_KEY, minutes);
}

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

interface RowTarget {
  databaseId: string;
  tableId: string;
  param: string;
}

/**
 * The row whose ID is in the request, read with the user's permissions:
 * `@UserRow('main', 'notes') note: Note`. `param` names a route parameter,
 * GraphQL argument or message field. A row the user can't see gives `404`.
 * `undefined` for guests.
 */
export function UserRow(databaseId: string, tableId: string, param = 'id'): ParameterDecorator {
  if (!databaseId || !tableId || !param) {
    throw new Error(
      'nestjs-appwrite-sdk: @UserRow() needs a databaseId, a tableId and a parameter name.',
    );
  }
  return UserRowDecorator({ databaseId, tableId, param });
}

const UserRowDecorator = createParamDecorator(
  async ({ databaseId, tableId, param }: RowTarget, ctx: ExecutionContext) => {
    const client = contextFrom(ctx, 'UserRow')?.client;
    if (!client) return undefined;
    const rowId = requestParam(ctx, param, 'UserRow');
    if (!isAppwriteId(rowId)) {
      // Answers as Appwrite does for a row that doesn't exist.
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        message: 'Row with the requested ID could not be found.',
        appwriteType: 'row_not_found',
      });
    }
    try {
      return await new TablesDB(client).getRow({ databaseId, tableId, rowId });
    } catch (error) {
      // Mapped here so a missing row is a 404 without AppwriteExceptionFilter.
      throw isAppwriteException(error) ? toHttpException(error) : error;
    }
  },
);
