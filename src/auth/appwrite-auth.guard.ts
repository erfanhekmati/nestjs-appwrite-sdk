import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  type AppwriteAuthContext,
  AppwriteAuthService,
  isMfaPending,
} from './appwrite-auth.service.js';
import { requestFromContext } from './request-context.js';
import type { RequestLike } from '../client/request-credentials.js';
import {
  APPWRITE_LABELS_KEY,
  APPWRITE_OPTIONAL_AUTH_KEY,
  APPWRITE_PENDING_MFA_KEY,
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
 * Authenticates HTTP, GraphQL and WebSocket requests against the default
 * connection. Register as `APP_GUARD` so routes are closed by default.
 *
 * Requirement decorators always apply, even alongside `@Public()`,
 * `@OptionalAuth()` or `@AllowPendingMfa()`. Other transports (microservices)
 * are denied unless public.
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

    // Requirements outrank @Public()/@OptionalAuth(), so a public controller
    // can't expose a restricted handler. @AllowPendingMfa() outranks them too:
    // its routes act on a session, so they always need one.
    const pendingMfa =
      !restricted && !!this.reflector.getAllAndOverride<boolean>(APPWRITE_PENDING_MFA_KEY, targets);
    if (
      !restricted &&
      !pendingMfa &&
      this.reflector.getAllAndOverride<boolean>(APPWRITE_PUBLIC_KEY, targets)
    ) {
      return true;
    }
    const target = requestFromContext(context);
    if (!target) {
      throw new ForbiddenException(
        'AppwriteAuthGuard handles HTTP, GraphQL and WebSocket requests only',
      );
    }
    const check = () =>
      this.check(target.request, target.holder, context, requirements, restricted, pendingMfa);
    if (target.transport !== 'ws') return check();

    // Nest reports non-WsException errors on sockets as "Internal server error".
    // Returning false yields its "Forbidden resource" without depending on
    // @nestjs/websockets.
    try {
      return await check();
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
    pendingMfa: boolean,
  ): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const optional =
      !restricted &&
      !pendingMfa &&
      this.reflector.getAllAndOverride<boolean>(APPWRITE_OPTIONAL_AUTH_KEY, targets);

    let auth: AppwriteAuthContext | null;
    try {
      auth = await this.auth.authenticate(request);
    } catch (error) {
      if (pendingMfa && isMfaPending(error)) {
        const client = this.auth.clients.createClientFromRequest(request);
        setAppwriteAuthContext(holder, null, client ?? undefined);
        return true;
      }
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
