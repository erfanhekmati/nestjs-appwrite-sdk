import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { RequestLike } from '../client/request-credentials.js';
import { type AppwriteAuthContext, AppwriteAuthService } from './appwrite-auth.service.js';
import {
  APPWRITE_LABELS_KEY,
  APPWRITE_OPTIONAL_AUTH_KEY,
  APPWRITE_PUBLIC_KEY,
  APPWRITE_TEAMS_KEY,
  APPWRITE_VERIFIED_EMAIL_KEY,
  type TeamRequirement,
  setAppwriteAuthContext,
} from './auth.decorators.js';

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
 * It handles HTTP requests only and denies other contexts (WebSocket,
 * microservices) unless they are `@Public()`. It uses the default connection.
 */
@Injectable()
export class AppwriteAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AppwriteAuthService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(APPWRITE_PUBLIC_KEY, targets)) {
      return true;
    }
    if (context.getType() !== 'http') {
      throw new ForbiddenException('AppwriteAuthGuard only handles HTTP requests');
    }

    const request = context.switchToHttp().getRequest<RequestLike>();
    const optional = this.reflector.getAllAndOverride<boolean>(APPWRITE_OPTIONAL_AUTH_KEY, targets);

    let auth: AppwriteAuthContext | null;
    try {
      auth = await this.auth.authenticate(request);
    } catch (error) {
      if (optional && error instanceof UnauthorizedException) auth = null;
      else throw error;
    }

    if (!auth) {
      if (!optional) throw new UnauthorizedException('Sign in to continue');
      setAppwriteAuthContext(request, null);
      return true;
    }

    await this.authorize(auth, context);
    setAppwriteAuthContext(request, auth);
    return true;
  }

  private async authorize(auth: AppwriteAuthContext, context: ExecutionContext): Promise<void> {
    const targets = [context.getHandler(), context.getClass()];

    if (this.reflector.getAllAndOverride<boolean>(APPWRITE_VERIFIED_EMAIL_KEY, targets)) {
      if (!auth.user.emailVerification) {
        throw new ForbiddenException('Verify your email address to continue');
      }
    }

    const labelSets = this.reflector.getAllAndMerge<string[][]>(APPWRITE_LABELS_KEY, targets) ?? [];
    for (const labels of labelSets) {
      if (labels.length && !labels.some((label) => auth.user.labels.includes(label))) {
        throw new ForbiddenException('You do not have access to this resource');
      }
    }

    const teams =
      this.reflector.getAllAndMerge<TeamRequirement[]>(APPWRITE_TEAMS_KEY, targets) ?? [];
    if (teams.length) {
      const memberships = await auth.memberships();
      for (const { teamId, roles } of teams) {
        const ok = memberships.some(
          (m) =>
            m.teamId === teamId &&
            m.confirm &&
            (roles.length === 0 || m.roles.some((role) => roles.includes(role))),
        );
        if (!ok) throw new ForbiddenException('You do not have access to this resource');
      }
    }
  }
}
