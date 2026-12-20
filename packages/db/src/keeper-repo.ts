import type { Pool, PoolClient } from 'pg';
import {
  type CheckpointStatus,
  type ContractId,
  type HexSha256,
  type I128,
  InvariantViolationError,
  type LedgerSeq,
  type NonNegativeI128,
  type PositiveI128,
  type StreamKind,
  type SweepBatchEntity,
  type SweepBatchState,
  parseContractId,
  parseHexSha256,
  parseI128,
  parseLedgerSeq,
  parseNonNegativeI128,
  parsePositiveI128,
} from '../../core/src/index.js';
import { withClientTransaction } from './pool.js';
import {
  SettlerConflictError,
  type SettlementVaultRecord,
  type SettlementVaultTokenRecord,
  findActiveSweepBatchForVault,
  findUnreconciledRescueForVault,
  getSettlementVaultById,
  listSettlementVaults,
} from './settler-repo.js';

export interface KeeperStreamRow {
  readonly streamKind: StreamKind;
  readonly targetContractId: ContractId;
  readonly status: CheckpointStatus;
  readonly lastProcessedLedger: LedgerSeq;
  readonly lastChainLedger: LedgerSeq | null;
  readonly lastError: string | null;
  readonly updatedAt: Date;
  readonly ageSeconds: number;
}

export interface VaultIndexerActivitySnapshot {
  readonly expectedStreamCount: number;
  readonly observedStreamCount: number;
  readonly missingStreamCount: number;
  readonly streamStatuses: readonly CheckpointStatus[];
  readonly streams: readonly KeeperStreamRow[];
  readonly haltedStreams: readonly KeeperStreamRow[];
  readonly backfillingStreams: readonly KeeperStreamRow[];
  readonly minProcessedLedger: LedgerSeq | null;
  readonly maxLagLedgers: bigint | null;
  readonly maxCheckpointAgeSeconds: number | null;
}

export interface VaultSettlerActivitySnapshot {
  readonly activeBatch: SweepBatchEntity | null;
  readonly activeBatchAgeSeconds: number | null;
  readonly lastAttemptAt: Date | null;
  readonly lastAttemptOutcome: string | null;
  readonly eligibleDepositCount: number;
  readonly eligibleTotalStroops: NonNegativeI128;
  readonly oldestEligibleDepositAt: Date | null;
  readonly oldestEligibleDepositAgeSeconds: number | null;
  readonly quarantinedDepositCount: number;
  readonly sweepableTokenMinThresholdStroops: PositiveI128 | null;
}

export interface KeeperHaltResult {
  readonly newlyHalted: boolean;
  readonly previousStatus: string;
  readonly previousHaltReason: string | null;
  readonly haltReason: string;
}

export interface ControlledVaultResumeResult {
  readonly vaultId: string;
  readonly previousStatus: 'HALTED';
  readonly previousHaltReason: string | null;
  readonly newStatus: 'ACTIVE';
  readonly operatorId: string;
  readonly reconciliationRunId: string;
  readonly resumedAt: Date;
}

async function appendKeeperAuditLog(
  tx: PoolClient,
  actorType: 'keeper' | 'operator',
  actorId: string | null,
  action: string,
  resourceType: string,
  resourceId: string,
  details: Record<string, unknown>,
): Promise<void> {
  await tx.query(
    `INSERT INTO audit_logs (action, resource_type, resource_id, details)
     VALUES ($1, $2, $3, $4::jsonb)`,
    [
      action,
      resourceType,
      resourceId,
      JSON.stringify({ actorType, actorId, ...details }),
    ],
  );
}

/**
 * List all vaults monitored by Keeper (non-PENDING_ACTIVATION, non-RETIRED).
 */
export async function listKeeperMonitoredVaults(
  queryable: Pool | PoolClient,
): Promise<SettlementVaultRecord[]> {
  return listSettlementVaults(queryable);
}

/**
 * List ALL configured tokens for a vault (including tokens with sweep_enabled = FALSE)
 * so Keeper monitors and reconciles balances across every tracked asset.
 */
export async function listAllVaultTokensForKeeper(
  queryable: Pool | PoolClient,
  vaultId: string,
): Promise<SettlementVaultTokenRecord[]> {
  const res = await queryable.query<{
    id: string;
    vault_id: string;
    sac_contract_id: string;
    asset_descriptor: string;
    onboarding_ledger: string;
    opening_balance_stroops: string;
    max_single_sweep: string;
    window_ledgers: number;
    window_limit: string;
    min_sweep_threshold: string;
    sweep_enabled: boolean;
    index_enabled: boolean;
    default_destination_id: string | null;
  }>(
    `SELECT id, vault_id, sac_contract_id, asset_descriptor, onboarding_ledger,
            opening_balance_stroops, max_single_sweep, window_ledgers, window_limit,
            min_sweep_threshold, sweep_enabled, index_enabled, default_destination_id
     FROM vault_tokens
     WHERE vault_id = $1
     ORDER BY sac_contract_id ASC`,
    [vaultId],
  );

  return res.rows.map((row) => ({
    id: row.id,
    vaultId: row.vault_id,
    sacContractId: parseContractId(row.sac_contract_id),
    assetDescriptor: row.asset_descriptor,
    onboardingLedger: parseLedgerSeq(row.onboarding_ledger),
    openingBalanceStroops: parseNonNegativeI128(row.opening_balance_stroops),
    maxSingleSweep: parsePositiveI128(row.max_single_sweep),
    windowLedgers: Number(row.window_ledgers),
    windowLimit: parsePositiveI128(row.window_limit),
    minSweepThreshold: parsePositiveI128(row.min_sweep_threshold),
    sweepEnabled: row.sweep_enabled,
    indexEnabled: row.index_enabled,
    defaultDestinationId: row.default_destination_id,
  }));
}

/**
 * Inspect indexer checkpoint health, missing streams, ledger lag, and checkpoint staleness.
 */
export async function getVaultIndexerActivitySnapshot(
  queryable: Pool | PoolClient,
  vaultId: string,
  observedChainLedger: LedgerSeq | null = null,
  nowMs: number = Date.now(),
): Promise<VaultIndexerActivitySnapshot> {
  const tokenCountRes = await queryable.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM vault_tokens
     WHERE vault_id = $1 AND index_enabled = TRUE`,
    [vaultId],
  );
  const expectedStreamCount = 1 + Number(tokenCountRes.rows[0]?.count ?? '0');

  const cpRes = await queryable.query<{
    stream_kind: StreamKind;
    target_contract_id: string;
    status: CheckpointStatus;
    last_processed_ledger: string;
    last_chain_ledger: string | null;
    last_error: string | null;
    updated_at: Date;
  }>(
    `SELECT stream_kind, target_contract_id, status, last_processed_ledger, last_chain_ledger,
            last_error, updated_at
     FROM indexer_checkpoints
     WHERE vault_id = $1
     ORDER BY stream_kind ASC, target_contract_id ASC`,
    [vaultId],
  );

  const streams: KeeperStreamRow[] = cpRes.rows.map((r) => {
    const ageSeconds = Math.max(0, Math.floor((nowMs - r.updated_at.getTime()) / 1_000));
    return {
      streamKind: r.stream_kind,
      targetContractId: parseContractId(r.target_contract_id),
      status: r.status,
      lastProcessedLedger: parseLedgerSeq(r.last_processed_ledger),
      lastChainLedger: r.last_chain_ledger !== null ? parseLedgerSeq(r.last_chain_ledger) : null,
      lastError: r.last_error,
      updatedAt: r.updated_at,
      ageSeconds,
    };
  });

  const missingStreamCount = Math.max(0, expectedStreamCount - streams.length);
  const haltedStreams = streams.filter(
    (s) => s.status === 'RETENTION_GAP_HALTED' || s.status === 'ERROR_HALTED',
  );
  const backfillingStreams = streams.filter((s) => s.status === 'BACKFILLING');

  let minProcessed: LedgerSeq | null = null;
  let maxLag: bigint | null = null;
  let maxAge: number | null = null;

  if (streams.length >= expectedStreamCount && streams.length > 0) {
    for (const s of streams) {
      if (minProcessed === null || s.lastProcessedLedger < minProcessed) {
        minProcessed = s.lastProcessedLedger;
      }
      const refChain = observedChainLedger ?? s.lastChainLedger;
      if (refChain !== null) {
        const lag = refChain > s.lastProcessedLedger ? refChain - s.lastProcessedLedger : 0n;
        if (maxLag === null || lag > maxLag) {
          maxLag = lag;
        }
      }
      if (maxAge === null || s.ageSeconds > maxAge) {
        maxAge = s.ageSeconds;
      }
    }
  } else {
    for (const s of streams) {
      if (maxAge === null || s.ageSeconds > maxAge) {
        maxAge = s.ageSeconds;
      }
    }
  }

  return {
    expectedStreamCount,
    observedStreamCount: streams.length,
    missingStreamCount,
    streamStatuses: streams.map((s) => s.status),
    streams,
    haltedStreams,
    backfillingStreams,
    minProcessedLedger: minProcessed,
    maxLagLedgers: maxLag,
    maxCheckpointAgeSeconds: maxAge,
  };
}

/**
 * Inspect settlement worker activity for a vault: active in-flight batch age/status,
 * last sweep_attempts timestamp, eligible sweep backlog age, and quarantined deposit count.
 */
export async function getVaultSettlerActivitySnapshot(
  queryable: Pool | PoolClient,
  vaultId: string,
  nowMs: number = Date.now(),
): Promise<VaultSettlerActivitySnapshot> {
  const activeBatch = await findActiveSweepBatchForVault(queryable, vaultId);

  let activeBatchAgeSeconds: number | null = null;
  let lastAttemptAt: Date | null = null;
  let lastAttemptOutcome: string | null = null;

  if (activeBatch) {
    const batchTsRes = await queryable.query<{ created_at: Date; updated_at: Date }>(
      `SELECT created_at, updated_at FROM sweep_batches WHERE sweep_batch_id = $1`,
      [activeBatch.sweepBatchId],
    );
    const refDate = batchTsRes.rows[0]?.updated_at ?? batchTsRes.rows[0]?.created_at ?? null;
    if (refDate) {
      activeBatchAgeSeconds = Math.max(0, Math.floor((nowMs - refDate.getTime()) / 1_000));
    }

    const attRes = await queryable.query<{ created_at: Date; outcome: string }>(
      `SELECT created_at, outcome
       FROM sweep_attempts
       WHERE sweep_batch_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [activeBatch.sweepBatchId],
    );
    lastAttemptAt = attRes.rows[0]?.created_at ?? null;
    lastAttemptOutcome = attRes.rows[0]?.outcome ?? null;
  }

  const backlogRes = await queryable.query<{
    eligible_count: string;
    eligible_total: string;
    oldest_eligible_at: Date | null;
    quarantined_count: string;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE classification = 'ATTRIBUTED' AND status = 'CONFIRMED' AND sweep_batch_id IS NULL)::text AS eligible_count,
       COALESCE(SUM(amount_stroops) FILTER (WHERE classification = 'ATTRIBUTED' AND status = 'CONFIRMED' AND sweep_batch_id IS NULL), 0)::text AS eligible_total,
       MIN(created_at) FILTER (WHERE classification = 'ATTRIBUTED' AND status = 'CONFIRMED' AND sweep_batch_id IS NULL) AS oldest_eligible_at,
       COUNT(*) FILTER (WHERE status = 'QUARANTINED')::text AS quarantined_count
     FROM deposits
     WHERE vault_id = $1`,
    [vaultId],
  );

  const threshRes = await queryable.query<{ min_thresh: string | null }>(
    `SELECT MIN(min_sweep_threshold)::text AS min_thresh
     FROM vault_tokens
     WHERE vault_id = $1 AND sweep_enabled = TRUE`,
    [vaultId],
  );

  const row = backlogRes.rows[0]!;
  const oldestEligible = row.oldest_eligible_at;
  const oldestAgeSeconds =
    oldestEligible !== null
      ? Math.max(0, Math.floor((nowMs - oldestEligible.getTime()) / 1_000))
      : null;

  return {
    activeBatch,
    activeBatchAgeSeconds,
    lastAttemptAt,
    lastAttemptOutcome,
    eligibleDepositCount: Number(row.eligible_count),
    eligibleTotalStroops: parseNonNegativeI128(row.eligible_total),
    oldestEligibleDepositAt: oldestEligible,
    oldestEligibleDepositAgeSeconds: oldestAgeSeconds,
    quarantinedDepositCount: Number(row.quarantined_count),
    sweepableTokenMinThresholdStroops:
      threshRes.rows[0]?.min_thresh !== null && threshRes.rows[0]?.min_thresh !== undefined
        ? parsePositiveI128(threshRes.rows[0].min_thresh)
        : null,
  };
}

/**
 * Idempotently halt a vault from Keeper on a critical safety invariant violation.
 * - Never modifies a RETIRED vault.
 * - If the vault is already HALTED with the exact same halt_reason, preserves state without
 *   spamming duplicate audit_logs entries on repeated Keeper ticks.
 */
export async function haltVaultForKeeperSafety(
  client: PoolClient,
  params: {
    readonly vaultId: string;
    readonly haltReason: string;
    readonly auditAction: string;
    readonly details: Record<string, unknown>;
  },
): Promise<KeeperHaltResult> {
  return withClientTransaction(client, async (tx) => {
    const cur = await tx.query<{ status: string; halt_reason: string | null }>(
      `SELECT status, halt_reason
       FROM vaults
       WHERE vault_id = $1
       FOR UPDATE`,
      [params.vaultId],
    );
    const existing = cur.rows[0];
    if (!existing) {
      throw new SettlerConflictError(`Vault ${params.vaultId} not found during Keeper halt`);
    }
    if (existing.status === 'RETIRED') {
      return {
        newlyHalted: false,
        previousStatus: existing.status,
        previousHaltReason: existing.halt_reason,
        haltReason: existing.halt_reason ?? params.haltReason,
      };
    }

    if (existing.status === 'HALTED' && existing.halt_reason === params.haltReason) {
      return {
        newlyHalted: false,
        previousStatus: existing.status,
        previousHaltReason: existing.halt_reason,
        haltReason: params.haltReason,
      };
    }

    await tx.query(
      `UPDATE vaults
       SET status = 'HALTED',
           halt_reason = $2,
           updated_at = now()
       WHERE vault_id = $1 AND status <> 'RETIRED'`,
      [params.vaultId, params.haltReason],
    );

    await appendKeeperAuditLog(tx, 'keeper', 'wflow-keeper', params.auditAction, 'vault', params.vaultId, {
      previousStatus: existing.status,
      previousHaltReason: existing.halt_reason,
      haltReason: params.haltReason,
      ...params.details,
    });

    return {
      newlyHalted: true,
      previousStatus: existing.status,
      previousHaltReason: existing.halt_reason,
      haltReason: params.haltReason,
    };
  });
}

/**
 * Refresh authoritative on-chain health metadata (Wasm hash, pause flag, health check timestamp)
 * without EVER modifying vaults.status (never auto-resumes a HALTED or PAUSED vault).
 */
export async function recordKeeperHealthCheckOnly(
  client: PoolClient,
  params: {
    readonly vaultId: string;
    readonly observedWasmHash: HexSha256;
    readonly pausedOnChain: boolean;
  },
): Promise<void> {
  await withClientTransaction(client, async (tx) => {
    await tx.query(
      `UPDATE vaults
       SET paused_on_chain = $2,
           last_verified_wasm_hash = $3,
           last_health_check_at = now(),
           updated_at = now()
       WHERE vault_id = $1`,
      [params.vaultId, params.pausedOnChain, params.observedWasmHash],
    );
  });
}

/**
 * Controlled, audited operator resume for a HALTED vault.
 *
 * Security invariants:
 * - NEVER invoked automatically by the Keeper polling loop.
 * - Requires explicit operator identity, non-empty reason, and a verified same-vault
 *   MATCH (delta_stroops = 0, wasm_hash_match = true) reconciliation run.
 * - Rejects fail-closed if the vault is not HALTED, is paused on-chain, still has ANY
 *   unreconciled wflow_rescue, still has ANY active in-flight sweep batch, or has missing/halted
 *   indexer streams.
 */
export async function recordControlledOperatorVaultResume(
  client: PoolClient,
  params: {
    readonly vaultId: string;
    readonly operatorId: string;
    readonly reason: string;
    readonly reconciliationRunId: string;
    readonly evidence?: Record<string, unknown>;
  },
): Promise<ControlledVaultResumeResult> {
  const operatorId = params.operatorId.trim();
  const reason = params.reason.trim();
  const reconciliationRunId = params.reconciliationRunId.trim();

  if (operatorId.length === 0) {
    throw new InvariantViolationError('operatorId is required for controlled vault resume');
  }
  if (reason.length === 0) {
    throw new InvariantViolationError('reason is required for controlled vault resume');
  }
  if (reconciliationRunId.length === 0) {
    throw new InvariantViolationError('reconciliationRunId is required for controlled vault resume');
  }

  return withClientTransaction(client, async (tx) => {
    // Canonical lock order: lock vaults row FOR UPDATE first
    const vRes = await tx.query<{
      status: string;
      paused_on_chain: boolean;
      halt_reason: string | null;
      expected_wasm_hash: string;
      last_verified_wasm_hash: string | null;
    }>(
      `SELECT status, paused_on_chain, halt_reason, expected_wasm_hash, last_verified_wasm_hash
       FROM vaults
       WHERE vault_id = $1
       FOR UPDATE`,
      [params.vaultId],
    );
    const vRow = vRes.rows[0];
    if (!vRow) {
      throw new SettlerConflictError(`Vault ${params.vaultId} not found`);
    }
    if (vRow.status !== 'HALTED') {
      throw new SettlerConflictError(
        `Controlled resume requires vault status HALTED (current status=${vRow.status})`,
      );
    }
    if (vRow.paused_on_chain) {
      throw new SettlerConflictError(
        `Cannot resume vault ${params.vaultId} while paused_on_chain is TRUE; unpause on-chain first`,
      );
    }
    if (
      vRow.last_verified_wasm_hash === null ||
      vRow.last_verified_wasm_hash !== vRow.expected_wasm_hash
    ) {
      throw new SettlerConflictError(
        `Cannot resume vault ${params.vaultId}: last_verified_wasm_hash does not match expected_wasm_hash`,
      );
    }

    // Verify reconciliationRunId belongs to this vault, is MATCH, delta = 0, and wasm_hash_match = true
    const reconRes = await tx.query<{
      vault_id: string;
      status: string;
      delta_stroops: string;
      wasm_hash_match: boolean;
      sac_contract_id: string;
      ledger: string;
    }>(
      `SELECT vault_id, status, delta_stroops::text, wasm_hash_match, sac_contract_id, ledger::text
       FROM reconciliation_runs
       WHERE run_id = $1`,
      [reconciliationRunId],
    );
    const recon = reconRes.rows[0];
    if (!recon) {
      throw new InvariantViolationError(`Reconciliation run ${reconciliationRunId} not found`);
    }
    if (recon.vault_id !== params.vaultId) {
      throw new InvariantViolationError(
        `Reconciliation run ${reconciliationRunId} belongs to vault ${recon.vault_id}, not ${params.vaultId}`,
      );
    }
    if (recon.status !== 'MATCH' || parseI128(recon.delta_stroops) !== 0n || !recon.wasm_hash_match) {
      throw new InvariantViolationError(
        `Reconciliation run ${reconciliationRunId} is not a zero-delta Wasm-verified MATCH (status=${recon.status}, delta=${recon.delta_stroops}, wasmMatch=${String(recon.wasm_hash_match)})`,
      );
    }

    // Block resume if ANY unreconciled wflow_rescue remains
    const unreconciledRescue = await findUnreconciledRescueForVault(tx, params.vaultId);
    if (unreconciledRescue) {
      throw new SettlerConflictError(
        `Cannot resume vault ${params.vaultId}: unreconciled rescue (${unreconciledRescue.kind}) still requires audited clearance`,
      );
    }

    // Block resume if ANY active in-flight sweep batch remains unresolved
    const activeBatch = await findActiveSweepBatchForVault(tx, params.vaultId);
    if (activeBatch) {
      throw new SettlerConflictError(
        `Cannot resume vault ${params.vaultId}: active sweep batch ${activeBatch.sweepBatchId} is still in state ${activeBatch.state}`,
      );
    }

    // Block resume if indexer streams are missing or halted
    const idxSnap = await getVaultIndexerActivitySnapshot(tx, params.vaultId, null);
    if (idxSnap.missingStreamCount > 0 || idxSnap.haltedStreams.length > 0) {
      throw new SettlerConflictError(
        `Cannot resume vault ${params.vaultId}: indexer streams unhealthy (missing=${idxSnap.missingStreamCount}, halted=${idxSnap.haltedStreams.length})`,
      );
    }

    const upd = await tx.query<{ updated_at: Date }>(
      `UPDATE vaults
       SET status = 'ACTIVE',
           halt_reason = NULL,
           updated_at = now()
       WHERE vault_id = $1 AND status = 'HALTED'
       RETURNING updated_at`,
      [params.vaultId],
    );
    if (upd.rows.length !== 1) {
      throw new SettlerConflictError(`Failed to resume vault ${params.vaultId}`);
    }

    const resumedAt = upd.rows[0]!.updated_at;
    await appendKeeperAuditLog(
      tx,
      'operator',
      operatorId,
      'OPERATOR_VAULT_RESUMED',
      'vault',
      params.vaultId,
      {
        operatorId,
        reason,
        previousHaltReason: vRow.halt_reason,
        reconciliationRunId,
        reconciliationLedger: recon.ledger,
        reconciliationToken: recon.sac_contract_id,
        evidence: params.evidence ?? {},
        resumedAt: resumedAt.toISOString(),
      },
    );

    return {
      vaultId: params.vaultId,
      previousStatus: 'HALTED',
      previousHaltReason: vRow.halt_reason,
      newStatus: 'ACTIVE',
      operatorId,
      reconciliationRunId,
      resumedAt,
    };
  });
}

// Re-export convenient lookup types/helpers for Keeper consumers
export { getSettlementVaultById };
export type { SweepBatchState };
export type { HexSha256, I128 };
export { parseHexSha256 };
