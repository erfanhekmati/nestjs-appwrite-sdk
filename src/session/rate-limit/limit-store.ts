/** One of the counts an attempt adds to. */
export interface LimitCounter {
  /** What is counted, such as `my-project:sign-in:address`. Safe to put in a key. */
  group: string;
  /** Who it is counted for, as a SHA-256 hash of the address or account. */
  key: string;
  /** The counter is full at this count. */
  max: number;
  /** How long a count lasts, from the first one. */
  windowMs: number;
}

export type LimitResult =
  | { allowed: false; retryAfterMs: number }
  /** `windows` has the ID of the window each counter was counted in, in order. */
  | { allowed: true; windows: string[] };

/**
 * Keeps the counts behind `signInLimit` and `accountLimit`. In memory by default;
 * `RedisLimitStore` shares them between instances.
 *
 * A method that rejects is handled as `limitStoreFailure` says, so it should
 * reject soon rather than wait for a server to come back.
 */
export interface LimitStore {
  /**
   * Counts one on every counter, or on none when one of them is full. It has to
   * be atomic, or attempts made in parallel all pass the check.
   *
   * A window starts at its first count and ends `windowMs` later, whatever is
   * counted meanwhile.
   */
  count(counters: LimitCounter[]): Promise<LimitResult>;
  /** Undoes a `count()`. A counter that is in a later window by now keeps its count. */
  takeBack(counters: LimitCounter[], windows: string[]): Promise<void>;
  /** Sets one counter back to zero. */
  reset(counter: LimitCounter): Promise<void>;
}
