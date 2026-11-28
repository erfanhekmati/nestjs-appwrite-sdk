import { createHash } from 'node:crypto';
import type { Models } from 'node-appwrite';
import type { AppwriteCredentials } from '../client/request-credentials.js';

/**
 * Remembers verified users for a short time so a busy API does not ask
 * Appwrite about the same session on every request. Keys are hashes of the
 * credentials, never the secrets themselves.
 */
export class UserCache {
  private readonly entries = new Map<string, { user: Models.User; expiresAt: number }>();

  constructor(
    private readonly ttl: number,
    private readonly maxEntries: number,
    private readonly now: () => number = Date.now,
  ) {}

  get enabled(): boolean {
    return this.ttl > 0;
  }

  get(credentials: AppwriteCredentials): Models.User | undefined {
    if (!this.enabled) return undefined;
    const key = UserCache.key(credentials);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.user;
  }

  set(credentials: AppwriteCredentials, user: Models.User): void {
    if (!this.enabled) return;
    const key = UserCache.key(credentials);
    this.entries.delete(key);
    this.entries.set(key, { user, expiresAt: this.now() + this.ttl });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(credentials: AppwriteCredentials): void {
    this.entries.delete(UserCache.key(credentials));
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  private static key(credentials: AppwriteCredentials): string {
    const secret = credentials.type === 'jwt' ? credentials.token : credentials.secret;
    return createHash('sha256').update(`${credentials.type}:${secret}`).digest('hex');
  }
}
