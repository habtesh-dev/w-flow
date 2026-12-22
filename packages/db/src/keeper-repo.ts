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
  deriveVaultKeeperLockKey,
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

export interface UnreconciledRescueFingerprint {
  readonly batchCount: number;
  readonly unreconciledEventCount: number;
  readonly latestBatchCreatedSeq: string | null;
  readonly latestBatchId: string | null;
  readonly latestEventId: string | null;
}

/**
 * Compute a deterministic fingerprint across ALL currently unreconciled rescue batches
 * and unmatched `wflow_rescue` chain_events for a vault (ARCH-02).
 * Any newly indexed rescue changes the fingerprint, ensuring Keeper advances `halt_seq`
 * and logs a fresh audit entry while avoiding repetitive audit spam for the exact same
 * already-halted incident awaiting operator clearance.
 */
export async function getUnreconciledRescueFingerprint(
  queryable: Pool | PoolClient,
  vaultId: string,
): Promise<UnreconciledRescueFingerprint> {
  const batchRes = await queryable.query<{
    cnt: string;
    latest_created_seq: string | null;
    latest_batch_id: string | null;
  }>(
    `SELECT COUNT(*)::text AS cnt,
            MAX(created_seq)::text AS latest_created_seq,
            (SELECT sweep_batch_id
             FROM sweep_batches
             WHERE vault_id = $1 AND is_rescue = TRUE AND last_reconciled_at IS NULL
             ORDER BY created_seq DESC, sweep_batch_id DESC
             LIMIT 1) AS latest_batch_id
     FROM sweep_batches
     WHERE vault_id = $1 AND is_rescue = TRUE AND last_reconciled_at IS NULL`,
    [vaultId],
  );

  const evRes = await queryable.query<{
    cnt: string;
    latest_event_id: string | null;
  }>(
    `SELECT COUNT(*)::text AS cnt,
            MAX(ce.event_id) AS latest_event_id
     FROM chain_events ce
     LEFT JOIN sweep_batches sb
       ON sb.vault_id = ce.vault_id
      AND sb.sweep_id = ce.sweep_id
      AND sb.is_rescue = TRUE
      AND sb.last_reconciled_at IS NOT NULL
     WHERE ce.vault_id = $1
       AND ce.event_type = 'wflow_rescue'
       AND sb.sweep_batch_id IS NULL`,
    [vaultId],
  );

  return {
    batchCount: Number(batchRes.rows[0]?.cnt ?? '0'),
    unreconciledEventCount: Number(evRes.rows[0]?.cnt ?? '0'),
    latestBatchCreatedSeq: batchRes.rows[0]?.latest_created_seq ?? null,
    latestBatchId: batchRes.rows[0]?.latest_batch_id ?? null,
    latestEventId: evRes.rows[0]?.latest_event_id ?? null,
  };
}

/**
 * Determine whether an indexed unreconciled rescue has already been halted and audited
 * with the exact same rescue fingerprint and `halt_seq > latestBatchCreatedSeq` (ARCH-02).
 * Returns `true` ONLY when safe to skip redundant re-halting/audit logging on subsequent
 * Keeper ticks for the exact same unresolved incident.
 */
export async function isIndexedUnreconciledRescueAlreadyHalted(
  queryable: Pool | PoolClient,
  vaultId: string,
  fingerprint: UnreconciledRescueFingerprint,
): Promise<boolean> {
  const vRes = await queryable.query<{
    status: string;
    halt_reason: string | null;
    halt_seq: string | null;
  }>(
    `SELECT status, halt_reason, halt_seq::text
     FROM vaults
     WHERE vault_id = $1`,
    [vaultId],
  );
  const v = vRes.rows[0];
  if (
    !v ||
    v.status !== 'HALTED' ||
    v.halt_reason !== 'OUT_OF_BAND_RESCUE_RECONCILIATION_REQUIRED' ||
    v.halt_seq === null
  ) {
    return false;
  }

  if (
    fingerprint.latestBatchCreatedSeq !== null &&
    BigInt(v.halt_seq) <= BigInt(fingerprint.latestBatchCreatedSeq)
  ) {
    return false;
  }

  const auditRes = await queryable.query<{ details: Record<string, unknown> | null }>(
    `SELECT details
     FROM audit_logs
     WHERE resource_type = 'vault'
       AND resource_id = $1
       AND action = 'VAULT_HALTED_KEEPER_UNRECONCILED_RESCUE'
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [vaultId],
  );
  const lastFp = auditRes.rows[0]?.details?.['rescueFingerprint'] as
    | Partial<UnreconciledRescueFingerprint>
    | undefined;
  if (!lastFp) {
    return false;
  }

  return (
    lastFp.batchCount === fingerprint.batchCount &&
    lastFp.unreconciledEventCount === fingerprint.unreconciledEventCount &&
    lastFp.latestBatchCreatedSeq === fingerprint.latestBatchCreatedSeq &&
    lastFp.latestBatchId === fingerprint.latestBatchId &&
    lastFp.latestEventId === fingerprint.latestEventId
  );
}

/**
 * Inspect indexer checkpoint health, missing streams, ledger lag, and checkpoint staleness.
 */
export async function getVaultIndexerActivitySnapshot(
  queryable: Pool | PoolClient,
  vaultId: string,
  observedChainLedger: LedgerSeq | null = null,
  nowMs: number = Date.now(),
  options: { readonly lockCheckpointsForShare?: boolean } = {},
): Promise<VaultIndexerActivitySnapshot> {
  const lockShare = options.lockCheckpointsForShare === true;
  if (lockShare) {
    await queryable.query(
      `SELECT id
       FROM vault_tokens
       WHERE vault_id = $1 AND index_enabled = TRUE
       ORDER BY sac_contract_id ASC
       FOR SHARE`,
      [vaultId],
    );
  }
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
     ORDER BY stream_kind ASC, target_contract_id ASC${lockShare ? '\n     FOR SHARE' : ''}`,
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
    /**
     * When true (Wasm, metadata, network_id, role, archival, or RPC disagreement halts),
     * clears previously cached last_verified_wasm_hash and last_health_check_at so stale
     * pre-incident verification evidence can never satisfy the operator resume gate.
     */
    readonly invalidateVerification?: boolean;
  },
): Promise<KeeperHaltResult> {
  const invalidateVerification = params.invalidateVerification === true;

  return withClientTransaction(client, async (tx) => {
    const cur = await tx.query<{
      status: string;
      halt_reason: string | null;
      halt_seq: string | null;
      last_verified_wasm_hash: string | null;
      last_health_check_at: Date | null;
    }>(
      `SELECT status, halt_reason, halt_seq::text, last_verified_wasm_hash, last_health_check_at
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

    let hasPostHaltRecon = false;
    if (invalidateVerification && existing.status === 'HALTED' && existing.halt_seq !== null) {
      const postHaltReconRes = await tx.query<{ run_id: string }>(
        `SELECT run_id
         FROM reconciliation_runs
         WHERE vault_id = $1 AND run_seq > $2::bigint
         LIMIT 1`,
        [params.vaultId, existing.halt_seq],
      );
      hasPostHaltRecon = postHaltReconRes.rows.length > 0;
    }

    const needsInvalidation =
      invalidateVerification &&
      (existing.last_verified_wasm_hash !== null ||
        existing.last_health_check_at !== null ||
        hasPostHaltRecon);

    if (
      existing.status === 'HALTED' &&
      existing.halt_reason === params.haltReason &&
      !needsInvalidation
    ) {
      return {
        newlyHalted: false,
        previousStatus: existing.status,
        previousHaltReason: existing.halt_reason,
        haltReason: params.haltReason,
      };
    }

    if (invalidateVerification) {
      await tx.query(
        `UPDATE vaults
         SET status = 'HALTED',
             halt_reason = $2,
             halted_at = now(),
             halt_seq = nextval('wflow_security_event_seq'),
             last_verified_wasm_hash = NULL,
             last_health_check_at = NULL,
             last_health_check_seq = NULL,
             updated_at = now()
         WHERE vault_id = $1 AND status <> 'RETIRED'`,
        [params.vaultId, params.haltReason],
      );
    } else {
      await tx.query(
        `UPDATE vaults
         SET status = 'HALTED',
             halt_reason = $2,
             halted_at = CASE
               WHEN status <> 'HALTED' OR halt_reason IS DISTINCT FROM $2 THEN now()
               ELSE halted_at
             END,
             halt_seq = CASE
               WHEN status <> 'HALTED' OR halt_reason IS DISTINCT FROM $2 THEN nextval('wflow_security_event_seq')
               ELSE halt_seq
             END,
             updated_at = now()
         WHERE vault_id = $1 AND status <> 'RETIRED'`,
        [params.vaultId, params.haltReason],
      );
    }

    await appendKeeperAuditLog(tx, 'keeper', 'wflow-keeper', params.auditAction, 'vault', params.vaultId, {
      previousStatus: existing.status,
      previousHaltReason: existing.halt_reason,
      haltReason: params.haltReason,
      verificationInvalidated: invalidateVerification,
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
           last_health_check_seq = nextval('wflow_security_event_seq'),
           updated_at = now()
       WHERE vault_id = $1`,
      [params.vaultId, params.pausedOnChain, params.observedWasmHash],
    );
  });
}

const DEFAULT_RESUME_MAX_HEALTH_AGE_SECONDS = 120;
const DEFAULT_RESUME_MAX_RECON_AGE_SECONDS = 300;

/**
 * Controlled, audited operator resume for a HALTED vault.
 *
 * Security invariants (hardened in Phase 4B.1 / A-01):
 * - NEVER invoked automatically by the Keeper polling loop.
 * - Acquires transaction-scoped `pg_try_advisory_xact_lock(deriveVaultKeeperLockKey(vaultId))`
 *   so operator resume cannot race with an active Keeper RPC inspection or another recovery.
 * - Requires explicit operator identity, non-empty reason, and a fresh, post-halt, latest
 *   same-vault MATCH (delta_stroops = 0, wasm_hash_match = true) reconciliation run.
 * - Requires a fresh, post-halt Keeper health/Wasm verification (`last_health_check_seq > halt_seq`,
 *   `last_health_check_at >= halted_at`, age <= maxHealthAgeSeconds, matching `expected_wasm_hash`).
 * - Verifies EVERY configured token in `vault_tokens` has a fresh, post-halt, latest MATCH run
 *   with zero delta and valid Wasm verification, and that no newer non-MATCH run exists.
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
    readonly maxHealthAgeSeconds?: number;
    readonly maxReconAgeSeconds?: number;
    readonly nowMs?: number;
    /** Optional hook executed inside the transaction right before COMMIT (concurrency tests). */
    readonly beforeCommitHook?: (tx: PoolClient) => Promise<void>;
  },
): Promise<ControlledVaultResumeResult> {
  const operatorId = params.operatorId.trim();
  const reason = params.reason.trim();
  const reconciliationRunId = params.reconciliationRunId.trim();
  const maxHealthAgeSeconds = params.maxHealthAgeSeconds ?? DEFAULT_RESUME_MAX_HEALTH_AGE_SECONDS;
  const maxReconAgeSeconds = params.maxReconAgeSeconds ?? DEFAULT_RESUME_MAX_RECON_AGE_SECONDS;
  const nowMs = params.nowMs ?? Date.now();

  if (operatorId.length === 0) {
    throw new InvariantViolationError('operatorId is required for controlled vault resume');
  }
  if (reason.length === 0) {
    throw new InvariantViolationError('reason is required for controlled vault resume');
  }
  if (reconciliationRunId.length === 0) {
    throw new InvariantViolationError('reconciliationRunId is required for controlled vault resume');
  }
  if (!Number.isFinite(maxHealthAgeSeconds) || maxHealthAgeSeconds <= 0) {
    throw new InvariantViolationError('maxHealthAgeSeconds must be a positive number');
  }
  if (!Number.isFinite(maxReconAgeSeconds) || maxReconAgeSeconds <= 0) {
    throw new InvariantViolationError('maxReconAgeSeconds must be a positive number');
  }

  return withClientTransaction(client, async (tx) => {
    // 1. Serialize with active Keeper inspections & concurrent operator recoveries via
    //    transaction-scoped advisory lock (released automatically on COMMIT/ROLLBACK; zero nested locks).
    const keeperLockKey = deriveVaultKeeperLockKey(params.vaultId);
    const lockRes = await tx.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired',
      [keeperLockKey.toString(10)],
    );
    if (lockRes.rows[0]?.acquired !== true) {
      throw new SettlerConflictError(
        `Cannot resume vault ${params.vaultId}: a Keeper inspection or concurrent operator recovery holds the vault keeper lock`,
      );
    }

    // 2. Canonical row lock order: lock vaults row FOR UPDATE first
    const vRes = await tx.query<{
      status: string;
      paused_on_chain: boolean;
      halt_reason: string | null;
      halted_at: Date | null;
      halt_seq: string | null;
      expected_wasm_hash: string;
      last_verified_wasm_hash: string | null;
      last_health_check_at: Date | null;
      last_health_check_seq: string | null;
    }>(
      `SELECT status, paused_on_chain, halt_reason, halted_at, halt_seq::text,
              expected_wasm_hash, last_verified_wasm_hash, last_health_check_at,
              last_health_check_seq::text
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
    if (vRow.halted_at === null || vRow.halt_seq === null) {
      throw new InvariantViolationError(
        `Cannot resume vault ${params.vaultId}: missing halted_at/halt_seq boundary metadata`,
      );
    }
    const haltedAt = vRow.halted_at;
    const haltSeq = BigInt(vRow.halt_seq);

    if (vRow.paused_on_chain) {
      throw new SettlerConflictError(
        `Cannot resume vault ${params.vaultId} while paused_on_chain is TRUE; unpause on-chain first`,
      );
    }

    // 3. Require fresh, post-halt health check and Wasm verification
    if (
      vRow.last_verified_wasm_hash === null ||
      vRow.last_verified_wasm_hash !== vRow.expected_wasm_hash
    ) {
      throw new SettlerConflictError(
        `Cannot resume vault ${params.vaultId}: last_verified_wasm_hash is missing or does not match expected_wasm_hash`,
      );
    }
    if (vRow.last_health_check_at === null || vRow.last_health_check_seq === null) {
      throw new SettlerConflictError(
        `Cannot resume vault ${params.vaultId}: missing post-halt health check`,
      );
    }
    const lastHealthCheckSeq = BigInt(vRow.last_health_check_seq);
    if (
      lastHealthCheckSeq <= haltSeq ||
      vRow.last_health_check_at.getTime() < haltedAt.getTime()
    ) {
      throw new SettlerConflictError(
        `Cannot resume vault ${params.vaultId}: last health check predates halt boundary (healthSeq=${lastHealthCheckSeq.toString(10)}, haltSeq=${haltSeq.toString(10)})`,
      );
    }
    const healthAgeMs = nowMs - vRow.last_health_check_at.getTime();
    if (healthAgeMs > maxHealthAgeSeconds * 1_000) {
      throw new SettlerConflictError(
        `Cannot resume vault ${params.vaultId}: health check is stale (${Math.floor(healthAgeMs / 1_000)}s > ${maxHealthAgeSeconds}s)`,
      );
    }

    // 4. Verify supplied reconciliationRunId belongs to this vault, is post-halt, fresh, zero-delta MATCH,
    //    Wasm-verified, belongs to a configured token, and is the LATEST run for its token.
    const reconRes = await tx.query<{
      vault_id: string;
      status: string;
      delta_stroops: string;
      wasm_hash_match: boolean;
      sac_contract_id: string;
      ledger: string;
      checked_at: Date;
      run_seq: string;
    }>(
      `SELECT vault_id, status, delta_stroops::text, wasm_hash_match, sac_contract_id,
              ledger::text, checked_at, run_seq::text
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
    const reconRunSeq = BigInt(recon.run_seq);
    if (reconRunSeq <= haltSeq || recon.checked_at.getTime() < haltedAt.getTime()) {
      throw new InvariantViolationError(
        `Reconciliation run ${reconciliationRunId} predates vault halt boundary (runSeq=${reconRunSeq.toString(10)}, haltSeq=${haltSeq.toString(10)})`,
      );
    }
    const reconAgeMs = nowMs - recon.checked_at.getTime();
    if (reconAgeMs > maxReconAgeSeconds * 1_000) {
      throw new InvariantViolationError(
        `Reconciliation run ${reconciliationRunId} is stale (${Math.floor(reconAgeMs / 1_000)}s > ${maxReconAgeSeconds}s)`,
      );
    }

    const configuredTokens = await listAllVaultTokensForKeeper(tx, params.vaultId);
    const reconToken = parseContractId(recon.sac_contract_id.trim());
    if (
      configuredTokens.length > 0 &&
      !configuredTokens.some((tok) => tok.sacContractId === reconToken)
    ) {
      throw new InvariantViolationError(
        `Reconciliation run ${reconciliationRunId} targets unconfigured token ${reconToken} for vault ${params.vaultId}`,
      );
    }

    // Verify supplied run is the latest run for its token (not superseded by any newer run)
    const latestForSuppliedRes = await tx.query<{
      run_id: string;
      status: string;
      run_seq: string;
    }>(
      `SELECT run_id, status, reconciliation_runs.run_seq
       FROM reconciliation_runs
       WHERE vault_id = $1 AND sac_contract_id = $2
       ORDER BY reconciliation_runs.run_seq DESC, reconciliation_runs.checked_at DESC
       LIMIT 1`,
      [params.vaultId, reconToken],
    );
    const latestForSupplied = latestForSuppliedRes.rows[0];
    if (!latestForSupplied || latestForSupplied.run_id !== reconciliationRunId) {
      throw new InvariantViolationError(
        `Reconciliation run ${reconciliationRunId} is outdated/superseded for token ${reconToken} (latest run=${latestForSupplied?.run_id ?? 'none'}, status=${latestForSupplied?.status ?? 'none'})`,
      );
    }

    // 5. Verify EVERY configured token on this vault has a fresh, post-halt, latest zero-delta MATCH run
    const verifiedTokenRuns: Record<string, string> = {};
    for (const tok of configuredTokens) {
      const tokLatestRes = await tx.query<{
        run_id: string;
        status: string;
        delta_stroops: string;
        wasm_hash_match: boolean;
        checked_at: Date;
        run_seq: string;
      }>(
        `SELECT run_id, status, delta_stroops::text, wasm_hash_match, checked_at, reconciliation_runs.run_seq
         FROM reconciliation_runs
         WHERE vault_id = $1 AND sac_contract_id = $2
         ORDER BY reconciliation_runs.run_seq DESC, reconciliation_runs.checked_at DESC
         LIMIT 1`,
        [params.vaultId, tok.sacContractId],
      );
      const tokLatest = tokLatestRes.rows[0];
      if (!tokLatest) {
        throw new InvariantViolationError(
          `Cannot resume vault ${params.vaultId}: configured token ${tok.sacContractId} has no reconciliation evidence`,
        );
      }
      if (
        tokLatest.status !== 'MATCH' ||
        parseI128(tokLatest.delta_stroops) !== 0n ||
        !tokLatest.wasm_hash_match
      ) {
        throw new InvariantViolationError(
          `Cannot resume vault ${params.vaultId}: configured token ${tok.sacContractId} latest reconciliation is ${tokLatest.status} (delta=${tokLatest.delta_stroops}, wasmMatch=${String(tokLatest.wasm_hash_match)})`,
        );
      }
      const tokRunSeq = BigInt(tokLatest.run_seq);
      if (tokRunSeq <= haltSeq || tokLatest.checked_at.getTime() < haltedAt.getTime()) {
        throw new InvariantViolationError(
          `Cannot resume vault ${params.vaultId}: configured token ${tok.sacContractId} latest reconciliation predates halt boundary`,
        );
      }
      const tokAgeMs = nowMs - tokLatest.checked_at.getTime();
      if (tokAgeMs > maxReconAgeSeconds * 1_000) {
        throw new InvariantViolationError(
          `Cannot resume vault ${params.vaultId}: configured token ${tok.sacContractId} latest reconciliation is stale (${Math.floor(tokAgeMs / 1_000)}s > ${maxReconAgeSeconds}s)`,
        );
      }
      verifiedTokenRuns[tok.sacContractId] = tokLatest.run_id;
    }

    // 6. Reject if any newer non-MATCH run exists anywhere on the vault (even for a removed/other token)
    const newerFailureRes = await tx.query<{ run_id: string; sac_contract_id: string; status: string }>(
      `SELECT run_id, sac_contract_id, status
       FROM reconciliation_runs
       WHERE vault_id = $1
         AND (run_seq > $2::bigint OR checked_at > $3)
         AND status <> 'MATCH'
       LIMIT 1`,
      [params.vaultId, reconRunSeq.toString(10), recon.checked_at],
    );
    if (newerFailureRes.rows[0]) {
      throw new InvariantViolationError(
        `Cannot resume vault ${params.vaultId}: newer non-MATCH reconciliation run ${newerFailureRes.rows[0].run_id} (${newerFailureRes.rows[0].status}) invalidates evidence`,
      );
    }

    // 7. Block resume if ANY unreconciled wflow_rescue remains
    const unreconciledRescue = await findUnreconciledRescueForVault(tx, params.vaultId);
    if (unreconciledRescue) {
      throw new SettlerConflictError(
        `Cannot resume vault ${params.vaultId}: unreconciled rescue (${unreconciledRescue.kind}) still requires audited clearance`,
      );
    }

    // 8. Block resume if ANY active in-flight sweep batch remains unresolved
    const activeBatch = await findActiveSweepBatchForVault(tx, params.vaultId);
    if (activeBatch) {
      throw new SettlerConflictError(
        `Cannot resume vault ${params.vaultId}: active sweep batch ${activeBatch.sweepBatchId} is still in state ${activeBatch.state}`,
      );
    }

    // 9. Block resume if indexer streams are missing, halted, or backfilling (REV-06, SEC-L1).
    //    Lock vault_tokens and indexer_checkpoints FOR SHARE in canonical order (after vaults FOR UPDATE)
    //    so concurrent authorizeAuditedFilterReset() or stream-status changes serialize cleanly.
    const idxSnap = await getVaultIndexerActivitySnapshot(tx, params.vaultId, null, nowMs, {
      lockCheckpointsForShare: true,
    });
    if (
      idxSnap.missingStreamCount > 0 ||
      idxSnap.haltedStreams.length > 0 ||
      idxSnap.backfillingStreams.length > 0
    ) {
      throw new SettlerConflictError(
        `Cannot resume vault ${params.vaultId}: indexer streams unhealthy (missing=${idxSnap.missingStreamCount}, halted=${idxSnap.haltedStreams.length}, backfilling=${idxSnap.backfillingStreams.length})`,
      );
    }

    const upd = await tx.query<{ updated_at: Date }>(
      `UPDATE vaults
       SET status = 'ACTIVE',
           halt_reason = NULL,
           halted_at = NULL,
           halt_seq = NULL,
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
        previousHaltedAt: haltedAt.toISOString(),
        previousHaltSeq: haltSeq.toString(10),
        reconciliationRunId,
        reconciliationRunSeq: reconRunSeq.toString(10),
        reconciliationLedger: recon.ledger,
        reconciliationToken: reconToken,
        verifiedTokenRuns,
        evidence: params.evidence ?? {},
        resumedAt: resumedAt.toISOString(),
      },
    );

    if (params.beforeCommitHook) {
      await params.beforeCommitHook(tx);
    }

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
