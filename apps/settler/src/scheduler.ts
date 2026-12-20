import type { Logger } from 'pino';
import type { Pool } from 'pg';
import type { HexSha256 } from '../../../packages/core/src/index.js';
import {
  type SettlementVaultRecord,
  listSettlementVaults,
} from '../../../packages/db/src/index.js';
import type { SettlerConfig } from './config.js';
import type { FailoverSettlerRpcManager } from './rpc-client.js';
import type { VaultSigner } from './signer.js';
import {
  type VaultSettlementCycleResult,
  runVaultSettlementCycle,
} from './vault-settler.js';

export type SettlerDiscoveryErrorKind = 'TRANSIENT_DB_ERROR' | 'UNEXPECTED_DISCOVERY_ERROR';

const TRANSIENT_PG_CODES = new Set([
  '08000', // connection_exception
  '08003', // connection_does_not_exist
  '08006', // connection_failure
  '53300', // too_many_connections
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
]);

const TRANSIENT_NODE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
]);

export function classifySettlerDiscoveryError(err: unknown): SettlerDiscoveryErrorKind {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = String((err as { code?: unknown }).code ?? '');
    if (TRANSIENT_PG_CODES.has(code) || TRANSIENT_NODE_CODES.has(code)) {
      return 'TRANSIENT_DB_ERROR';
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (
    /timeout|connection terminated|cannot connect|ECONNREFUSED|ECONNRESET|ETIMEDOUT/i.test(msg)
  ) {
    return 'TRANSIENT_DB_ERROR';
  }
  return 'UNEXPECTED_DISCOVERY_ERROR';
}

export interface VaultCycleFailureRecord {
  readonly vaultId: string;
  readonly contractId: string;
  readonly errorMessage: string;
}

export interface SettlementTickSummary {
  readonly skippedBecauseDraining: boolean;
  readonly vaultsDiscovered: number;
  readonly results: readonly VaultSettlementCycleResult[];
  readonly errors: readonly VaultCycleFailureRecord[];
  readonly skippedOverlappingVaultIds: readonly string[];
  readonly discoveryErrorKind?: SettlerDiscoveryErrorKind;
}

export interface ShutdownDrainResult {
  readonly drainedCleanly: boolean;
  readonly timedOut: boolean;
  readonly remainingInFlightVaultIds: readonly string[];
  readonly elapsedMs: number;
}

export interface SettlementSchedulerStatus {
  readonly running: boolean;
  readonly draining: boolean;
  readonly inFlightVaultIds: readonly string[];
  readonly inFlightCount: number;
  readonly consecutiveDiscoveryFailures: number;
  readonly totalTicksCompleted: number;
  readonly totalCyclesCompleted: number;
  readonly totalCycleErrors: number;
}

export type ListSettlementVaultsFn = (pool: Pool) => Promise<SettlementVaultRecord[]>;
export type RunVaultCycleFn = typeof runVaultSettlementCycle;

export interface SettlementSchedulerOptions {
  readonly pool: Pool;
  readonly rpcManager: FailoverSettlerRpcManager;
  readonly signer: VaultSigner;
  readonly config: SettlerConfig;
  readonly logger: Logger;
  readonly pinnedWasmHash?: HexSha256;
  readonly listVaultsFn?: ListSettlementVaultsFn;
  readonly runVaultCycleFn?: RunVaultCycleFn;
}

/**
 * Multi-vault operational settlement scheduler (Phase 3D.3).
 *
 * Guarantees:
 * - Discovers configured vaults via listSettlementVaults() (ACTIVE, PAUSED, HALTED)
 *   so recovery-first ALWAYS runs for any vault with an active in-flight batch while
 *   non-ACTIVE vaults remain blocked from creating new sweeps.
 * - Prevents overlapping settlement cycles for the same vault both in-process
 *   (`inFlightVaultIds`) and cross-process via `runVaultSettlementCycle`'s PostgreSQL
 *   advisory locks (`vault lock -> signer lock` canonical order preserved).
 * - Enforces bounded concurrency (`config.maxConcurrentVaults`).
 * - Isolates failures per vault and catches transient discovery failures so one failing
 *   vault or transient DB blip never halts sibling vaults or kills the daemon.
 * - Supports graceful shutdown (`stop()`): immediately stops launching new cycles and
 *   drains in-flight operations up to `shutdownTimeoutMs` without abandoning or
 *   corrupting ambiguous submitted transactions.
 */
export class SettlementScheduler {
  private readonly pool: Pool;
  private readonly rpcManager: FailoverSettlerRpcManager;
  private readonly signer: VaultSigner;
  private readonly config: SettlerConfig;
  private readonly logger: Logger;
  private readonly pinnedWasmHash: HexSha256 | undefined;
  private readonly listVaultsFn: ListSettlementVaultsFn;
  private readonly runVaultCycleFn: RunVaultCycleFn;

  private running = false;
  private draining = false;
  private timer: NodeJS.Timeout | null = null;
  private activeTick: Promise<SettlementTickSummary> | null = null;
  private readonly inFlightVaultIds = new Set<string>();
  private readonly inFlightPromises = new Map<string, Promise<void>>();
  private _consecutiveDiscoveryFailures = 0;
  private _totalTicksCompleted = 0;
  private _totalCyclesCompleted = 0;
  private _totalCycleErrors = 0;

  constructor(options: SettlementSchedulerOptions) {
    this.pool = options.pool;
    this.rpcManager = options.rpcManager;
    this.signer = options.signer;
    this.config = options.config;
    this.logger = options.logger;
    this.pinnedWasmHash = options.pinnedWasmHash;
    this.listVaultsFn = options.listVaultsFn ?? listSettlementVaults;
    this.runVaultCycleFn = options.runVaultCycleFn ?? runVaultSettlementCycle;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get isDraining(): boolean {
    return this.draining;
  }

  get consecutiveDiscoveryFailures(): number {
    return this._consecutiveDiscoveryFailures;
  }

  getStatus(): SettlementSchedulerStatus {
    return {
      running: this.running,
      draining: this.draining,
      inFlightVaultIds: Array.from(this.inFlightVaultIds).sort(),
      inFlightCount: this.inFlightVaultIds.size,
      consecutiveDiscoveryFailures: this._consecutiveDiscoveryFailures,
      totalTicksCompleted: this._totalTicksCompleted,
      totalCyclesCompleted: this._totalCyclesCompleted,
      totalCycleErrors: this._totalCycleErrors,
    };
  }

  /**
   * Execute one bounded-concurrency settlement pass across all discovered vaults.
   * Safe to invoke directly in tests or scheduled via `start()`.
   */
  async runTick(): Promise<SettlementTickSummary> {
    if (this.draining) {
      return {
        skippedBecauseDraining: true,
        vaultsDiscovered: 0,
        results: [],
        errors: [],
        skippedOverlappingVaultIds: [],
      };
    }

    let vaults: SettlementVaultRecord[];
    try {
      vaults = await this.listVaultsFn(this.pool);
      this._consecutiveDiscoveryFailures = 0;
    } catch (err) {
      this._consecutiveDiscoveryFailures += 1;
      const errorKind = classifySettlerDiscoveryError(err);
      this.logger.error(
        {
          errorKind,
          consecutiveDiscoveryFailures: this._consecutiveDiscoveryFailures,
          err: err instanceof Error ? err.message : String(err),
        },
        'Vault discovery failed; keeping settlement scheduler alive for retry on next interval',
      );
      return {
        skippedBecauseDraining: false,
        vaultsDiscovered: 0,
        results: [],
        errors: [],
        skippedOverlappingVaultIds: [],
        discoveryErrorKind: errorKind,
      };
    }

    const results: VaultSettlementCycleResult[] = [];
    const errors: VaultCycleFailureRecord[] = [];
    const skippedOverlappingVaultIds: string[] = [];

    // Deduplicate vaultIds within a single discovery snapshot & skip any already in-flight vault
    const seenInSnapshot = new Set<string>();
    const candidates: SettlementVaultRecord[] = [];
    for (const v of vaults) {
      if (seenInSnapshot.has(v.vaultId)) {
        continue;
      }
      seenInSnapshot.add(v.vaultId);
      if (this.inFlightVaultIds.has(v.vaultId)) {
        skippedOverlappingVaultIds.push(v.vaultId);
        continue;
      }
      candidates.push(v);
    }

    const concurrency = Math.min(Math.max(1, this.config.maxConcurrentVaults), candidates.length);
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < candidates.length) {
        // Stop launching any new vault cycle immediately once graceful shutdown begins
        if (this.draining) {
          break;
        }
        const idx = cursor;
        cursor += 1;
        const vault = candidates[idx]!;

        if (this.inFlightVaultIds.has(vault.vaultId)) {
          skippedOverlappingVaultIds.push(vault.vaultId);
          continue;
        }

        this.inFlightVaultIds.add(vault.vaultId);
        const cyclePromise = (async (): Promise<void> => {
          try {
            const res = await this.runVaultCycleFn({
              pool: this.pool,
              rpcManager: this.rpcManager,
              signer: this.signer,
              vault,
              config: this.config,
              logger: this.logger,
              ...(this.pinnedWasmHash ? { pinnedWasmHash: this.pinnedWasmHash } : {}),
              signerLockMaxWaitAttempts: this.config.signerLockMaxAttempts,
              signerLockRetryDelayMs: this.config.signerLockRetryDelayMs,
            });
            results.push(res);
            this._totalCyclesCompleted += 1;
          } catch (err) {
            const errorMessage = err instanceof Error ? err.message : String(err);
            errors.push({
              vaultId: vault.vaultId,
              contractId: vault.contractId,
              errorMessage,
            });
            this._totalCycleErrors += 1;
            this.logger.error(
              {
                vaultId: vault.vaultId,
                contractId: vault.contractId,
                err: errorMessage,
              },
              'Vault settlement cycle threw unexpected error; isolated from sibling vaults',
            );
          } finally {
            this.inFlightVaultIds.delete(vault.vaultId);
            this.inFlightPromises.delete(vault.vaultId);
          }
        })();

        this.inFlightPromises.set(vault.vaultId, cyclePromise);
        await cyclePromise;
      }
    };

    if (concurrency > 0) {
      const workers = Array.from({ length: concurrency }, () => worker());
      await Promise.all(workers);
    }

    this._totalTicksCompleted += 1;
    return {
      skippedBecauseDraining: false,
      vaultsDiscovered: vaults.length,
      results,
      errors,
      skippedOverlappingVaultIds,
    };
  }

  /**
   * Begin non-overlapping periodic settlement polling.
   * Rejects restarting after `stop()` has transitioned the scheduler into draining mode.
   */
  start(): void {
    if (this.running || this.draining) {
      return;
    }
    this.running = true;

    const scheduleNext = (): void => {
      if (!this.running || this.draining || this.timer !== null) {
        return;
      }
      this.timer = setTimeout(() => {
        this.timer = null;
        void loop();
      }, this.config.pollIntervalMs);
    };

    const loop = async (): Promise<void> => {
      if (!this.running || this.draining || this.activeTick !== null) {
        return;
      }
      this.activeTick = this.runTick();
      try {
        await this.activeTick;
      } catch (err) {
        this.logger.error(
          { err: err instanceof Error ? err.message : String(err) },
          'Unexpected settlement scheduler loop failure; rescheduling safely',
        );
      } finally {
        this.activeTick = null;
      }
      scheduleNext();
    };

    void loop();
  }

  /**
   * Stop accepting new settlement cycles and drain all in-flight vault cycles
   * within `timeoutMs` (defaults to `config.shutdownTimeoutMs`).
   *
   * Never forcefully aborts or mutates an in-flight submitted transaction; if the
   * drain timeout expires before a cycle settles, its durable write-ahead DB state
   * (`SUBMITTING`/`SUBMITTED`/`RECONCILIATION_REQUIRED`) remains intact for recovery on restart.
   */
  async stop(timeoutMs?: number): Promise<ShutdownDrainResult> {
    const startMs = Date.now();
    this.running = false;
    this.draining = true;

    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    const effectiveTimeoutMs = timeoutMs ?? this.config.shutdownTimeoutMs;
    const waitables: Promise<unknown>[] = [];
    if (this.activeTick !== null) {
      waitables.push(this.activeTick);
    }
    for (const p of this.inFlightPromises.values()) {
      waitables.push(p);
    }

    if (waitables.length === 0) {
      return {
        drainedCleanly: true,
        timedOut: false,
        remainingInFlightVaultIds: [],
        elapsedMs: Date.now() - startMs,
      };
    }

    let drainTimer: NodeJS.Timeout | null = null;
    const drainPromise = Promise.allSettled(waitables).then(() => 'DRAINED' as const);
    const timeoutPromise = new Promise<'TIMED_OUT'>((resolve) => {
      drainTimer = setTimeout(() => resolve('TIMED_OUT'), effectiveTimeoutMs);
    });

    const outcome = await Promise.race([drainPromise, timeoutPromise]);
    if (drainTimer !== null) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }

    const remainingInFlightVaultIds = Array.from(this.inFlightVaultIds).sort();
    const timedOut = outcome === 'TIMED_OUT' && remainingInFlightVaultIds.length > 0;
    const drainedCleanly = !timedOut && remainingInFlightVaultIds.length === 0;

    if (timedOut) {
      this.logger.error(
        {
          timeoutMs: effectiveTimeoutMs,
          remainingInFlightVaultIds,
        },
        'Settlement scheduler shutdown drain timed out; leaving durable write-ahead batch state intact for recovery on restart',
      );
    } else {
      this.logger.info(
        { elapsedMs: Date.now() - startMs },
        'Settlement scheduler drained all in-flight vault cycles cleanly',
      );
    }

    return {
      drainedCleanly,
      timedOut,
      remainingInFlightVaultIds,
      elapsedMs: Date.now() - startMs,
    };
  }
}
