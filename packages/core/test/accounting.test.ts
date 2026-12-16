import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  InvariantViolationError,
  MAX_U64,
  computeWindowBucket,
  evaluateReconciliation,
  parseHexSha256,
  parseI128,
  parseLedgerSeq,
  parseNonNegativeI128,
  parsePositiveI128,
  planSweepBatch,
} from '../src/index.js';

const HASH_OK = parseHexSha256('528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003');
const HASH_BAD = parseHexSha256('ff'.repeat(32));

function createSeededPrng(seed: bigint): () => bigint {
  let state = seed & MAX_U64;
  return () => {
    state = (state + 0x9e3779b97f4a7c15n) & MAX_U64;
    let z = state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MAX_U64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MAX_U64;
    return (z ^ (z >> 31n)) & MAX_U64;
  };
}

describe('packages/core fixed-window sweep sizing & accounting reconciliation', () => {
  it('computes fixed discrete ledger window buckets and boundary rollovers', () => {
    assert.equal(computeWindowBucket(parseLedgerSeq('17279'), 17_280), 0n);
    assert.equal(computeWindowBucket(parseLedgerSeq('17280'), 17_280), 1n);
    assert.equal(computeWindowBucket(parseLedgerSeq('34560'), 17_280), 2n);
    assert.throws(() => computeWindowBucket(parseLedgerSeq('100'), 0), InvariantViolationError);
  });

  it('plans oldest-first sweep batches within single-sweep, fixed-window, and vault-balance caps', () => {
    const eligible = [
      {
        depositId: 'd1',
        classification: 'ATTRIBUTED' as const,
        status: 'CONFIRMED' as const,
        sweepBatchId: null,
        amountStroops: parsePositiveI128('30000000'),
      },
      {
        depositId: 'd2',
        classification: 'ATTRIBUTED' as const,
        status: 'CONFIRMED' as const,
        sweepBatchId: null,
        amountStroops: parsePositiveI128('25000000'),
      },
      {
        depositId: 'd3',
        classification: 'ATTRIBUTED' as const,
        status: 'CONFIRMED' as const,
        sweepBatchId: null,
        amountStroops: parsePositiveI128('10000000'),
      },
    ];

    // Remaining window = 45M, maxSingle = 50M, vaultBal = 100M -> cap = 45M -> selects d1 (30M) + d3 (10M) = 40M
    const plan = planSweepBatch({
      eligibleDeposits: eligible,
      vaultBalance: parseNonNegativeI128('100000000'),
      maxSingleSweep: parsePositiveI128('50000000'),
      windowLimit: parsePositiveI128('100000000'),
      windowSpent: parseNonNegativeI128('55000000'),
      minSweepThreshold: parsePositiveI128('10000000'),
    });
    assert.equal(plan.action, 'CREATE_BATCH');
    assert.deepEqual(plan.selectedDepositIds, ['d1', 'd3']);
    assert.equal(plan.totalAmount, 40_000_000n);
    assert.equal(plan.availableCap, 45_000_000n);

    // Exhausted window defers cleanly
    const exhausted = planSweepBatch({
      eligibleDeposits: eligible,
      vaultBalance: parseNonNegativeI128('100000000'),
      maxSingleSweep: parsePositiveI128('50000000'),
      windowLimit: parsePositiveI128('100000000'),
      windowSpent: parseNonNegativeI128('100000000'),
      minSweepThreshold: parsePositiveI128('1'),
    });
    assert.equal(exhausted.action, 'DEFER');
    assert.equal(exhausted.reason, 'WINDOW_EXHAUSTED');

    // Below min threshold defers cleanly
    const belowMin = planSweepBatch({
      eligibleDeposits: [eligible[2]!],
      vaultBalance: parseNonNegativeI128('100000000'),
      maxSingleSweep: parsePositiveI128('50000000'),
      windowLimit: parsePositiveI128('100000000'),
      windowSpent: parseNonNegativeI128('0'),
      minSweepThreshold: parsePositiveI128('20000000'),
    });
    assert.equal(belowMin.action, 'DEFER');
    assert.equal(belowMin.reason, 'BELOW_MIN_THRESHOLD');

    // Quarantined deposit passed to sweep planner throws InvariantViolationError
    assert.throws(
      () =>
        planSweepBatch({
          eligibleDeposits: [
            {
              depositId: 'q1',
              classification: 'UNATTRIBUTED_NO_MUXED_ID',
              status: 'QUARANTINED',
              sweepBatchId: null,
              amountStroops: parsePositiveI128('1000'),
            },
          ],
          vaultBalance: parseNonNegativeI128('100000'),
          maxSingleSweep: parsePositiveI128('50000'),
          windowLimit: parsePositiveI128('100000'),
          windowSpent: parseNonNegativeI128('0'),
          minSweepThreshold: parsePositiveI128('1'),
        }),
      InvariantViolationError,
    );
  });

  it('property (seed=0x57464c4f57334202): 200 random accounting histories conserve exact balance and detect ±1 stroop drift', () => {
    const nextU64 = createSeededPrng(0x57464c4f57334202n);

    for (let i = 0; i < 200; i += 1) {
      const b0 = parseI128(nextU64() % 1_000_000_000n);
      const dAttr = parseNonNegativeI128(nextU64() % 10_000_000_000n);
      const dUnattr = parseNonNegativeI128(nextU64() % 500_000_000n);
      const iOther = parseNonNegativeI128(nextU64() % 200_000_000n);
      const grossIn = b0 + dAttr + dUnattr + iOther;

      const sSwept = parseNonNegativeI128(nextU64() % (grossIn / 2n + 1n));
      const rRescued = parseNonNegativeI128(nextU64() % ((grossIn - sSwept) / 2n + 1n));
      const cClawback = parseNonNegativeI128(nextU64() % ((grossIn - sSwept - rRescued) / 2n + 1n));
      const exactBalance = parseI128(grossIn - sSwept - rRescued - cClawback);

      const matchRes = evaluateReconciliation({
        expectedWasmHash: HASH_OK,
        observedWasmHash: HASH_OK,
        openingBalance: b0,
        attributedIn: dAttr,
        unattributedIn: dUnattr,
        otherIn: iOther,
        sweptOut: sSwept,
        rescuedOut: rRescued,
        clawbackOut: cClawback,
        onChainBalance: exactBalance,
        onChainTotalSwept: sSwept,
        onChainTotalRescued: rRescued,
      });
      assert.equal(matchRes.status, 'MATCH');
      assert.equal(matchRes.deltaStroops, 0n);

      // Inject +1 stroop drift -> DRIFT_HALTED
      const driftRes = evaluateReconciliation({
        expectedWasmHash: HASH_OK,
        observedWasmHash: HASH_OK,
        openingBalance: b0,
        attributedIn: dAttr,
        unattributedIn: dUnattr,
        otherIn: iOther,
        sweptOut: sSwept,
        rescuedOut: rRescued,
        clawbackOut: cClawback,
        onChainBalance: parseI128(exactBalance + 1n),
      });
      assert.equal(driftRes.status, 'DRIFT_HALTED');
      assert.equal(driftRes.deltaStroops, 1n);

      // Wasm mismatch -> WASM_MISMATCH_HALTED even when balance matches
      const wasmRes = evaluateReconciliation({
        expectedWasmHash: HASH_OK,
        observedWasmHash: HASH_BAD,
        openingBalance: b0,
        attributedIn: dAttr,
        unattributedIn: dUnattr,
        otherIn: iOther,
        sweptOut: sSwept,
        rescuedOut: rRescued,
        clawbackOut: cClawback,
        onChainBalance: exactBalance,
      });
      assert.equal(wasmRes.status, 'WASM_MISMATCH_HALTED');
      assert.equal(wasmRes.wasmHashMatch, false);
    }
  });
});
