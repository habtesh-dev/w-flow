import type { HexSha256 } from './addresses.js';
import type { CheckpointStatus, ReconciliationStatus, VaultStatus } from './types.js';

export interface VaultEligibilityInput {
  readonly vaultStatus: VaultStatus;
  readonly pausedOnChain: boolean;
  readonly expectedWasmHash: HexSha256;
  readonly lastVerifiedWasmHash: HexSha256 | null;
  readonly healthAgeSeconds: number | null;
  readonly maxHealthAgeSeconds: number;
  readonly reconStatus: ReconciliationStatus | null;
  readonly reconAgeSeconds: number | null;
  readonly maxReconAgeSeconds: number;
  readonly indexerLagLedgers: bigint | null;
  readonly maxIndexerLagLedgers: bigint;
  readonly streamStatuses: readonly CheckpointStatus[];
  readonly tokenSweepEnabled?: boolean;
  readonly hasUnresolvedSweepBatch?: boolean;
  /** Approved Decision 4: Any unreconciled wflow_rescue blocks new sweeps fail-closed. */
  readonly hasUnreconciledRescue?: boolean;
}

export interface VaultEligibilityDecision {
  readonly canIssueWAddress: boolean;
  readonly canIndexPassiveStreams: boolean;
  readonly canCreateNewSweep: boolean;
  readonly canReconcileInFlightSweep: boolean;
  readonly blockingReasons: readonly string[];
}

/**
 * Pure evaluator of Phase 3 Architecture Section 8.1 Operational Eligibility Matrix.
 *
 * Key invariants:
 * - Fail-closed on issuance and new sweeps whenever vault is non-ACTIVE, paused, halted,
 *   Wasm-unverified, health-stale, recon-stale, or any stream is halted.
 * - Passive indexing CONTINUES even when vault is paused (SAC transfers still settle on-chain!).
 * - In-flight read-only settlement confirmation continues when paused or stale so already-submitted
 *   transactions are cleanly resolved without double-sweeping.
 */
export function evaluateVaultEligibility(input: VaultEligibilityInput): VaultEligibilityDecision {
  const reasons: string[] = [];

  const isActive = input.vaultStatus === 'ACTIVE';
  if (!isActive) {
    reasons.push(`VAULT_STATUS_${input.vaultStatus}`);
  }
  if (input.pausedOnChain) {
    reasons.push('VAULT_PAUSED_ON_CHAIN');
  }

  const wasmVerified =
    input.lastVerifiedWasmHash !== null &&
    input.lastVerifiedWasmHash === input.expectedWasmHash;
  if (!wasmVerified) {
    reasons.push('WASM_HASH_UNVERIFIED_OR_MISMATCH');
  }

  const healthFresh =
    input.healthAgeSeconds !== null &&
    input.healthAgeSeconds >= 0 &&
    input.healthAgeSeconds <= input.maxHealthAgeSeconds;
  if (!healthFresh) {
    reasons.push('HEALTH_CHECK_STALE_OR_MISSING');
  }

  const reconFreshAndMatched =
    input.reconStatus === 'MATCH' &&
    input.reconAgeSeconds !== null &&
    input.reconAgeSeconds >= 0 &&
    input.reconAgeSeconds <= input.maxReconAgeSeconds;
  if (!reconFreshAndMatched) {
    reasons.push(
      input.reconStatus && input.reconStatus !== 'MATCH'
        ? `RECON_${input.reconStatus}`
        : 'RECON_STALE_OR_MISSING',
    );
  }

  const indexerLagOk =
    input.indexerLagLedgers !== null &&
    input.indexerLagLedgers >= 0n &&
    input.indexerLagLedgers <= input.maxIndexerLagLedgers;
  if (!indexerLagOk) {
    reasons.push('INDEXER_LAG_EXCEEDED_OR_UNKNOWN');
  }

  const noStreamsInitialized = input.streamStatuses.length === 0;
  if (noStreamsInitialized) {
    reasons.push('NO_INDEXER_STREAMS_INITIALIZED');
  }

  const anyStreamHalted = input.streamStatuses.some(
    (s) => s === 'RETENTION_GAP_HALTED' || s === 'ERROR_HALTED',
  );
  if (anyStreamHalted) {
    reasons.push('INDEXER_STREAM_HALTED');
  }

  // Approved Refinement G-3: BACKFILLING streams must block new sweep creation fail-closed.
  const anyStreamBackfilling = input.streamStatuses.some((s) => s === 'BACKFILLING');
  if (anyStreamBackfilling) {
    reasons.push('INDEXER_STREAM_BACKFILLING');
  }

  const tokenSweepEnabled = input.tokenSweepEnabled ?? true;
  if (!tokenSweepEnabled) {
    reasons.push('TOKEN_SWEEP_DISABLED');
  }

  const hasUnresolved = input.hasUnresolvedSweepBatch ?? false;
  if (hasUnresolved) {
    reasons.push('UNRESOLVED_SWEEP_BATCH_IN_FLIGHT');
  }

  const hasUnreconciledRescue = input.hasUnreconciledRescue ?? false;
  if (hasUnreconciledRescue) {
    reasons.push('UNRECONCILED_RESCUE_PRESENT');
  }

  const canIssueWAddress =
    isActive && !input.pausedOnChain && wasmVerified && healthFresh && !anyStreamHalted;

  // Passive indexing continues across ACTIVE, PAUSED, pausedOnChain, and stale health/recon;
  // only blocked if vault is RETIRED or any stream is halted.
  const canIndexPassiveStreams = input.vaultStatus !== 'RETIRED' && !anyStreamHalted;

  const canCreateNewSweep =
    isActive &&
    !input.pausedOnChain &&
    wasmVerified &&
    healthFresh &&
    reconFreshAndMatched &&
    indexerLagOk &&
    !noStreamsInitialized &&
    !anyStreamHalted &&
    !anyStreamBackfilling &&
    tokenSweepEnabled &&
    !hasUnresolved &&
    !hasUnreconciledRescue;

  // Read-only resolution of already-submitted transactions stays permitted except pre-activation
  const canReconcileInFlightSweep = input.vaultStatus !== 'PENDING_ACTIVATION';

  return {
    canIssueWAddress,
    canIndexPassiveStreams,
    canCreateNewSweep,
    canReconcileInFlightSweep,
    blockingReasons: reasons,
  };
}
