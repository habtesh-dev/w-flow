import type { Logger } from 'pino';
import type { Pool } from 'pg';
import type { HexSha256 } from '../../../packages/core/src/index.js';
import {
  type SettlementVaultRecord,
  listKeeperMonitoredVaults,
} from '../../../packages/db/src/index.js';
import type { KeeperConfig } from './config.js';
import type { ConsensusKeeperRpcClient } from './rpc-client.js';
import {
  type VaultKeeperReport,
  inspectAndReconcileVault,
} from './vault-keeper.js';

export type KeeperDiscoveryErrorKind = 'TRANSIENT_DB_ERROR' | 'UNEXPECTED_DISCOVERY_ERROR';

const TRANSIENT_PG_CODES = new Set([
  '08000',
  '08003',
  '08006',
  '53300',
  '57P01',
  '57P02',
  '57P03',
]);

const TRANSIENT_NODE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
]);

export function classifyKeeperDiscoveryError(err: unknown): KeeperDiscoveryErrorKind {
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

export interface KeeperVaultErrorRecord {
  readonly vaultId: string;
  readonly contractId: string;
  readonly errorMessage: string;
}

export interface KeeperTickSummary {
  readonly skippedBecauseDraining: boolean;
  readonly vaultsDiscovered: number;
  readonly reports: readonly VaultKeeperReport[];
  readonly errors: readonly KeeperVaultErrorRecord[];
  readonly skippedOverlappingVaultIds: readonly string[];
  readonly discoveryErrorKind?: KeeperDiscoveryErrorKind;
}

export interface KeeperShutdownDrainResult {
  readonly drainedCleanly: boolean;
  readonly timedOut: boolean;
  readonly remainingInFlightVaultIds: readonly string[];
  readonly elapsedMs: number;
}

export interface KeeperOperationalSnapshot {
  readonly running: boolean;
  readonly draining: boolean;
  readonly inFlightVaultIds: readonly string[];
  readonly consecutiveDiscoveryFailures: number;
  readonly totalTicksCompleted: number;
  readonly totalInspectionsCompleted: number;
  readonly totalInspectionErrors: number;
  readonly lastTickAt: string | null;
  readonly vaults: readonly VaultKeeperReport[];
}

export type ListKeeperVaultsFn = (pool: Pool) => Promise<SettlementVaultRecord[]>;
export type InspectVaultFn = typeof inspectAndReconcileVault;

export interface KeeperSchedulerOptions {
  readonly pool: Pool;
  readonly rpcClient: ConsensusKeeperRpcClient;
  readonly config: KeeperConfig;
  readonly logger: Logger;
  readonly pinnedWasmHash?: HexSha256;
  readonly listVaultsFn?: ListKeeperVaultsFn;
  readonly inspectVaultFn?: InspectVaultFn;
}

/**
 * Multi-vault operational Keeper scheduler (Phase 3E).
 *
 * - Runs bounded-concurrency read-only health/reconciliation inspections across vaults.
 * - Prevents overlapping inspections per vault in-process and cross-process (advisory lock).
 * - Isolates per-vault failures and transient DB discovery errors.
 * - Maintains an up-to-date actionable operational status snapshot (`getOperationalSnapshot()`).
 * - Supports graceful shutdown (`stop()`) with bounded drain.
 */
export class KeeperScheduler {
  private readonly pool: Pool;
  private readonly rpcClient: ConsensusKeeperRpcClient;
  private readonly config: KeeperConfig;
  private readonly logger: Logger;
  private readonly pinnedWasmHash: HexSha256 | undefined;
  private readonly listVaultsFn: ListKeeperVaultsFn;
  private readonly inspectVaultFn: InspectVaultFn;

  private running = false;
  private draining = false;
  private timer: NodeJS.Timeout | null = null;
  private activeTick: Promise<KeeperTickSummary> | null = null;
  private readonly inFlightVaultIds = new Set<string>();
  private readonly inFlightPromises = new Map<string, Promise<void>>();
  private readonly latestReports = new Map<string, VaultKeeperReport>();
  private _consecutiveDiscoveryFailures = 0;
  private _totalTicksCompleted = 0;
  private _totalInspectionsCompleted = 0;
  private _totalInspectionErrors = 0;
  private _lastTickAt: string | null = null;

  constructor(options: KeeperSchedulerOptions) {
    this.pool = options.pool;
    this.rpcClient = options.rpcClient;
    this.config = options.config;
    this.logger = options.logger;
    this.pinnedWasmHash = options.pinnedWasmHash;
    this.listVaultsFn = options.listVaultsFn ?? listKeeperMonitoredVaults;
    this.inspectVaultFn = options.inspectVaultFn ?? inspectAndReconcileVault;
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

  getOperationalSnapshot(): KeeperOperationalSnapshot {
    const vaults = Array.from(this.latestReports.values()).sort((a, b) =>
      a.vaultId.localeCompare(b.vaultId),
    );
    return {
      running: this.running,
      draining: this.draining,
      inFlightVaultIds: Array.from(this.inFlightVaultIds).sort(),
      consecutiveDiscoveryFailures: this._consecutiveDiscoveryFailures,
      totalTicksCompleted: this._totalTicksCompleted,
      totalInspectionsCompleted: this._totalInspectionsCompleted,
      totalInspectionErrors: this._totalInspectionErrors,
      lastTickAt: this._lastTickAt,
      vaults,
    };
  }

  async runTick(): Promise<KeeperTickSummary> {
    if (this.draining) {
      return {
        skippedBecauseDraining: true,
        vaultsDiscovered: 0,
        reports: [],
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
      const errorKind = classifyKeeperDiscoveryError(err);
      this.logger.error(
        {
          errorKind,
          consecutiveDiscoveryFailures: this._consecutiveDiscoveryFailures,
          err: err instanceof Error ? err.message : String(err),
        },
        'Keeper vault discovery failed; keeping scheduler alive for retry on next interval',
      );
      return {
        skippedBecauseDraining: false,
        vaultsDiscovered: 0,
        reports: [],
        errors: [],
        skippedOverlappingVaultIds: [],
        discoveryErrorKind: errorKind,
      };
    }

    const reports: VaultKeeperReport[] = [];
    const errors: KeeperVaultErrorRecord[] = [];
    const skippedOverlappingVaultIds: string[] = [];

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
        const runP = (async (): Promise<void> => {
          try {
            const report = await this.inspectVaultFn({
              pool: this.pool,
              rpcClient: this.rpcClient,
              vault,
              config: this.config,
              logger: this.logger,
              ...(this.pinnedWasmHash ? { pinnedWasmHash: this.pinnedWasmHash } : {}),
            });
            reports.push(report);
            this.latestReports.set(vault.vaultId, report);
            this._totalInspectionsCompleted += 1;
          } catch (err) {
            const errorMessage = err instanceof Error ? err.message : String(err);
            errors.push({
              vaultId: vault.vaultId,
              contractId: vault.contractId,
              errorMessage,
            });
            this._totalInspectionErrors += 1;
            this.logger.error(
              { vaultId: vault.vaultId, contractId: vault.contractId, err: errorMessage },
              'Keeper vault inspection threw unexpected error; isolated from sibling vaults',
            );
          } finally {
            this.inFlightVaultIds.delete(vault.vaultId);
            this.inFlightPromises.delete(vault.vaultId);
          }
        })();

        this.inFlightPromises.set(vault.vaultId, runP);
        await runP;
      }
    };

    if (concurrency > 0) {
      const workers = Array.from({ length: concurrency }, () => worker());
      await Promise.all(workers);
    }

    this._totalTicksCompleted += 1;
    this._lastTickAt = new Date().toISOString();

    return {
      skippedBecauseDraining: false,
      vaultsDiscovered: vaults.length,
      reports,
      errors,
      skippedOverlappingVaultIds,
    };
  }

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
          'Unexpected Keeper loop failure; rescheduling safely',
        );
      } finally {
        this.activeTick = null;
      }
      scheduleNext();
    };

    void loop();
  }

  async stop(timeoutMs?: number): Promise<KeeperShutdownDrainResult> {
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
        { timeoutMs: effectiveTimeoutMs, remainingInFlightVaultIds },
        'Keeper shutdown drain timed out before all vault inspections completed',
      );
    } else {
      this.logger.info(
        { elapsedMs: Date.now() - startMs },
        'Keeper drained all in-flight vault inspections cleanly',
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
