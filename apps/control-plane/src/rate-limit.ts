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
 * Bounded single-process, in-memory fixed-window rate limiter.
 * Evicts expired entries (and oldest entries if maxBuckets is exceeded) so
 * high-cardinality IP spraying cannot cause unbounded memory growth.
 *
 * Deployment scope (SEC-L2 / SEC-L3):
 * - Enforces limits per Node.js process only; it does NOT provide distributed
 *   cross-replica rate limiting. Multi-replica deployments must enforce global
 *   ceilings at an upstream API gateway/reverse proxy or plug in a shared store.
 * - For shared-NAT failed-auth protection (`authfail:<clientIp>`), an IP that
 *   exhausts `CONTROL_PLANE_UNAUTH_RATE_LIMIT_MAX` with syntactically valid
 *   invalid Bearer keys is cooled down for at most one bounded window
 *   (`CONTROL_PLANE_RATE_LIMIT_WINDOW_MS`, default 60s) to prevent PostgreSQL
 *   auth-lookup amplification. Missing/malformed headers (`noauth:<clientIp>`)
 *   and noisy valid tenants (`key:<keyId>`) are isolated and cannot trigger it.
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
    // REV-03: Look up existing bucket BEFORE pruning so a saturated oldest bucket
    // is never self-evicted when the map is at maxBuckets capacity.
    const existing = this.buckets.get(bucketKey);
    let state: BucketState;
    if (!existing) {
      this.pruneIfNeeded(nowMs);
      state = { windowStartMs: nowMs, count: 0 };
      this.buckets.set(bucketKey, state);
    } else if (nowMs - existing.windowStartMs >= this.windowMs) {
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

/**
 * Conservative default maximum simultaneous in-flight PostgreSQL authentication lookups
 * permitted per resolved client IP before shedding excess concurrent requests with HTTP 429 (REV-02).
 */
export const DEFAULT_MAX_CONCURRENT_AUTH_PER_IP = 8;
export const DEFAULT_MAX_IN_FLIGHT_AUTH_IPS = 10_000;

/**
 * Bounded synchronous per-IP in-flight authentication concurrency guard (REV-02).
 * Prevents concurrent bursts of syntactically valid fake Bearer tokens from passing the
 * read-only `authfail` peek simultaneously and overwhelming the PostgreSQL connection pool.
 * Entries are removed immediately upon release; if `maxTrackedIps` is reached, new IPs fail
 * closed (rejected) rather than growing memory unboundedly or evicting active counters.
 */
export class InFlightAuthLimiter {
  private readonly maxConcurrentPerIp: number;
  private readonly maxTrackedIps: number;
  private readonly activeByIp = new Map<string, number>();

  constructor(
    options: {
      readonly maxConcurrentPerIp?: number;
      readonly maxTrackedIps?: number;
    } = {},
  ) {
    const maxConcurrent = options.maxConcurrentPerIp ?? DEFAULT_MAX_CONCURRENT_AUTH_PER_IP;
    const maxTracked = options.maxTrackedIps ?? DEFAULT_MAX_IN_FLIGHT_AUTH_IPS;
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new RangeError('maxConcurrentPerIp must be a positive safe integer');
    }
    if (!Number.isSafeInteger(maxTracked) || maxTracked < 1) {
      throw new RangeError('maxTrackedIps must be a positive safe integer');
    }
    this.maxConcurrentPerIp = maxConcurrent;
    this.maxTrackedIps = maxTracked;
  }

  get limit(): number {
    return this.maxConcurrentPerIp;
  }

  get trackedIpCount(): number {
    return this.activeByIp.size;
  }

  getInFlightCount(ip: string): number {
    return this.activeByIp.get(ip) ?? 0;
  }

  tryAcquire(ip: string): boolean {
    const current = this.activeByIp.get(ip);
    if (current !== undefined) {
      if (current >= this.maxConcurrentPerIp) {
        return false;
      }
      this.activeByIp.set(ip, current + 1);
      return true;
    }
    if (this.activeByIp.size >= this.maxTrackedIps) {
      return false;
    }
    this.activeByIp.set(ip, 1);
    return true;
  }

  release(ip: string): void {
    const current = this.activeByIp.get(ip);
    if (current === undefined) {
      return;
    }
    if (current <= 1) {
      this.activeByIp.delete(ip);
    } else {
      this.activeByIp.set(ip, current - 1);
    }
  }
}
