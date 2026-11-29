import type { Models } from 'node-appwrite';
import { createMockMembership, createMockSession, createMockUser } from '../mocks.js';
import { FakeError, id, now } from './protocol.js';
import type { FakeEmail } from './types.js';

/** The one-time password that completes any MFA challenge. */
export const MFA_CODE = '123456';
/** The code in every password recovery email that carries one. */
export const RECOVERY_CODE = '654321';

export interface StoredUser {
  user: Models.User;
  password?: string;
}

export interface StoredSession {
  /** The session as Appwrite returns it, without its secret. */
  session: Models.Session;
}

/** The users of a `FakeAppwrite`, with their sessions, tokens, teams and emails. */
export class FakeAccounts {
  readonly emails: FakeEmail[] = [];
  readonly users = new Map<string, StoredUser>();
  /** Keyed by session secret or JWT. */
  readonly credentials = new Map<string, StoredSession>();
  /** Challenge ID to the session that asked for it. */
  readonly challenges = new Map<string, string>();
  /** One-time token secret to user ID. */
  readonly tokens = new Map<string, string>();
  /** The secret that was emailed last, by email type and user ID. */
  private readonly emailed = new Map<string, string>();
  /** Credential ID to user ID. */
  readonly passkeys = new Map<string, string>();
  /** Passkey sign-in challenges that haven't been used. */
  readonly passkeyChallenges = new Set<string>();
  readonly memberships = new Map<string, Models.Membership[]>();

  addUser(user: Partial<Models.User> = {}, options: { password?: string } = {}): Models.User {
    const created = createMockUser({ $id: id(), ...user });
    this.users.set(created.$id, { user: created, password: options.password });
    return created;
  }

  createSession(
    userId: string,
    secret = `session-${id()}`,
    overrides: Partial<Models.Session> = {},
  ): string {
    this.requireUser(userId);
    this.storeSession(secret, userId, overrides);
    return secret;
  }

  createJwt(userId: string, jwt = `${id()}.${id()}.${id()}`): string {
    this.requireUser(userId);
    this.storeSession(jwt, userId);
    return jwt;
  }

  createToken(userId: string, secret = `token-${id()}`): string {
    this.requireUser(userId);
    this.tokens.set(secret, userId);
    return secret;
  }

  addPasskey(userId: string): Record<string, unknown> {
    this.requireUser(userId);
    const credentialId = `passkey-${id()}`;
    this.passkeys.set(credentialId, userId);
    return { id: credentialId, rawId: credentialId, type: 'public-key', response: {} };
  }

  addMembership(
    userId: string,
    teamId: string,
    roles: string[] = [],
    overrides: Partial<Models.Membership> = {},
  ): Models.Membership {
    const membership = createMockMembership({ $id: id(), userId, teamId, roles, ...overrides });
    const list = this.memberships.get(userId) ?? [];
    list.push(membership);
    this.memberships.set(userId, list);
    return membership;
  }

  requireUser(userId: string): Models.User {
    const stored = this.users.get(userId);
    if (!stored) throw new Error(`FakeAppwrite: no user "${userId}". Call addUser() first.`);
    return stored.user;
  }

  requireUserOr404(userId: string): Models.User {
    const stored = this.users.get(userId);
    if (!stored)
      throw new FakeError(404, 'user_not_found', 'User with the requested ID could not be found.');
    return stored.user;
  }

  findByEmail(email: string): StoredUser | undefined {
    return [...this.users.values()].find((stored) => stored.user.email === email);
  }

  /** Records the email, unless there is nobody to send it to. */
  sendEmail(
    type: FakeEmail['type'],
    recipient: Models.User | undefined,
    isAdmin: boolean,
    url: unknown,
  ): Models.Token {
    const userId = recipient?.$id ?? id();
    const secret = type === 'recoveryCode' ? RECOVERY_CODE : `${id()}${id()}`;
    if (recipient) {
      this.emailed.set(`${type}:${userId}`, secret);
      let link: URL | undefined;
      if (type !== 'recoveryCode') {
        link = new URL(String(url));
        link.searchParams.set('userId', userId);
        link.searchParams.set('secret', secret);
      }
      this.emails.push({ type, to: recipient.email, userId, secret, url: link?.toString() });
    }
    // The worst case: a key that is allowed to read the secret back.
    return newToken(userId, isAdmin ? secret : '');
  }

  /** Uses up an emailed secret. */
  redeem(type: FakeEmail['type'], userId: string, secret: unknown): Models.Token {
    if (this.emailed.get(`${type}:${userId}`) !== secret) {
      throw new FakeError(401, 'user_invalid_token', 'Invalid token passed in the request.');
    }
    this.emailed.delete(`${type}:${userId}`);
    return newToken(userId, '');
  }

  newSession(userId: string, provider: string, withSecret: boolean): Models.Session {
    const secret = `session-${id()}`;
    const session = this.storeSession(secret, userId, { provider, factors: [provider] });
    // Appwrite only returns the secret to a server that sent its API key.
    return { ...session, secret: withSecret ? secret : '' };
  }

  reset(): void {
    this.users.clear();
    this.credentials.clear();
    this.challenges.clear();
    this.tokens.clear();
    this.emails.length = 0;
    this.emailed.clear();
    this.passkeys.clear();
    this.passkeyChallenges.clear();
    this.memberships.clear();
  }

  private storeSession(
    secret: string,
    userId: string,
    overrides: Partial<Models.Session> = {},
  ): Models.Session {
    const session = createMockSession({
      $id: id(),
      $createdAt: now(),
      $updatedAt: now(),
      userId,
      expire: new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString(),
      ...overrides,
    });
    this.credentials.set(secret, { session });
    return session;
  }
}

export function newToken(userId: string, secret: string): Models.Token {
  const expire = new Date(Date.now() + 3600 * 1000).toISOString();
  return { $id: id(), $createdAt: now(), userId, secret, expire, phrase: '' };
}
