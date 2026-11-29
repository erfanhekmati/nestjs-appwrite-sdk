import {
  type ExecutionContext,
  Inject,
  Injectable,
  type PipeTransform,
  type Type,
  createParamDecorator,
  mixin,
} from '@nestjs/common';
import { DEFAULT_CONNECTION, getAppwriteSessionServiceToken } from '../core/appwrite.constants.js';
import { requestFromContext, responseFromContext } from '../http/request-context.js';
import type { RequestLike } from '../http/request-credentials.js';
import type { AppwriteSessionService } from './appwrite-session.service.js';
import { bindAuthFlow } from './auth-flow.js';
import type { ResponseLike } from '../http/cookies.js';

interface FlowTarget {
  request: RequestLike;
  response: ResponseLike | null;
}

const CallerTarget = createParamDecorator((_: unknown, ctx: ExecutionContext): FlowTarget => {
  const target = requestFromContext(ctx);
  // A socket has no response to set cookies on, and no sign-in to start from.
  if (!target || target.transport === 'ws') {
    throw new Error(
      'nestjs-appwrite-sdk: @AuthFlow() works in HTTP routes and GraphQL queries and mutations only.',
    );
  }
  return { request: target.request, response: responseFromContext(ctx) };
});

/** A decorator factory can't inject, so a pipe fetches the connection's session service. */
function authFlowPipe(connection: string): Type<PipeTransform> {
  @Injectable()
  class AuthFlowPipe implements PipeTransform {
    constructor(
      @Inject(getAppwriteSessionServiceToken(connection))
      private readonly sessions: AppwriteSessionService,
    ) {}

    transform({ request, response }: FlowTarget) {
      return bindAuthFlow(this.sessions, request, response);
    }
  }
  return mixin(AuthFlowPipe);
}

/**
 * Sign-in and sign-out for the current request, without `@Req()` or `@Res()`:
 * `@AuthFlow() flow: AppwriteAuthFlow`. Import the type with `type`, as
 * TypeScript requires for a decorated parameter.
 *
 * It authenticates nobody, so mark sign-in routes `@Public()`. Make GraphQL
 * sign-ins mutations: the cross-origin check skips `GET` requests.
 */
export function AuthFlow(connection: string = DEFAULT_CONNECTION): ParameterDecorator {
  return CallerTarget(authFlowPipe(connection));
}
