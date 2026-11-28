import { Inject } from '@nestjs/common';
import {
  type AppwriteServiceClass,
  getAppwriteAuthServiceToken,
  getAppwriteClientFactoryToken,
  getAppwriteClientToken,
  getAppwriteOptionsToken,
  getAppwriteServiceToken,
  getAppwriteSessionServiceToken,
  getAppwriteTableToken,
} from './appwrite.constants.js';

/**
 * Injects an SDK service registered with `AppwriteModule.forFeature()`.
 * Needed for named connections; on the default connection the class itself
 * works as the token.
 */
export function InjectAppwrite(
  service: AppwriteServiceClass,
  connection?: string,
): PropertyDecorator & ParameterDecorator {
  return Inject(getAppwriteServiceToken(service, connection));
}

/** Injects the connection's shared `Client` (with the API key when configured). */
export function InjectAppwriteClient(connection?: string): PropertyDecorator & ParameterDecorator {
  return Inject(getAppwriteClientToken(connection));
}

/** Injects the connection's `AppwriteClientFactory`. */
export function InjectAppwriteClientFactory(
  connection?: string,
): PropertyDecorator & ParameterDecorator {
  return Inject(getAppwriteClientFactoryToken(connection));
}

/** Injects the connection's `AppwriteAuthService`. */
export function InjectAppwriteAuth(connection?: string): PropertyDecorator & ParameterDecorator {
  return Inject(getAppwriteAuthServiceToken(connection));
}

/** Injects the connection's resolved options. */
export function InjectAppwriteOptions(connection?: string): PropertyDecorator & ParameterDecorator {
  return Inject(getAppwriteOptionsToken(connection));
}

/** Injects the connection's `AppwriteSessionService`. */
export function InjectAppwriteSessions(
  connection?: string,
): PropertyDecorator & ParameterDecorator {
  return Inject(getAppwriteSessionServiceToken(connection));
}

/** Injects a `TableRepository` registered with `AppwriteModule.forTables()`. */
export function InjectTable(
  databaseId: string,
  tableId: string,
  connection?: string,
): PropertyDecorator & ParameterDecorator {
  return Inject(getAppwriteTableToken(databaseId, tableId, connection));
}
