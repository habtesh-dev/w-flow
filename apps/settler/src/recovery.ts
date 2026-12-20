import type { Logger } from 'pino';
import type { PoolClient } from 'pg';
import {
  type AccountAddress,
  type LedgerSeq,
  type SweepBatchEntity,
  VaultErrorCode,
  getVaultErrorName,
} from '../../../packages/core/src/index.js';
import {
  type SettlementVaultRecord,
  abortPreparingBatchToRetryable,
  confirmSweepBatchWithEvent,
  findIndexedVaultActionByNonce,
  getSweepBatchById,
  haltVaultForSettlerSafety,
  recordSweepAttempt,
  resolveBatchFailedRetryableAndUnlink,
  resolveBatchFailedTerminal,
  syncVaultObservedPauseState,
  transitionBatchToReconciliationRequired,
  verifyBatchMembershipIntegrity,
} from '../../../packages/db/src/index.js';
import {
  type FailoverSettlerRpcManager,
  SettlerRpcArchivalError,
  SettlerRpcProtocolError,
  SettlerRpcTransientError,
} from './rpc-client.js';

export type RecoveryOutcome =
  | {
      readonly outcome: 'ABORTED_PREPARING_TO_RETRYABLE';
      readonly sweepBatchId: string;
      readonly unlinkedDepositCount: number;
    }
  | {
      readonly outcome: 'CONFIRMED';
      readonly sweepBatchId: string;
      readonly confirmedLedger: LedgerSeq;
      readonly vaultEventId: string;
      readonly sweptDepositCount: number;
    }
  | {
      readonly outcome: 'STILL_PENDING';
      readonly sweepBatchId: string;
      readonly latestLedger: LedgerSeq;
    }
  | {
      readonly outcome: 'WAITING_FOR_INDEXER_CONFIRMATION';
      readonly sweepBatchId: string;
      readonly latestLedger: LedgerSeq;
    }
  | {
      readonly outcome: 'WAITING_FOR_INDEXER_NONCE_EVENT';
      readonly sweepBatchId: string;
      readonly latestLedger: LedgerSeq;
    }
  | {
      readonly outcome: 'RESOLVED_FAILED_RETRYABLE';
      readonly sweepBatchId: string;
      readonly unlinkedDepositCount: number;
      readonly reason: string;
    }
  | {
      readonly outcome: 'RESOLVED_FAILED_TERMINAL';
      readonly sweepBatchId: string;
      readonly unlinkedDepositCount: number;
      readonly competingEventId: string;
    }
  | {
      readonly outcome: 'HALTED_ARCHIVAL_ERROR';
      readonly sweepBatchId: string;
      readonly detail: string;
    }
  | {
      readonly outcome: 'HALTED_PROVIDER_DISAGREEMENT';
      readonly sweepBatchId: string;
      readonly detail: string;
    }
  | {
      readonly outcome: 'HALTED_RESCUE_OR_NONCE_CONFLICT';
      readonly sweepBatchId: string;
      readonly detail: string;
    }
  | {
      readonly outcome: 'HALTED_ATTRIBUTE_MISMATCH';
      readonly sweepBatchId: string;
      readonly detail: string;
    }
  | {
      readonly outcome: 'HALTED_INVARIANT_VIOLATION';
      readonly sweepBatchId: string;
      readonly detail: string;
    }
  | {
      readonly outcome: 'HALTED_VAULT_DEPOSITS_LOCKED';
      readonly sweepBatchId: string;
      readonly detail: string;
    }
  | {
      readonly outcome: 'DEFERRED_TRANSIENT_RPC_ERROR';
      readonly sweepBatchId: string;
      readonly detail: string;
    };

function isPolicyMismatchVaultError(code: VaultErrorCode | null): boolean {
  return (
    code === VaultErrorCode.Unauthorized ||
    code === VaultErrorCode.TokenNotAllowed ||
    code === VaultErrorCode.DestinationNotAllowed ||
    code === VaultErrorCode.SelfDestinationNotAllowed
  );
}

/**
 * Deterministic recovery engine for any active or ambiguous sweep batch
 * (PREPARING, SUBMITTING, SUBMITTED, RECONCILIATION_REQUIRED).
 *
 * Enforces all three Phase 3D.2 safeguards:
 * 1. Authoritative on-chain state (sweep_nonce, sweep_record, getTransaction) is queried via RPC.
 * 2. Never assumes nonce advancement proves our batch succeeded; never unlinks on halted vaults.
 * 3. Fails closed on archival errors, provider disagreement, incomplete responses, and rescues.
 */
export async function recoverActiveSweepBatch(
  client: PoolClient,
  rpcManager: FailoverSettlerRpcManager,
  params: {
    readonly vault: SettlementVaultRecord;
    readonly batch: SweepBatchEntity;
    readonly readSourceAccount: AccountAddress;
    readonly logger?: Logger;
    readonly beforeConfirmCommitHook?: (tx: PoolClient) => Promise<void>;
  },
): Promise<RecoveryOutcome> {
  const { vault, readSourceAccount, logger } = params;
  let batch = params.batch;

  // 1. PREPARING state
  if (batch.state === 'PREPARING') {
    if (batch.txHash !== null) {
      const detail = `Corrupt PREPARING batch ${batch.sweepBatchId} has non-null tx_hash ${batch.txHash}`;
      await haltVaultForSettlerSafety(client, {
        vaultId: vault.vaultId,
        haltReason: 'CORRUPT_PREPARING_BATCH_WITH_TX_HASH',
        auditAction: 'VAULT_HALTED_CORRUPT_PREPARING_BATCH',
        details: { sweepBatchId: batch.sweepBatchId, txHash: batch.txHash },
      });
      return { outcome: 'HALTED_INVARIANT_VIOLATION', sweepBatchId: batch.sweepBatchId, detail };
    }
    const aborted = await abortPreparingBatchToRetryable(client, {
      sweepBatchId: batch.sweepBatchId,
      errorCode: 'CRASH_BEFORE_TX2_PREPARING',
      errorDetail: 'Recovered orphaned PREPARING batch with tx_hash IS NULL (never transmitted)',
    });
    return {
      outcome: 'ABORTED_PREPARING_TO_RETRYABLE',
      sweepBatchId: batch.sweepBatchId,
      unlinkedDepositCount: aborted.unlinkedDepositCount,
    };
  }

  // 2. SUBMITTING -> always escalate to RECONCILIATION_REQUIRED before probing
  if (batch.state === 'SUBMITTING') {
    batch = await transitionBatchToReconciliationRequired(client, {
      sweepBatchId: batch.sweepBatchId,
      errorCode: 'AMBIGUOUS_SUBMITTING_RECOVERY',
      errorDetail: 'Recovered batch in SUBMITTING state after crash or ambiguous sendTransaction',
    });
  }

  // Re-read fresh batch state in case Phase 3C Stream B confirmed it concurrently
  const fresh = await getSweepBatchById(client, batch.sweepBatchId);
  if (!fresh) {
    throw new Error(`Active sweep batch ${batch.sweepBatchId} vanished during recovery`);
  }
  batch = fresh;
  if (batch.state === 'CONFIRMED' && batch.confirmedLedger !== null && batch.vaultEventId !== null) {
    return {
      outcome: 'CONFIRMED',
      sweepBatchId: batch.sweepBatchId,
      confirmedLedger: batch.confirmedLedger,
      vaultEventId: batch.vaultEventId,
      sweptDepositCount: 0,
    };
  }

  if (batch.txHash === null) {
    const detail = `Batch ${batch.sweepBatchId} in state ${batch.state} is missing tx_hash`;
    await haltVaultForSettlerSafety(client, {
      vaultId: vault.vaultId,
      haltReason: 'MISSING_TX_HASH_IN_FLIGHT_BATCH',
      auditAction: 'VAULT_HALTED_MISSING_TX_HASH',
      details: { sweepBatchId: batch.sweepBatchId, state: batch.state },
    });
    return { outcome: 'HALTED_INVARIANT_VIOLATION', sweepBatchId: batch.sweepBatchId, detail };
  }
  const txHash = batch.txHash;

  // 3. SUBMITTED fast-path poll before escalating to RECONCILIATION_REQUIRED
  if (batch.state === 'SUBMITTED') {
    let txOutcome;
    try {
      txOutcome = await rpcManager.getTransaction(batch.txHash);
    } catch (err) {
      if (err instanceof SettlerRpcArchivalError) {
        batch = await transitionBatchToReconciliationRequired(client, {
          sweepBatchId: batch.sweepBatchId,
          errorCode: 'ARCHIVAL_OR_RPC_ERROR',
          errorDetail: err.message,
          rpcProviderId: err.providerId,
        });
        await haltVaultForSettlerSafety(client, {
          vaultId: vault.vaultId,
          haltReason: 'ARCHIVAL_OR_RPC_ERROR_HALTED',
          auditAction: 'VAULT_HALTED_ARCHIVAL_ERROR',
          details: { sweepBatchId: batch.sweepBatchId, error: err.message },
        });
        return {
          outcome: 'HALTED_ARCHIVAL_ERROR',
          sweepBatchId: batch.sweepBatchId,
          detail: err.message,
        };
      }
      const msg = err instanceof Error ? err.message : String(err);
      await recordSweepAttempt(client, {
        sweepBatchId: batch.sweepBatchId,
        vaultId: vault.vaultId,
        phase: 'POLL',
        outcome: 'RPC_POLL_ERROR_ESCALATE',
        txHash: batch.txHash,
        sourceAccountSeq: batch.sourceAccountSeq,
        timeoutLedger: batch.timeoutLedger,
        details: { error: msg },
      });
      batch = await transitionBatchToReconciliationRequired(client, {
        sweepBatchId: batch.sweepBatchId,
        errorCode: 'RPC_POLL_ERROR',
        errorDetail: msg,
      });
    }

    if (batch.state === 'SUBMITTED' && txOutcome) {
      if (txOutcome.status === 'NOT_FOUND') {
        if (batch.timeoutLedger !== null && txOutcome.latestLedger <= batch.timeoutLedger + 2n) {
          await recordSweepAttempt(client, {
            sweepBatchId: batch.sweepBatchId,
            vaultId: vault.vaultId,
            phase: 'POLL',
            outcome: 'PENDING_NOT_FOUND_IN_WINDOW',
            rpcProviderId: txOutcome.providerId,
            txHash: batch.txHash,
            sourceAccountSeq: batch.sourceAccountSeq,
            timeoutLedger: batch.timeoutLedger,
            observedChainLedger: txOutcome.latestLedger,
            details: {},
          });
          return {
            outcome: 'STILL_PENDING',
            sweepBatchId: batch.sweepBatchId,
            latestLedger: txOutcome.latestLedger,
          };
        }
        batch = await transitionBatchToReconciliationRequired(client, {
          sweepBatchId: batch.sweepBatchId,
          errorCode: 'TX_EXPIRED_NOT_FOUND',
          errorDetail: `Transaction ${batch.txHash} NOT_FOUND past timeoutLedger+2 (latest=${txOutcome.latestLedger.toString(10)})`,
          rpcProviderId: txOutcome.providerId,
          observedChainLedger: txOutcome.latestLedger,
        });
      } else if (txOutcome.status === 'FAILED') {
        batch = await transitionBatchToReconciliationRequired(client, {
          sweepBatchId: batch.sweepBatchId,
          errorCode:
            txOutcome.vaultErrorCode !== null
              ? `TX_FAILED_${getVaultErrorName(txOutcome.vaultErrorCode)}`
              : 'TX_FAILED_ON_CHAIN',
          errorDetail: `Transaction ${batch.txHash} finalized FAILED at ledger ${txOutcome.ledger.toString(10)}`,
          rpcProviderId: txOutcome.providerId,
          observedChainLedger: txOutcome.latestLedger,
          vaultErrorCode: txOutcome.vaultErrorCode,
        });
      } else if (txOutcome.status === 'SUCCESS') {
        // Confirm ONLY after verifying authoritative on-chain nonce/record & indexed wflow_sweep parity!
        const indexed = await findIndexedVaultActionByNonce(
          client,
          vault.vaultId,
          batch.expectedNonce,
        );
        if (!indexed) {
          await recordSweepAttempt(client, {
            sweepBatchId: batch.sweepBatchId,
            vaultId: vault.vaultId,
            phase: 'POLL',
            outcome: 'TX_SUCCESS_AWAITING_INDEXER_EVENT',
            rpcProviderId: txOutcome.providerId,
            txHash: batch.txHash,
            sourceAccountSeq: batch.sourceAccountSeq,
            timeoutLedger: batch.timeoutLedger,
            observedChainLedger: txOutcome.latestLedger,
            details: { confirmedLedger: txOutcome.ledger.toString(10) },
          });
          return {
            outcome: 'WAITING_FOR_INDEXER_CONFIRMATION',
            sweepBatchId: batch.sweepBatchId,
            latestLedger: txOutcome.latestLedger,
          };
        }

        // R-05: Cross-check authoritative on-chain sweep_nonce AND sweep_record(sweep_id)
        // plus indexed.txHash === txHash before confirming on the SUBMITTED fast-path!
        let onChainNonce;
        let sweepRec;
        try {
          onChainNonce = (
            await rpcManager.readSweepNonce({
              sourceAccount: readSourceAccount,
              networkPassphrase: vault.networkPassphrase,
              vaultContractId: vault.contractId,
            })
          ).sweepNonce;
          sweepRec = await rpcManager.readSweepRecord({
            sourceAccount: readSourceAccount,
            networkPassphrase: vault.networkPassphrase,
            vaultContractId: vault.contractId,
            sweepId: batch.sweepId,
          });
        } catch (err) {
          if (err instanceof SettlerRpcArchivalError) {
            await transitionBatchToReconciliationRequired(client, {
              sweepBatchId: batch.sweepBatchId,
              errorCode: 'ARCHIVAL_OR_RPC_ERROR',
              errorDetail: err.message,
              rpcProviderId: err.providerId,
            });
            await haltVaultForSettlerSafety(client, {
              vaultId: vault.vaultId,
              haltReason: 'ARCHIVAL_OR_RPC_ERROR_HALTED',
              auditAction: 'VAULT_HALTED_ARCHIVAL_ERROR',
              details: { sweepBatchId: batch.sweepBatchId, error: err.message },
            });
            return {
              outcome: 'HALTED_ARCHIVAL_ERROR',
              sweepBatchId: batch.sweepBatchId,
              detail: err.message,
            };
          }
          return {
            outcome: 'DEFERRED_TRANSIENT_RPC_ERROR',
            sweepBatchId: batch.sweepBatchId,
            detail: err instanceof Error ? err.message : String(err),
          };
        }

        const recordMatches =
          sweepRec.state === 'FOUND' &&
          !sweepRec.record.isRescue &&
          sweepRec.record.nonce === batch.expectedNonce &&
          sweepRec.record.token === batch.sacContractId &&
          sweepRec.record.destination === batch.destinationAddress &&
          sweepRec.record.amount === batch.amountStroops;

        if (
          indexed.eventType !== 'wflow_sweep' ||
          indexed.txHash !== txHash ||
          indexed.sweepId !== batch.sweepId ||
          indexed.tokenContractId !== batch.sacContractId ||
          indexed.destinationAddress !== batch.destinationAddress ||
          indexed.amountStroops !== batch.amountStroops ||
          onChainNonce <= batch.expectedNonce ||
          !recordMatches
        ) {
          const detail = `Attribute, txHash, sweep_record, or nonce mismatch confirming SUCCESS tx ${txHash} against indexed event ${indexed.eventId} (recordMatches=${String(recordMatches)}, indexedTxHash=${indexed.txHash})`;
          await transitionBatchToReconciliationRequired(client, {
            sweepBatchId: batch.sweepBatchId,
            errorCode: 'CONFIRMATION_PARITY_MISMATCH',
            errorDetail: detail,
            observedChainLedger: txOutcome.latestLedger,
            observedOnChainNonce: onChainNonce,
          });
          await haltVaultForSettlerSafety(client, {
            vaultId: vault.vaultId,
            haltReason: 'SWEEP_ATTRIBUTE_MISMATCH_RECONCILIATION_REQUIRED',
            auditAction: 'VAULT_HALTED_SWEEP_ATTRIBUTE_MISMATCH',
            details: { sweepBatchId: batch.sweepBatchId, eventId: indexed.eventId, detail },
          });
          return {
            outcome: 'HALTED_ATTRIBUTE_MISMATCH',
            sweepBatchId: batch.sweepBatchId,
            detail,
          };
        }

        // Verify immutable batch membership integrity (Safeguard S-2) before marking SWEPT
        await verifyBatchMembershipIntegrity(client, batch);

        const confirmed = await confirmSweepBatchWithEvent(client, {
          sweepBatchId: batch.sweepBatchId,
          vaultEventId: indexed.eventId,
          confirmedLedger: indexed.ledger,
          onChainNonce,
          rpcProviderId: txOutcome.providerId,
          ...(params.beforeConfirmCommitHook
            ? { beforeCommitHook: params.beforeConfirmCommitHook }
            : {}),
        });
        return {
          outcome: 'CONFIRMED',
          sweepBatchId: batch.sweepBatchId,
          confirmedLedger: indexed.ledger,
          vaultEventId: indexed.eventId,
          sweptDepositCount: confirmed.sweptDepositCount,
        };
      }
    }
  }

  // 4. RECONCILIATION_REQUIRED authoritative cross-provider probe
  let probe;
  try {
    probe = await rpcManager.queryConsensusRecoveryState({
      sourceAccount: readSourceAccount,
      networkPassphrase: vault.networkPassphrase,
      vaultContractId: vault.contractId,
      txHash,
      sweepId: batch.sweepId,
      timeoutLedger: batch.timeoutLedger,
    });
  } catch (err) {
    if (err instanceof SettlerRpcArchivalError) {
      await recordSweepAttempt(client, {
        sweepBatchId: batch.sweepBatchId,
        vaultId: vault.vaultId,
        phase: 'RECONCILE',
        outcome: 'ARCHIVAL_ERROR_HALT',
        rpcProviderId: err.providerId,
        txHash: batch.txHash,
        sourceAccountSeq: batch.sourceAccountSeq,
        timeoutLedger: batch.timeoutLedger,
        details: { error: err.message, restoreLedgerKeys: err.restoreLedgerKeys },
      });
      await haltVaultForSettlerSafety(client, {
        vaultId: vault.vaultId,
        haltReason: 'ARCHIVAL_OR_RPC_ERROR_HALTED',
        auditAction: 'VAULT_HALTED_ARCHIVAL_ERROR',
        details: {
          sweepBatchId: batch.sweepBatchId,
          sweepId: batch.sweepId,
          providerId: err.providerId,
          error: err.message,
          restoreLedgerKeys: err.restoreLedgerKeys,
        },
      });
      return {
        outcome: 'HALTED_ARCHIVAL_ERROR',
        sweepBatchId: batch.sweepBatchId,
        detail: err.message,
      };
    }

    const msg = err instanceof Error ? err.message : String(err);
    await recordSweepAttempt(client, {
      sweepBatchId: batch.sweepBatchId,
      vaultId: vault.vaultId,
      phase: 'RECONCILE',
      outcome:
        err instanceof SettlerRpcProtocolError
          ? 'PROTOCOL_ERROR_DEFERRED'
          : err instanceof SettlerRpcTransientError
            ? 'TRANSIENT_RPC_ERROR_DEFERRED'
            : 'UNKNOWN_RPC_ERROR_DEFERRED',
      txHash: batch.txHash,
      sourceAccountSeq: batch.sourceAccountSeq,
      timeoutLedger: batch.timeoutLedger,
      details: { error: msg },
    });
    return {
      outcome: 'DEFERRED_TRANSIENT_RPC_ERROR',
      sweepBatchId: batch.sweepBatchId,
      detail: msg,
    };
  }

  // 4a. Multi-provider disagreement -> FAIL CLOSED & HALT
  if (probe.kind === 'PROVIDER_DISAGREEMENT') {
    const serializedObs = probe.observations.map((o) => ({
      providerId: o.providerId,
      txStatus: o.txOutcome.status,
      latestLedger: o.latestLedger.toString(10),
      onChainNonce: o.onChainNonce.toString(10),
      sweepRecordState: o.sweepRecord.state,
    }));
    await recordSweepAttempt(client, {
      sweepBatchId: batch.sweepBatchId,
      vaultId: vault.vaultId,
      phase: 'RECONCILE',
      outcome: 'RPC_PROVIDER_DISAGREEMENT_HALT',
      txHash: batch.txHash,
      sourceAccountSeq: batch.sourceAccountSeq,
      timeoutLedger: batch.timeoutLedger,
      details: { reason: probe.reason, observations: serializedObs },
    });
    await haltVaultForSettlerSafety(client, {
      vaultId: vault.vaultId,
      haltReason: 'RPC_PROVIDER_DISAGREEMENT_HALTED',
      auditAction: 'VAULT_HALTED_RPC_PROVIDER_DISAGREEMENT',
      details: {
        sweepBatchId: batch.sweepBatchId,
        sweepId: batch.sweepId,
        reason: probe.reason,
        observations: serializedObs,
      },
    });
    return {
      outcome: 'HALTED_PROVIDER_DISAGREEMENT',
      sweepBatchId: batch.sweepBatchId,
      detail: probe.reason,
    };
  }

  const obs = probe.primary;

  // 4b. Authoritative onChainNonce < expectedNonce -> impossible invariant
  if (obs.onChainNonce < batch.expectedNonce) {
    const detail = `Authoritative onChainNonce (${obs.onChainNonce.toString(10)}) is behind batch expectedNonce (${batch.expectedNonce.toString(10)})`;
    await haltVaultForSettlerSafety(client, {
      vaultId: vault.vaultId,
      haltReason: 'ONCHAIN_NONCE_BEHIND_BATCH_HALTED',
      auditAction: 'VAULT_HALTED_NONCE_REGRESSION',
      details: { sweepBatchId: batch.sweepBatchId, detail },
    });
    return { outcome: 'HALTED_INVARIANT_VIOLATION', sweepBatchId: batch.sweepBatchId, detail };
  }

  // 4c. Authoritative onChainNonce > expectedNonce -> NEVER assume our batch succeeded!
  if (obs.onChainNonce > batch.expectedNonce) {
    const indexed = await findIndexedVaultActionByNonce(
      client,
      vault.vaultId,
      batch.expectedNonce,
    );

    if (!indexed) {
      await recordSweepAttempt(client, {
        sweepBatchId: batch.sweepBatchId,
        vaultId: vault.vaultId,
        phase: 'RECONCILE',
        outcome:
          obs.sweepRecord.state === 'FOUND'
            ? 'NONCE_ADVANCED_OWN_RECORD_FOUND_AWAITING_INDEXER'
            : 'NONCE_ADVANCED_AWAITING_INDEXER_EVENT',
        rpcProviderId: obs.providerId,
        txHash: batch.txHash,
        sourceAccountSeq: batch.sourceAccountSeq,
        timeoutLedger: batch.timeoutLedger,
        observedChainLedger: obs.latestLedger,
        observedOnChainNonce: obs.onChainNonce,
        details: { sweepRecordState: obs.sweepRecord.state },
      });
      return {
        outcome:
          obs.sweepRecord.state === 'FOUND'
            ? 'WAITING_FOR_INDEXER_CONFIRMATION'
            : 'WAITING_FOR_INDEXER_NONCE_EVENT',
        sweepBatchId: batch.sweepBatchId,
        latestLedger: obs.latestLedger,
      };
    }

    // Matching sweep_id -> confirm ONLY if BOTH indexed event AND on-chain sweep_record match parity
    if (indexed.sweepId === batch.sweepId) {
      const recordMatches =
        obs.sweepRecord.state === 'FOUND' &&
        !obs.sweepRecord.record.isRescue &&
        obs.sweepRecord.record.nonce === batch.expectedNonce &&
        obs.sweepRecord.record.token === batch.sacContractId &&
        obs.sweepRecord.record.destination === batch.destinationAddress &&
        obs.sweepRecord.record.amount === batch.amountStroops;

      const eventMatches =
        indexed.eventType === 'wflow_sweep' &&
        indexed.txHash === txHash &&
        indexed.tokenContractId === batch.sacContractId &&
        indexed.destinationAddress === batch.destinationAddress &&
        indexed.amountStroops === batch.amountStroops;

      if (!recordMatches || !eventMatches) {
        const detail = `Sweep parity mismatch during recovery for batch ${batch.sweepBatchId} (recordMatches=${String(recordMatches)}, eventMatches=${String(eventMatches)})`;
        await haltVaultForSettlerSafety(client, {
          vaultId: vault.vaultId,
          haltReason: 'SWEEP_ATTRIBUTE_MISMATCH_RECONCILIATION_REQUIRED',
          auditAction: 'VAULT_HALTED_SWEEP_ATTRIBUTE_MISMATCH',
          details: { sweepBatchId: batch.sweepBatchId, eventId: indexed.eventId, detail },
        });
        return { outcome: 'HALTED_ATTRIBUTE_MISMATCH', sweepBatchId: batch.sweepBatchId, detail };
      }

      await verifyBatchMembershipIntegrity(client, batch);
      const confirmed = await confirmSweepBatchWithEvent(client, {
        sweepBatchId: batch.sweepBatchId,
        vaultEventId: indexed.eventId,
        confirmedLedger: indexed.ledger,
        onChainNonce: obs.onChainNonce,
        rpcProviderId: obs.providerId,
        ...(params.beforeConfirmCommitHook
          ? { beforeCommitHook: params.beforeConfirmCommitHook }
          : {}),
      });
      return {
        outcome: 'CONFIRMED',
        sweepBatchId: batch.sweepBatchId,
        confirmedLedger: indexed.ledger,
        vaultEventId: indexed.eventId,
        sweptDepositCount: confirmed.sweptDepositCount,
      };
    }

    // Different sweep_id consumed expectedNonce!
    if (obs.sweepRecord.state !== 'CLEAN_NONE') {
      const detail = `Contradictory on-chain state: indexed competing sweep_id ${indexed.sweepId} at nonce ${batch.expectedNonce.toString(10)}, yet sweep_record(${batch.sweepId}) is FOUND`;
      await haltVaultForSettlerSafety(client, {
        vaultId: vault.vaultId,
        haltReason: 'ONCHAIN_INVARIANT_VIOLATION_HALTED',
        auditAction: 'VAULT_HALTED_CONTRADICTORY_SWEEP_RECORD',
        details: { sweepBatchId: batch.sweepBatchId, competingEventId: indexed.eventId, detail },
      });
      return { outcome: 'HALTED_INVARIANT_VIOLATION', sweepBatchId: batch.sweepBatchId, detail };
    }

    // Approved Decision 4 & Requirement A: if competing event is wflow_rescue OR vault is HALTED,
    // NEVER auto-unlink deposits; halt vault and preserve RECONCILIATION_REQUIRED until audited clearance.
    if (indexed.eventType === 'wflow_rescue' || vault.status === 'HALTED') {
      const detail = `Competing ${indexed.eventType} event ${indexed.eventId} (sweep_id=${indexed.sweepId}) consumed nonce ${batch.expectedNonce.toString(10)}; keeping deposits locked pending audited reconciliation`;
      await recordSweepAttempt(client, {
        sweepBatchId: batch.sweepBatchId,
        vaultId: vault.vaultId,
        phase: 'RECONCILE',
        outcome: 'COMPETING_RESCUE_OR_HALTED_LOCKED',
        rpcProviderId: obs.providerId,
        txHash: batch.txHash,
        sourceAccountSeq: batch.sourceAccountSeq,
        timeoutLedger: batch.timeoutLedger,
        observedChainLedger: obs.latestLedger,
        observedOnChainNonce: obs.onChainNonce,
        details: {
          competingEventId: indexed.eventId,
          competingEventType: indexed.eventType,
          competingSweepId: indexed.sweepId,
          vaultStatus: vault.status,
        },
      });
      await haltVaultForSettlerSafety(client, {
        vaultId: vault.vaultId,
        haltReason: 'NONCE_CONFLICT_RECONCILIATION_REQUIRED',
        auditAction: 'VAULT_HALTED_COMPETING_NONCE_EVENT',
        details: {
          sweepBatchId: batch.sweepBatchId,
          competingEventId: indexed.eventId,
          competingEventType: indexed.eventType,
          competingSweepId: indexed.sweepId,
          expectedNonce: batch.expectedNonce.toString(10),
          onChainNonce: obs.onChainNonce.toString(10),
        },
      });
      return {
        outcome: 'HALTED_RESCUE_OR_NONCE_CONFLICT',
        sweepBatchId: batch.sweepBatchId,
        detail,
      };
    }

    // Proven non-rescue competing sweep on an unhalted vault -> FAILED_TERMINAL
    const resolvedTerm = await resolveBatchFailedTerminal(client, {
      sweepBatchId: batch.sweepBatchId,
      onChainNonce: obs.onChainNonce,
      competingEventId: indexed.eventId,
      competingSweepId: indexed.sweepId,
      unlinkDeposits: true,
      errorCode: 'COMPETING_SWEEP_CONSUMED_NONCE',
      errorDetail: `Competing wflow_sweep event ${indexed.eventId} consumed nonce ${batch.expectedNonce.toString(10)}`,
      rpcProviderId: obs.providerId,
      observedChainLedger: obs.latestLedger,
    });
    return {
      outcome: 'RESOLVED_FAILED_TERMINAL',
      sweepBatchId: batch.sweepBatchId,
      unlinkedDepositCount: resolvedTerm.unlinkedDepositCount,
      competingEventId: indexed.eventId,
    };
  }

  // 4d. Authoritative onChainNonce === expectedNonce
  if (obs.sweepRecord.state !== 'CLEAN_NONE') {
    const detail = `Contradictory on-chain state: onChainNonce === expectedNonce (${batch.expectedNonce.toString(10)}) yet sweep_record(${batch.sweepId}) is FOUND`;
    await haltVaultForSettlerSafety(client, {
      vaultId: vault.vaultId,
      haltReason: 'ONCHAIN_INVARIANT_VIOLATION_HALTED',
      auditAction: 'VAULT_HALTED_SWEEP_RECORD_WITHOUT_NONCE',
      details: { sweepBatchId: batch.sweepBatchId, detail },
    });
    return { outcome: 'HALTED_INVARIANT_VIOLATION', sweepBatchId: batch.sweepBatchId, detail };
  }

  if (obs.txOutcome.status === 'SUCCESS') {
    const detail = `Contradictory on-chain state: tx ${batch.txHash} reported SUCCESS yet onChainNonce unchanged at ${batch.expectedNonce.toString(10)}`;
    await haltVaultForSettlerSafety(client, {
      vaultId: vault.vaultId,
      haltReason: 'ONCHAIN_INVARIANT_VIOLATION_HALTED',
      auditAction: 'VAULT_HALTED_SUCCESS_WITHOUT_NONCE',
      details: { sweepBatchId: batch.sweepBatchId, detail },
    });
    return { outcome: 'HALTED_INVARIANT_VIOLATION', sweepBatchId: batch.sweepBatchId, detail };
  }

  // Approved G-2: Consensus-finalized FAILED + unchanged nonce + CLEAN_NONE -> FAILED_RETRYABLE
  if (obs.txOutcome.status === 'FAILED') {
    const errCode = obs.txOutcome.vaultErrorCode;

    // R-04: Never release deposits while the parent vault is already HALTED!
    if (vault.status === 'HALTED') {
      const detail = `Vault ${vault.vaultId} is HALTED (${String(vault.haltReason)}); keeping RECONCILIATION_REQUIRED batch ${batch.sweepBatchId} deposits locked despite finalized txFAILED`;
      await recordSweepAttempt(client, {
        sweepBatchId: batch.sweepBatchId,
        vaultId: vault.vaultId,
        phase: 'RECONCILE',
        outcome: 'VAULT_HALTED_DEPOSITS_LOCKED',
        rpcProviderId: obs.providerId,
        txHash,
        sourceAccountSeq: batch.sourceAccountSeq,
        timeoutLedger: batch.timeoutLedger,
        observedChainLedger: obs.latestLedger,
        observedOnChainNonce: obs.onChainNonce,
        vaultErrorCode: errCode,
        details: { vaultHaltReason: vault.haltReason },
      });
      return {
        outcome: 'HALTED_VAULT_DEPOSITS_LOCKED',
        sweepBatchId: batch.sweepBatchId,
        detail,
      };
    }

    if (errCode === VaultErrorCode.VaultPaused) {
      await syncVaultObservedPauseState(client, {
        vaultId: vault.vaultId,
        pausedOnChain: true,
        source: 'RECOVERY_TX_FAILED_VAULT_PAUSED',
        details: { sweepBatchId: batch.sweepBatchId, txHash },
      });
    } else if (isPolicyMismatchVaultError(errCode)) {
      // R-04: On contract policy/auth mismatch, halt the vault and keep deposits locked for operator audit
      const detail = `Finalized txFAILED policy mismatch (${getVaultErrorName(errCode!)}); halting vault and keeping deposits locked`;
      await haltVaultForSettlerSafety(client, {
        vaultId: vault.vaultId,
        haltReason: 'ONCHAIN_CONTRACT_POLICY_MISMATCH_HALTED',
        auditAction: 'VAULT_HALTED_TX_FAILED_POLICY_MISMATCH',
        details: {
          sweepBatchId: batch.sweepBatchId,
          txHash,
          vaultErrorCode: errCode,
          vaultErrorName: errCode !== null ? getVaultErrorName(errCode) : null,
        },
      });
      await recordSweepAttempt(client, {
        sweepBatchId: batch.sweepBatchId,
        vaultId: vault.vaultId,
        phase: 'RECONCILE',
        outcome: 'POLICY_MISMATCH_HALTED_LOCKED',
        rpcProviderId: obs.providerId,
        txHash,
        sourceAccountSeq: batch.sourceAccountSeq,
        timeoutLedger: batch.timeoutLedger,
        observedChainLedger: obs.latestLedger,
        observedOnChainNonce: obs.onChainNonce,
        vaultErrorCode: errCode,
        details: { detail },
      });
      return {
        outcome: 'HALTED_VAULT_DEPOSITS_LOCKED',
        sweepBatchId: batch.sweepBatchId,
        detail,
      };
    }

    const resolved = await resolveBatchFailedRetryableAndUnlink(client, {
      sweepBatchId: batch.sweepBatchId,
      transitionContext: {
        txStatus: 'FAILED',
        onChainNonce: obs.onChainNonce,
        sweepRecordState: 'CLEAN_NONE',
        archivalOrRpcError: false,
        latestLedger: obs.latestLedger,
      },
      errorCode:
        errCode !== null ? `FINALIZED_FAILED_${getVaultErrorName(errCode)}` : 'FINALIZED_FAILED',
      errorDetail: `Finalized txFAILED at ledger ${obs.txOutcome.ledger.toString(10)} with unchanged nonce=${obs.onChainNonce.toString(10)} and CLEAN_NONE`,
      rpcProviderId: obs.providerId,
      vaultErrorCode: errCode,
    });
    logger?.info(
      {
        vaultId: vault.vaultId,
        sweepBatchId: batch.sweepBatchId,
        unlinkedDepositCount: resolved.unlinkedDepositCount,
        vaultErrorCode: errCode,
      },
      'Resolved finalized FAILED sweep batch to FAILED_RETRYABLE after on-chain nonce & CLEAN_NONE proof',
    );
    return {
      outcome: 'RESOLVED_FAILED_RETRYABLE',
      sweepBatchId: batch.sweepBatchId,
      unlinkedDepositCount: resolved.unlinkedDepositCount,
      reason: 'FINALIZED_TX_FAILED',
    };
  }

  // NOT_FOUND: R-01 requires ALL configured providers to respond and minObservedLedger > timeoutLedger + 2n!
  if (!probe.allProvidersResponded) {
    const detail = `Degraded RPC consensus (${probe.observations.length}/${rpcManager.providerCount} providers responded); refusing unilateral EXPIRED_NOT_FOUND deposit release`;
    await recordSweepAttempt(client, {
      sweepBatchId: batch.sweepBatchId,
      vaultId: vault.vaultId,
      phase: 'POLL',
      outcome: 'DEGRADED_CONSENSUS_AWAITING_ALL_PROVIDERS',
      rpcProviderId: obs.providerId,
      txHash,
      sourceAccountSeq: batch.sourceAccountSeq,
      timeoutLedger: batch.timeoutLedger,
      observedChainLedger: probe.minObservedLedger,
      observedOnChainNonce: obs.onChainNonce,
      details: {
        respondedProviders: probe.observations.map((o) => o.providerId),
        configuredProviderCount: rpcManager.providerCount,
      },
    });
    return {
      outcome: 'DEFERRED_TRANSIENT_RPC_ERROR',
      sweepBatchId: batch.sweepBatchId,
      detail,
    };
  }

  if (batch.timeoutLedger !== null && probe.minObservedLedger > batch.timeoutLedger + 2n) {
    // R-04: Never release deposits while the parent vault is HALTED!
    if (vault.status === 'HALTED') {
      const detail = `Vault ${vault.vaultId} is HALTED (${String(vault.haltReason)}); keeping RECONCILIATION_REQUIRED batch ${batch.sweepBatchId} deposits locked despite expiry`;
      await recordSweepAttempt(client, {
        sweepBatchId: batch.sweepBatchId,
        vaultId: vault.vaultId,
        phase: 'RECONCILE',
        outcome: 'VAULT_HALTED_DEPOSITS_LOCKED',
        rpcProviderId: obs.providerId,
        txHash,
        sourceAccountSeq: batch.sourceAccountSeq,
        timeoutLedger: batch.timeoutLedger,
        observedChainLedger: probe.minObservedLedger,
        observedOnChainNonce: obs.onChainNonce,
        details: { vaultHaltReason: vault.haltReason },
      });
      return {
        outcome: 'HALTED_VAULT_DEPOSITS_LOCKED',
        sweepBatchId: batch.sweepBatchId,
        detail,
      };
    }

    const resolved = await resolveBatchFailedRetryableAndUnlink(client, {
      sweepBatchId: batch.sweepBatchId,
      transitionContext: {
        txStatus: 'NOT_FOUND',
        latestLedger: probe.minObservedLedger,
        timeoutLedger: batch.timeoutLedger,
        onChainNonce: obs.onChainNonce,
        sweepRecordState: 'CLEAN_NONE',
        archivalOrRpcError: false,
      },
      errorCode: 'EXPIRED_NOT_FOUND_VERIFIED_CLEAN',
      errorDetail: `Tx ${txHash} NOT_FOUND past timeoutLedger+2 (${batch.timeoutLedger.toString(10)}+2 < minObserved=${probe.minObservedLedger.toString(10)}) with unchanged nonce and CLEAN_NONE`,
      rpcProviderId: obs.providerId,
    });
    return {
      outcome: 'RESOLVED_FAILED_RETRYABLE',
      sweepBatchId: batch.sweepBatchId,
      unlinkedDepositCount: resolved.unlinkedDepositCount,
      reason: 'EXPIRED_NOT_FOUND',
    };
  }

  // Still within consensus expiry window -> stay locked in RECONCILIATION_REQUIRED
  await recordSweepAttempt(client, {
    sweepBatchId: batch.sweepBatchId,
    vaultId: vault.vaultId,
    phase: 'POLL',
    outcome: 'RECONCILIATION_AWAITING_LEDGER_EXPIRY',
    rpcProviderId: obs.providerId,
    txHash,
    sourceAccountSeq: batch.sourceAccountSeq,
    timeoutLedger: batch.timeoutLedger,
    observedChainLedger: probe.minObservedLedger,
    observedOnChainNonce: obs.onChainNonce,
    details: {},
  });
  return {
    outcome: 'STILL_PENDING',
    sweepBatchId: batch.sweepBatchId,
    latestLedger: probe.minObservedLedger,
  };
}
