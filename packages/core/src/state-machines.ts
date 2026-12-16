import type { HexSha256 } from './addresses.js';
import { InvalidStateTransitionError } from './errors.js';
import type { LedgerSeq, U64 } from './numeric.js';
import type {
  DepositClassification,
  DepositStatus,
  EventId,
  SweepBatchState,
} from './types.js';

export const DEPOSIT_TERMINAL_STATES: ReadonlySet<DepositStatus> = new Set([
  'SWEPT',
  'MANUALLY_RESOLVED',
]);

export const SWEEP_BATCH_TERMINAL_STATES: ReadonlySet<SweepBatchState> = new Set([
  'CONFIRMED',
  'FAILED_RETRYABLE',
  'FAILED_TERMINAL',
]);

export const PERMITTED_DEPOSIT_TRANSITIONS: Readonly<
  Record<DepositStatus, readonly DepositStatus[]>
> = {
  CONFIRMED: ['SWEEP_QUEUED'],
  SWEEP_QUEUED: ['SWEPT', 'CONFIRMED'],
  // Approved Decision 1: QUARANTINED can ONLY move to MANUALLY_RESOLVED in v1.
  // No automatic settlement eligibility after manual resolution.
  QUARANTINED: ['MANUALLY_RESOLVED'],
  SWEPT: [],
  MANUALLY_RESOLVED: [],
};

export const PERMITTED_SWEEP_BATCH_TRANSITIONS: Readonly<
  Record<SweepBatchState, readonly SweepBatchState[]>
> = {
  PREPARING: ['SUBMITTING', 'FAILED_RETRYABLE'],
  SUBMITTING: ['SUBMITTED', 'RECONCILIATION_REQUIRED'],
  SUBMITTED: ['CONFIRMED', 'RECONCILIATION_REQUIRED'],
  RECONCILIATION_REQUIRED: ['CONFIRMED', 'FAILED_TERMINAL', 'FAILED_RETRYABLE'],
  CONFIRMED: [],
  FAILED_RETRYABLE: [],
  FAILED_TERMINAL: [],
};

export interface DepositTransitionContext {
  readonly classification: DepositClassification;
  readonly customerId?: string | null;
  readonly sweepBatchId?: string | null;
  readonly linkedBatchState?: SweepBatchState | null;
  readonly vaultEventId?: EventId | null;
  readonly resolutionNote?: string | null;
  readonly actorKeyId?: string | null;
}

export function isDepositTransitionPermitted(from: DepositStatus, to: DepositStatus): boolean {
  return PERMITTED_DEPOSIT_TRANSITIONS[from].includes(to);
}

/**
 * Strictly enforce deposit lifecycle state transitions and guard preconditions.
 * Throws InvalidStateTransitionError on any disallowed transition or missing guard.
 */
export function assertDepositTransition(
  from: DepositStatus,
  to: DepositStatus,
  ctx: DepositTransitionContext,
): void {
  if (!isDepositTransitionPermitted(from, to)) {
    throw new InvalidStateTransitionError(`Forbidden deposit transition: ${from} -> ${to}`, {
      from,
      to,
      classification: ctx.classification,
    });
  }

  if (from === 'CONFIRMED' && to === 'SWEEP_QUEUED') {
    if (ctx.classification !== 'ATTRIBUTED') {
      throw new InvalidStateTransitionError(
        `Only ATTRIBUTED deposits may enter SWEEP_QUEUED (got ${ctx.classification})`,
        { from, to, classification: ctx.classification },
      );
    }
    if (!ctx.customerId) {
      throw new InvalidStateTransitionError('CONFIRMED -> SWEEP_QUEUED requires customerId', {
        from,
        to,
      });
    }
    if (!ctx.sweepBatchId) {
      throw new InvalidStateTransitionError('CONFIRMED -> SWEEP_QUEUED requires sweepBatchId', {
        from,
        to,
      });
    }
    return;
  }

  if (from === 'SWEEP_QUEUED' && to === 'SWEPT') {
    if (ctx.linkedBatchState !== 'CONFIRMED') {
      throw new InvalidStateTransitionError(
        `SWEEP_QUEUED -> SWEPT requires linked batch state CONFIRMED (got ${String(ctx.linkedBatchState)})`,
        { from, to, linkedBatchState: ctx.linkedBatchState },
      );
    }
    if (!ctx.vaultEventId) {
      throw new InvalidStateTransitionError('SWEEP_QUEUED -> SWEPT requires confirmed vaultEventId', {
        from,
        to,
      });
    }
    return;
  }

  if (from === 'SWEEP_QUEUED' && to === 'CONFIRMED') {
    if (
      ctx.linkedBatchState !== 'FAILED_RETRYABLE' &&
      ctx.linkedBatchState !== 'FAILED_TERMINAL'
    ) {
      throw new InvalidStateTransitionError(
        `SWEEP_QUEUED -> CONFIRMED unlink requires failed batch state (got ${String(ctx.linkedBatchState)})`,
        { from, to, linkedBatchState: ctx.linkedBatchState },
      );
    }
    return;
  }

  if (from === 'QUARANTINED' && to === 'MANUALLY_RESOLVED') {
    if (!ctx.resolutionNote || ctx.resolutionNote.trim().length === 0) {
      throw new InvalidStateTransitionError(
        'QUARANTINED -> MANUALLY_RESOLVED requires a non-empty resolutionNote',
        { from, to },
      );
    }
    if (!ctx.actorKeyId || ctx.actorKeyId.trim().length === 0) {
      throw new InvalidStateTransitionError(
        'QUARANTINED -> MANUALLY_RESOLVED requires an auditable actorKeyId',
        { from, to },
      );
    }
  }
}

export type TxLookupStatus = 'SUCCESS' | 'FAILED' | 'NOT_FOUND';
export type SweepRecordProbeState = 'CLEAN_NONE' | 'FOUND' | 'ARCHIVAL_OR_RPC_ERROR';

export interface SweepBatchTransitionContext {
  readonly txHash?: HexSha256 | null;
  readonly timeoutLedger?: LedgerSeq | null;
  readonly latestLedger?: LedgerSeq | null;
  readonly confirmedLedger?: LedgerSeq | null;
  readonly vaultEventId?: EventId | null;
  readonly expectedNonce?: U64 | null;
  readonly onChainNonce?: U64 | null;
  readonly matchingSweepIdOnChain?: boolean;
  readonly txStatus?: TxLookupStatus | null;
  readonly sweepRecordState?: SweepRecordProbeState | null;
  readonly archivalOrRpcError?: boolean;
}

export function isSweepBatchTransitionPermitted(
  from: SweepBatchState,
  to: SweepBatchState,
): boolean {
  return PERMITTED_SWEEP_BATCH_TRANSITIONS[from].includes(to);
}

/**
 * Strictly enforce SweepBatch state transitions including write-ahead SUBMITTING invariants
 * and the fail-closed archival rule (never treat archival/RPC errors as unused sweep_id).
 */
export function assertSweepBatchTransition(
  from: SweepBatchState,
  to: SweepBatchState,
  ctx: SweepBatchTransitionContext,
): void {
  if (!isSweepBatchTransitionPermitted(from, to)) {
    throw new InvalidStateTransitionError(`Forbidden sweep batch transition: ${from} -> ${to}`, {
      from,
      to,
    });
  }

  if (from === 'PREPARING' && to === 'SUBMITTING') {
    if (!ctx.txHash || ctx.timeoutLedger === undefined || ctx.timeoutLedger === null) {
      throw new InvalidStateTransitionError(
        'PREPARING -> SUBMITTING requires pre-computed txHash and bounded timeoutLedger',
        { from, to },
      );
    }
    return;
  }

  if (from === 'PREPARING' && to === 'FAILED_RETRYABLE') {
    if (ctx.txHash !== undefined && ctx.txHash !== null) {
      throw new InvalidStateTransitionError(
        'PREPARING -> FAILED_RETRYABLE is only valid before any txHash is signed/persisted',
        { from, to },
      );
    }
    return;
  }

  if (
    (from === 'SUBMITTING' && (to === 'SUBMITTED' || to === 'RECONCILIATION_REQUIRED')) ||
    (from === 'SUBMITTED' && to === 'RECONCILIATION_REQUIRED')
  ) {
    if (!ctx.txHash) {
      throw new InvalidStateTransitionError(`${from} -> ${to} requires persisted txHash`, {
        from,
        to,
      });
    }
    return;
  }

  if (from === 'SUBMITTED' && to === 'CONFIRMED') {
    if (!ctx.vaultEventId || ctx.confirmedLedger === undefined || ctx.confirmedLedger === null) {
      throw new InvalidStateTransitionError(
        'SUBMITTED -> CONFIRMED requires indexed vaultEventId and confirmedLedger',
        { from, to },
      );
    }
    return;
  }

  if (from === 'RECONCILIATION_REQUIRED' && to === 'CONFIRMED') {
    if (
      ctx.expectedNonce === undefined ||
      ctx.expectedNonce === null ||
      ctx.onChainNonce === undefined ||
      ctx.onChainNonce === null ||
      ctx.onChainNonce <= ctx.expectedNonce ||
      ctx.matchingSweepIdOnChain !== true ||
      !ctx.vaultEventId
    ) {
      throw new InvalidStateTransitionError(
        'RECONCILIATION_REQUIRED -> CONFIRMED requires onChainNonce > expectedNonce and matching indexed wflow_sweep vaultEventId',
        { from, to },
      );
    }
    return;
  }

  if (from === 'RECONCILIATION_REQUIRED' && to === 'FAILED_TERMINAL') {
    if (
      ctx.expectedNonce === undefined ||
      ctx.expectedNonce === null ||
      ctx.onChainNonce === undefined ||
      ctx.onChainNonce === null ||
      ctx.onChainNonce <= ctx.expectedNonce ||
      ctx.matchingSweepIdOnChain !== false
    ) {
      throw new InvalidStateTransitionError(
        'RECONCILIATION_REQUIRED -> FAILED_TERMINAL requires proof that another tx (different sweep_id) consumed expectedNonce',
        { from, to },
      );
    }
    return;
  }

  if (from === 'RECONCILIATION_REQUIRED' && to === 'FAILED_RETRYABLE') {
    if (ctx.archivalOrRpcError === true || ctx.sweepRecordState === 'ARCHIVAL_OR_RPC_ERROR') {
      throw new InvalidStateTransitionError(
        'ARCHIVAL SAFETY VIOLATION: cannot transition RECONCILIATION_REQUIRED -> FAILED_RETRYABLE on archival or RPC error',
        { from, to, archivalOrRpcError: true },
      );
    }
    if (ctx.sweepRecordState !== 'CLEAN_NONE') {
      throw new InvalidStateTransitionError(
        `RECONCILIATION_REQUIRED -> FAILED_RETRYABLE requires verified CLEAN_NONE sweep_record (got ${String(ctx.sweepRecordState)})`,
        { from, to, sweepRecordState: ctx.sweepRecordState },
      );
    }
    if (
      ctx.expectedNonce === undefined ||
      ctx.expectedNonce === null ||
      ctx.onChainNonce === undefined ||
      ctx.onChainNonce === null ||
      ctx.onChainNonce !== ctx.expectedNonce
    ) {
      throw new InvalidStateTransitionError(
        'RECONCILIATION_REQUIRED -> FAILED_RETRYABLE requires onChainNonce === expectedNonce',
        { from, to },
      );
    }
    // Approved Refinement G-2:
    // - Finalized on-chain FAILED tx: consensus-finalized non-execution (source seq consumed,
    //   contract state atomically rolled back), STILL requiring unchanged onChainNonce + CLEAN_NONE
    //   (catches #14 InvalidNonce / #15 SweepIdAlreadyUsed where another tx won).
    // - NOT_FOUND tx: additionally requires consensus expiry latestLedger > timeoutLedger + 2.
    if (ctx.txStatus === 'FAILED') {
      return;
    }
    if (ctx.txStatus !== 'NOT_FOUND') {
      throw new InvalidStateTransitionError(
        `RECONCILIATION_REQUIRED -> FAILED_RETRYABLE requires txStatus === FAILED or NOT_FOUND (got ${String(ctx.txStatus)})`,
        { from, to, txStatus: ctx.txStatus },
      );
    }
    if (
      ctx.timeoutLedger === undefined ||
      ctx.timeoutLedger === null ||
      ctx.latestLedger === undefined ||
      ctx.latestLedger === null ||
      ctx.latestLedger <= ctx.timeoutLedger + 2n
    ) {
      throw new InvalidStateTransitionError(
        'RECONCILIATION_REQUIRED -> FAILED_RETRYABLE on NOT_FOUND requires latestLedger > timeoutLedger + 2',
        { from, to },
      );
    }
  }
}
