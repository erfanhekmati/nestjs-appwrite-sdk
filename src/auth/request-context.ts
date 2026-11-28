import type { ExecutionContext } from '@nestjs/common';
import type { RequestHeaders, RequestLike } from '../client/request-credentials.js';

/** Where the guard reads credentials and stores the auth context for one execution context. */
export interface RequestTarget {
  /** What credentials are read from. */
  request: RequestLike;
  /** Object the auth context is stored on: the HTTP request, or the socket. */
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
 * Finds the incoming request behind an execution context:
 *
 * - HTTP: the request.
 * - GraphQL (`@nestjs/graphql` with Express or Fastify): `context.req`,
 *   `context.request` or `context.reply.request`.
 * - WebSocket: the handshake of a Socket.IO socket, or the upgrade request
 *   of a `ws` socket when it is kept on `socket.request` or `socket.upgradeReq`.
 *
 * Returns `null` for anything else, such as microservices or GraphQL subscriptions.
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
        // An upgrade is a cross-origin risk like a form post (cross-site WebSocket
        // hijacking), so it is checked as an unsafe method.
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
