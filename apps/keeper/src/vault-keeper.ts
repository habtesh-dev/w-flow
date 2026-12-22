import crypto from 'node:crypto';
import type { Logger } from 'pino';
import type { Pool } from 'pg';
import {
  type ContractId,
  type HexSha256,
  type ReconciliationStatus,
  type VaultEligibilityDecision,
  type VaultStatus,
  assertExpectedVaultInfoMetadata,
  deriveVaultKeeperLockKey,
  evaluateReconciliation,
  evaluateVaultEligibility,
  parseAccountAddress,
  parseHexSha256,
} from '../../../packages/core/src/index.js';
import {
  type SettlementVaultRecord,
  type VaultIndexerActivitySnapshot,
  type VaultSettlerActivitySnapshot,
  findUnreconciledRescueForVault,
  getMaxIndexedVaultNonce,
  getSettlementVaultById,
  getTokenAccountingSummary,
  getUnreconciledRescueFingerprint,
  getVaultIndexerActivitySnapshot,
  getVaultSettlerActivitySnapshot,
  haltVaultForKeeperSafety,
  isIndexedUnreconciledRescueAlreadyHalted,
  listAllVaultTokensForKeeper,
  recordKeeperHealthCheckOnly,
  recordPreflightHealthAndReconciliation,
  syncVaultObservedPauseState,
  withTryAdvisoryLock,
} from '../../../packages/db/src/index.js';
import type { KeeperConfig } from './config.js';
import {
  type ConsensusKeeperRpcClient,
  KeeperRpcArchivalError,
  KeeperRpcDisagreementError,
} from './rpc-client.js';

/** Pinned hardened WFlowVault v1 Wasm SHA-256 from contracts/wflow-vault/wasm-manifest.json. */
export const KEEPER_PINNED_WASM_SHA256: HexSha256 = parseHexSha256(
  '528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003',
  'keeperPinnedWasmSha256',
);

export type KeeperAlertSeverity = 'INFO' | 'WARN' | 'CRITICAL';

export interface KeeperAlert {
  readonly severity: KeeperAlertSeverity;
  readonly code: string;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export interface KeeperTokenReconciliationItem {
  readonly sacContractId: ContractId;
  readonly runId: string | null;
  readonly status: ReconciliationStatus | 'DEFERRED';
  readonly expectedBalanceStroops: string;
  readonly onChainBalanceStroops: string;
  readonly deltaStroops: string;
  readonly totalSweptMatch: boolean;
  readonly totalRescuedMatch: boolean;
  readonly onChainTotalRescuedStroops: string;
  readonly dbRescuedOutStroops: string;
}

export type KeeperOverallHealth = 'HEALTHY' | 'DEGRADED' | 'HALTED' | 'CRITICAL';

export interface VaultKeeperReport {
  readonly outcome: 'INSPECTED' | 'LOCK_CONTENDED' | 'VAULT_NOT_FOUND' | 'DEGRADED_RPC_UNAVAILABLE';
  readonly vaultId: string;
  readonly contractId: ContractId;
  readonly overallHealth: KeeperOverallHealth;
  readonly vaultStatus: VaultStatus | null;
  readonly pausedOnChain: boolean | null;
  readonly haltReason: string | null;
  readonly observedWasmHash: HexSha256 | null;
  readonly observedChainLedger: string | null;
  readonly onChainSweepNonce: string | null;
  readonly reconciliationStatus: ReconciliationStatus | 'DEFERRED' | 'UNAVAILABLE';
  readonly tokenReconciliations: readonly KeeperTokenReconciliationItem[];
  readonly indexerActivity: VaultIndexerActivitySnapshot | null;
  readonly settlerActivity: VaultSettlerActivitySnapshot | null;
  readonly eligibility: VaultEligibilityDecision | null;
  readonly alerts: readonly KeeperAlert[];
  readonly checkedAt: string;
}

/**
 * Inspect and safely reconcile a single WFlowVault instance under a dedicated
 * per-vault PostgreSQL advisory lock (`deriveVaultKeeperLockKey`).
 *
 * Security invariants:
 * - Strictly read-only on-chain (ZERO signing keys, ZERO contract mutations).
 * - NEVER auto-resumes a HALTED or PAUSED vault (Requirement 6).
 * - Fails closed (halts vault + audit log) on Wasm mismatch, network_id mismatch,
 *   role mismatch, archival uncertainty, multi-provider RPC disagreement, accounting
 *   drift, or unexpected rescue activity (indexed OR on-chain total_rescued increase).
 * - Detects missing/delayed/halted indexer activity and stuck/delayed settler activity.
 */
export async function inspectAndReconcileVault(params: {
  readonly pool: Pool;
  readonly rpcClient: ConsensusKeeperRpcClient;
  readonly vault: SettlementVaultRecord;
  readonly config: KeeperConfig;
  readonly logger?: Logger;
  readonly pinnedWasmHash?: HexSha256;
  readonly nowMs?: number;
}): Promise<VaultKeeperReport> {
  const { pool, rpcClient, config, logger } = params;
  const pinnedWasmHash = params.pinnedWasmHash ?? KEEPER_PINNED_WASM_SHA256;
  const nowMs = params.nowMs ?? Date.now();
  const checkedAt = new Date(nowMs).toISOString();

  const lockResult = await withTryAdvisoryLock(
    pool,
    deriveVaultKeeperLockKey(params.vault.vaultId),
    async (client): Promise<VaultKeeperReport> => {
      // Reload authoritative DB vault record inside the per-vault Keeper lock
      const freshVault = await getSettlementVaultById(client, params.vault.vaultId);
      if (!freshVault) {
        return {
          outcome: 'VAULT_NOT_FOUND',
          vaultId: params.vault.vaultId,
          contractId: params.vault.contractId,
          overallHealth: 'DEGRADED',
          vaultStatus: null,
          pausedOnChain: null,
          haltReason: null,
          observedWasmHash: null,
          observedChainLedger: null,
          onChainSweepNonce: null,
          reconciliationStatus: 'UNAVAILABLE',
          tokenReconciliations: [],
          indexerActivity: null,
          settlerActivity: null,
          eligibility: null,
          alerts: [
            {
              severity: 'WARN',
              code: 'VAULT_NOT_FOUND',
              message: `Vault ${params.vault.vaultId} no longer exists in PostgreSQL`,
            },
          ],
          checkedAt,
        };
      }

      let currentVaultStatus: VaultStatus = freshVault.status;
      let currentHaltReason: string | null = freshVault.haltReason;
      let currentPausedOnChain = freshVault.pausedOnChain;
      const alerts: KeeperAlert[] = [];

      const tokens = await listAllVaultTokensForKeeper(client, freshVault.vaultId);
      const settlerActivity = await getVaultSettlerActivitySnapshot(client, freshVault.vaultId, nowMs);
      const unreconciledRescue = await findUnreconciledRescueForVault(client, freshVault.vaultId);

      // 1. Probe authoritative on-chain state across all configured RPC providers
      const readSourceAccount = parseAccountAddress(
        freshVault.sweeperAddress.startsWith('G')
          ? freshVault.sweeperAddress
          : freshVault.adminAddress,
      );
      let probe;
      try {
        probe = await rpcClient.probeVaultAuthoritativeState({
          sourceAccount: readSourceAccount,
          networkPassphrase: freshVault.networkPassphrase,
          vaultContractId: freshVault.contractId,
          tokenContractIds: tokens.map((t) => t.sacContractId),
        });
      } catch (err) {
        const indexerActivity = await getVaultIndexerActivitySnapshot(
          client,
          freshVault.vaultId,
          null,
          nowMs,
        );

        if (err instanceof KeeperRpcArchivalError) {
          await haltVaultForKeeperSafety(client, {
            vaultId: freshVault.vaultId,
            haltReason: 'ARCHIVAL_OR_RPC_ERROR_HALTED',
            auditAction: 'VAULT_HALTED_KEEPER_ARCHIVAL_ERROR',
            invalidateVerification: true,
            details: {
              providerId: err.providerId,
              error: err.message,
              restoreLedgerKeys: err.restoreLedgerKeys,
            },
          });
          alerts.push({
            severity: 'CRITICAL',
            code: 'ARCHIVAL_UNCERTAINTY_HALTED',
            message: err.message,
            details: { providerId: err.providerId },
          });
          return {
            outcome: 'INSPECTED',
            vaultId: freshVault.vaultId,
            contractId: freshVault.contractId,
            overallHealth: 'CRITICAL',
            vaultStatus: 'HALTED',
            pausedOnChain: currentPausedOnChain,
            haltReason: 'ARCHIVAL_OR_RPC_ERROR_HALTED',
            observedWasmHash: freshVault.lastVerifiedWasmHash,
            observedChainLedger: null,
            onChainSweepNonce: null,
            reconciliationStatus: 'UNAVAILABLE',
            tokenReconciliations: [],
            indexerActivity,
            settlerActivity,
            eligibility: null,
            alerts,
            checkedAt,
          };
        }

        if (err instanceof KeeperRpcDisagreementError) {
          await haltVaultForKeeperSafety(client, {
            vaultId: freshVault.vaultId,
            haltReason: 'RPC_PROVIDER_DISAGREEMENT_HALTED',
            auditAction: 'VAULT_HALTED_KEEPER_PROVIDER_DISAGREEMENT',
            invalidateVerification: true,
            details: {
              providerA: err.providerA,
              providerB: err.providerB,
              detail: err.detail,
            },
          });
          alerts.push({
            severity: 'CRITICAL',
            code: 'RPC_PROVIDER_DISAGREEMENT_HALTED',
            message: err.message,
            details: { providerA: err.providerA, providerB: err.providerB },
          });
          return {
            outcome: 'INSPECTED',
            vaultId: freshVault.vaultId,
            contractId: freshVault.contractId,
            overallHealth: 'CRITICAL',
            vaultStatus: 'HALTED',
            pausedOnChain: currentPausedOnChain,
            haltReason: 'RPC_PROVIDER_DISAGREEMENT_HALTED',
            observedWasmHash: freshVault.lastVerifiedWasmHash,
            observedChainLedger: null,
            onChainSweepNonce: null,
            reconciliationStatus: 'UNAVAILABLE',
            tokenReconciliations: [],
            indexerActivity,
            settlerActivity,
            eligibility: null,
            alerts,
            checkedAt,
          };
        }

        const msg = err instanceof Error ? err.message : String(err);
        alerts.push({
          severity: 'CRITICAL',
          code: 'RPC_UNAVAILABLE',
          message: `Unable to establish authoritative on-chain state: ${msg}`,
        });
        logger?.warn(
          { vaultId: freshVault.vaultId, contractId: freshVault.contractId, err: msg },
          'Keeper RPC probe unavailable; leaving health timestamp unrefreshed (fail-closed)',
        );
        return {
          outcome: 'DEGRADED_RPC_UNAVAILABLE',
          vaultId: freshVault.vaultId,
          contractId: freshVault.contractId,
          overallHealth: currentVaultStatus === 'HALTED' ? 'HALTED' : 'DEGRADED',
          vaultStatus: currentVaultStatus,
          pausedOnChain: currentPausedOnChain,
          haltReason: currentHaltReason,
          observedWasmHash: freshVault.lastVerifiedWasmHash,
          observedChainLedger: null,
          onChainSweepNonce: null,
          reconciliationStatus: 'UNAVAILABLE',
          tokenReconciliations: [],
          indexerActivity,
          settlerActivity,
          eligibility: null,
          alerts,
          checkedAt,
        };
      }

      const auth = probe.authoritative;
      const observedWasmHash = auth.wasmHash;
      const vaultInfo = auth.vaultInfo;
      const chainLedger = auth.minObservedLedger;

      if (probe.degradedProviders.length > 0) {
        alerts.push({
          severity: 'WARN',
          code: 'RPC_PROVIDER_DEGRADED',
          message: `${probe.degradedProviders.length} RPC provider(s) failed transiently while consensus fell back to ${auth.providerId}`,
          details: { degradedProviders: probe.degradedProviders },
        });
      }

      // 2. Inspect indexer activity against live chain ledger
      const indexerActivity = await getVaultIndexerActivitySnapshot(
        client,
        freshVault.vaultId,
        chainLedger,
        nowMs,
      );

      if (indexerActivity.missingStreamCount > 0) {
        alerts.push({
          severity: 'CRITICAL',
          code: 'INDEXER_STREAMS_MISSING',
          message: `Missing ${indexerActivity.missingStreamCount} of ${indexerActivity.expectedStreamCount} expected indexer stream checkpoint(s)`,
          details: {
            expected: indexerActivity.expectedStreamCount,
            observed: indexerActivity.observedStreamCount,
          },
        });
      }
      if (indexerActivity.haltedStreams.length > 0) {
        alerts.push({
          severity: 'CRITICAL',
          code: 'INDEXER_STREAM_HALTED',
          message: `${indexerActivity.haltedStreams.length} indexer stream(s) are halted`,
          details: {
            haltedStreams: indexerActivity.haltedStreams.map((s) => ({
              streamKind: s.streamKind,
              targetContractId: s.targetContractId,
              status: s.status,
              lastError: s.lastError,
            })),
          },
        });
      }
      if (indexerActivity.backfillingStreams.length > 0) {
        alerts.push({
          severity: 'WARN',
          code: 'INDEXER_STREAM_BACKFILLING',
          message: `${indexerActivity.backfillingStreams.length} indexer stream(s) are currently BACKFILLING`,
        });
      }
      if (
        indexerActivity.maxLagLedgers !== null &&
        indexerActivity.maxLagLedgers > config.maxIndexerLagLedgers
      ) {
        alerts.push({
          severity: 'WARN',
          code: 'INDEXER_LAG_EXCEEDED',
          message: `Indexer lag (${indexerActivity.maxLagLedgers.toString(10)} ledgers) exceeds configured maximum (${config.maxIndexerLagLedgers.toString(10)})`,
          details: {
            maxLagLedgers: indexerActivity.maxLagLedgers.toString(10),
            maxAllowedLagLedgers: config.maxIndexerLagLedgers.toString(10),
          },
        });
      }
      if (
        indexerActivity.maxCheckpointAgeSeconds !== null &&
        indexerActivity.maxCheckpointAgeSeconds > config.maxIndexerStaleSeconds
      ) {
        alerts.push({
          severity: 'WARN',
          code: 'INDEXER_CHECKPOINT_STALE',
          message: `Indexer checkpoint has not updated in ${indexerActivity.maxCheckpointAgeSeconds}s (threshold=${config.maxIndexerStaleSeconds}s)`,
          details: {
            maxCheckpointAgeSeconds: indexerActivity.maxCheckpointAgeSeconds,
            thresholdSeconds: config.maxIndexerStaleSeconds,
          },
        });
      }

      // 3. Inspect settler activity for stuck in-flight batches or delayed sweep backlog
      if (settlerActivity.activeBatch) {
        const b = settlerActivity.activeBatch;
        const pastTimeout =
          b.timeoutLedger !== null && chainLedger > b.timeoutLedger + 2n;
        const ageExceeded =
          settlerActivity.activeBatchAgeSeconds !== null &&
          settlerActivity.activeBatchAgeSeconds > config.maxInFlightBatchAgeSeconds;
        if (b.state === 'RECONCILIATION_REQUIRED' || pastTimeout || ageExceeded) {
          alerts.push({
            severity: 'CRITICAL',
            code: 'SETTLER_BATCH_STUCK_IN_FLIGHT',
            message: `Active sweep batch ${b.sweepBatchId} is in state ${b.state} (age=${String(settlerActivity.activeBatchAgeSeconds)}s, pastTimeout=${String(pastTimeout)})`,
            details: {
              sweepBatchId: b.sweepBatchId,
              state: b.state,
              txHash: b.txHash,
              expectedNonce: b.expectedNonce.toString(10),
              timeoutLedger: b.timeoutLedger?.toString(10) ?? null,
              ageSeconds: settlerActivity.activeBatchAgeSeconds,
              lastAttemptOutcome: settlerActivity.lastAttemptOutcome,
            },
          });
        }
      } else if (
        currentVaultStatus === 'ACTIVE' &&
        !vaultInfo.paused &&
        settlerActivity.eligibleDepositCount > 0 &&
        settlerActivity.sweepableTokenMinThresholdStroops !== null &&
        settlerActivity.eligibleTotalStroops >= settlerActivity.sweepableTokenMinThresholdStroops &&
        settlerActivity.oldestEligibleDepositAgeSeconds !== null &&
        settlerActivity.oldestEligibleDepositAgeSeconds > config.maxSweepBacklogAgeSeconds
      ) {
        alerts.push({
          severity: 'WARN',
          code: 'SETTLER_SWEEP_BACKLOG_DELAYED',
          message: `${settlerActivity.eligibleDepositCount} eligible deposit(s) totaling ${settlerActivity.eligibleTotalStroops.toString(10)} stroops have waited ${settlerActivity.oldestEligibleDepositAgeSeconds}s without settlement`,
          details: {
            eligibleDepositCount: settlerActivity.eligibleDepositCount,
            eligibleTotalStroops: settlerActivity.eligibleTotalStroops.toString(10),
            oldestEligibleDepositAgeSeconds: settlerActivity.oldestEligibleDepositAgeSeconds,
            thresholdSeconds: config.maxSweepBacklogAgeSeconds,
          },
        });
      }

      // 4. Authoritative Wasm hash, protocol metadata, network_id, and role checks (fail-closed halts!)
      const haltWithAlert = async (
        haltReason: string,
        auditAction: string,
        alertCode: string,
        message: string,
        details: Record<string, unknown>,
        invalidateVerification = false,
      ): Promise<void> => {
        await haltVaultForKeeperSafety(client, {
          vaultId: freshVault.vaultId,
          haltReason,
          auditAction,
          details,
          invalidateVerification,
        });
        currentVaultStatus = 'HALTED';
        currentHaltReason = haltReason;
        alerts.push({ severity: 'CRITICAL', code: alertCode, message, details });
      };

      let securityGateFailed = false;

      if (observedWasmHash !== freshVault.expectedWasmHash || observedWasmHash !== pinnedWasmHash) {
        securityGateFailed = true;
        await haltWithAlert(
          'WASM_MISMATCH_HALTED',
          'VAULT_HALTED_KEEPER_WASM_MISMATCH',
          'WASM_HASH_MISMATCH_HALTED',
          `On-chain Wasm hash ${observedWasmHash} does not match expected/pinned ${pinnedWasmHash}`,
          {
            observedWasmHash,
            expectedWasmHash: freshVault.expectedWasmHash,
            pinnedWasmHash,
            ledger: chainLedger.toString(10),
          },
          true,
        );
      }

      if (!securityGateFailed) {
        try {
          assertExpectedVaultInfoMetadata(vaultInfo);
        } catch (err) {
          securityGateFailed = true;
          const msg = err instanceof Error ? err.message : String(err);
          await haltWithAlert(
            'VAULT_METADATA_MISMATCH_HALTED',
            'VAULT_HALTED_KEEPER_METADATA_MISMATCH',
            'VAULT_METADATA_MISMATCH_HALTED',
            msg,
            { protocolTag: vaultInfo.protocolTag, version: vaultInfo.version },
            true,
          );
        }
      }

      if (!securityGateFailed) {
        const expectedNetId = parseHexSha256(
          crypto.createHash('sha256').update(freshVault.networkPassphrase, 'utf8').digest('hex'),
          'keeperExpectedNetId',
        );
        if (vaultInfo.networkIdHex !== expectedNetId) {
          securityGateFailed = true;
          await haltWithAlert(
            'NETWORK_ID_MISMATCH_HALTED',
            'VAULT_HALTED_KEEPER_NETWORK_ID_MISMATCH',
            'NETWORK_ID_MISMATCH_HALTED',
            `On-chain network_id ${vaultInfo.networkIdHex} does not match configured passphrase hash ${expectedNetId}`,
            { observedNetworkIdHex: vaultInfo.networkIdHex, expectedNetworkIdHex: expectedNetId },
            true,
          );
        }
      }

      if (
        !securityGateFailed &&
        (vaultInfo.admin !== freshVault.adminAddress ||
          vaultInfo.sweeper !== freshVault.sweeperAddress ||
          vaultInfo.pauser !== freshVault.pauserAddress)
      ) {
        securityGateFailed = true;
        await haltWithAlert(
          'ROLE_MISMATCH_HALTED',
          'VAULT_HALTED_KEEPER_ROLE_MISMATCH',
          'ROLE_MISMATCH_HALTED',
          'On-chain vault admin/sweeper/pauser roles diverge from PostgreSQL vault configuration',
          {
            onChain: {
              admin: vaultInfo.admin,
              sweeper: vaultInfo.sweeper,
              pauser: vaultInfo.pauser,
            },
            expected: {
              admin: freshVault.adminAddress,
              sweeper: freshVault.sweeperAddress,
              pauser: freshVault.pauserAddress,
            },
          },
          true,
        );
      }

      // Sync authoritative pause state (never modifies vaults.status!)
      if (vaultInfo.paused !== freshVault.pausedOnChain) {
        await syncVaultObservedPauseState(client, {
          vaultId: freshVault.vaultId,
          pausedOnChain: vaultInfo.paused,
          source: 'KEEPER_POLL',
        });
        currentPausedOnChain = vaultInfo.paused;
      }
      if (vaultInfo.paused) {
        alerts.push({
          severity: 'WARN',
          code: 'VAULT_PAUSED_ON_CHAIN',
          message: 'Vault is currently paused on-chain (issuance and new sweeps blocked)',
        });
      }

      // 5. Unexpected rescue detection (Requirement 4 — indexed DB rescue OR on-chain total_rescued increase)
      let rescueDetected = false;
      if (unreconciledRescue) {
        rescueDetected = true;
        const rescueFingerprint = await getUnreconciledRescueFingerprint(
          client,
          freshVault.vaultId,
        );
        const alreadyHaltedForSameRescue = await isIndexedUnreconciledRescueAlreadyHalted(
          client,
          freshVault.vaultId,
          rescueFingerprint,
        );
        const rescueDetails = {
          kind: unreconciledRescue.kind,
          sweepBatchId: unreconciledRescue.sweepBatchId,
          eventId: unreconciledRescue.eventId,
          sweepId: unreconciledRescue.sweepId,
          nonce: unreconciledRescue.expectedNonce?.toString(10) ?? null,
          rescueFingerprint,
        };
        if (alreadyHaltedForSameRescue) {
          // ARCH-02: Vault is already HALTED with halt_seq strictly past this exact rescue
          // incident; preserve halt_seq and avoid duplicate audit_logs spam while keeping
          // the vault HALTED, rescueDetected=true, and emitting the CRITICAL alert.
          alerts.push({
            severity: 'CRITICAL',
            code: 'UNRECONCILED_RESCUE_DETECTED',
            message: `Unreconciled ${unreconciledRescue.kind} requires explicit audited operator clearance before resume`,
            details: rescueDetails,
          });
        } else {
          await haltWithAlert(
            'OUT_OF_BAND_RESCUE_RECONCILIATION_REQUIRED',
            'VAULT_HALTED_KEEPER_UNRECONCILED_RESCUE',
            'UNRECONCILED_RESCUE_DETECTED',
            `Unreconciled ${unreconciledRescue.kind} requires explicit audited operator clearance before resume`,
            rescueDetails,
            true,
          );
        }
      }

      // 6. Accounting reconciliation across all configured vault tokens
      const tokenReconciliations: KeeperTokenReconciliationItem[] = [];
      let overallReconStatus: ReconciliationStatus | 'DEFERRED' | 'UNAVAILABLE' = 'UNAVAILABLE';

      if (!securityGateFailed) {
        const maxIndexedNonce = await getMaxIndexedVaultNonce(client, freshVault.vaultId);
        const expectedNextIndexedNonce = maxIndexedNonce === null ? 0n : maxIndexedNonce + 1n;
        const indexerNonceBehind = vaultInfo.sweepNonce > expectedNextIndexedNonce;
        const activeTxInFlight =
          settlerActivity.activeBatch !== null &&
          (settlerActivity.activeBatch.state === 'SUBMITTING' ||
            settlerActivity.activeBatch.state === 'SUBMITTED');
        const indexerBehindOrMissing =
          indexerActivity.missingStreamCount > 0 ||
          indexerActivity.haltedStreams.length > 0 ||
          indexerActivity.backfillingStreams.length > 0 ||
          indexerNonceBehind ||
          (indexerActivity.maxLagLedgers !== null &&
            indexerActivity.maxLagLedgers > config.maxIndexerLagLedgers);

        // Even if indexer is behind, check EVERY token for unexpected on-chain total_rescued increase!
        const summaries = new Map<
          ContractId,
          Awaited<ReturnType<typeof getTokenAccountingSummary>>
        >();
        for (const tok of tokens) {
          const summary = await getTokenAccountingSummary(
            client,
            freshVault.vaultId,
            tok.sacContractId,
          );
          summaries.set(tok.sacContractId, summary);

          const onChainTok = auth.tokenStates.get(tok.sacContractId);
          if (onChainTok && onChainTok.totalRescuedStroops > summary.rescuedOut) {
            rescueDetected = true;
            await haltWithAlert(
              'OUT_OF_BAND_RESCUE_RECONCILIATION_REQUIRED',
              'VAULT_HALTED_KEEPER_ONCHAIN_RESCUE_DETECTED',
              'ONCHAIN_RESCUE_EXCEEDS_DB',
              `On-chain total_rescued (${onChainTok.totalRescuedStroops.toString(10)}) exceeds DB rescued_out (${summary.rescuedOut.toString(10)}) for token ${tok.sacContractId}`,
              {
                sacContractId: tok.sacContractId,
                onChainTotalRescued: onChainTok.totalRescuedStroops.toString(10),
                dbRescuedOut: summary.rescuedOut.toString(10),
                ledger: chainLedger.toString(10),
              },
              true,
            );
          }
        }

        if (activeTxInFlight || indexerBehindOrMissing) {
          // Avoid false-positive DRIFT_HALTED during transient indexer/tx propagation lag,
          // while still refreshing Wasm hash + pause state health check ONLY when no rescue
          // incident was detected (REV-01: never restore verification on rescueDetected).
          if (!rescueDetected) {
            await recordKeeperHealthCheckOnly(client, {
              vaultId: freshVault.vaultId,
              observedWasmHash,
              pausedOnChain: vaultInfo.paused,
            });
          }
          overallReconStatus = 'DEFERRED';
          alerts.push({
            severity: 'WARN',
            code: 'RECONCILIATION_DEFERRED_AWAITING_SYNC',
            message: `Deferred accounting reconciliation while ${activeTxInFlight ? 'in-flight sweep settles' : 'indexer catches up'}`,
            details: {
              activeTxInFlight,
              indexerNonceBehind,
              onChainSweepNonce: vaultInfo.sweepNonce.toString(10),
              expectedNextIndexedNonce: expectedNextIndexedNonce.toString(10),
              maxLagLedgers: indexerActivity.maxLagLedgers?.toString(10) ?? null,
            },
          });
          for (const tok of tokens) {
            const summary = summaries.get(tok.sacContractId)!;
            const onChainTok = auth.tokenStates.get(tok.sacContractId)!;
            tokenReconciliations.push({
              sacContractId: tok.sacContractId,
              runId: null,
              status: 'DEFERRED',
              expectedBalanceStroops: '0',
              onChainBalanceStroops: onChainTok.balanceStroops.toString(10),
              deltaStroops: '0',
              totalSweptMatch: onChainTok.totalSweptStroops === summary.sweptOut,
              totalRescuedMatch: onChainTok.totalRescuedStroops === summary.rescuedOut,
              onChainTotalRescuedStroops: onChainTok.totalRescuedStroops.toString(10),
              dbRescuedOutStroops: summary.rescuedOut.toString(10),
            });
          }
        } else if (tokens.length === 0) {
          if (!rescueDetected) {
            await recordKeeperHealthCheckOnly(client, {
              vaultId: freshVault.vaultId,
              observedWasmHash,
              pausedOnChain: vaultInfo.paused,
            });
          }
          overallReconStatus = 'MATCH';
        } else {
          let worstStatus: ReconciliationStatus = 'MATCH';
          for (const tok of tokens) {
            const summary = summaries.get(tok.sacContractId)!;
            const onChainTok = auth.tokenStates.get(tok.sacContractId)!;
            const evaluation = evaluateReconciliation({
              expectedWasmHash: freshVault.expectedWasmHash,
              observedWasmHash,
              openingBalance: tok.openingBalanceStroops,
              attributedIn: summary.attributedIn,
              unattributedIn: summary.unattributedIn,
              otherIn: summary.otherIn,
              sweptOut: summary.sweptOut,
              rescuedOut: summary.rescuedOut,
              clawbackOut: summary.clawbackOut,
              onChainBalance: onChainTok.balanceStroops,
              onChainTotalSwept: onChainTok.totalSweptStroops,
              onChainTotalRescued: onChainTok.totalRescuedStroops,
            });

            // recordPreflightHealthAndReconciliation atomically persists reconciliation_runs,
            // halts on non-MATCH, and NEVER auto-unhalts a HALTED vault!
            const savedRun = await recordPreflightHealthAndReconciliation(client, {
              vaultId: freshVault.vaultId,
              sacContractId: tok.sacContractId,
              ledger: chainLedger,
              observedWasmHash,
              pausedOnChain: vaultInfo.paused,
              openingBalance: tok.openingBalanceStroops,
              attributedIn: summary.attributedIn,
              unattributedIn: summary.unattributedIn,
              otherIn: summary.otherIn,
              sweptOut: summary.sweptOut,
              rescuedOut: summary.rescuedOut,
              clawbackOut: summary.clawbackOut,
              evaluation,
            });

            tokenReconciliations.push({
              sacContractId: tok.sacContractId,
              runId: savedRun.runId,
              status: evaluation.status,
              expectedBalanceStroops: evaluation.expectedBalance.toString(10),
              onChainBalanceStroops: evaluation.onChainBalance.toString(10),
              deltaStroops: evaluation.deltaStroops.toString(10),
              totalSweptMatch: evaluation.totalSweptMatch,
              totalRescuedMatch: evaluation.totalRescuedMatch,
              onChainTotalRescuedStroops: onChainTok.totalRescuedStroops.toString(10),
              dbRescuedOutStroops: summary.rescuedOut.toString(10),
            });

            if (evaluation.status !== 'MATCH') {
              worstStatus = evaluation.status;
              currentVaultStatus = 'HALTED';
              currentHaltReason = evaluation.status;
              alerts.push({
                severity: 'CRITICAL',
                code: 'ACCOUNTING_DRIFT_HALTED',
                message: `Accounting reconciliation failed for token ${tok.sacContractId}: status=${evaluation.status}, delta=${evaluation.deltaStroops.toString(10)} stroops`,
                details: {
                  runId: savedRun.runId,
                  sacContractId: tok.sacContractId,
                  expectedBalance: evaluation.expectedBalance.toString(10),
                  onChainBalance: evaluation.onChainBalance.toString(10),
                  deltaStroops: evaluation.deltaStroops.toString(10),
                  totalSweptMatch: evaluation.totalSweptMatch,
                  totalRescuedMatch: evaluation.totalRescuedMatch,
                },
              });
            }
          }
          overallReconStatus = worstStatus;
        }
      }

      if (currentVaultStatus === 'HALTED' && !alerts.some((a) => a.severity === 'CRITICAL')) {
        alerts.push({
          severity: 'CRITICAL',
          code: 'VAULT_HALTED_REQUIRES_OPERATOR_REVIEW',
          message: `Vault remains HALTED (reason=${String(currentHaltReason)}); explicit audited operator recovery required`,
          details: { haltReason: currentHaltReason },
        });
      }

      // 7. Compute canonical operational eligibility decision
      const eligibility = evaluateVaultEligibility({
        vaultStatus: currentVaultStatus,
        pausedOnChain: currentPausedOnChain,
        expectedWasmHash: freshVault.expectedWasmHash,
        lastVerifiedWasmHash: observedWasmHash,
        healthAgeSeconds: securityGateFailed ? null : 0,
        maxHealthAgeSeconds: config.maxHealthAgeSeconds,
        reconStatus:
          overallReconStatus === 'DEFERRED' || overallReconStatus === 'UNAVAILABLE'
            ? null
            : overallReconStatus,
        reconAgeSeconds:
          overallReconStatus === 'DEFERRED' || overallReconStatus === 'UNAVAILABLE' ? null : 0,
        maxReconAgeSeconds: config.maxReconAgeSeconds,
        indexerLagLedgers: indexerActivity.maxLagLedgers,
        maxIndexerLagLedgers: config.maxIndexerLagLedgers,
        streamStatuses: indexerActivity.streamStatuses,
        hasUnresolvedSweepBatch: settlerActivity.activeBatch !== null,
        hasUnreconciledRescue: rescueDetected || unreconciledRescue !== null,
      });

      const hasCritical = alerts.some((a) => a.severity === 'CRITICAL');
      const hasWarn = alerts.some((a) => a.severity === 'WARN');
      let overallHealth: KeeperOverallHealth;
      if (hasCritical && (securityGateFailed || overallReconStatus === 'DRIFT_HALTED' || rescueDetected)) {
        overallHealth = 'CRITICAL';
      } else if (currentVaultStatus === 'HALTED') {
        overallHealth = 'HALTED';
      } else if (hasCritical || hasWarn || currentVaultStatus === 'PAUSED' || currentPausedOnChain) {
        overallHealth = 'DEGRADED';
      } else {
        overallHealth = 'HEALTHY';
      }

      logger?.info(
        {
          vaultId: freshVault.vaultId,
          contractId: freshVault.contractId,
          overallHealth,
          vaultStatus: currentVaultStatus,
          pausedOnChain: currentPausedOnChain,
          reconciliationStatus: overallReconStatus,
          onChainSweepNonce: vaultInfo.sweepNonce.toString(10),
          alertCodes: alerts.map((a) => a.code),
        },
        'Keeper vault inspection completed',
      );

      return {
        outcome: 'INSPECTED',
        vaultId: freshVault.vaultId,
        contractId: freshVault.contractId,
        overallHealth,
        vaultStatus: currentVaultStatus,
        pausedOnChain: currentPausedOnChain,
        haltReason: currentHaltReason,
        observedWasmHash,
        observedChainLedger: chainLedger.toString(10),
        onChainSweepNonce: vaultInfo.sweepNonce.toString(10),
        reconciliationStatus: overallReconStatus,
        tokenReconciliations,
        indexerActivity,
        settlerActivity,
        eligibility,
        alerts,
        checkedAt,
      };
    },
  );

  if (!lockResult.acquired || !lockResult.result) {
    return {
      outcome: 'LOCK_CONTENDED',
      vaultId: params.vault.vaultId,
      contractId: params.vault.contractId,
      overallHealth: 'DEGRADED',
      vaultStatus: params.vault.status,
      pausedOnChain: params.vault.pausedOnChain,
      haltReason: params.vault.haltReason,
      observedWasmHash: params.vault.lastVerifiedWasmHash,
      observedChainLedger: null,
      onChainSweepNonce: null,
      reconciliationStatus: 'UNAVAILABLE',
      tokenReconciliations: [],
      indexerActivity: null,
      settlerActivity: null,
      eligibility: null,
      alerts: [
        {
          severity: 'INFO',
          code: 'KEEPER_LOCK_CONTENDED',
          message: `Vault ${params.vault.vaultId} is currently being inspected by another Keeper instance`,
        },
      ],
      checkedAt,
    };
  }

  return lockResult.result;
}
