import type { ExecutionContext } from '@nestjs/common';
import type { Client } from 'node-appwrite';
import { requestFromContext } from '../http/request-context.js';
import type { AppwriteAuthContext } from './appwrite-auth.service.js';

/** Property under which the guard stores the auth context on the request or socket. */
export const APPWRITE_AUTH_CONTEXT = Symbol.for('nestjs-appwrite-sdk:auth-context');
const PENDING_MFA_CLIENT = Symbol.for('nestjs-appwrite-sdk:pending-mfa-client');

type RequestWithAuth = {
  [APPWRITE_AUTH_CONTEXT]?: AppwriteAuthContext | null;
  [PENDING_MFA_CLIENT]?: Client;
};

/** `null` for a guest or a pending second factor, `undefined` when the guard did not run. */
export function getAppwriteAuthContext(request: object): AppwriteAuthContext | null | undefined {
  return (request as RequestWithAuth)[APPWRITE_AUTH_CONTEXT];
}

export function setAppwriteAuthContext(
  request: object,
  context: AppwriteAuthContext | null,
  pendingMfaClient?: Client,
): void {
  const holder = request as RequestWithAuth;
  holder[APPWRITE_AUTH_CONTEXT] = context;
  // Always written: a WebSocket keeps its holder from one message to the next.
  holder[PENDING_MFA_CLIENT] = pendingMfaClient;
}

export function contextFrom(ctx: ExecutionContext, decorator: string): AppwriteAuthContext | null {
  const holder = requestFromContext(ctx)?.holder;
  const auth = holder ? getAppwriteAuthContext(holder) : undefined;
  if (auth === undefined) {
    throw new Error(
      `nestjs-appwrite-sdk: @${decorator}() needs AppwriteAuthGuard on this route (with @UseGuards() or as APP_GUARD).`,
    );
  }
  return auth;
}

export function pendingClientFrom(ctx: ExecutionContext): Client | undefined {
  const holder = requestFromContext(ctx)?.holder as RequestWithAuth | undefined;
  return holder?.[PENDING_MFA_CLIENT];
}
