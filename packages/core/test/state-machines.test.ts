import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEPOSIT_STATUSES,
  InvalidStateTransitionError,
  PERMITTED_DEPOSIT_TRANSITIONS,
  PERMITTED_SWEEP_BATCH_TRANSITIONS,
  SWEEP_BATCH_STATES,
  assertDepositTransition,
  assertSweepBatchTransition,
  isDepositTransitionPermitted,
  isSweepBatchTransitionPermitted,
  parseHexSha256,
  parseLedgerSeq,
  parseU64,
  validateEventId,
} from '../src/index.js';

const TX_HASH = parseHexSha256('11'.repeat(32));
const EVENT_ID = validateEventId('0026885649164509184-0000000000');

describe('packages/core Deposit & SweepBatch state machines', () => {
  it('exhaustively verifies all 5x5 Deposit transition pairs and Decision 1 quarantine lock', () => {
    for (const from of DEPOSIT_STATUSES) {
      for (const to of DEPOSIT_STATUSES) {
        const expectedPermitted = PERMITTED_DEPOSIT_TRANSITIONS[from].includes(to);
        assert.equal(isDepositTransitionPermitted(from, to), expectedPermitted);

        if (!expectedPermitted) {
          assert.throws(
            () =>
              assertDepositTransition(from, to, {
                classification: 'ATTRIBUTED',
                customerId: 'cust-1',
                sweepBatchId: 'batch-1',
                linkedBatchState: 'CONFIRMED',
                vaultEventId: EVENT_ID,
                resolutionNote: 'manual review',
                actorKeyId: 'op-1',
              }),
            InvalidStateTransitionError,
            `Expected forbidden deposit transition ${from} -> ${to} to throw`,
          );
        }
      }
    }

    // Explicitly verify Decision 1: QUARANTINED cannot transition to CONFIRMED, SWEEP_QUEUED, or SWEPT
    assert.equal(isDepositTransitionPermitted('QUARANTINED', 'CONFIRMED'), false);
    assert.equal(isDepositTransitionPermitted('QUARANTINED', 'SWEEP_QUEUED'), false);
    assert.equal(isDepositTransitionPermitted('QUARANTINED', 'SWEPT'), false);
    assert.equal(isDepositTransitionPermitted('MANUALLY_RESOLVED', 'CONFIRMED'), false);
    assert.equal(isDepositTransitionPermitted('MANUALLY_RESOLVED', 'SWEEP_QUEUED'), false);

    // Valid Deposit happy path & recovery unlink
    assert.doesNotThrow(() =>
      assertDepositTransition('CONFIRMED', 'SWEEP_QUEUED', {
        classification: 'ATTRIBUTED',
        customerId: 'cust-1',
        sweepBatchId: 'batch-1',
      }),
    );
    assert.doesNotThrow(() =>
      assertDepositTransition('SWEEP_QUEUED', 'SWEPT', {
        classification: 'ATTRIBUTED',
        linkedBatchState: 'CONFIRMED',
        vaultEventId: EVENT_ID,
      }),
    );
    assert.doesNotThrow(() =>
      assertDepositTransition('SWEEP_QUEUED', 'CONFIRMED', {
        classification: 'ATTRIBUTED',
        linkedBatchState: 'FAILED_RETRYABLE',
      }),
    );
    assert.doesNotThrow(() =>
      assertDepositTransition('QUARANTINED', 'MANUALLY_RESOLVED', {
        classification: 'UNATTRIBUTED_NO_MUXED_ID',
        resolutionNote: 'Verified off-chain refund ticket #42',
        actorKeyId: 'operator-key-1',
      }),
    );

    // Missing guards rejected
    assert.throws(
      () =>
        assertDepositTransition('QUARANTINED', 'MANUALLY_RESOLVED', {
          classification: 'UNATTRIBUTED_NO_MUXED_ID',
          resolutionNote: '   ',
          actorKeyId: 'operator-key-1',
        }),
      InvalidStateTransitionError,
    );
    assert.throws(
      () =>
        assertDepositTransition('CONFIRMED', 'SWEEP_QUEUED', {
          classification: 'UNATTRIBUTED_UNKNOWN_ID',
          customerId: 'cust-1',
          sweepBatchId: 'batch-1',
        }),
      InvalidStateTransitionError,
    );
  });

  it('exhaustively verifies all 7x7 SweepBatch transition pairs and archival fail-closed rule', () => {
    for (const from of SWEEP_BATCH_STATES) {
      for (const to of SWEEP_BATCH_STATES) {
        const expectedPermitted = PERMITTED_SWEEP_BATCH_TRANSITIONS[from].includes(to);
        assert.equal(isSweepBatchTransitionPermitted(from, to), expectedPermitted);

        if (!expectedPermitted) {
          assert.throws(
            () =>
              assertSweepBatchTransition(from, to, {
                txHash: TX_HASH,
                timeoutLedger: parseLedgerSeq('1000'),
                latestLedger: parseLedgerSeq('1005'),
                confirmedLedger: parseLedgerSeq('1001'),
                vaultEventId: EVENT_ID,
                expectedNonce: parseU64('0'),
                onChainNonce: parseU64('1'),
                matchingSweepIdOnChain: true,
                txStatus: 'NOT_FOUND',
                sweepRecordState: 'CLEAN_NONE',
                archivalOrRpcError: false,
              }),
            InvalidStateTransitionError,
            `Expected forbidden sweep transition ${from} -> ${to} to throw`,
          );
        }
      }
    }

    // Valid write-ahead progression
    assert.doesNotThrow(() =>
      assertSweepBatchTransition('PREPARING', 'SUBMITTING', {
        txHash: TX_HASH,
        timeoutLedger: parseLedgerSeq('1024'),
      }),
    );
    assert.doesNotThrow(() =>
      assertSweepBatchTransition('PREPARING', 'FAILED_RETRYABLE', { txHash: null }),
    );
    assert.throws(
      () => assertSweepBatchTransition('PREPARING', 'FAILED_RETRYABLE', { txHash: TX_HASH }),
      InvalidStateTransitionError,
    );

    // Valid RECONCILIATION_REQUIRED -> FAILED_RETRYABLE (all proofs satisfied)
    assert.doesNotThrow(() =>
      assertSweepBatchTransition('RECONCILIATION_REQUIRED', 'FAILED_RETRYABLE', {
        timeoutLedger: parseLedgerSeq('1024'),
        latestLedger: parseLedgerSeq('1027'), // > 1024 + 2
        txStatus: 'NOT_FOUND',
        expectedNonce: parseU64('5'),
        onChainNonce: parseU64('5'),
        sweepRecordState: 'CLEAN_NONE',
        archivalOrRpcError: false,
      }),
    );

    // CRITICAL ARCHIVAL SAFETY: archival/RPC error MUST ALWAYS block FAILED_RETRYABLE
    assert.throws(
      () =>
        assertSweepBatchTransition('RECONCILIATION_REQUIRED', 'FAILED_RETRYABLE', {
          timeoutLedger: parseLedgerSeq('1024'),
          latestLedger: parseLedgerSeq('1050'),
          txStatus: 'NOT_FOUND',
          expectedNonce: parseU64('5'),
          onChainNonce: parseU64('5'),
          sweepRecordState: 'ARCHIVAL_OR_RPC_ERROR',
          archivalOrRpcError: true,
        }),
      InvalidStateTransitionError,
    );

    // Before timeout_ledger + 2 safety margin MUST be rejected
    assert.throws(
      () =>
        assertSweepBatchTransition('RECONCILIATION_REQUIRED', 'FAILED_RETRYABLE', {
          timeoutLedger: parseLedgerSeq('1024'),
          latestLedger: parseLedgerSeq('1026'), // not > 1024 + 2
          txStatus: 'NOT_FOUND',
          expectedNonce: parseU64('5'),
          onChainNonce: parseU64('5'),
          sweepRecordState: 'CLEAN_NONE',
          archivalOrRpcError: false,
        }),
      InvalidStateTransitionError,
    );

    // Out-of-band Admin rescue_token consumed expectedNonce -> FAILED_TERMINAL allowed
    assert.doesNotThrow(() =>
      assertSweepBatchTransition('RECONCILIATION_REQUIRED', 'FAILED_TERMINAL', {
        expectedNonce: parseU64('5'),
        onChainNonce: parseU64('6'),
        matchingSweepIdOnChain: false,
      }),
    );

    // Approved Refinement G-2: Consensus-finalized FAILED tx -> FAILED_RETRYABLE allowed ONLY when
    // onChainNonce === expectedNonce, sweepRecordState === CLEAN_NONE, and zero archival/RPC error
    assert.doesNotThrow(() =>
      assertSweepBatchTransition('RECONCILIATION_REQUIRED', 'FAILED_RETRYABLE', {
        txStatus: 'FAILED',
        expectedNonce: parseU64('5'),
        onChainNonce: parseU64('5'),
        sweepRecordState: 'CLEAN_NONE',
        archivalOrRpcError: false,
      }),
    );

    // G-2 negative checks: finalized FAILED tx with changed nonce (#14), FOUND record (#15), or archival error MUST throw!
    assert.throws(
      () =>
        assertSweepBatchTransition('RECONCILIATION_REQUIRED', 'FAILED_RETRYABLE', {
          txStatus: 'FAILED',
          expectedNonce: parseU64('5'),
          onChainNonce: parseU64('6'),
          sweepRecordState: 'CLEAN_NONE',
          archivalOrRpcError: false,
        }),
      InvalidStateTransitionError,
    );
    assert.throws(
      () =>
        assertSweepBatchTransition('RECONCILIATION_REQUIRED', 'FAILED_RETRYABLE', {
          txStatus: 'FAILED',
          expectedNonce: parseU64('5'),
          onChainNonce: parseU64('5'),
          sweepRecordState: 'FOUND',
          archivalOrRpcError: false,
        }),
      InvalidStateTransitionError,
    );
    assert.throws(
      () =>
        assertSweepBatchTransition('RECONCILIATION_REQUIRED', 'FAILED_RETRYABLE', {
          txStatus: 'FAILED',
          expectedNonce: parseU64('5'),
          onChainNonce: parseU64('5'),
          sweepRecordState: 'ARCHIVAL_OR_RPC_ERROR',
          archivalOrRpcError: true,
        }),
      InvalidStateTransitionError,
    );
  });
});
