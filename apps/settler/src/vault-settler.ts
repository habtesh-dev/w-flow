import crypto from 'node:crypto';
import type { Logger } from 'pino';
import type { Pool, PoolClient } from 'pg';
import {
  type HexSha256,
  type LedgerSeq,
  type NonNegativeI128,
  type PositiveI128,
  type SweepBatchEntity,
  VaultErrorCode,
  assertExpectedVaultInfoMetadata,
  computeWindowBucket,
  deriveSignerAccountLockKey,
  deriveVaultSettlerLockKey,
  evaluateReconciliation,
  evaluateVaultEligibility,
  getVaultErrorName,
  parseHexSha256,
  parseLedgerSeq,
  parseNonNegativeI128,
  planSweepBatch,
} from '../../../packages/core/src/index.js';
import {
  DestinationResolutionError,
  SettlerConflictError,
  type SettlementVaultRecord,
  abortPreparingBatchToRetryable,
  commitBatchSubmittingWriteAhead,
  createPreparingSweepBatch,
  findActiveSweepBatchForVault,
  findUnreconciledRescueForVault,
  getMaxIndexedVaultNonce,
  getSettlementVaultById,
  getSweepBatchById,
  getTokenAccountingSummary,
  getVaultStreamHealthSnapshot,
  haltVaultForSettlerSafety,
  listEligibleDepositsForToken,
  listVaultTokensForSettlement,
  recordPreflightHealthAndReconciliation,
  recordSweepAttempt,
  resolveVaultTokenDestination,
  syncVaultObservedPauseState,
  transitionBatchToReconciliationRequired,
  transitionBatchToSubmitted,
  verifyBatchMembershipIntegrity,
  withTryAdvisoryLock,
} from '../../../packages/db/src/index.js';
import type { SettlerConfig } from './config.js';
import { type RecoveryOutcome, recoverActiveSweepBatch } from './recovery.js';
import {
  type FailoverSettlerRpcManager,
  type SendTransactionOutcome,
  SettlerRpcArchivalError,
  SettlerRpcTransientError,
} from './rpc-client.js';
import { SignerValidationError, type SweepSignContext, type VaultSigner } from './signer.js';
import { buildAndSimulateSweepTransaction } from './tx-builder.js';

/** Pinned hardened WFlowVault v1 Wasm SHA-256 from contracts/wflow-vault/wasm-manifest.json. */
export const PINNED_WFLOW_VAULT_WASM_SHA256: HexSha256 = parseHexSha256(
  '528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003',
  'pinnedWasmSha256',
);

export interface VaultSettlerFaultHooks {
  readonly beforeTx1Commit?: (tx: PoolClient) => Promise<void>;
  readonly afterTx1Commit?: (batch: SweepBatchEntity) => Promise<void>;
  readonly afterSignBeforeTx2?: (batch: SweepBatchEntity, txHash: HexSha256) => Promise<void>;
  readonly beforeTx2Commit?: (tx: PoolClient) => Promise<void>;
  readonly afterTx2BeforeSend?: (batch: SweepBatchEntity) => Promise<void>;
  readonly afterSendBeforeTx3?: (
    batch: SweepBatchEntity,
    sendOutcome: SendTransactionOutcome,
  ) => Promise<void>;
  readonly beforeTx3Commit?: (tx: PoolClient) => Promise<void>;
  readonly beforeConfirmCommit?: (tx: PoolClient) => Promise<void>;
}

export type VaultSettlementCycleResult =
  | { readonly outcome: 'LOCK_CONTENDED'; readonly vaultId: string }
  | { readonly outcome: 'RECOVERED'; readonly vaultId: string; readonly recovery: RecoveryOutcome }
  | {
      readonly outcome: 'SKIPPED_INELIGIBLE';
      readonly vaultId: string;
      readonly reasons: readonly string[];
    }
  | {
      readonly outcome: 'DEFERRED_AWAITING_INDEXER_NONCE_CATCHUP';
      readonly vaultId: string;
      readonly onChainNonce: bigint;
      readonly expectedNextIndexedNonce: bigint;
    }
  | {
      readonly outcome: 'DEFERRED_NO_SWEEPABLE_TOKEN';
      readonly vaultId: string;
      readonly reasons: readonly string[];
    }
  | {
      readonly outcome: 'DEFERRED_SIGNER_LOCK_CONTENDED';
      readonly vaultId: string;
      readonly sweepBatchId: string;
    }
  | {
      readonly outcome: 'HALTED_UNRECONCILED_RESCUE';
      readonly vaultId: string;
      readonly detail: string;
    }
  | {
      readonly outcome: 'HALTED_ARCHIVAL_ERROR';
      readonly vaultId: string;
      readonly detail: string;
    }
  | {
      readonly outcome: 'HALTED_ROLE_OR_WASM_MISMATCH';
      readonly vaultId: string;
      readonly detail: string;
    }
  | {
      readonly outcome: 'HALTED_RECONCILIATION_FAILED';
      readonly vaultId: string;
      readonly status: string;
      readonly detail: string;
    }
  | {
      readonly outcome: 'HALTED_SIGNER_VALIDATION_FAILURE';
      readonly vaultId: string;
      readonly sweepBatchId: string;
      readonly detail: string;
    }
  | {
      readonly outcome: 'ABORTED_PRE_SIGN';
      readonly vaultId: string;
      readonly sweepBatchId: string;
      readonly reason: string;
    }
  | {
      readonly outcome: 'SUBMITTED_AND_POLLED';
      readonly vaultId: string;
      readonly sweepBatchId: string;
      readonly txHash: HexSha256;
      readonly recovery: RecoveryOutcome;
    };

function minPositiveI128(a: PositiveI128, b: PositiveI128): PositiveI128 {
  return a <= b ? a : b;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPolicyMismatchVaultError(code: VaultErrorCode | null): boolean {
  return (
    code === VaultErrorCode.Unauthorized ||
    code === VaultErrorCode.TokenNotAllowed ||
    code === VaultErrorCode.DestinationNotAllowed ||
    code === VaultErrorCode.SelfDestinationNotAllowed
  );
}

/**
 * Execute one advisory-locked settlement cycle for a single vault.
 *
 * Strict ordering & security guarantees:
 * 1. Per-vault advisory lock (`deriveVaultSettlerLockKey`) prevents concurrent writers on the same vault.
 * 2. Recovery-first (Safeguard S-3): if ANY batch exists in PREPARING/SUBMITTING/SUBMITTED/RECONCILIATION_REQUIRED,
 *    delegates exclusively to recoverActiveSweepBatch() and NEVER creates a replacement batch or sweep_id.
 * 3. Authoritative on-chain pre-flight gate (Safeguard 1): verifies live Wasm hash, vault_info(),
 *    sweeper role separation, on-chain pause, on-chain sweep_nonce parity, on-chain token/destination allowlists,
 *    expanded reconciliation, and zero unreconciled wflow_rescue events before planning any sweep.
 * 4. Canonical lock order (`vault lock -> signer lock`): acquires `deriveSignerAccountLockKey(signer.publicKey)`
 *    only for the short `getAccount -> build/simulate -> sign -> TX 2 -> sendTransaction -> TX 3` critical section,
 *    eliminating `tx_bad_seq` collisions across multi-vault shared Sweeper accounts without deadlock.
 * 5. Signed XDR stays strictly in process memory and is NEVER persisted to PostgreSQL or logs.
 */
export async function runVaultSettlementCycle(params: {
  readonly pool: Pool;
  readonly rpcManager: FailoverSettlerRpcManager;
  readonly signer: VaultSigner;
  readonly vault: SettlementVaultRecord;
  readonly config: SettlerConfig;
  readonly expectedPinnedWasmHash?: HexSha256;
  readonly signerLockMaxWaitAttempts?: number;
  readonly signerLockRetryDelayMs?: number;
  readonly logger?: Logger;
  readonly faultHooks?: VaultSettlerFaultHooks;
}): Promise<VaultSettlementCycleResult> {
  const {
    pool,
    rpcManager,
    signer,
    vault,
    config,
    logger,
    faultHooks,
  } = params;
  const pinnedWasmHash = params.expectedPinnedWasmHash ?? PINNED_WFLOW_VAULT_WASM_SHA256;
  const signerLockMaxAttempts = params.signerLockMaxWaitAttempts ?? 25;
  const signerLockRetryMs = params.signerLockRetryDelayMs ?? 40;

  const lockResult = await withTryAdvisoryLock(
    pool,
    deriveVaultSettlerLockKey(params.vault.vaultId),
    async (vaultClient): Promise<VaultSettlementCycleResult> => {
      // R-03: Always reload authoritative DB vault state INSIDE the per-vault advisory lock
      // so recovery and pre-flight never operate on stale caller snapshots.
      const freshVault = await getSettlementVaultById(vaultClient, params.vault.vaultId);
      if (!freshVault) {
        return {
          outcome: 'SKIPPED_INELIGIBLE',
          vaultId: params.vault.vaultId,
          reasons: ['VAULT_NOT_FOUND'],
        };
      }
      const vault = freshVault;

      // 1. RECOVERY-FIRST PRIORITY (Safeguard S-3)
      const activeBatch = await findActiveSweepBatchForVault(vaultClient, vault.vaultId);
      if (activeBatch) {
        const recovery = await recoverActiveSweepBatch(vaultClient, rpcManager, {
          vault,
          batch: activeBatch,
          readSourceAccount: signer.publicKey,
          ...(logger ? { logger } : {}),
          ...(faultHooks?.beforeConfirmCommit
            ? { beforeConfirmCommitHook: faultHooks.beforeConfirmCommit }
            : {}),
        });
        return { outcome: 'RECOVERED', vaultId: vault.vaultId, recovery };
      }

      // 2. Non-ACTIVE vaults cannot create new sweeps (and Settler NEVER auto-unhalts a HALTED vault)
      if (vault.status !== 'ACTIVE') {
        return {
          outcome: 'SKIPPED_INELIGIBLE',
          vaultId: vault.vaultId,
          reasons: [`VAULT_STATUS_${vault.status}`],
        };
      }

      // 3. Approved Decision 4: Any unreconciled wflow_rescue halts vault fail-closed before sweeping
      const unreconciledRescue = await findUnreconciledRescueForVault(vaultClient, vault.vaultId);
      if (unreconciledRescue) {
        const detail = `Unreconciled ${unreconciledRescue.kind} (batch=${String(unreconciledRescue.sweepBatchId)}, event=${String(unreconciledRescue.eventId)}, nonce=${unreconciledRescue.expectedNonce?.toString(10) ?? 'unknown'}) requires audited operator reconciliation`;
        await haltVaultForSettlerSafety(vaultClient, {
          vaultId: vault.vaultId,
          haltReason: 'OUT_OF_BAND_RESCUE_RECONCILIATION_REQUIRED',
          auditAction: 'VAULT_HALTED_UNRECONCILED_RESCUE',
          details: {
            kind: unreconciledRescue.kind,
            rescueSweepBatchId: unreconciledRescue.sweepBatchId,
            rescueEventId: unreconciledRescue.eventId,
            rescueSweepId: unreconciledRescue.sweepId,
            rescueNonce: unreconciledRescue.expectedNonce?.toString(10) ?? null,
            amountStroops: unreconciledRescue.amountStroops?.toString(10) ?? null,
          },
        });
        return { outcome: 'HALTED_UNRECONCILED_RESCUE', vaultId: vault.vaultId, detail };
      }

      // 4. Indexer stream catch-up barrier (G-3)
      const health = await rpcManager.getHealth();
      const streamSnap = await getVaultStreamHealthSnapshot(vaultClient, vault.vaultId);
      const indexerLagLedgers =
        streamSnap.minProcessedLedger !== null
          ? health.latestLedger >= streamSnap.minProcessedLedger
            ? health.latestLedger - streamSnap.minProcessedLedger
            : 0n
          : null;

      if (
        streamSnap.streamStatuses.length === 0 ||
        streamSnap.observedStreamCount < streamSnap.expectedStreamCount ||
        streamSnap.streamStatuses.some((s) => s !== 'RUNNING') ||
        indexerLagLedgers === null ||
        indexerLagLedgers > config.maxIndexerLagLedgers
      ) {
        const preElig = evaluateVaultEligibility({
          vaultStatus: vault.status,
          pausedOnChain: vault.pausedOnChain,
          expectedWasmHash: vault.expectedWasmHash,
          lastVerifiedWasmHash: vault.lastVerifiedWasmHash,
          healthAgeSeconds: 0,
          maxHealthAgeSeconds: config.maxHealthAgeSeconds,
          reconStatus: 'MATCH',
          reconAgeSeconds: 0,
          maxReconAgeSeconds: config.maxReconAgeSeconds,
          indexerLagLedgers,
          maxIndexerLagLedgers: config.maxIndexerLagLedgers,
          streamStatuses: streamSnap.streamStatuses,
        });
        return {
          outcome: 'SKIPPED_INELIGIBLE',
          vaultId: vault.vaultId,
          reasons:
            preElig.blockingReasons.length > 0
              ? preElig.blockingReasons
              : ['INDEXER_STREAM_NOT_READY'],
        };
      }

      // 5. Authoritative On-Chain Wasm-Hash & vault_info() Verification (Safeguard 1)
      let observedWasmHash: HexSha256;
      let wasmLedger: LedgerSeq;
      let vaultInfo;
      try {
        const wasmSnap = await rpcManager.getContractWasmHash(vault.contractId);
        observedWasmHash = wasmSnap.wasmHash;
        wasmLedger = wasmSnap.latestLedger;
        const infoSnap = await rpcManager.readVaultInfo({
          sourceAccount: signer.publicKey,
          networkPassphrase: vault.networkPassphrase,
          vaultContractId: vault.contractId,
        });
        vaultInfo = infoSnap.vaultInfo;
      } catch (err) {
        if (err instanceof SettlerRpcArchivalError) {
          await haltVaultForSettlerSafety(vaultClient, {
            vaultId: vault.vaultId,
            haltReason: 'ARCHIVAL_OR_RPC_ERROR_HALTED',
            auditAction: 'VAULT_HALTED_PREFLIGHT_ARCHIVAL_ERROR',
            details: { error: err.message, restoreLedgerKeys: err.restoreLedgerKeys },
          });
          return {
            outcome: 'HALTED_ARCHIVAL_ERROR',
            vaultId: vault.vaultId,
            detail: err.message,
          };
        }
        throw err;
      }

      if (observedWasmHash !== vault.expectedWasmHash || observedWasmHash !== pinnedWasmHash) {
        const detail = `Vault Wasm hash mismatch: observed=${observedWasmHash}, expected=${vault.expectedWasmHash}, pinned=${pinnedWasmHash}`;
        await haltVaultForSettlerSafety(vaultClient, {
          vaultId: vault.vaultId,
          haltReason: 'WASM_MISMATCH_HALTED',
          auditAction: 'VAULT_HALTED_WASM_MISMATCH',
          details: {
            observedWasmHash,
            expectedWasmHash: vault.expectedWasmHash,
            pinnedWasmHash,
            ledger: wasmLedger.toString(10),
          },
        });
        return { outcome: 'HALTED_ROLE_OR_WASM_MISMATCH', vaultId: vault.vaultId, detail };
      }

      assertExpectedVaultInfoMetadata(vaultInfo);

      // R-07: Cross-check on-chain network_id against sha256(vault.networkPassphrase)
      const expectedNetworkIdHex = parseHexSha256(
        crypto.createHash('sha256').update(vault.networkPassphrase, 'utf8').digest('hex'),
        'expectedNetworkIdHex',
      );
      if (vaultInfo.networkIdHex !== expectedNetworkIdHex) {
        const detail = `Vault on-chain network_id (${vaultInfo.networkIdHex}) does not match configured passphrase hash (${expectedNetworkIdHex})`;
        await haltVaultForSettlerSafety(vaultClient, {
          vaultId: vault.vaultId,
          haltReason: 'NETWORK_ID_MISMATCH_HALTED',
          auditAction: 'VAULT_HALTED_NETWORK_ID_MISMATCH',
          details: {
            observedNetworkIdHex: vaultInfo.networkIdHex,
            expectedNetworkIdHex,
            ledger: wasmLedger.toString(10),
          },
        });
        return { outcome: 'HALTED_ROLE_OR_WASM_MISMATCH', vaultId: vault.vaultId, detail };
      }

      // Verify Sweeper role separation & parity with live on-chain vault_info()
      if (
        vaultInfo.sweeper !== signer.publicKey ||
        vaultInfo.sweeper !== vault.sweeperAddress ||
        vaultInfo.admin !== vault.adminAddress ||
        vaultInfo.pauser !== vault.pauserAddress ||
        signer.publicKey === vaultInfo.admin ||
        signer.publicKey === vaultInfo.pauser
      ) {
        const detail = `Vault role/signer mismatch on ${vault.contractId}: signer=${signer.publicKey}, chainSweeper=${vaultInfo.sweeper}, dbSweeper=${vault.sweeperAddress}`;
        await haltVaultForSettlerSafety(vaultClient, {
          vaultId: vault.vaultId,
          haltReason: 'ROLE_OR_SIGNER_MISMATCH_HALTED',
          auditAction: 'VAULT_HALTED_ROLE_MISMATCH',
          details: {
            signerPublicKey: signer.publicKey,
            chainSweeper: vaultInfo.sweeper,
            chainAdmin: vaultInfo.admin,
            chainPauser: vaultInfo.pauser,
            dbSweeper: vault.sweeperAddress,
            dbAdmin: vault.adminAddress,
            dbPauser: vault.pauserAddress,
          },
        });
        return { outcome: 'HALTED_ROLE_OR_WASM_MISMATCH', vaultId: vault.vaultId, detail };
      }

      // Authoritative on-chain pause check (never rely on stale DB paused_on_chain!)
      if (vaultInfo.paused) {
        if (!vault.pausedOnChain) {
          await syncVaultObservedPauseState(vaultClient, {
            vaultId: vault.vaultId,
            pausedOnChain: true,
            source: 'PREFLIGHT_VAULT_INFO',
            details: { ledger: wasmLedger.toString(10) },
          });
        }
        return {
          outcome: 'SKIPPED_INELIGIBLE',
          vaultId: vault.vaultId,
          reasons: ['VAULT_PAUSED_ON_CHAIN'],
        };
      }

      // Authoritative SweepNonce parity with indexed VAULT_CONTRACT events
      const maxIndexedNonce = await getMaxIndexedVaultNonce(vaultClient, vault.vaultId);
      const expectedNextIndexedNonce = maxIndexedNonce === null ? 0n : maxIndexedNonce + 1n;
      if (vaultInfo.sweepNonce > expectedNextIndexedNonce) {
        return {
          outcome: 'DEFERRED_AWAITING_INDEXER_NONCE_CATCHUP',
          vaultId: vault.vaultId,
          onChainNonce: vaultInfo.sweepNonce,
          expectedNextIndexedNonce,
        };
      }
      if (vaultInfo.sweepNonce < expectedNextIndexedNonce) {
        const detail = `Authoritative onChainNonce (${vaultInfo.sweepNonce.toString(10)}) is behind indexed next nonce (${expectedNextIndexedNonce.toString(10)})`;
        await haltVaultForSettlerSafety(vaultClient, {
          vaultId: vault.vaultId,
          haltReason: 'ONCHAIN_NONCE_BEHIND_INDEXER_HALTED',
          auditAction: 'VAULT_HALTED_NONCE_BEHIND_INDEXER',
          details: { detail },
        });
        return { outcome: 'HALTED_ROLE_OR_WASM_MISMATCH', vaultId: vault.vaultId, detail };
      }

      // 6. Iterate sweep-enabled tokens (execute at most 1 batch per vault cycle due to global SweepNonce)
      const tokens = await listVaultTokensForSettlement(vaultClient, vault.vaultId);
      const deferReasons: string[] = [];

      for (const token of tokens) {
        if (!token.sweepEnabled) {
          continue;
        }

        // Resolve DB treasury destination (Safeguard S-1)
        let destination;
        try {
          destination = await resolveVaultTokenDestination(
            vaultClient,
            vault.vaultId,
            token.defaultDestinationId,
          );
        } catch (err) {
          if (err instanceof DestinationResolutionError) {
            deferReasons.push(`${token.sacContractId}:${err.code}`);
            continue;
          }
          throw err;
        }

        // Authoritative on-chain allowlist, balance, window & totals reads (Safeguard 1)
        let onChainTokenCfg;
        let destAllowedOnChain: boolean;
        let onChainBalance;
        let onChainTotalSwept;
        let onChainTotalRescued;
        let windowSpent;
        let reconLedger: LedgerSeq;
        try {
          const cfgSnap = await rpcManager.readTokenConfig({
            sourceAccount: signer.publicKey,
            networkPassphrase: vault.networkPassphrase,
            vaultContractId: vault.contractId,
            sacContractId: token.sacContractId,
          });
          onChainTokenCfg = cfgSnap.tokenConfig;
          if (!onChainTokenCfg || !onChainTokenCfg.enabled) {
            deferReasons.push(`${token.sacContractId}:ONCHAIN_TOKEN_NOT_ALLOWED`);
            continue;
          }

          const destSnap = await rpcManager.readIsDestinationAllowed({
            sourceAccount: signer.publicKey,
            networkPassphrase: vault.networkPassphrase,
            vaultContractId: vault.contractId,
            destinationAddress: destination.destinationAddress,
          });
          destAllowedOnChain = destSnap.allowed;
          if (!destAllowedOnChain || destination.destinationAddress === vault.contractId) {
            deferReasons.push(`${token.sacContractId}:ONCHAIN_DESTINATION_NOT_ALLOWED`);
            continue;
          }

          const balSnap = await rpcManager.readVaultBalance({
            sourceAccount: signer.publicKey,
            networkPassphrase: vault.networkPassphrase,
            vaultContractId: vault.contractId,
            sacContractId: token.sacContractId,
          });
          onChainBalance = balSnap.balanceStroops;
          reconLedger = balSnap.latestLedger;

          onChainTotalSwept = (
            await rpcManager.readTotalSwept({
              sourceAccount: signer.publicKey,
              networkPassphrase: vault.networkPassphrase,
              vaultContractId: vault.contractId,
              sacContractId: token.sacContractId,
            })
          ).totalSwept;

          onChainTotalRescued = (
            await rpcManager.readTotalRescued({
              sourceAccount: signer.publicKey,
              networkPassphrase: vault.networkPassphrase,
              vaultContractId: vault.contractId,
              sacContractId: token.sacContractId,
            })
          ).totalRescued;

          const windowBucket = computeWindowBucket(reconLedger, onChainTokenCfg.windowLedgers);
          windowSpent = (
            await rpcManager.readWindowSpent({
              sourceAccount: signer.publicKey,
              networkPassphrase: vault.networkPassphrase,
              vaultContractId: vault.contractId,
              sacContractId: token.sacContractId,
              windowBucket,
            })
          ).windowSpent;
        } catch (err) {
          if (err instanceof SettlerRpcArchivalError) {
            await haltVaultForSettlerSafety(vaultClient, {
              vaultId: vault.vaultId,
              haltReason: 'ARCHIVAL_OR_RPC_ERROR_HALTED',
              auditAction: 'VAULT_HALTED_TOKEN_PREFLIGHT_ARCHIVAL_ERROR',
              details: {
                sacContractId: token.sacContractId,
                error: err.message,
                restoreLedgerKeys: err.restoreLedgerKeys,
              },
            });
            return {
              outcome: 'HALTED_ARCHIVAL_ERROR',
              vaultId: vault.vaultId,
              detail: err.message,
            };
          }
          throw err;
        }

        // Approved Decision 3: Expanded reconciliation persisted atomically before batching
        const accounting = await getTokenAccountingSummary(
          vaultClient,
          vault.vaultId,
          token.sacContractId,
        );
        const reconEval = evaluateReconciliation({
          expectedWasmHash: vault.expectedWasmHash,
          observedWasmHash,
          openingBalance: token.openingBalanceStroops,
          attributedIn: accounting.attributedIn,
          unattributedIn: accounting.unattributedIn,
          otherIn: accounting.otherIn,
          sweptOut: accounting.sweptOut,
          rescuedOut: accounting.rescuedOut,
          clawbackOut: accounting.clawbackOut,
          onChainBalance,
          onChainTotalSwept,
          onChainTotalRescued,
        });

        await recordPreflightHealthAndReconciliation(vaultClient, {
          vaultId: vault.vaultId,
          sacContractId: token.sacContractId,
          ledger: reconLedger,
          observedWasmHash,
          pausedOnChain: vaultInfo.paused,
          openingBalance: token.openingBalanceStroops,
          attributedIn: accounting.attributedIn,
          unattributedIn: accounting.unattributedIn,
          otherIn: accounting.otherIn,
          sweptOut: accounting.sweptOut,
          rescuedOut: accounting.rescuedOut,
          clawbackOut: accounting.clawbackOut,
          evaluation: reconEval,
        });

        // Approved Decision 4: On-chain total_rescued ahead of indexed rescuedOut -> halt immediately
        if (onChainTotalRescued > accounting.rescuedOut) {
          const detail = `On-chain total_rescued (${onChainTotalRescued.toString(10)}) exceeds indexed rescuedOut (${accounting.rescuedOut.toString(10)}) for token ${token.sacContractId}`;
          await haltVaultForSettlerSafety(vaultClient, {
            vaultId: vault.vaultId,
            haltReason: 'OUT_OF_BAND_RESCUE_RECONCILIATION_REQUIRED',
            auditAction: 'VAULT_HALTED_UNRECONCILED_RESCUE',
            details: {
              sacContractId: token.sacContractId,
              onChainTotalRescued: onChainTotalRescued.toString(10),
              indexedRescuedOut: accounting.rescuedOut.toString(10),
            },
          });
          return { outcome: 'HALTED_UNRECONCILED_RESCUE', vaultId: vault.vaultId, detail };
        }

        if (reconEval.status !== 'MATCH') {
          return {
            outcome: 'HALTED_RECONCILIATION_FAILED',
            vaultId: vault.vaultId,
            status: reconEval.status,
            detail: `Pre-flight reconciliation failed (${reconEval.status}): expected=${reconEval.expectedBalance.toString(10)}, onChain=${reconEval.onChainBalance.toString(10)}, delta=${reconEval.deltaStroops.toString(10)}`,
          };
        }

        // Evaluate pure core eligibility matrix with live verified values
        const eligibility = evaluateVaultEligibility({
          vaultStatus: vault.status,
          pausedOnChain: vaultInfo.paused,
          expectedWasmHash: vault.expectedWasmHash,
          lastVerifiedWasmHash: observedWasmHash,
          healthAgeSeconds: 0,
          maxHealthAgeSeconds: config.maxHealthAgeSeconds,
          reconStatus: reconEval.status,
          reconAgeSeconds: 0,
          maxReconAgeSeconds: config.maxReconAgeSeconds,
          indexerLagLedgers,
          maxIndexerLagLedgers: config.maxIndexerLagLedgers,
          streamStatuses: streamSnap.streamStatuses,
          tokenSweepEnabled: token.sweepEnabled,
          hasUnresolvedSweepBatch: false,
          hasUnreconciledRescue: false,
        });
        if (!eligibility.canCreateNewSweep) {
          return {
            outcome: 'SKIPPED_INELIGIBLE',
            vaultId: vault.vaultId,
            reasons: eligibility.blockingReasons,
          };
        }

        // Oldest-first deposit selection & clamped cap planning
        const candidates = await listEligibleDepositsForToken(
          vaultClient,
          vault.vaultId,
          token.sacContractId,
          config.maxDepositsPerBatch,
        );
        const nonNegOnChainBal = onChainBalance > 0n ? onChainBalance : 0n;
        const nonNegEstimate =
          accounting.conservativeNetAvailableEstimate > 0n
            ? accounting.conservativeNetAvailableEstimate
            : 0n;
        const effectiveBalanceCap: NonNegativeI128 = parseNonNegativeI128(
          nonNegOnChainBal <= nonNegEstimate ? nonNegOnChainBal : nonNegEstimate,
        );

        const effectiveWindowLimit = minPositiveI128(
          token.windowLimit,
          onChainTokenCfg.windowLimit,
        );
        const effectiveMaxSingle = minPositiveI128(
          minPositiveI128(token.maxSingleSweep, onChainTokenCfg.maxSingleSweep),
          effectiveWindowLimit,
        );

        const plan = planSweepBatch({
          eligibleDeposits: candidates,
          vaultBalance: effectiveBalanceCap,
          maxSingleSweep: effectiveMaxSingle,
          windowLimit: effectiveWindowLimit,
          windowSpent,
          minSweepThreshold: token.minSweepThreshold,
        });

        if (plan.action === 'DEFER') {
          deferReasons.push(`${token.sacContractId}:${plan.reason}`);
          continue;
        }

        // 7. Write-Ahead TX 1 (PREPARING): snapshotted destination (S-1) & immutable membership (S-2)
        const { batch: preparingBatch } = await createPreparingSweepBatch(vaultClient, {
          vaultId: vault.vaultId,
          networkPassphrase: vault.networkPassphrase,
          vaultContractId: vault.contractId,
          sacContractId: token.sacContractId,
          destination,
          expectedNonce: vaultInfo.sweepNonce,
          selectedDepositIds: plan.selectedDepositIds,
          preSweepBalanceStroops: parseNonNegativeI128(nonNegOnChainBal),
          ...(faultHooks?.beforeTx1Commit
            ? { beforeCommitHook: faultHooks.beforeTx1Commit }
            : {}),
        });

        if (faultHooks?.afterTx1Commit) {
          await faultHooks.afterTx1Commit(preparingBatch);
        }

        // 8. Per-Signer Advisory Lock Critical Section (Canonical Order: vault lock -> signer lock)
        //    Protects classic Stellar account sequence_number when multiple vaults share one Sweeper G-account.
        const signerLockKey = deriveSignerAccountLockKey(signer.publicKey);
        type SignerSectionResult =
          | { readonly kind: 'ABORTED_PRE_SIGN'; readonly reason: string }
          | { readonly kind: 'HALTED_ARCHIVAL_ERROR'; readonly detail: string }
          | { readonly kind: 'HALTED_SIGNER_VALIDATION_FAILURE'; readonly detail: string }
          | {
              readonly kind: 'SUBMITTED_OR_AMBIGUOUS';
              readonly txHash: HexSha256;
              readonly batch: SweepBatchEntity;
            };

        let signerLockAcquired = false;
        let signerResult: SignerSectionResult | undefined;

        for (let attempt = 0; attempt < signerLockMaxAttempts; attempt += 1) {
          const res = await withTryAdvisoryLock(
            pool,
            signerLockKey,
            async (): Promise<SignerSectionResult> => {
              // R-03: Re-check fresh DB vault status right after acquiring signer lock (before signing/TX 2)
              const preSignVault = await getSettlementVaultById(vaultClient, vault.vaultId);
              if (!preSignVault || preSignVault.status !== 'ACTIVE' || preSignVault.pausedOnChain) {
                const reason = `VAULT_INELIGIBLE_BEFORE_SIGN(status=${String(preSignVault?.status)},paused=${String(preSignVault?.pausedOnChain)})`;
                await abortPreparingBatchToRetryable(vaultClient, {
                  sweepBatchId: preparingBatch.sweepBatchId,
                  errorCode: 'VAULT_INELIGIBLE_BEFORE_TX2',
                  errorDetail: reason,
                });
                return { kind: 'ABORTED_PRE_SIGN', reason };
              }

              // Always verify immutable membership (S-2) and read ONLY snapshotted batch fields (S-1)
              await verifyBatchMembershipIntegrity(vaultClient, preparingBatch);

              const acct = await rpcManager.getAccount(signer.publicKey);
              const timeoutLedger = parseLedgerSeq(acct.latestLedger + config.txTimeoutLedgers);

              const simRes = await buildAndSimulateSweepTransaction(rpcManager, {
                sourceAccount: signer.publicKey,
                sourceAccountSeq: acct.sequence,
                networkPassphrase: preparingBatch.networkPassphrase ?? vault.networkPassphrase,
                vaultContractId: preparingBatch.vaultContractId ?? vault.contractId,
                sweepBatchId: preparingBatch.sweepBatchId,
                expectedNonce: preparingBatch.expectedNonce,
                sweepId: preparingBatch.sweepId,
                sacContractId: preparingBatch.sacContractId,
                destinationAddress: preparingBatch.destinationAddress,
                amountStroops: preparingBatch.amountStroops,
                timeoutLedger,
                maxFeeStroops: config.maxFeeStroops,
              });

              if (simRes.kind === 'RESTORE_REQUIRED') {
                await abortPreparingBatchToRetryable(vaultClient, {
                  sweepBatchId: preparingBatch.sweepBatchId,
                  errorCode: 'SIMULATION_RESTORE_REQUIRED',
                  errorDetail: simRes.detail,
                  rpcProviderId: simRes.providerId,
                  details: {
                    observedChainLedger: simRes.latestLedger.toString(10),
                    restoreLedgerKeys: simRes.restoreLedgerKeys,
                  },
                });
                await haltVaultForSettlerSafety(vaultClient, {
                  vaultId: vault.vaultId,
                  haltReason: 'ARCHIVAL_OR_RPC_ERROR_HALTED',
                  auditAction: 'VAULT_HALTED_SIMULATION_RESTORE_REQUIRED',
                  details: {
                    sweepBatchId: preparingBatch.sweepBatchId,
                    detail: simRes.detail,
                    restoreLedgerKeys: simRes.restoreLedgerKeys,
                  },
                });
                return { kind: 'HALTED_ARCHIVAL_ERROR', detail: simRes.detail };
              }

              if (simRes.kind === 'SIMULATION_ERROR') {
                const errCode = simRes.vaultErrorCode;
                await abortPreparingBatchToRetryable(vaultClient, {
                  sweepBatchId: preparingBatch.sweepBatchId,
                  errorCode:
                    errCode !== null
                      ? `SIMULATION_ERROR_${getVaultErrorName(errCode)}`
                      : 'SIMULATION_ERROR',
                  errorDetail: simRes.errorMessage,
                  rpcProviderId: simRes.providerId,
                  vaultErrorCode: errCode,
                  details: { observedChainLedger: simRes.latestLedger.toString(10) },
                });
                if (errCode === VaultErrorCode.VaultPaused) {
                  await syncVaultObservedPauseState(vaultClient, {
                    vaultId: vault.vaultId,
                    pausedOnChain: true,
                    source: 'SIMULATION_VAULT_PAUSED',
                    details: { sweepBatchId: preparingBatch.sweepBatchId },
                  });
                } else if (isPolicyMismatchVaultError(errCode)) {
                  await haltVaultForSettlerSafety(vaultClient, {
                    vaultId: vault.vaultId,
                    haltReason: 'SIMULATION_CONTRACT_POLICY_MISMATCH_HALTED',
                    auditAction: 'VAULT_HALTED_SIMULATION_POLICY_MISMATCH',
                    details: {
                      sweepBatchId: preparingBatch.sweepBatchId,
                      vaultErrorCode: errCode,
                      errorMessage: simRes.errorMessage,
                    },
                  });
                }
                return {
                  kind: 'ABORTED_PRE_SIGN',
                  reason:
                    errCode !== null
                      ? `SIMULATION_ERROR_${getVaultErrorName(errCode)}`
                      : 'SIMULATION_ERROR',
                };
              }

              if (simRes.kind === 'FEE_EXCEEDS_CAP') {
                const reason = `FEE_EXCEEDS_CAP (${simRes.assembledFeeStroops.toString(10)} > ${simRes.maxFeeStroops.toString(10)})`;
                await abortPreparingBatchToRetryable(vaultClient, {
                  sweepBatchId: preparingBatch.sweepBatchId,
                  errorCode: 'FEE_EXCEEDS_CAP',
                  errorDetail: reason,
                  rpcProviderId: simRes.providerId,
                  details: { observedChainLedger: simRes.latestLedger.toString(10) },
                });
                return { kind: 'ABORTED_PRE_SIGN', reason };
              }

              // Independent signer-side 11-point raw-XDR verification & in-memory signing (Safeguard 2 / S-4)
              const signContext: SweepSignContext = {
                vaultId: vault.vaultId,
                vaultContractId: preparingBatch.vaultContractId ?? vault.contractId,
                networkPassphrase: preparingBatch.networkPassphrase ?? vault.networkPassphrase,
                sweepBatchId: preparingBatch.sweepBatchId,
                expectedNonce: preparingBatch.expectedNonce,
                sweepId: preparingBatch.sweepId,
                sacContractId: preparingBatch.sacContractId,
                destinationAddress: preparingBatch.destinationAddress,
                amountStroops: preparingBatch.amountStroops,
                maxLedger: simRes.timeoutLedger,
                maxFeeStroops: config.maxFeeStroops,
              };
              let signed;
              try {
                signed = await signer.signSweepTransaction(
                  simRes.preparedTransactionXdr,
                  signContext,
                );
              } catch (err) {
                if (err instanceof SignerValidationError) {
                  // R-08: Abort PREPARING (tx_hash IS NULL) immediately and halt vault with security audit
                  await abortPreparingBatchToRetryable(vaultClient, {
                    sweepBatchId: preparingBatch.sweepBatchId,
                    errorCode: `SIGNER_REJECTED_${err.code}`,
                    errorDetail: err.message,
                  });
                  await haltVaultForSettlerSafety(vaultClient, {
                    vaultId: vault.vaultId,
                    haltReason: 'SIGNER_VALIDATION_REJECTED_HALTED',
                    auditAction: 'VAULT_HALTED_SIGNER_VALIDATION_FAILURE',
                    details: {
                      sweepBatchId: preparingBatch.sweepBatchId,
                      validationCode: err.code,
                      error: err.message,
                    },
                  });
                  return { kind: 'HALTED_SIGNER_VALIDATION_FAILURE', detail: err.message };
                }
                throw err;
              }

              if (faultHooks?.afterSignBeforeTx2) {
                await faultHooks.afterSignBeforeTx2(preparingBatch, signed.txHash);
              }

              // Write-Ahead TX 2 (PREPARING -> SUBMITTING) strictly BEFORE sendTransaction()!
              // R-03: commitBatchSubmittingWriteAhead re-locks & verifies vaults.status === 'ACTIVE' && !paused_on_chain.
              // Signed XDR stays strictly in memory and is NEVER persisted to PostgreSQL.
              let submittingBatch: SweepBatchEntity;
              try {
                submittingBatch = await commitBatchSubmittingWriteAhead(vaultClient, {
                  sweepBatchId: preparingBatch.sweepBatchId,
                  txHash: signed.txHash,
                  signerPublicKey: signer.publicKey,
                  sourceAccountSeq: simRes.sourceAccountSeq,
                  timeoutLedger: simRes.timeoutLedger,
                  feeStroops: simRes.feeStroops,
                  rpcProviderId: simRes.providerId,
                  observedChainLedger: simRes.latestLedger,
                  ...(faultHooks?.beforeTx2Commit
                    ? { beforeCommitHook: faultHooks.beforeTx2Commit }
                    : {}),
                });
              } catch (err) {
                if (err instanceof SettlerConflictError) {
                  // Vault halted/paused right before TX 2 commit -> signed XDR was NEVER broadcast -> safe abort!
                  await abortPreparingBatchToRetryable(vaultClient, {
                    sweepBatchId: preparingBatch.sweepBatchId,
                    errorCode: 'VAULT_INELIGIBLE_AT_TX2',
                    errorDetail: err.message,
                  });
                  return { kind: 'ABORTED_PRE_SIGN', reason: err.message };
                }
                throw err;
              }

              if (faultHooks?.afterTx2BeforeSend) {
                await faultHooks.afterTx2BeforeSend(submittingBatch);
              }

              // R-02: Single-pass per-attempt broadcast with ZERO hidden inner retries, explicit ledger-window
              // verification before every retry/failover, sweep_attempts logging, and txHash echo verification!
              let sendOutcome: SendTransactionOutcome | null = null;
              let sendErrorMessage: string | null = null;
              let hashMismatchDetected = false;

              for (let sendAttempt = 0; sendAttempt <= config.maxSendRetries; sendAttempt += 1) {
                // Before any retry (sendAttempt > 0), enforce strict ledger-window guard (< timeoutLedger - 2)
                if (sendAttempt > 0) {
                  let canRetry = false;
                  try {
                    const h = await rpcManager.getHealth();
                    canRetry = h.latestLedger + 2n < simRes.timeoutLedger;
                  } catch {
                    canRetry = false;
                  }
                  if (!canRetry) {
                    sendErrorMessage =
                      sendErrorMessage ??
                      `Aborted send retry ${sendAttempt}: chain ledger reached timeoutLedger-2 window`;
                    await recordSweepAttempt(vaultClient, {
                      sweepBatchId: submittingBatch.sweepBatchId,
                      vaultId: vault.vaultId,
                      phase: 'SUBMIT',
                      outcome: 'RETRY_ABORTED_LEDGER_WINDOW_EXCEEDED',
                      txHash: signed.txHash,
                      sourceAccountSeq: simRes.sourceAccountSeq,
                      timeoutLedger: simRes.timeoutLedger,
                      details: { sendAttempt, previousError: sendErrorMessage },
                    });
                    break;
                  }
                }

                try {
                  const outcome = await rpcManager.sendTransactionOnProvider(
                    sendAttempt,
                    signed.signedTransactionXdr,
                  );

                  // R-02: Verify echoed txHash matches the locally computed signed envelope hash!
                  if (outcome.txHash !== signed.txHash) {
                    hashMismatchDetected = true;
                    sendOutcome = null;
                    sendErrorMessage = `RPC provider ${outcome.providerId} returned mismatched txHash=${outcome.txHash} (expected ${signed.txHash})`;
                    await recordSweepAttempt(vaultClient, {
                      sweepBatchId: submittingBatch.sweepBatchId,
                      vaultId: vault.vaultId,
                      phase: 'SUBMIT',
                      outcome: 'SEND_TX_HASH_MISMATCH',
                      rpcProviderId: outcome.providerId,
                      txHash: signed.txHash,
                      sourceAccountSeq: simRes.sourceAccountSeq,
                      timeoutLedger: simRes.timeoutLedger,
                      observedChainLedger: outcome.latestLedger,
                      details: { returnedTxHash: outcome.txHash, expectedTxHash: signed.txHash },
                    });
                    break;
                  }

                  sendOutcome = outcome;

                  if (outcome.status === 'PENDING' || outcome.status === 'DUPLICATE') {
                    break;
                  }
                  if (outcome.status === 'ERROR') {
                    break;
                  }
                  // TRY_AGAIN_LATER: record attempt and retry exact same in-memory envelope if budget remains
                  if (
                    sendAttempt < config.maxSendRetries &&
                    outcome.latestLedger + 2n < simRes.timeoutLedger
                  ) {
                    await recordSweepAttempt(vaultClient, {
                      sweepBatchId: submittingBatch.sweepBatchId,
                      vaultId: vault.vaultId,
                      phase: 'SUBMIT',
                      outcome: 'TRY_AGAIN_LATER_EXACT_ENVELOPE_RETRY',
                      rpcProviderId: outcome.providerId,
                      txHash: signed.txHash,
                      sourceAccountSeq: simRes.sourceAccountSeq,
                      timeoutLedger: simRes.timeoutLedger,
                      observedChainLedger: outcome.latestLedger,
                      details: { sendAttempt },
                    });
                    await sleep(100 * (sendAttempt + 1));
                    continue;
                  }
                  break;
                } catch (err) {
                  sendErrorMessage = err instanceof Error ? err.message : String(err);
                  if (
                    err instanceof SettlerRpcTransientError &&
                    sendAttempt < config.maxSendRetries
                  ) {
                    await recordSweepAttempt(vaultClient, {
                      sweepBatchId: submittingBatch.sweepBatchId,
                      vaultId: vault.vaultId,
                      phase: 'SUBMIT',
                      outcome: 'TRANSIENT_SEND_ERROR_EXACT_ENVELOPE_RETRY',
                      rpcProviderId: err.providerId,
                      txHash: signed.txHash,
                      sourceAccountSeq: simRes.sourceAccountSeq,
                      timeoutLedger: simRes.timeoutLedger,
                      details: { sendAttempt, error: sendErrorMessage },
                    });
                    await sleep(100 * (sendAttempt + 1));
                    continue;
                  }
                  break;
                }
              }

              if (sendOutcome && faultHooks?.afterSendBeforeTx3) {
                await faultHooks.afterSendBeforeTx3(submittingBatch, sendOutcome);
              }

              // TX 3: transition SUBMITTING -> SUBMITTED (on verified PENDING/DUPLICATE) or RECONCILIATION_REQUIRED
              let postSendBatch: SweepBatchEntity;
              if (
                !hashMismatchDetected &&
                sendOutcome &&
                (sendOutcome.status === 'PENDING' || sendOutcome.status === 'DUPLICATE')
              ) {
                postSendBatch = await transitionBatchToSubmitted(vaultClient, {
                  sweepBatchId: submittingBatch.sweepBatchId,
                  rpcProviderId: sendOutcome.providerId,
                  sendStatus: sendOutcome.status,
                  observedChainLedger: sendOutcome.latestLedger,
                  ...(faultHooks?.beforeTx3Commit
                    ? { beforeCommitHook: faultHooks.beforeTx3Commit }
                    : {}),
                });
              } else {
                const detail = hashMismatchDetected
                  ? (sendErrorMessage ?? 'RPC returned mismatched txHash')
                  : sendOutcome
                    ? `sendTransaction returned ${sendOutcome.status}${sendOutcome.status === 'ERROR' ? `: ${sendOutcome.errorSummary}` : ''}`
                    : `sendTransaction failed/timed out: ${sendErrorMessage ?? 'unknown error'}`;
                postSendBatch = await transitionBatchToReconciliationRequired(vaultClient, {
                  sweepBatchId: submittingBatch.sweepBatchId,
                  errorCode: hashMismatchDetected
                    ? 'SEND_TX_HASH_MISMATCH'
                    : sendOutcome
                      ? `SEND_${sendOutcome.status}`
                      : 'SEND_TIMEOUT_OR_ERROR',
                  errorDetail: detail,
                  ...(sendOutcome
                    ? {
                        rpcProviderId: sendOutcome.providerId,
                        observedChainLedger: sendOutcome.latestLedger,
                      }
                    : {}),
                });
              }

              return {
                kind: 'SUBMITTED_OR_AMBIGUOUS',
                txHash: signed.txHash,
                batch: postSendBatch,
              };
            },
          );

          if (res.acquired && res.result) {
            signerLockAcquired = true;
            signerResult = res.result;
            break;
          }
          if (attempt + 1 < signerLockMaxAttempts) {
            await sleep(signerLockRetryMs);
          }
        }

        if (!signerLockAcquired || !signerResult) {
          // Safe abort: tx_hash IS NULL because signer lock was never acquired
          await abortPreparingBatchToRetryable(vaultClient, {
            sweepBatchId: preparingBatch.sweepBatchId,
            errorCode: 'SIGNER_LOCK_CONTENDED',
            errorDetail: 'Could not acquire per-signer advisory lock within retry budget',
          });
          return {
            outcome: 'DEFERRED_SIGNER_LOCK_CONTENDED',
            vaultId: vault.vaultId,
            sweepBatchId: preparingBatch.sweepBatchId,
          };
        }

        if (signerResult.kind === 'HALTED_ARCHIVAL_ERROR') {
          return {
            outcome: 'HALTED_ARCHIVAL_ERROR',
            vaultId: vault.vaultId,
            detail: signerResult.detail,
          };
        }

        if (signerResult.kind === 'HALTED_SIGNER_VALIDATION_FAILURE') {
          return {
            outcome: 'HALTED_SIGNER_VALIDATION_FAILURE',
            vaultId: vault.vaultId,
            sweepBatchId: preparingBatch.sweepBatchId,
            detail: signerResult.detail,
          };
        }

        if (signerResult.kind === 'ABORTED_PRE_SIGN') {
          return {
            outcome: 'ABORTED_PRE_SIGN',
            vaultId: vault.vaultId,
            sweepBatchId: preparingBatch.sweepBatchId,
            reason: signerResult.reason,
          };
        }

        // 9. Outside Signer Lock: Bounded inline poll / recovery convergence
        let latestRecovery: RecoveryOutcome = await recoverActiveSweepBatch(
          vaultClient,
          rpcManager,
          {
            vault,
            batch: signerResult.batch,
            readSourceAccount: signer.publicKey,
            ...(logger ? { logger } : {}),
            ...(faultHooks?.beforeConfirmCommit
              ? { beforeConfirmCommitHook: faultHooks.beforeConfirmCommit }
              : {}),
          },
        );

        for (
          let pollIdx = 1;
          pollIdx < config.txMaxInlinePolls && latestRecovery.outcome === 'STILL_PENDING';
          pollIdx += 1
        ) {
          await sleep(config.txPollIntervalMs);
          const refreshed = await getSweepBatchById(vaultClient, signerResult.batch.sweepBatchId);
          if (!refreshed || refreshed.state === 'CONFIRMED') {
            if (
              refreshed &&
              refreshed.state === 'CONFIRMED' &&
              refreshed.confirmedLedger !== null &&
              refreshed.vaultEventId !== null
            ) {
              latestRecovery = {
                outcome: 'CONFIRMED',
                sweepBatchId: refreshed.sweepBatchId,
                confirmedLedger: refreshed.confirmedLedger,
                vaultEventId: refreshed.vaultEventId,
                sweptDepositCount: 0,
              };
            }
            break;
          }
          latestRecovery = await recoverActiveSweepBatch(vaultClient, rpcManager, {
            vault,
            batch: refreshed,
            readSourceAccount: signer.publicKey,
            ...(logger ? { logger } : {}),
            ...(faultHooks?.beforeConfirmCommit
              ? { beforeConfirmCommitHook: faultHooks.beforeConfirmCommit }
              : {}),
          });
        }

        // 10. Post-sweep authoritative reconciliation snapshot on CONFIRMED
        //     R-03: Read live vault_info().paused instead of hardcoding pausedOnChain: false!
        if (latestRecovery.outcome === 'CONFIRMED') {
          try {
            const postVaultInfoSnap = await rpcManager.readVaultInfo({
              sourceAccount: signer.publicKey,
              networkPassphrase: vault.networkPassphrase,
              vaultContractId: vault.contractId,
            });
            const postBalSnap = await rpcManager.readVaultBalance({
              sourceAccount: signer.publicKey,
              networkPassphrase: vault.networkPassphrase,
              vaultContractId: vault.contractId,
              sacContractId: token.sacContractId,
            });
            const postTotalSwept = (
              await rpcManager.readTotalSwept({
                sourceAccount: signer.publicKey,
                networkPassphrase: vault.networkPassphrase,
                vaultContractId: vault.contractId,
                sacContractId: token.sacContractId,
              })
            ).totalSwept;
            const postTotalRescued = (
              await rpcManager.readTotalRescued({
                sourceAccount: signer.publicKey,
                networkPassphrase: vault.networkPassphrase,
                vaultContractId: vault.contractId,
                sacContractId: token.sacContractId,
              })
            ).totalRescued;
            const postAcc = await getTokenAccountingSummary(
              vaultClient,
              vault.vaultId,
              token.sacContractId,
            );
            const postEval = evaluateReconciliation({
              expectedWasmHash: vault.expectedWasmHash,
              observedWasmHash,
              openingBalance: token.openingBalanceStroops,
              attributedIn: postAcc.attributedIn,
              unattributedIn: postAcc.unattributedIn,
              otherIn: postAcc.otherIn,
              sweptOut: postAcc.sweptOut,
              rescuedOut: postAcc.rescuedOut,
              clawbackOut: postAcc.clawbackOut,
              onChainBalance: postBalSnap.balanceStroops,
              onChainTotalSwept: postTotalSwept,
              onChainTotalRescued: postTotalRescued,
            });
            await recordPreflightHealthAndReconciliation(vaultClient, {
              vaultId: vault.vaultId,
              sacContractId: token.sacContractId,
              ledger: postBalSnap.latestLedger,
              observedWasmHash,
              pausedOnChain: postVaultInfoSnap.vaultInfo.paused,
              openingBalance: token.openingBalanceStroops,
              attributedIn: postAcc.attributedIn,
              unattributedIn: postAcc.unattributedIn,
              otherIn: postAcc.otherIn,
              sweptOut: postAcc.sweptOut,
              rescuedOut: postAcc.rescuedOut,
              clawbackOut: postAcc.clawbackOut,
              evaluation: postEval,
            });
          } catch (err) {
            logger?.warn(
              {
                vaultId: vault.vaultId,
                sweepBatchId: signerResult.batch.sweepBatchId,
                err: err instanceof Error ? err.message : String(err),
              },
              'Post-sweep reconciliation snapshot failed; next pre-flight cycle will reconcile before sweeping',
            );
          }
        }

        return {
          outcome: 'SUBMITTED_AND_POLLED',
          vaultId: vault.vaultId,
          sweepBatchId: signerResult.batch.sweepBatchId,
          txHash: signerResult.txHash,
          recovery: latestRecovery,
        };
      }

      return {
        outcome: 'DEFERRED_NO_SWEEPABLE_TOKEN',
        vaultId: vault.vaultId,
        reasons: deferReasons.length > 0 ? deferReasons : ['NO_SWEEP_ENABLED_TOKENS'],
      };
    },
  );

  if (!lockResult.acquired || !lockResult.result) {
    return { outcome: 'LOCK_CONTENDED', vaultId: vault.vaultId };
  }
  return lockResult.result;
}
