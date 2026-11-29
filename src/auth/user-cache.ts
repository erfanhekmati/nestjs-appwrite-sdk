import { createHash } from 'node:crypto';
import type { Models } from 'node-appwrite';
import type { AppwriteCredentials } from '../client/request-credentials.js';

/** TTL cache of verified users, keyed by a hash of the credentials, never the secret. */
export class UserCache {
  private readonly entries = new Map<string, { user: Models.User; expiresAt: number }>();
  private evicted = 0;

  constructor(
    private readonly ttl: number,
    private readonly maxEntries: number,
    private readonly now: () => number = Date.now,
  ) {}

  get enabled(): boolean {
    return this.ttl > 0;
  }

  /** Changes with every eviction. Read it before fetching a user, and pass it to `set()`. */
  get evictions(): number {
    return this.evicted;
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

  set(credentials: AppwriteCredentials, user: Models.User, since = this.evicted): void {
    // An eviction during the fetch may have been about this very user.
    if (!this.enabled || since !== this.evicted) return;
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
    this.evicted++;
    this.discard(credentials);
  }

  /** Every entry of the user, whichever credentials it came from. */
  deleteUser(userId: string): void {
    this.evicted++;
    for (const [key, entry] of this.entries) {
      if (entry.user.$id === userId) this.entries.delete(key);
    }
  }

  /**
   * `delete()` for credentials Appwrite refused. Anyone can send those, so they
   * must not stop other lookups from being cached.
   */
  discard(credentials: AppwriteCredentials): void {
    this.entries.delete(UserCache.key(credentials));
  }

  clear(): void {
    this.evicted++;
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
