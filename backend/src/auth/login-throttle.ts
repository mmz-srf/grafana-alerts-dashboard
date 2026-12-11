import { isIPv6 } from 'net';

interface Bucket {
  count: number;
  resetAt: number;
}

/**
 * Fixed-window counters keyed by string, in memory and bounded.
 *
 * Insertion order equals expiry order (a bucket's window starts when it is
 * created and the window length is constant), so expired entries are always
 * at the front of the map and eviction never has to scan far.
 */
export class WindowCounter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly windowMs: number,
    private readonly maxKeys: number,
    /** Count at which a key counts as "blocked"; blocked keys are never evicted before others. */
    private readonly blockAt: number,
  ) {}

  get size(): number {
    return this.buckets.size;
  }

  /** Current count (0 if unknown or expired) and seconds until the window ends. */
  peek(key: string, now: number): { count: number; retryAfterSeconds: number } {
    const bucket = this.live(key, now);
    return bucket
      ? { count: bucket.count, retryAfterSeconds: Math.ceil((bucket.resetAt - now) / 1000) }
      : { count: 0, retryAfterSeconds: 0 };
  }

  /**
   * Adds one to `key` and returns the bucket (to hand back to `release`), or
   * null if the table is full of blocked keys and this one can't be tracked.
   */
  increment(key: string, now: number): Bucket | null {
    const bucket = this.live(key, now);
    if (bucket) {
      bucket.count++;
      return bucket;
    }
    if (this.buckets.size >= this.maxKeys && !this.makeRoom(now)) return null;
    const created = { count: 1, resetAt: now + this.windowMs };
    this.buckets.set(key, created);
    return created;
  }

  /** Takes back one increment (a login that turned out to be successful). */
  release(key: string, bucket: Bucket | null): void {
    if (!bucket || this.buckets.get(key) !== bucket) return; // expired or evicted meanwhile
    bucket.count--;
    if (bucket.count <= 0) this.buckets.delete(key);
  }

  clear(key: string): void {
    this.buckets.delete(key);
  }

  private live(key: string, now: number): Bucket | undefined {
    const bucket = this.buckets.get(key);
    if (bucket && bucket.resetAt <= now) {
      this.buckets.delete(key);
      return undefined;
    }
    return bucket;
  }

  /**
   * Frees one slot: first expired entries, then the oldest entry that is not
   * blocked. A flood of fresh keys can therefore never push out a key that is
   * currently locked out; if every entry is blocked the new key is simply not
   * tracked (the in-flight limits still apply to it).
   */
  private makeRoom(now: number): boolean {
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt > now) break;
      this.buckets.delete(key);
    }
    if (this.buckets.size < this.maxKeys) return true;
    for (const [key, bucket] of this.buckets) {
      if (bucket.count < this.blockAt) {
        this.buckets.delete(key);
        return true;
      }
    }
    return false;
  }
}

export interface LoginLimits {
  windowMs: number;
  /** Hard limit per client address (counted per attempt, released on success). */
  maxPerIp: number;
  /** Hard limit per (username, client address). */
  maxPerUserAndIp: number;
  /** Attempts per username over all addresses before a progressive delay kicks in (never a block). */
  softPerUser: number;
  /** Extra wait per attempt above `softPerUser`, and its ceiling. */
  softStepMs: number;
  softMaxDelayMs: number;
  /** Logins being verified at the same time, per address and overall. */
  maxInFlightPerIp: number;
  maxInFlight: number;
  maxKeys: number;
}

export const DEFAULT_LOGIN_LIMITS: LoginLimits = {
  windowMs: 15 * 60 * 1000,
  maxPerIp: 20,
  maxPerUserAndIp: 8,
  softPerUser: 40,
  softStepMs: 250,
  softMaxDelayMs: 10_000,
  maxInFlightPerIp: 3,
  maxInFlight: 16,
  maxKeys: 10_000,
};

export interface LoginDecision {
  allowed: boolean;
  /** When not allowed: seconds to wait and which limit was hit. */
  retryAfterSeconds: number;
  reason?: string;
  /** When allowed: pass to `finish`, and wait `delayMs` before verifying. */
  ticket?: LoginTicket;
  delayMs: number;
}

/** Handed out for an admitted attempt; must be passed to `finish` exactly once. */
export interface LoginTicket {
  readonly ipKey: string;
  readonly userKey: string;
  readonly pairKey: string;
  readonly ip: Bucket | null;
  readonly pair: Bucket | null;
  readonly user: Bucket | null;
}

/**
 * Online guessing protection for the login endpoint.
 *
 *  - An attempt is *counted when it starts* (a slot is reserved) and the slot
 *    is given back only if the password turns out to be right. Counting after
 *    verification would let a concurrent burst all pass the check before the
 *    first failure is recorded.
 *  - Hard blocks (429) only for the client address and for (username, address)
 *    pairs. A stranger therefore can't lock a known user out from the user's
 *    own address.
 *  - Per username over all addresses there is only a progressive delay: a
 *    distributed guessing run gets slower, a correct password is still accepted.
 *  - The number of logins being verified at once is capped per address and
 *    overall, so scrypt jobs can't pile up.
 */
export class LoginLimiter {
  private readonly ips: WindowCounter;
  private readonly pairs: WindowCounter;
  private readonly users: WindowCounter;
  private readonly inFlightByIp = new Map<string, number>();
  private inFlight = 0;

  constructor(
    private readonly limits: LoginLimits = DEFAULT_LOGIN_LIMITS,
    private readonly now: () => number = Date.now,
  ) {
    this.ips = new WindowCounter(limits.windowMs, limits.maxKeys, limits.maxPerIp);
    this.pairs = new WindowCounter(limits.windowMs, limits.maxKeys, limits.maxPerUserAndIp);
    // Never blocks, so nothing is "blocked" for eviction purposes.
    this.users = new WindowCounter(limits.windowMs, limits.maxKeys, Infinity);
  }

  /** Reserves an attempt slot, or says how long to wait. */
  begin(ip: string, username: string): LoginDecision {
    const now = this.now();
    const ipKey = clientKey(ip);
    const userKey = username;
    const pairKey = `${userKey}\u0000${ipKey}`;
    const l = this.limits;

    const ipState = this.ips.peek(ipKey, now);
    if (ipState.count >= l.maxPerIp) {
      return { allowed: false, retryAfterSeconds: ipState.retryAfterSeconds, reason: 'ip', delayMs: 0 };
    }
    const pairState = userKey ? this.pairs.peek(pairKey, now) : { count: 0, retryAfterSeconds: 0 };
    if (pairState.count >= l.maxPerUserAndIp) {
      return { allowed: false, retryAfterSeconds: pairState.retryAfterSeconds, reason: 'user+ip', delayMs: 0 };
    }
    if ((this.inFlightByIp.get(ipKey) ?? 0) >= l.maxInFlightPerIp) {
      return { allowed: false, retryAfterSeconds: 1, reason: 'in-flight per ip', delayMs: 0 };
    }
    if (this.inFlight >= l.maxInFlight) {
      return { allowed: false, retryAfterSeconds: 1, reason: 'in-flight', delayMs: 0 };
    }

    const userBefore = userKey ? this.users.peek(userKey, now).count : 0;
    const ticket: LoginTicket = {
      ipKey,
      userKey,
      pairKey,
      ip: this.ips.increment(ipKey, now),
      pair: userKey ? this.pairs.increment(pairKey, now) : null,
      user: userKey ? this.users.increment(userKey, now) : null,
    };
    this.inFlight++;
    this.inFlightByIp.set(ipKey, (this.inFlightByIp.get(ipKey) ?? 0) + 1);

    const excess = userBefore - l.softPerUser + 1;
    const delayMs = excess > 0 ? Math.min(l.softMaxDelayMs, excess * l.softStepMs) : 0;
    return { allowed: true, retryAfterSeconds: 0, ticket, delayMs };
  }

  /** Ends an attempt. On success the reserved slots are given back. */
  finish(ticket: LoginTicket, success: boolean): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    const open = (this.inFlightByIp.get(ticket.ipKey) ?? 1) - 1;
    if (open <= 0) this.inFlightByIp.delete(ticket.ipKey);
    else this.inFlightByIp.set(ticket.ipKey, open);

    if (!success) return;
    this.ips.release(ticket.ipKey, ticket.ip);
    this.users.release(ticket.userKey, ticket.user);
    // The client just proved the password of this user, so its own guesses
    // for that user are not held against it any more.
    this.pairs.clear(ticket.pairKey);
  }
}

/**
 * Key for a client address. IPv6 clients usually own a whole /64, so
 * rotating through addresses of one network must not yield fresh budgets.
 */
export function clientKey(ip: string | undefined): string {
  if (!ip) return 'unknown';
  let addr = ip.split('%')[0].toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  if (mapped) return mapped[1];
  if (!isIPv6(addr)) return addr;

  // Expand "::" and keep the first four 16-bit groups.
  let tail: string[] = [];
  let head: string[];
  if (addr.includes('::')) {
    const [h, t] = addr.split('::');
    head = h ? h.split(':') : [];
    tail = t ? t.split(':') : [];
  } else {
    head = addr.split(':');
  }
  if (tail.length && tail[tail.length - 1].includes('.')) tail = tail.slice(0, -1); // embedded IPv4
  const groups = addr.includes('::')
    ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail]
    : head;
  return (
    groups
      .slice(0, 4)
      .map((g) => (parseInt(g || '0', 16) || 0).toString(16))
      .join(':') + '::/64'
  );
}
