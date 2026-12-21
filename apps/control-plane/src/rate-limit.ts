export interface RateLimitResult {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly resetAtEpochSeconds: number;
  readonly retryAfterSeconds: number;
}

interface BucketState {
  windowStartMs: number;
  count: number;
}

/**
 * Bounded in-memory fixed-window rate limiter.
 * Evicts expired entries (and oldest entries if maxBuckets is exceeded) so
 * high-cardinality IP spraying cannot cause unbounded memory growth.
 */
export class ControlPlaneRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly maxBuckets: number;
  private readonly buckets = new Map<string, BucketState>();

  constructor(options: {
    readonly maxRequests: number;
    readonly windowMs: number;
    readonly maxBuckets?: number;
  }) {
    if (!Number.isSafeInteger(options.maxRequests) || options.maxRequests < 1) {
      throw new RangeError('maxRequests must be a positive safe integer');
    }
    if (!Number.isSafeInteger(options.windowMs) || options.windowMs < 1_000) {
      throw new RangeError('windowMs must be >= 1000');
    }
    this.maxRequests = options.maxRequests;
    this.windowMs = options.windowMs;
    this.maxBuckets = options.maxBuckets ?? 10_000;
  }

  get bucketCount(): number {
    return this.buckets.size;
  }

  hasBucket(bucketKey: string): boolean {
    return this.buckets.has(bucketKey);
  }

  /**
   * Read-only quota check that NEVER increments counts and NEVER allocates a new bucket.
   * Used to enforce cooldown on already-exhausted buckets without allowing bucket spraying.
   */
  peek(bucketKey: string, nowMs: number = Date.now()): RateLimitResult {
    const existing = this.buckets.get(bucketKey);
    if (!existing || nowMs - existing.windowStartMs >= this.windowMs) {
      return {
        allowed: true,
        limit: this.maxRequests,
        remaining: this.maxRequests,
        resetAtEpochSeconds: Math.ceil((nowMs + this.windowMs) / 1_000),
        retryAfterSeconds: 0,
      };
    }

    const resetAtMs = existing.windowStartMs + this.windowMs;
    const resetAtEpochSeconds = Math.ceil(resetAtMs / 1_000);
    if (existing.count >= this.maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1_000));
      return {
        allowed: false,
        limit: this.maxRequests,
        remaining: 0,
        resetAtEpochSeconds,
        retryAfterSeconds,
      };
    }

    return {
      allowed: true,
      limit: this.maxRequests,
      remaining: Math.max(0, this.maxRequests - existing.count),
      resetAtEpochSeconds,
      retryAfterSeconds: 0,
    };
  }

  check(bucketKey: string, nowMs: number = Date.now()): RateLimitResult {
    this.pruneIfNeeded(nowMs);

    const existing = this.buckets.get(bucketKey);
    let state: BucketState;
    if (!existing || nowMs - existing.windowStartMs >= this.windowMs) {
      state = { windowStartMs: nowMs, count: 0 };
      this.buckets.set(bucketKey, state);
    } else {
      state = existing;
    }

    const resetAtMs = state.windowStartMs + this.windowMs;
    const resetAtEpochSeconds = Math.ceil(resetAtMs / 1_000);

    if (state.count >= this.maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1_000));
      return {
        allowed: false,
        limit: this.maxRequests,
        remaining: 0,
        resetAtEpochSeconds,
        retryAfterSeconds,
      };
    }

    state.count += 1;
    return {
      allowed: true,
      limit: this.maxRequests,
      remaining: Math.max(0, this.maxRequests - state.count),
      resetAtEpochSeconds,
      retryAfterSeconds: 0,
    };
  }

  private pruneIfNeeded(nowMs: number): void {
    if (this.buckets.size < this.maxBuckets) {
      return;
    }
    for (const [key, state] of this.buckets.entries()) {
      if (nowMs - state.windowStartMs >= this.windowMs) {
        this.buckets.delete(key);
      }
    }
    while (this.buckets.size >= this.maxBuckets) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }
  }
}
