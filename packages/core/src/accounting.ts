import type { HexSha256 } from './addresses.js';
import { InvariantViolationError } from './errors.js';
import {
  type I128,
  type LedgerSeq,
  type NonNegativeI128,
  type PositiveI128,
  type U64,
  checkedAddI128,
  checkedSubI128,
  parseI128,
  parseNonNegativeI128,
  parsePositiveI128,
  parseU64,
} from './numeric.js';
import type { DepositEntity, ReconciliationStatus } from './types.js';

/**
 * Compute WFlowVault's fixed discrete ledger window bucket (`ledger_seq / window_ledgers`).
 * Explicitly NOT a sliding 24-hour wall-clock window.
 */
export function computeWindowBucket(ledgerSeq: LedgerSeq, windowLedgers: number): U64 {
  if (!Number.isInteger(windowLedgers) || windowLedgers <= 0 || windowLedgers > 0xffff_ffff) {
    throw new InvariantViolationError(
      `windowLedgers must be a positive u32 integer, got ${String(windowLedgers)}`,
    );
  }
  return parseU64(ledgerSeq / BigInt(windowLedgers));
}

export type SweepPlanResult =
  | {
      readonly action: 'DEFER';
      readonly reason:
        | 'NO_ELIGIBLE_DEPOSITS'
        | 'WINDOW_EXHAUSTED'
        | 'INSUFFICIENT_VAULT_BALANCE'
        | 'BELOW_MIN_THRESHOLD';
      readonly availableCap: NonNegativeI128;
      readonly candidateTotal: NonNegativeI128;
    }
  | {
      readonly action: 'CREATE_BATCH';
      readonly selectedDepositIds: readonly string[];
      readonly totalAmount: PositiveI128;
      readonly availableCap: PositiveI128;
    };

/**
 * Pure oldest-first sweep batch sizer enforcing WFlowVault's single-sweep cap,
 * fixed discrete ledger window cap, live vault balance, and minimum threshold.
 * Rejects any non-ATTRIBUTED, non-CONFIRMED, or already-queued deposit fail-closed.
 */
export function planSweepBatch(params: {
  readonly eligibleDeposits: readonly Pick<
    DepositEntity,
    'depositId' | 'classification' | 'status' | 'sweepBatchId' | 'amountStroops'
  >[];
  readonly vaultBalance: NonNegativeI128;
  readonly maxSingleSweep: PositiveI128;
  readonly windowLimit: PositiveI128;
  readonly windowSpent: NonNegativeI128;
  readonly minSweepThreshold: PositiveI128;
}): SweepPlanResult {
  const vaultBal = parseNonNegativeI128(params.vaultBalance);
  const maxSingle = parsePositiveI128(params.maxSingleSweep);
  const windowLim = parsePositiveI128(params.windowLimit);
  const windowSp = parseNonNegativeI128(params.windowSpent);
  const minThreshold = parsePositiveI128(params.minSweepThreshold);

  if (windowLim < maxSingle) {
    throw new InvariantViolationError('windowLimit cannot be less than maxSingleSweep');
  }

  // Strictly reject ineligible deposits rather than silently skipping them
  for (const dep of params.eligibleDeposits) {
    if (
      dep.classification !== 'ATTRIBUTED' ||
      dep.status !== 'CONFIRMED' ||
      dep.sweepBatchId !== null
    ) {
      throw new InvariantViolationError(
        `Ineligible deposit ${dep.depositId} passed to sweep planner`,
        {
          depositId: dep.depositId,
          classification: dep.classification,
          status: dep.status,
          sweepBatchId: dep.sweepBatchId,
        },
      );
    }
    parsePositiveI128(dep.amountStroops);
  }

  const remainingWindowRaw = windowLim > windowSp ? checkedSubI128(windowLim, windowSp) : (0n as I128);
  const remainingWindow = parseNonNegativeI128(remainingWindowRaw);

  if (remainingWindow === 0n) {
    return {
      action: 'DEFER',
      reason: 'WINDOW_EXHAUSTED',
      availableCap: 0n as NonNegativeI128,
      candidateTotal: 0n as NonNegativeI128,
    };
  }

  if (vaultBal === 0n) {
    return {
      action: 'DEFER',
      reason: 'INSUFFICIENT_VAULT_BALANCE',
      availableCap: 0n as NonNegativeI128,
      candidateTotal: 0n as NonNegativeI128,
    };
  }

  let availableCap: bigint = vaultBal;
  if (maxSingle < availableCap) availableCap = maxSingle;
  if (remainingWindow < availableCap) availableCap = remainingWindow;
  const cap = parsePositiveI128(availableCap);

  if (params.eligibleDeposits.length === 0) {
    return {
      action: 'DEFER',
      reason: 'NO_ELIGIBLE_DEPOSITS',
      availableCap: cap,
      candidateTotal: 0n as NonNegativeI128,
    };
  }

  const selectedDepositIds: string[] = [];
  let runningTotal: I128 = 0n as I128;

  for (const dep of params.eligibleDeposits) {
    const nextTotal = checkedAddI128(runningTotal, dep.amountStroops);
    if (nextTotal <= cap) {
      selectedDepositIds.push(dep.depositId);
      runningTotal = nextTotal;
    }
  }

  if (selectedDepositIds.length === 0 || runningTotal < minThreshold) {
    return {
      action: 'DEFER',
      reason: 'BELOW_MIN_THRESHOLD',
      availableCap: cap,
      candidateTotal: parseNonNegativeI128(runningTotal),
    };
  }

  return {
    action: 'CREATE_BATCH',
    selectedDepositIds,
    totalAmount: parsePositiveI128(runningTotal),
    availableCap: cap,
  };
}

export interface AccountingInputs {
  readonly expectedWasmHash: HexSha256;
  readonly observedWasmHash: HexSha256;
  readonly openingBalance: I128;
  readonly attributedIn: NonNegativeI128;
  readonly unattributedIn: NonNegativeI128;
  readonly otherIn: NonNegativeI128;
  readonly sweptOut: NonNegativeI128;
  readonly rescuedOut: NonNegativeI128;
  readonly clawbackOut: NonNegativeI128;
  readonly onChainBalance: I128;
  readonly onChainTotalSwept?: NonNegativeI128;
  readonly onChainTotalRescued?: NonNegativeI128;
}

export interface ReconciliationEvaluation {
  readonly wasmHashMatch: boolean;
  readonly expectedBalance: I128;
  readonly onChainBalance: I128;
  readonly deltaStroops: I128;
  readonly totalSweptMatch: boolean;
  readonly totalRescuedMatch: boolean;
  readonly status: ReconciliationStatus;
}

/**
 * Evaluate expanded WFlowVault accounting reconciliation:
 *   ExpectedBalance = B0 + D_attributed + D_unattributed + I_other - S_swept - R_rescued - C_clawback
 *   Delta = OnChainBalance - ExpectedBalance
 */
export function evaluateReconciliation(inputs: AccountingInputs): ReconciliationEvaluation {
  const b0 = parseI128(inputs.openingBalance);
  const dAttr = parseNonNegativeI128(inputs.attributedIn);
  const dUnattr = parseNonNegativeI128(inputs.unattributedIn);
  const iOther = parseNonNegativeI128(inputs.otherIn);
  const sSwept = parseNonNegativeI128(inputs.sweptOut);
  const rRescued = parseNonNegativeI128(inputs.rescuedOut);
  const cClawback = parseNonNegativeI128(inputs.clawbackOut);
  const onChainBal = parseI128(inputs.onChainBalance);

  let expected: I128 = b0;
  expected = checkedAddI128(expected, dAttr);
  expected = checkedAddI128(expected, dUnattr);
  expected = checkedAddI128(expected, iOther);
  expected = checkedSubI128(expected, sSwept);
  expected = checkedSubI128(expected, rRescued);
  expected = checkedSubI128(expected, cClawback);

  const deltaStroops = checkedSubI128(onChainBal, expected);
  const wasmHashMatch = inputs.observedWasmHash === inputs.expectedWasmHash;
  const totalSweptMatch =
    inputs.onChainTotalSwept === undefined
      ? true
      : parseNonNegativeI128(inputs.onChainTotalSwept) === sSwept;
  const totalRescuedMatch =
    inputs.onChainTotalRescued === undefined
      ? true
      : parseNonNegativeI128(inputs.onChainTotalRescued) === rRescued;

  let status: ReconciliationStatus;
  if (!wasmHashMatch) {
    status = 'WASM_MISMATCH_HALTED';
  } else if (deltaStroops !== 0n || !totalSweptMatch || !totalRescuedMatch) {
    status = 'DRIFT_HALTED';
  } else {
    status = 'MATCH';
  }

  return {
    wasmHashMatch,
    expectedBalance: expected,
    onChainBalance: onChainBal,
    deltaStroops,
    totalSweptMatch,
    totalRescuedMatch,
    status,
  };
}
