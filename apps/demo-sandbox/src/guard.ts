import { ControlPlaneRateLimiter } from '../../control-plane/src/rate-limit.js';

export type SandboxGuardErrorCode =
  | 'KILL_SWITCH_ACTIVE'
  | 'CONCURRENCY_LIMIT_EXCEEDED'
  | 'COOLDOWN_ACTIVE'
  | 'IP_RATE_LIMITED'
  | 'GLOBAL_RATE_LIMITED'
  | 'DAILY_VOLUME_CAP_EXCEEDED'
  | 'AMOUNT_EXCEEDS_MAX'
  | 'DUPLICATE_REQUEST_IN_FLIGHT'
  | 'PRIOR_REQUEST_FAILED';

export class SandboxGuardError extends Error {
  readonly code: SandboxGuardErrorCode;
  readonly httpStatus: number;
  readonly retryAfterSeconds: number;

  constructor(
    code: SandboxGuardErrorCode,
    httpStatus: number,
    message: string,
    retryAfterSeconds = 0,
  ) {
    super(`[SANDBOX_GUARD:${code}] ${message}`);
    this.name = 'SandboxGuardError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface SandboxGuardOptions {
  readonly ipRateLimitMax: number;
  readonly ipRateLimitWindowMs: number;
  readonly globalDailyMaxExecutions: number;
  readonly maxSingleAmountStroops: bigint;
  readonly maxDailyVolumeStroops: bigint;
  readonly cooldownMs: number;
  readonly maxConcurrentExecutions: number;
  readonly duplicateRequestTtlMs: number;
  readonly killSwitchEnabled: boolean;
  readonly nowFn?: () => number;
}

interface DuplicateRecord {
  readonly state: 'IN_FLIGHT' | 'COMPLETED' | 'FAILED';
  readonly recordedAtMs: number;
  readonly result?: unknown;
}

const DAILY_WINDOW_MS = 24 * 60 * 60_000;
const MAX_DUPLICATE_ENTRIES = 2_000;

/**
 * Single-instance in-memory execution guard enforcing:
 * - emergency kill switch
 * - duplicate request idempotency / replay protection
 * - concurrency ceiling (single-flight by default)
 * - post-execution cooldown
 * - per-IP rate limiting
 * - global daily execution count limit
 * - per-tx max amount and 24h cumulative volume cap
 *
 * Deployment constraint: this guard is process-local. Hosting MUST be restricted
 * to a single instance unless replaced by a shared distributed store.
 */
export class SandboxExecutionGuard {
  readonly deploymentScope = 'single-instance-in-memory' as const;

  private readonly ipLimiter: ControlPlaneRateLimiter;
  private readonly globalLimiter: ControlPlaneRateLimiter;
  private readonly maxSingleAmountStroops: bigint;
  private readonly maxDailyVolumeStroops: bigint;
  private readonly cooldownMs: number;
  private readonly maxConcurrentExecutions: number;
  private readonly duplicateRequestTtlMs: number;
  private readonly nowFn: () => number;

  private killSwitchEnabled: boolean;
  private inFlightCount = 0;
  private lastCompletedAtMs: number | null = null;
  private dailyVolumeWindowStartMs: number;
  private dailyVolumeUsedStroops = 0n;
  private readonly duplicateRequests = new Map<string, DuplicateRecord>();

  constructor(options: SandboxGuardOptions) {
    this.ipLimiter = new ControlPlaneRateLimiter({
      maxRequests: options.ipRateLimitMax,
      windowMs: options.ipRateLimitWindowMs,
      maxBuckets: 10_000,
    });
    this.globalLimiter = new ControlPlaneRateLimiter({
      maxRequests: options.globalDailyMaxExecutions,
      windowMs: DAILY_WINDOW_MS,
      maxBuckets: 16,
    });
    this.maxSingleAmountStroops = options.maxSingleAmountStroops;
    this.maxDailyVolumeStroops = options.maxDailyVolumeStroops;
    this.cooldownMs = options.cooldownMs;
    this.maxConcurrentExecutions = options.maxConcurrentExecutions;
    this.duplicateRequestTtlMs = options.duplicateRequestTtlMs;
    this.killSwitchEnabled = options.killSwitchEnabled;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.dailyVolumeWindowStartMs = this.nowFn();
  }

  /**
   * Forget an in-memory FAILED marker for a request that was rejected BEFORE any durable
   * intent was persisted (e.g. vault lock contention or unresolved-deposit gate), so the
   * client may retry. Never forgets IN_FLIGHT or COMPLETED records. Durable PostgreSQL
   * intents remain the source of truth for any request that reached INTENT_CREATED.
   */
  forgetFailedRequestId(requestId: string): void {
    const rec = this.duplicateRequests.get(requestId);
    if (rec?.state === 'FAILED') {
      this.duplicateRequests.delete(requestId);
    }
  }

  setKillSwitch(enabled: boolean): void {
    this.killSwitchEnabled = enabled;
  }

  isKillSwitchEnabled(): boolean {
    return this.killSwitchEnabled;
  }

  getSnapshot(): {
    readonly killSwitchEnabled: boolean;
    readonly inFlightCount: number;
    readonly dailyVolumeUsedStroops: string;
    readonly maxDailyVolumeStroops: string;
    readonly deploymentScope: 'single-instance-in-memory';
  } {
    return {
      killSwitchEnabled: this.killSwitchEnabled,
      inFlightCount: this.inFlightCount,
      dailyVolumeUsedStroops: this.dailyVolumeUsedStroops.toString(10),
      maxDailyVolumeStroops: this.maxDailyVolumeStroops.toString(10),
      deploymentScope: this.deploymentScope,
    };
  }

  private pruneDuplicates(nowMs: number): void {
    for (const [id, rec] of this.duplicateRequests.entries()) {
      if (rec.state !== 'IN_FLIGHT' && nowMs - rec.recordedAtMs >= this.duplicateRequestTtlMs) {
        this.duplicateRequests.delete(id);
      }
    }
    while (this.duplicateRequests.size >= MAX_DUPLICATE_ENTRIES) {
      const oldestKey = this.duplicateRequests.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.duplicateRequests.get(oldestKey);
      if (oldest?.state === 'IN_FLIGHT') break;
      this.duplicateRequests.delete(oldestKey);
    }
  }

  private resetDailyVolumeIfExpired(nowMs: number): void {
    if (nowMs - this.dailyVolumeWindowStartMs >= DAILY_WINDOW_MS) {
      this.dailyVolumeWindowStartMs = nowMs;
      this.dailyVolumeUsedStroops = 0n;
    }
  }

  async runGuarded<T>(
    params: {
      readonly clientIp: string;
      readonly requestId?: string;
      readonly amountStroops: bigint;
    },
    fn: () => Promise<T>,
  ): Promise<{ readonly replayed: boolean; readonly result: T }> {
    const nowMs = this.nowFn();
    this.pruneDuplicates(nowMs);

    if (params.requestId !== undefined) {
      const existing = this.duplicateRequests.get(params.requestId);
      if (existing) {
        if (existing.state === 'IN_FLIGHT') {
          throw new SandboxGuardError(
            'DUPLICATE_REQUEST_IN_FLIGHT',
            409,
            `Request "${params.requestId}" is already executing`,
            5,
          );
        }
        if (existing.state === 'FAILED') {
          throw new SandboxGuardError(
            'PRIOR_REQUEST_FAILED',
            409,
            `Prior execution for request "${params.requestId}" failed or timed out; refusing blind retry to prevent duplicate transaction submission`,
          );
        }
        return { replayed: true, result: existing.result as T };
      }
    }

    if (this.killSwitchEnabled) {
      throw new SandboxGuardError(
        'KILL_SWITCH_ACTIVE',
        503,
        'Sandbox demo execution is currently paused via emergency kill switch',
      );
    }

    if (params.amountStroops < 0n || params.amountStroops > this.maxSingleAmountStroops) {
      throw new SandboxGuardError(
        'AMOUNT_EXCEEDS_MAX',
        400,
        `Requested amount (${params.amountStroops.toString(10)}) exceeds maximum permitted sandbox amount (${this.maxSingleAmountStroops.toString(10)})`,
      );
    }

    if (this.inFlightCount >= this.maxConcurrentExecutions) {
      throw new SandboxGuardError(
        'CONCURRENCY_LIMIT_EXCEEDED',
        429,
        'Another sandbox demo execution is already in progress; try again shortly',
        Math.max(1, Math.ceil(this.cooldownMs / 1_000)),
      );
    }

    if (this.lastCompletedAtMs !== null && this.cooldownMs > 0) {
      const elapsed = nowMs - this.lastCompletedAtMs;
      if (elapsed < this.cooldownMs) {
        const retryAfter = Math.max(1, Math.ceil((this.cooldownMs - elapsed) / 1_000));
        throw new SandboxGuardError(
          'COOLDOWN_ACTIVE',
          429,
          `Sandbox cooldown active; retry in ${retryAfter}s`,
          retryAfter,
        );
      }
    }

    this.resetDailyVolumeIfExpired(nowMs);
    if (this.dailyVolumeUsedStroops + params.amountStroops > this.maxDailyVolumeStroops) {
      throw new SandboxGuardError(
        'DAILY_VOLUME_CAP_EXCEEDED',
        429,
        'Sandbox 24-hour Testnet volume cap has been reached',
        3_600,
      );
    }

    const ipPeek = this.ipLimiter.peek(`ip:${params.clientIp}`, nowMs);
    if (!ipPeek.allowed) {
      throw new SandboxGuardError(
        'IP_RATE_LIMITED',
        429,
        'Per-IP sandbox demo rate limit exceeded',
        ipPeek.retryAfterSeconds,
      );
    }

    const globalPeek = this.globalLimiter.peek('global:daily', nowMs);
    if (!globalPeek.allowed) {
      throw new SandboxGuardError(
        'GLOBAL_RATE_LIMITED',
        429,
        'Global daily sandbox demo execution limit exceeded',
        globalPeek.retryAfterSeconds,
      );
    }

    // Consume quotas atomically right before entering execution
    const ipCheck = this.ipLimiter.check(`ip:${params.clientIp}`, nowMs);
    if (!ipCheck.allowed) {
      throw new SandboxGuardError(
        'IP_RATE_LIMITED',
        429,
        'Per-IP sandbox demo rate limit exceeded',
        ipCheck.retryAfterSeconds,
      );
    }
    const globalCheck = this.globalLimiter.check('global:daily', nowMs);
    if (!globalCheck.allowed) {
      throw new SandboxGuardError(
        'GLOBAL_RATE_LIMITED',
        429,
        'Global daily sandbox demo execution limit exceeded',
        globalCheck.retryAfterSeconds,
      );
    }

    this.dailyVolumeUsedStroops += params.amountStroops;
    this.inFlightCount += 1;
    if (params.requestId !== undefined) {
      this.duplicateRequests.set(params.requestId, {
        state: 'IN_FLIGHT',
        recordedAtMs: nowMs,
      });
    }

    try {
      const result = await fn();
      const finishedAtMs = this.nowFn();
      this.lastCompletedAtMs = finishedAtMs;
      if (params.requestId !== undefined) {
        this.duplicateRequests.set(params.requestId, {
          state: 'COMPLETED',
          recordedAtMs: finishedAtMs,
          result,
        });
      }
      return { replayed: false, result };
    } catch (err) {
      const failedAtMs = this.nowFn();
      if (params.requestId !== undefined) {
        // Keep failed/ambiguous requestId terminal so retries never submit a duplicate tx
        this.duplicateRequests.set(params.requestId, {
          state: 'FAILED',
          recordedAtMs: failedAtMs,
        });
      }
      this.lastCompletedAtMs = failedAtMs;
      throw err;
    } finally {
      this.inFlightCount = Math.max(0, this.inFlightCount - 1);
    }
  }
}
