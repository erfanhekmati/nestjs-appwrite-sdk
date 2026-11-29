import { randomBytes } from 'node:crypto';
import type { Models } from 'node-appwrite';

export class FakeError extends Error {
  constructor(
    readonly status: number,
    readonly type: string,
    message: string,
  ) {
    super(message);
  }
}

export class Redirect {
  constructor(readonly location: string) {}
}

/** A request to the fake, along with who sent it. */
export interface FakeRequest {
  method: string;
  /** Without the `/v1` prefix. */
  path: string;
  url: URL;
  body: Record<string, unknown>;
  /** Whether the project's API key was sent. */
  isAdmin: boolean;
  /** The session secret or JWT that was sent. */
  credential: string | undefined;
  session: Models.Session | undefined;
  user: Models.User | undefined;
}

/** `undefined` answers `204`. */
export type FakeResponse = { status: number; body: unknown } | Redirect | undefined;

export const now = () => new Date().toISOString().replace('Z', '+00:00');
export const id = () => randomBytes(10).toString('hex');
export const ok = (data: unknown, status = 200) => ({ status, body: data });
export const guest = () =>
  new FakeError(
    401,
    'general_unauthorized_scope',
    'User (role: guests) missing scopes (["account"])',
  );

export function routeNotFound(): FakeError {
  return new FakeError(404, 'general_route_not_found', 'Route not found');
}
