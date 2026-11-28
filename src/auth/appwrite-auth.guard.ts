import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { type AppwriteAuthContext, AppwriteAuthService } from './appwrite-auth.service.js';
import { requestFromContext } from './request-context.js';
import type { RequestLike } from '../client/request-credentials.js';
import {
  APPWRITE_LABELS_KEY,
  APPWRITE_OPTIONAL_AUTH_KEY,
  APPWRITE_PUBLIC_KEY,
  APPWRITE_TEAMS_KEY,
  APPWRITE_VERIFIED_EMAIL_KEY,
  type TeamRequirement,
  setAppwriteAuthContext,
} from './auth.decorators.js';

interface Requirements {
  verifiedEmail: boolean;
  labelSets: string[][];
  teams: TeamRequirement[];
}

/**
 * Verifies the Appwrite session or JWT on each request and stores the user
 * for `@CurrentUser()`, `@AppwriteSession()` and `@AppwriteAuth()`.
 *
 * Register it globally so no route is left open by accident, and mark the
 * open ones with `@Public()`:
 *
 * ```ts
 * providers: [{ provide: APP_GUARD, useClass: AppwriteAuthGuard }]
 * ```
 *
 * `@RequireLabels()`, `@RequireTeam()` and `@RequireVerifiedEmail()` always
 * apply, on the handler or the class: a route with any of them needs a
 * signed-in user who meets them, even when it is also `@Public()` or
 * `@OptionalAuth()`.
 *
 * It handles HTTP, GraphQL (Express or Fastify driver) and WebSocket
 * (Socket.IO, or `ws` with the upgrade request kept on the socket) and denies
 * other contexts, such as microservices, unless they are `@Public()`. On
 * sockets it reads the handshake and stores the user on the socket; a denied
 * message gets Nest's "Forbidden resource" error. It uses the default connection.
 */
@Injectable()
export class AppwriteAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AppwriteAuthService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const requirements = this.requirementsOf(targets);
    const restricted =
      requirements.verifiedEmail ||
      requirements.labelSets.length > 0 ||
      requirements.teams.length > 0;

    // A requirement anywhere on the route outranks @Public() and @OptionalAuth(),
    // so a public controller with one admin handler cannot leak that handler.
    if (!restricted && this.reflector.getAllAndOverride<boolean>(APPWRITE_PUBLIC_KEY, targets)) {
      return true;
    }
    const target = requestFromContext(context);
    if (!target) {
      throw new ForbiddenException(
        'AppwriteAuthGuard handles HTTP, GraphQL and WebSocket requests only',
      );
    }
    if (target.transport !== 'ws')
      return this.check(target.request, target.holder, context, requirements, restricted);

    // Nest turns any error other than WsException into "Internal server error" on
    // sockets, and this package does not depend on @nestjs/websockets. Returning
    // false makes Nest answer with its own "Forbidden resource" WsException.
    try {
      return await this.check(target.request, target.holder, context, requirements, restricted);
    } catch (error) {
      if (error instanceof UnauthorizedException || error instanceof ForbiddenException)
        return false;
      throw error;
    }
  }

  private async check(
    request: RequestLike,
    holder: object,
    context: ExecutionContext,
    requirements: Requirements,
    restricted: boolean,
  ): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const optional =
      !restricted && this.reflector.getAllAndOverride<boolean>(APPWRITE_OPTIONAL_AUTH_KEY, targets);

    let auth: AppwriteAuthContext | null;
    try {
      auth = await this.auth.authenticate(request);
    } catch (error) {
      if (optional && error instanceof UnauthorizedException) auth = null;
      else throw error;
    }

    if (!auth) {
      if (!optional) throw new UnauthorizedException('Sign in to continue');
      setAppwriteAuthContext(holder, null);
      return true;
    }

    await this.authorize(auth, requirements);
    setAppwriteAuthContext(holder, auth);
    return true;
  }

  private requirementsOf(targets: Function[]): Requirements {
    return {
      verifiedEmail: !!this.reflector.getAllAndOverride<boolean>(
        APPWRITE_VERIFIED_EMAIL_KEY,
        targets,
      ),
      labelSets: (
        this.reflector.getAllAndMerge<string[][]>(APPWRITE_LABELS_KEY, targets) ?? []
      ).filter((labels) => labels.length > 0),
      teams: this.reflector.getAllAndMerge<TeamRequirement[]>(APPWRITE_TEAMS_KEY, targets) ?? [],
    };
  }

  private async authorize(auth: AppwriteAuthContext, requirements: Requirements): Promise<void> {
    if (requirements.verifiedEmail && !auth.user.emailVerification) {
      throw new ForbiddenException('Verify your email address to continue');
    }

    for (const labels of requirements.labelSets) {
      if (!labels.some((label) => auth.user.labels.includes(label))) {
        throw new ForbiddenException('You do not have access to this resource');
      }
    }

    if (requirements.teams.length) {
      const memberships = await auth.memberships();
      for (const { teamId, roles } of requirements.teams) {
        const ok = memberships.some(
          (m) =>
            m.teamId === teamId &&
            m.userId === auth.user.$id &&
            m.confirm &&
            (roles.length === 0 || m.roles.some((role) => roles.includes(role))),
        );
        if (!ok) throw new ForbiddenException('You do not have access to this resource');
      }
    }
  }
}
