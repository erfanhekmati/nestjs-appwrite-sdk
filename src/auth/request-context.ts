import type { ExecutionContext } from '@nestjs/common';
import type { RequestHeaders, RequestLike } from '../client/request-credentials.js';
import type { ResponseLike } from '../session/cookies.js';

export interface RequestTarget {
  request: RequestLike;
  /** Where the auth context is stored: the request, or the socket for WebSockets. */
  holder: object;
  transport: 'http' | 'graphql' | 'ws';
}

type Maybe<T> = T | undefined | null;

interface SocketLike {
  handshake?: { headers?: RequestHeaders; address?: string; query?: Record<string, unknown> };
  request?: { headers?: RequestHeaders; socket?: { remoteAddress?: string } };
  upgradeReq?: { headers?: RequestHeaders; socket?: { remoteAddress?: string } };
}

/**
 * Resolves the underlying request without depending on `@nestjs/graphql` or
 * `@nestjs/websockets`. `null` for microservices and GraphQL subscriptions.
 */
export function requestFromContext(context: ExecutionContext): RequestTarget | null {
  const type = context.getType<string>();

  if (type === 'http') {
    const request = context.switchToHttp().getRequest<Maybe<RequestLike>>();
    return request?.headers ? { request, holder: request, transport: 'http' } : null;
  }

  if (type === 'graphql') {
    const gql =
      context.getArgByIndex<
        Maybe<{ req?: RequestLike; request?: RequestLike; reply?: { request?: RequestLike } }>
      >(2);
    const request = gql?.req ?? gql?.request ?? gql?.reply?.request;
    return request?.headers ? { request, holder: request, transport: 'graphql' } : null;
  }

  if (type === 'ws') {
    const socket = context.switchToWs().getClient<Maybe<SocketLike & object>>();
    if (!socket) return null;
    if (socket.handshake?.headers) {
      return {
        // Treated as an unsafe method so the CSRF check covers cross-site
        // WebSocket hijacking.
        request: {
          headers: socket.handshake.headers,
          method: 'WEBSOCKET',
          ip: socket.handshake.address,
          query: socket.handshake.query,
        },
        holder: socket,
        transport: 'ws',
      };
    }
    const upgrade = socket.request ?? socket.upgradeReq;
    if (upgrade?.headers) {
      return {
        request: {
          headers: upgrade.headers,
          method: 'WEBSOCKET',
          ip: upgrade.socket?.remoteAddress,
        },
        holder: socket,
        transport: 'ws',
      };
    }
  }

  return null;
}

/**
 * The response of an HTTP route or GraphQL resolver. `null` for other transports,
 * and for a GraphQL context that has neither `res` nor `reply`.
 */
export function responseFromContext(context: ExecutionContext): ResponseLike | null {
  const type = context.getType<string>();
  if (type === 'http') {
    return context.switchToHttp().getResponse<Maybe<ResponseLike>>() ?? null;
  }
  if (type === 'graphql') {
    const gql = context.getArgByIndex<Maybe<{ res?: ResponseLike; reply?: ResponseLike }>>(2);
    return gql?.res ?? gql?.reply ?? null;
  }
  return null;
}

/**
 * A value the caller put in the request: a route parameter (HTTP), a top-level
 * argument (GraphQL) or a field of the message (WebSocket).
 *
 * @throws Error when an HTTP route has no such parameter, which is a setup mistake
 */
export function requestParam(context: ExecutionContext, name: string, decorator: string): unknown {
  const type = context.getType<string>();
  const source: unknown =
    type === 'http'
      ? context.switchToHttp().getRequest<{ params?: unknown }>().params
      : type === 'graphql'
        ? context.getArgByIndex(1)
        : context.switchToWs().getData();
  if (typeof source === 'object' && source !== null && Object.hasOwn(source, name)) {
    return (source as Record<string, unknown>)[name];
  }
  if (type === 'http') {
    throw new Error(`nestjs-appwrite-sdk: @${decorator}() found no ":${name}" in the route.`);
  }
  return undefined;
}
