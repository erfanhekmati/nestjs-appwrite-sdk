import {
  type ExecutionContext,
  Inject,
  Injectable,
  type PipeTransform,
  type Type,
  createParamDecorator,
  mixin,
} from '@nestjs/common';
import {
  type AppwriteServiceClass,
  DEFAULT_CONNECTION,
  getAppwriteClientFactoryToken,
} from '../core/appwrite.constants.js';
import { requestFromContext } from '../http/request-context.js';
import type { AppwriteClientFactory } from './appwrite-client.factory.js';
import type { RequestLike } from '../http/request-credentials.js';

const CallerRequest = createParamDecorator(
  (_: unknown, ctx: ExecutionContext) => requestFromContext(ctx)?.request,
);

/** A decorator factory can't inject, so a pipe fetches the connection's client factory. */
function adminServicePipe(service: AppwriteServiceClass, connection: string): Type<PipeTransform> {
  @Injectable()
  class AdminServicePipe implements PipeTransform {
    constructor(
      @Inject(getAppwriteClientFactoryToken(connection))
      private readonly clients: AppwriteClientFactory,
    ) {}

    transform(request: RequestLike | undefined) {
      return new service(this.clients.createAdminClient(request));
    }
  }
  return mixin(AdminServicePipe);
}

/**
 * An SDK service using the API key, built per request so Appwrite records the
 * caller's user agent. With `trustProxy` the IP is sent too, though not every server
 * reads it. Use it as `@AppwriteAdmin(Account) account: Account`.
 *
 * It has the project's rights, not the caller's: no permissions apply and the
 * caller isn't authenticated. Needs no guard.
 */
export function AppwriteAdmin(
  service: AppwriteServiceClass,
  connection: string = DEFAULT_CONNECTION,
): ParameterDecorator {
  return CallerRequest(adminServicePipe(service, connection));
}
