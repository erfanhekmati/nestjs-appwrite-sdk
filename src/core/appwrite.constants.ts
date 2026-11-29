import type { Client } from 'node-appwrite';

export const DEFAULT_CONNECTION = 'default';

const PREFIX = 'nestjs-appwrite-sdk';

/**
 * Any SDK service class. Structural, so classes from either node-appwrite
 * build (CommonJS or ESM) are accepted.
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

/** Keyed by class name, so both node-appwrite builds map to one token. */
export function getAppwriteServiceToken(
  service: AppwriteServiceClass,
  connection: string = DEFAULT_CONNECTION,
): string {
  return `${PREFIX}:${connection}:service:${service.name}`;
}

export function getAppwriteTableToken(
  databaseId: string,
  tableId: string,
  connection: string = DEFAULT_CONNECTION,
): string {
  return `${PREFIX}:${connection}:table:${databaseId}/${tableId}`;
}
