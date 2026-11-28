import type { Client } from 'node-appwrite';

/** Name of the connection used when none is given. */
export const DEFAULT_CONNECTION = 'default';

const PREFIX = 'nestjs-appwrite-sdk';

/**
 * Any Appwrite SDK service class, such as `Users`, `TablesDB` or `Storage`.
 *
 * Typed by shape rather than by `node-appwrite`'s own classes, so the class an
 * app imports (from the CommonJS or the ESM build of `node-appwrite`) is the
 * one that gets constructed and used as the injection token.
 */
export type AppwriteServiceClass<T = object> = new (client: Client) => T;

export function getAppwriteOptionsToken(connection: string = DEFAULT_CONNECTION): string {
  return `${PREFIX}:${connection}:options`;
}

export function getAppwriteClientToken(connection: string = DEFAULT_CONNECTION): string {
  return `${PREFIX}:${connection}:client`;
}

export function getAppwriteClientFactoryToken(connection: string = DEFAULT_CONNECTION): string {
  return `${PREFIX}:${connection}:client-factory`;
}

export function getAppwriteAuthServiceToken(connection: string = DEFAULT_CONNECTION): string {
  return `${PREFIX}:${connection}:auth`;
}

export function getAppwriteSessionServiceToken(connection: string = DEFAULT_CONNECTION): string {
  return `${PREFIX}:${connection}:sessions`;
}

/**
 * Injection token of a service registered with `AppwriteModule.forFeature()`.
 * Services are keyed by class name, so the token is the same whichever copy of
 * `node-appwrite` the class came from.
 */
export function getAppwriteServiceToken(
  service: AppwriteServiceClass,
  connection: string = DEFAULT_CONNECTION,
): string {
  return `${PREFIX}:${connection}:service:${service.name}`;
}

/** Injection token of a table registered with `AppwriteModule.forTables()`. */
export function getAppwriteTableToken(
  databaseId: string,
  tableId: string,
  connection: string = DEFAULT_CONNECTION,
): string {
  return `${PREFIX}:${connection}:table:${databaseId}/${tableId}`;
}
