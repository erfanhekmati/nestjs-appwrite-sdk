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

/** Needed for named connections; on the default one, inject by class. */
export function InjectAppwrite(
  service: AppwriteServiceClass,
  connection?: string,
): PropertyDecorator & ParameterDecorator {
  return Inject(getAppwriteServiceToken(service, connection));
}

/** The connection's shared client, carrying the API key when configured. */
export function InjectAppwriteClient(connection?: string): PropertyDecorator & ParameterDecorator {
  return Inject(getAppwriteClientToken(connection));
}

export function InjectAppwriteClientFactory(
  connection?: string,
): PropertyDecorator & ParameterDecorator {
  return Inject(getAppwriteClientFactoryToken(connection));
}

export function InjectAppwriteAuth(connection?: string): PropertyDecorator & ParameterDecorator {
  return Inject(getAppwriteAuthServiceToken(connection));
}

export function InjectAppwriteOptions(connection?: string): PropertyDecorator & ParameterDecorator {
  return Inject(getAppwriteOptionsToken(connection));
}

export function InjectAppwriteSessions(
  connection?: string,
): PropertyDecorator & ParameterDecorator {
  return Inject(getAppwriteSessionServiceToken(connection));
}

export function InjectTable(
  databaseId: string,
  tableId: string,
  connection?: string,
): PropertyDecorator & ParameterDecorator {
  return Inject(getAppwriteTableToken(databaseId, tableId, connection));
}
