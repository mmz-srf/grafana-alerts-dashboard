interface Bucket {
  count: number;
  resetAt: number;
}

const MAX_TRACKED_KEYS = 10_000;

/**
 * Fixed-window counter of failed logins, in memory. It complements the fixed
 * delay after each failure by capping how many guesses a client can make.
 */
export class LoginThrottle {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly maxFailures: number,
    private readonly windowMs: number,
  ) {}

  /** Seconds until `key` may try again, or 0 if it is not blocked. */
  retryAfterSeconds(key: string): number {
    const bucket = this.buckets.get(key);
    if (!bucket) return 0;
    const now = Date.now();
    if (bucket.resetAt <= now) {
      this.buckets.delete(key);
      return 0;
    }
    return bucket.count >= this.maxFailures
      ? Math.ceil((bucket.resetAt - now) / 1000)
      : 0;
  }

  recordFailure(key: string): void {
    const now = Date.now();
    const bucket = this.buckets.get(key);
    if (bucket && bucket.resetAt > now) {
      bucket.count++;
      return;
    }
    if (this.buckets.size >= MAX_TRACKED_KEYS) this.evict(now);
    this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  private evict(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
    // Still full (someone is spraying keys): drop the oldest entry.
    if (this.buckets.size >= MAX_TRACKED_KEYS) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
  }
}
