import { type ExecutionContext, NotFoundException, createParamDecorator } from '@nestjs/common';
import { type Models, TablesDB } from 'node-appwrite';
import { isAppwriteId } from '../common/ids.js';
import type { AppwriteServiceClass } from '../core/appwrite.constants.js';
import { isAppwriteException, toHttpException } from '../errors/appwrite-exception.utils.js';
import { requestParam } from '../http/request-context.js';
import { TableRepository } from '../tables/table-repository.js';
import { contextFrom, pendingClientFrom } from './auth-context.js';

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
