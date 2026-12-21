import crypto from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  type AccountAddress,
  type CheckpointStatus,
  type ContractId,
  type DepositEntity,
  type EventId,
  type HexSha256,
  type I128,
  type LedgerSeq,
  type NonNegativeI128,
  type PositiveI128,
  type ReconciliationEvaluation,
  type ReconciliationStatus,
  type StellarAddress,
  type SweepAttemptPhase,
  type SweepAttemptRecord,
  type SweepBatchDepositMember,
  type SweepBatchEntity,
  type SweepBatchState,
  type SweepBatchTransitionContext,
  type U64,
  type VaultStatus,
  InvariantViolationError,
  assertDepositTransition,
  assertSweepBatchTransition,
  computeBatchMembershipHash,
  deriveSweepId,
  parseAccountAddress,
  parseContractId,
  parseHexSha256,
  parseI128,
  parseLedgerSeq,
  parseNonNegativeI128,
  parsePositiveI128,
  parseStellarAddress,
  parseU64,
  validateEventId,
} from '../../core/src/index.js';
import { withClientTransaction } from './pool.js';

export class SettlerConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettlerConflictError';
  }
}

export class DestinationResolutionError extends Error {
  readonly code: 'MISSING_DESTINATION' | 'AMBIGUOUS_DESTINATION' | 'DESTINATION_DISABLED';

  constructor(
    code: 'MISSING_DESTINATION' | 'AMBIGUOUS_DESTINATION' | 'DESTINATION_DISABLED',
    message: string,
  ) {
    super(message);
    this.name = 'DestinationResolutionError';
    this.code = code;
  }
}

export interface SettlementVaultRecord {
  readonly vaultId: string;
  readonly networkPassphrase: string;
  readonly contractId: ContractId;
  readonly expectedWasmHash: HexSha256;
  readonly status: VaultStatus;
  readonly haltReason: string | null;
  readonly adminAddress: StellarAddress;
  readonly sweeperAddress: StellarAddress;
  readonly pauserAddress: StellarAddress;
  readonly openingLedger: LedgerSeq;
  readonly pausedOnChain: boolean;
  readonly lastVerifiedWasmHash: HexSha256 | null;
  readonly lastHealthCheckAt: Date | null;
}

export interface SettlementVaultTokenRecord {
  readonly id: string;
  readonly vaultId: string;
  readonly sacContractId: ContractId;
  readonly assetDescriptor: string;
  readonly onboardingLedger: LedgerSeq;
  readonly openingBalanceStroops: NonNegativeI128;
  readonly maxSingleSweep: PositiveI128;
  readonly windowLedgers: number;
  readonly windowLimit: PositiveI128;
  readonly minSweepThreshold: PositiveI128;
  readonly sweepEnabled: boolean;
  readonly indexEnabled: boolean;
  readonly defaultDestinationId: string | null;
}

export interface ResolvedDestination {
  readonly destinationId: string;
  readonly destinationAddress: StellarAddress;
  readonly label: string;
}

export interface VaultStreamHealthSnapshot {
  readonly expectedStreamCount: number;
  readonly observedStreamCount: number;
  readonly streamStatuses: readonly CheckpointStatus[];
  readonly minProcessedLedger: LedgerSeq | null;
  readonly maxLagLedgers: bigint | null;
}

export interface UnreconciledRescueSummary {
  readonly kind: 'UNRECONCILED_RESCUE_BATCH' | 'UNRECONCILED_RESCUE_EVENT';
  readonly sweepBatchId: string | null;
  readonly eventId: EventId | null;
  readonly expectedNonce: U64 | null;
  readonly sweepId: HexSha256 | null;
  readonly amountStroops: PositiveI128 | null;
}

export interface LatestReconciliationSnapshot {
  readonly runId: string;
  readonly status: ReconciliationStatus;
  readonly ledger: LedgerSeq;
  readonly deltaStroops: I128;
  readonly checkedAt: Date;
}

interface RawSweepBatchRow {
  sweep_batch_id: string;
  vault_id: string;
  sac_contract_id: string;
  destination_address: string;
  destination_id: string | null;
  network_passphrase: string | null;
  vault_contract_id: string | null;
  expected_nonce: string;
  sweep_id: string;
  amount_stroops: string;
  is_rescue: boolean;
  reconstructed_from_chain: boolean;
  state: SweepBatchState;
  tx_hash: string | null;
  signer_public_key: string | null;
  source_account_seq: string | null;
  timeout_ledger: string | null;
  fee_stroops: string | null;
  membership_hash: string | null;
  last_reconciled_at: Date | null;
  rescue_reconciled_by: string | null;
  rescue_reconciliation_note: string | null;
  rescue_reconciliation_run_id: string | null;
  pre_sweep_balance_stroops: string | null;
  post_sweep_balance_stroops: string | null;
  confirmed_ledger: string | null;
  vault_event_id: string | null;
  error_code: string | null;
  error_detail: string | null;
}

const SWEEP_BATCH_SELECT_COLUMNS = `
  sweep_batch_id, vault_id, sac_contract_id, destination_address, destination_id,
  network_passphrase, vault_contract_id, expected_nonce, sweep_id, amount_stroops,
  is_rescue, reconstructed_from_chain, state, tx_hash, signer_public_key,
  source_account_seq, timeout_ledger, fee_stroops, membership_hash,
  last_reconciled_at, rescue_reconciled_by, rescue_reconciliation_note,
  rescue_reconciliation_run_id,
  pre_sweep_balance_stroops, post_sweep_balance_stroops,
  confirmed_ledger, vault_event_id, error_code, error_detail
`;

function mapSweepBatchRow(row: RawSweepBatchRow): SweepBatchEntity {
  return {
    sweepBatchId: row.sweep_batch_id,
    vaultId: row.vault_id,
    sacContractId: parseContractId(row.sac_contract_id.trim()),
    destinationAddress: parseStellarAddress(row.destination_address.trim()),
    destinationId: row.destination_id,
    networkPassphrase: row.network_passphrase,
    vaultContractId:
      row.vault_contract_id !== null ? parseContractId(row.vault_contract_id.trim()) : null,
    expectedNonce: parseU64(row.expected_nonce),
    sweepId: parseHexSha256(row.sweep_id.trim(), 'sweep_id'),
    amountStroops: parsePositiveI128(row.amount_stroops),
    isRescue: row.is_rescue,
    reconstructedFromChain: row.reconstructed_from_chain,
    state: row.state,
    txHash: row.tx_hash !== null ? parseHexSha256(row.tx_hash.trim(), 'tx_hash') : null,
    signerPublicKey:
      row.signer_public_key !== null ? parseAccountAddress(row.signer_public_key.trim()) : null,
    sourceAccountSeq: row.source_account_seq,
    timeoutLedger: row.timeout_ledger !== null ? parseLedgerSeq(row.timeout_ledger) : null,
    feeStroops: row.fee_stroops !== null ? parseU64(row.fee_stroops) : null,
    membershipHash:
      row.membership_hash !== null
        ? parseHexSha256(row.membership_hash.trim(), 'membership_hash')
        : null,
    lastReconciledAt: row.last_reconciled_at,
    rescueReconciledBy: row.rescue_reconciled_by,
    rescueReconciliationNote: row.rescue_reconciliation_note,
    rescueReconciliationRunId: row.rescue_reconciliation_run_id,
    preSweepBalanceStroops:
      row.pre_sweep_balance_stroops !== null
        ? parseNonNegativeI128(row.pre_sweep_balance_stroops)
        : null,
    postSweepBalanceStroops:
      row.post_sweep_balance_stroops !== null
        ? parseNonNegativeI128(row.post_sweep_balance_stroops)
        : null,
    confirmedLedger: row.confirmed_ledger !== null ? parseLedgerSeq(row.confirmed_ledger) : null,
    vaultEventId: row.vault_event_id !== null ? validateEventId(row.vault_event_id) : null,
    errorCode: row.error_code,
    errorDetail: row.error_detail,
  };
}

async function appendSettlerAuditLog(
  client: PoolClient,
  action: string,
  resourceType: string,
  resourceId: string,
  details: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `INSERT INTO audit_logs (actor_key_id, action, resource_type, resource_id, details)
     VALUES (NULL, $1, $2, $3, $4::jsonb)`,
    [action, resourceType, resourceId, JSON.stringify(details)],
  );
}

async function insertSweepAttemptRow(
  client: PoolClient,
  params: {
    readonly sweepBatchId: string;
    readonly vaultId: string;
    readonly phase: SweepAttemptPhase;
    readonly outcome: string;
    readonly rpcProviderId?: string | null;
    readonly txHash?: HexSha256 | null;
    readonly sourceAccountSeq?: string | null;
    readonly timeoutLedger?: LedgerSeq | null;
    readonly observedChainLedger?: LedgerSeq | null;
    readonly observedOnChainNonce?: U64 | null;
    readonly vaultErrorCode?: number | null;
    readonly feeStroops?: U64 | null;
    readonly details?: Record<string, unknown>;
  },
): Promise<SweepAttemptRecord> {
  const attemptId = crypto.randomUUID();
  const res = await client.query<{ created_at: Date }>(
    `INSERT INTO sweep_attempts (
       attempt_id, sweep_batch_id, vault_id, phase, outcome,
       rpc_provider_id, tx_hash, source_account_seq, timeout_ledger,
       observed_chain_ledger, observed_on_chain_nonce, vault_error_code,
       fee_stroops, details
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9,
       $10, $11::numeric, $12,
       $13::numeric, $14::jsonb
     )
     RETURNING created_at`,
    [
      attemptId,
      params.sweepBatchId,
      params.vaultId,
      params.phase,
      params.outcome,
      params.rpcProviderId ?? null,
      params.txHash ?? null,
      params.sourceAccountSeq ?? null,
      params.timeoutLedger !== undefined && params.timeoutLedger !== null
        ? params.timeoutLedger.toString(10)
        : null,
      params.observedChainLedger !== undefined && params.observedChainLedger !== null
        ? params.observedChainLedger.toString(10)
        : null,
      params.observedOnChainNonce !== undefined && params.observedOnChainNonce !== null
        ? params.observedOnChainNonce.toString(10)
        : null,
      params.vaultErrorCode ?? null,
      params.feeStroops !== undefined && params.feeStroops !== null
        ? params.feeStroops.toString(10)
        : null,
      JSON.stringify(params.details ?? {}),
    ],
  );

  return {
    attemptId,
    sweepBatchId: params.sweepBatchId,
    vaultId: params.vaultId,
    phase: params.phase,
    outcome: params.outcome,
    rpcProviderId: params.rpcProviderId ?? null,
    txHash: params.txHash ?? null,
    sourceAccountSeq: params.sourceAccountSeq ?? null,
    timeoutLedger: params.timeoutLedger ?? null,
    observedChainLedger: params.observedChainLedger ?? null,
    observedOnChainNonce: params.observedOnChainNonce ?? null,
    vaultErrorCode: params.vaultErrorCode ?? null,
    feeStroops: params.feeStroops ?? null,
    details: params.details ?? {},
    ...(res.rows[0]?.created_at !== undefined ? { createdAt: res.rows[0].created_at } : {}),
  };
}

/**
 * List all vaults eligible for settler discovery (non-PENDING_ACTIVATION, non-RETIRED).
 * Includes PAUSED and HALTED vaults so Recovery Mode can safely resolve any in-flight batches
 * (read-only confirmation), while eligibility gates block new sweep creation on non-ACTIVE vaults.
 */
export async function listSettlementVaults(queryable: Pool | PoolClient): Promise<SettlementVaultRecord[]> {
  const res = await queryable.query<{
    vault_id: string;
    network_passphrase: string;
    contract_id: string;
    expected_wasm_hash: string;
    status: VaultStatus;
    halt_reason: string | null;
    admin_address: string;
    sweeper_address: string;
    pauser_address: string;
    opening_ledger: string;
    paused_on_chain: boolean;
    last_verified_wasm_hash: string | null;
    last_health_check_at: Date | null;
  }>(
    `SELECT vault_id, network_passphrase, contract_id, expected_wasm_hash,
            status, halt_reason, admin_address, sweeper_address, pauser_address,
            opening_ledger, paused_on_chain, last_verified_wasm_hash, last_health_check_at
     FROM vaults
     WHERE status NOT IN ('PENDING_ACTIVATION', 'RETIRED')
     ORDER BY created_at ASC, vault_id ASC`,
  );

  return res.rows.map((r) => ({
    vaultId: r.vault_id,
    networkPassphrase: r.network_passphrase,
    contractId: parseContractId(r.contract_id.trim()),
    expectedWasmHash: parseHexSha256(r.expected_wasm_hash.trim(), 'expected_wasm_hash'),
    status: r.status,
    haltReason: r.halt_reason,
    adminAddress: parseStellarAddress(r.admin_address.trim()),
    sweeperAddress: parseStellarAddress(r.sweeper_address.trim()),
    pauserAddress: parseStellarAddress(r.pauser_address.trim()),
    openingLedger: parseLedgerSeq(r.opening_ledger),
    pausedOnChain: r.paused_on_chain,
    lastVerifiedWasmHash:
      r.last_verified_wasm_hash !== null
        ? parseHexSha256(r.last_verified_wasm_hash.trim(), 'last_verified_wasm_hash')
        : null,
    lastHealthCheckAt: r.last_health_check_at,
  }));
}

/**
 * Reload a single vault row by vault_id (R-03: always re-read inside the per-vault
 * advisory lock so recovery and pre-flight never operate on stale caller snapshots).
 */
export async function getSettlementVaultById(
  queryable: Pool | PoolClient,
  vaultId: string,
): Promise<SettlementVaultRecord | null> {
  const res = await queryable.query<{
    vault_id: string;
    network_passphrase: string;
    contract_id: string;
    expected_wasm_hash: string;
    status: VaultStatus;
    halt_reason: string | null;
    admin_address: string;
    sweeper_address: string;
    pauser_address: string;
    opening_ledger: string;
    paused_on_chain: boolean;
    last_verified_wasm_hash: string | null;
    last_health_check_at: Date | null;
  }>(
    `SELECT vault_id, network_passphrase, contract_id, expected_wasm_hash,
            status, halt_reason, admin_address, sweeper_address, pauser_address,
            opening_ledger, paused_on_chain, last_verified_wasm_hash, last_health_check_at
     FROM vaults
     WHERE vault_id = $1`,
    [vaultId],
  );
  const r = res.rows[0];
  if (!r) {
    return null;
  }
  return {
    vaultId: r.vault_id,
    networkPassphrase: r.network_passphrase,
    contractId: parseContractId(r.contract_id.trim()),
    expectedWasmHash: parseHexSha256(r.expected_wasm_hash.trim(), 'expected_wasm_hash'),
    status: r.status,
    haltReason: r.halt_reason,
    adminAddress: parseStellarAddress(r.admin_address.trim()),
    sweeperAddress: parseStellarAddress(r.sweeper_address.trim()),
    pauserAddress: parseStellarAddress(r.pauser_address.trim()),
    openingLedger: parseLedgerSeq(r.opening_ledger),
    pausedOnChain: r.paused_on_chain,
    lastVerifiedWasmHash:
      r.last_verified_wasm_hash !== null
        ? parseHexSha256(r.last_verified_wasm_hash.trim(), 'last_verified_wasm_hash')
        : null,
    lastHealthCheckAt: r.last_health_check_at,
  };
}

export async function listVaultTokensForSettlement(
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
     WHERE vault_id = $1 AND sweep_enabled = TRUE AND index_enabled = TRUE
     ORDER BY created_at ASC, sac_contract_id ASC`,
    [vaultId],
  );

  return res.rows.map((r) => ({
    id: r.id,
    vaultId: r.vault_id,
    sacContractId: parseContractId(r.sac_contract_id.trim()),
    assetDescriptor: r.asset_descriptor,
    onboardingLedger: parseLedgerSeq(r.onboarding_ledger),
    openingBalanceStroops: parseNonNegativeI128(r.opening_balance_stroops),
    maxSingleSweep: parsePositiveI128(r.max_single_sweep),
    windowLedgers: r.window_ledgers,
    windowLimit: parsePositiveI128(r.window_limit),
    minSweepThreshold: parsePositiveI128(r.min_sweep_threshold),
    sweepEnabled: r.sweep_enabled,
    indexEnabled: r.index_enabled,
    defaultDestinationId: r.default_destination_id,
  }));
}

/**
 * Deterministic fail-closed treasury destination resolver (Safeguard S-1 & G-4):
 * - If vault_tokens.default_destination_id is set, requires that destination to exist for this vault and be enabled.
 * - Otherwise permits automatic selection ONLY when exactly 1 enabled destination exists for this vault.
 * - Rejects 0 or >1 enabled destinations with DestinationResolutionError.
 */
export async function resolveVaultTokenDestination(
  queryable: Pool | PoolClient,
  vaultId: string,
  defaultDestinationId: string | null,
): Promise<ResolvedDestination> {
  if (defaultDestinationId !== null) {
    const res = await queryable.query<{
      id: string;
      destination_address: string;
      label: string;
      enabled: boolean;
    }>(
      `SELECT id, destination_address, label, enabled
       FROM vault_destinations
       WHERE vault_id = $1 AND id = $2`,
      [vaultId, defaultDestinationId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new DestinationResolutionError(
        'MISSING_DESTINATION',
        `Default destination ${defaultDestinationId} not found for vault ${vaultId}`,
      );
    }
    if (!row.enabled) {
      throw new DestinationResolutionError(
        'DESTINATION_DISABLED',
        `Default destination ${defaultDestinationId} is disabled for vault ${vaultId}`,
      );
    }
    return {
      destinationId: row.id,
      destinationAddress: parseStellarAddress(row.destination_address.trim()),
      label: row.label,
    };
  }

  const res = await queryable.query<{
    id: string;
    destination_address: string;
    label: string;
  }>(
    `SELECT id, destination_address, label
     FROM vault_destinations
     WHERE vault_id = $1 AND enabled = TRUE
     ORDER BY created_at ASC, id ASC`,
    [vaultId],
  );

  if (res.rows.length === 0) {
    throw new DestinationResolutionError(
      'MISSING_DESTINATION',
      `No enabled treasury destination configured for vault ${vaultId}`,
    );
  }
  if (res.rows.length > 1) {
    throw new DestinationResolutionError(
      'AMBIGUOUS_DESTINATION',
      `Vault ${vaultId} has ${res.rows.length} enabled destinations and token has no default_destination_id`,
    );
  }
  const only = res.rows[0]!;
  return {
    destinationId: only.id,
    destinationAddress: parseStellarAddress(only.destination_address.trim()),
    label: only.label,
  };
}

/**
 * Inspect all expected indexer streams (1 VAULT_CONTRACT + all index_enabled SAC_TOKEN) for a vault.
 * Feeds Approved Refinement G-3 (empty or BACKFILLING streams block new sweep creation fail-closed).
 */
export async function getVaultStreamHealthSnapshot(
  queryable: Pool | PoolClient,
  vaultId: string,
  observedChainLedger: LedgerSeq | null = null,
): Promise<VaultStreamHealthSnapshot> {
  const tokenCountRes = await queryable.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM vault_tokens
     WHERE vault_id = $1 AND index_enabled = TRUE`,
    [vaultId],
  );
  const expectedStreamCount = 1 + Number(tokenCountRes.rows[0]?.count ?? '0');

  const cpRes = await queryable.query<{
    status: CheckpointStatus;
    last_processed_ledger: string;
    last_chain_ledger: string | null;
  }>(
    `SELECT status, last_processed_ledger, last_chain_ledger
     FROM indexer_checkpoints
     WHERE vault_id = $1`,
    [vaultId],
  );

  if (cpRes.rows.length === 0 || cpRes.rows.length < expectedStreamCount) {
    return {
      expectedStreamCount,
      observedStreamCount: cpRes.rows.length,
      streamStatuses: cpRes.rows.length === 0 ? [] : cpRes.rows.map((r) => r.status),
      minProcessedLedger: null,
      maxLagLedgers: null,
    };
  }

  let minProcessed: LedgerSeq | null = null;
  let maxLag: bigint | null = null;
  const statuses: CheckpointStatus[] = [];

  for (const row of cpRes.rows) {
    statuses.push(row.status);
    const proc = parseLedgerSeq(row.last_processed_ledger);
    if (minProcessed === null || proc < minProcessed) {
      minProcessed = proc;
    }

    const refChain =
      observedChainLedger ??
      (row.last_chain_ledger !== null ? parseLedgerSeq(row.last_chain_ledger) : null);
    if (refChain !== null) {
      const lag = refChain > proc ? refChain - proc : 0n;
      if (maxLag === null || lag > maxLag) {
        maxLag = lag;
      }
    }
  }

  return {
    expectedStreamCount,
    observedStreamCount: cpRes.rows.length,
    streamStatuses: statuses,
    minProcessedLedger: minProcessed,
    maxLagLedgers: maxLag,
  };
}

/**
 * Approved Decision 4: Detect ANY newly observed wflow_rescue lacking explicit audited operator
 * reconciliation (last_reconciled_at IS NULL), regardless of delta or remaining balance.
 */
export async function findUnreconciledRescueForVault(
  queryable: Pool | PoolClient,
  vaultId: string,
): Promise<UnreconciledRescueSummary | null> {
  const batchRes = await queryable.query<{
    sweep_batch_id: string;
    vault_event_id: string | null;
    expected_nonce: string;
    sweep_id: string;
    amount_stroops: string;
  }>(
    `SELECT sweep_batch_id, vault_event_id, expected_nonce, sweep_id, amount_stroops
     FROM sweep_batches
     WHERE vault_id = $1 AND is_rescue = TRUE AND last_reconciled_at IS NULL
     ORDER BY created_at ASC
     LIMIT 1`,
    [vaultId],
  );
  const batch = batchRes.rows[0];
  if (batch) {
    return {
      kind: 'UNRECONCILED_RESCUE_BATCH',
      sweepBatchId: batch.sweep_batch_id,
      eventId: batch.vault_event_id !== null ? validateEventId(batch.vault_event_id) : null,
      expectedNonce: parseU64(batch.expected_nonce),
      sweepId: parseHexSha256(batch.sweep_id.trim(), 'sweep_id'),
      amountStroops: parsePositiveI128(batch.amount_stroops),
    };
  }

  // Also check chain_events for any wflow_rescue event whose sweep_id does not map to a reconciled rescue batch
  const evRes = await queryable.query<{
    event_id: string;
    sweep_nonce: string | null;
    sweep_id: string | null;
    amount_stroops: string | null;
  }>(
    `SELECT ce.event_id, ce.sweep_nonce, ce.sweep_id, ce.amount_stroops
     FROM chain_events ce
     LEFT JOIN sweep_batches sb
       ON sb.vault_id = ce.vault_id
      AND sb.sweep_id = ce.sweep_id
      AND sb.is_rescue = TRUE
      AND sb.last_reconciled_at IS NOT NULL
     WHERE ce.vault_id = $1
       AND ce.event_type = 'wflow_rescue'
       AND sb.sweep_batch_id IS NULL
     ORDER BY ce.ledger ASC, ce.event_id ASC
     LIMIT 1`,
    [vaultId],
  );
  const ev = evRes.rows[0];
  if (ev) {
    return {
      kind: 'UNRECONCILED_RESCUE_EVENT',
      sweepBatchId: null,
      eventId: validateEventId(ev.event_id),
      expectedNonce: ev.sweep_nonce !== null ? parseU64(ev.sweep_nonce) : null,
      sweepId: ev.sweep_id !== null ? parseHexSha256(ev.sweep_id.trim(), 'sweep_id') : null,
      amountStroops: ev.amount_stroops !== null ? parsePositiveI128(ev.amount_stroops) : null,
    };
  }

  return null;
}

/**
 * Record explicit audited operator clearance for a reconciled wflow_rescue batch (Decision 4).
 * Requires non-empty operatorId, non-empty reason/note, AND a verified MATCH reconciliation_runs
 * evidence row for the same vault (delta_stroops === 0). Ordinary settlement-worker operations
 * can NEVER invoke this clearance or clear rescue halts.
 */
export async function recordAuditedRescueReconciliation(
  client: PoolClient,
  params: {
    readonly vaultId: string;
    readonly sweepBatchId: string;
    readonly operatorId: string;
    readonly note: string;
    readonly reconciliationRunId: string;
    readonly evidence?: Record<string, unknown>;
    readonly beforeCommitHook?: (tx: PoolClient) => Promise<void>;
  },
): Promise<SweepBatchEntity> {
  if (params.operatorId.trim().length === 0) {
    throw new InvariantViolationError('operatorId is required to clear rescue reconciliation');
  }
  if (params.note.trim().length === 0) {
    throw new InvariantViolationError('note is required to clear rescue reconciliation');
  }
  if (params.reconciliationRunId.trim().length === 0) {
    throw new InvariantViolationError(
      'reconciliationRunId is required as verifiable evidence to clear rescue reconciliation',
    );
  }

  return withClientTransaction(client, async (tx) => {
    // Canonical lock order: lock vaults row FIRST to serialize concurrent rescue clearances,
    // pre-flight reconciliations, and operator vault resumes on the same vault.
    const vaultLockRes = await tx.query<{ vault_id: string }>(
      `SELECT vault_id
       FROM vaults
       WHERE vault_id = $1
       FOR UPDATE`,
      [params.vaultId],
    );
    if (vaultLockRes.rows.length !== 1) {
      throw new SettlerConflictError(`Vault ${params.vaultId} not found`);
    }

    // Lock target rescue batch and verify it is an unreconciled CONFIRMED rescue belonging to vaultId
    const targetRes = await tx.query<{
      sweep_batch_id: string;
      sac_contract_id: string;
      is_rescue: boolean;
      state: string;
      expected_nonce: string;
      amount_stroops: string;
      confirmed_ledger: string | null;
      last_reconciled_at: Date | null;
      rescue_reconciliation_run_id: string | null;
      created_at: Date;
      created_seq: string;
    }>(
      `SELECT sweep_batch_id, sac_contract_id, is_rescue, state, expected_nonce::text,
              amount_stroops::text, confirmed_ledger::text, last_reconciled_at,
              rescue_reconciliation_run_id, created_at, created_seq::text
       FROM sweep_batches
       WHERE vault_id = $1 AND sweep_batch_id = $2
       FOR UPDATE`,
      [params.vaultId, params.sweepBatchId],
    );
    const target = targetRes.rows[0];
    if (
      !target ||
      !target.is_rescue ||
      target.last_reconciled_at !== null ||
      target.rescue_reconciliation_run_id !== null
    ) {
      throw new SettlerConflictError(
        `Rescue batch ${params.sweepBatchId} not found or already reconciled for vault ${params.vaultId}`,
      );
    }
    if (target.state !== 'CONFIRMED') {
      throw new InvariantViolationError(
        `Rescue batch ${params.sweepBatchId} must be CONFIRMED before clearance (state=${target.state})`,
      );
    }
    if (target.confirmed_ledger === null) {
      throw new InvariantViolationError(
        `Rescue batch ${params.sweepBatchId} has NULL confirmed_ledger; fail-closed refusing clearance without confirmed ledger proof`,
      );
    }
    const targetConfirmedLedger = parseLedgerSeq(target.confirmed_ledger);
    const targetExpectedNonce = parseU64(target.expected_nonce);
    const targetAmountStroops = parsePositiveI128(target.amount_stroops);
    const targetCreatedSeq = BigInt(target.created_seq);
    const targetSac = target.sac_contract_id.trim();

    // Verify the cited reconciliation_runs evidence row belongs to this vault & token, matched Wasm,
    // has zero drift, post-dates the rescue ledger/timestamp/causal sequence, accounts for the
    // cumulative rescued total through expected_nonce, is not invalidated by a newer non-MATCH run,
    // and has not already been used to clear another rescue batch.
    const reconRes = await tx.query<{
      run_id: string;
      vault_id: string;
      sac_contract_id: string;
      ledger: string;
      wasm_hash_match: boolean;
      status: ReconciliationStatus;
      on_chain_balance: string;
      rescued_out: string;
      delta_stroops: string;
      checked_at: Date;
      run_seq: string;
    }>(
      `SELECT run_id, vault_id, sac_contract_id, ledger::text, wasm_hash_match, status,
              on_chain_balance::text, rescued_out::text, delta_stroops::text, checked_at, run_seq::text
       FROM reconciliation_runs
       WHERE run_id = $1`,
      [params.reconciliationRunId],
    );
    const recon = reconRes.rows[0];
    if (!recon) {
      throw new InvariantViolationError(
        `Reconciliation evidence run ${params.reconciliationRunId} not found`,
      );
    }
    if (recon.vault_id !== params.vaultId) {
      throw new InvariantViolationError(
        `Reconciliation evidence run ${params.reconciliationRunId} belongs to a different vault`,
      );
    }
    if (recon.sac_contract_id.trim() !== targetSac) {
      throw new InvariantViolationError(
        `Reconciliation evidence run ${params.reconciliationRunId} targets token ${recon.sac_contract_id.trim()}, not rescue token ${targetSac}`,
      );
    }
    if (recon.status !== 'MATCH' || !recon.wasm_hash_match || parseI128(recon.delta_stroops) !== 0n) {
      throw new InvariantViolationError(
        `Cannot clear rescue reconciliation with non-MATCH evidence run (status=${recon.status}, wasm_hash_match=${String(recon.wasm_hash_match)}, delta=${recon.delta_stroops})`,
      );
    }

    const reconLedger = parseLedgerSeq(recon.ledger);
    if (reconLedger < targetConfirmedLedger) {
      throw new InvariantViolationError(
        `Reconciliation evidence run ${params.reconciliationRunId} ledger (${reconLedger.toString(10)}) predates rescue confirmed_ledger (${targetConfirmedLedger.toString(10)})`,
      );
    }

    const reconRunSeq = BigInt(recon.run_seq);
    if (recon.checked_at.getTime() < target.created_at.getTime() || reconRunSeq <= targetCreatedSeq) {
      throw new InvariantViolationError(
        `Reconciliation evidence run ${params.reconciliationRunId} (checked_at=${recon.checked_at.toISOString()}, runSeq=${reconRunSeq.toString(10)}) predates rescue batch ${params.sweepBatchId} (created_at=${target.created_at.toISOString()}, createdSeq=${targetCreatedSeq.toString(10)})`,
      );
    }

    // Cumulative rescued_out proof through target.expected_nonce
    const priorRescuedRes = await tx.query<{ prior_rescued: string }>(
      `SELECT COALESCE(SUM(amount_stroops), 0)::text AS prior_rescued
       FROM sweep_batches
       WHERE vault_id = $1
         AND sac_contract_id = $2
         AND is_rescue = TRUE
         AND state = 'CONFIRMED'
         AND sweep_batch_id <> $3
         AND expected_nonce <= $4::numeric`,
      [params.vaultId, targetSac, params.sweepBatchId, targetExpectedNonce.toString(10)],
    );
    const priorRescued = parseNonNegativeI128(priorRescuedRes.rows[0]?.prior_rescued ?? '0');
    const requiredCumulativeRescued = priorRescued + targetAmountStroops;
    const reconRescuedOut = parseNonNegativeI128(recon.rescued_out);
    if (reconRescuedOut < requiredCumulativeRescued) {
      throw new InvariantViolationError(
        `Reconciliation evidence run ${params.reconciliationRunId} rescued_out (${reconRescuedOut.toString(10)}) is below required cumulative rescued amount (${requiredCumulativeRescued.toString(10)}) through nonce ${targetExpectedNonce.toString(10)}`,
      );
    }

    // Reject if any newer non-MATCH run invalidates the cited MATCH run
    const newerNonMatchRes = await tx.query<{ run_id: string; status: string }>(
      `SELECT run_id, status
       FROM reconciliation_runs
       WHERE vault_id = $1
         AND sac_contract_id = $2
         AND (run_seq > $3::bigint OR checked_at > $4)
         AND status <> 'MATCH'
       LIMIT 1`,
      [params.vaultId, targetSac, reconRunSeq.toString(10), recon.checked_at],
    );
    if (newerNonMatchRes.rows[0]) {
      throw new InvariantViolationError(
        `Reconciliation evidence run ${params.reconciliationRunId} was invalidated by newer non-MATCH run ${newerNonMatchRes.rows[0].run_id} (${newerNonMatchRes.rows[0].status})`,
      );
    }

    // Reject reuse of a reconciliation_run_id across distinct rescue batches
    const dupReuseRes = await tx.query<{ sweep_batch_id: string }>(
      `SELECT sweep_batch_id
       FROM sweep_batches
       WHERE rescue_reconciliation_run_id = $1
         AND sweep_batch_id <> $2
       LIMIT 1`,
      [params.reconciliationRunId, params.sweepBatchId],
    );
    if (dupReuseRes.rows[0]) {
      throw new InvariantViolationError(
        `Reconciliation evidence run ${params.reconciliationRunId} was already used to clear rescue batch ${dupReuseRes.rows[0].sweep_batch_id}`,
      );
    }

    const res = await tx.query<RawSweepBatchRow>(
      `UPDATE sweep_batches
       SET last_reconciled_at = now(),
           rescue_reconciled_by = $3,
           rescue_reconciliation_note = $4,
           rescue_reconciliation_run_id = $5,
           updated_at = now()
       WHERE vault_id = $1
         AND sweep_batch_id = $2
         AND is_rescue = TRUE
         AND last_reconciled_at IS NULL
       RETURNING ${SWEEP_BATCH_SELECT_COLUMNS}`,
      [
        params.vaultId,
        params.sweepBatchId,
        params.operatorId.trim(),
        params.note.trim(),
        params.reconciliationRunId,
      ],
    );
    const row = res.rows[0];
    if (!row) {
      throw new SettlerConflictError(
        `Rescue batch ${params.sweepBatchId} not found or already reconciled for vault ${params.vaultId}`,
      );
    }

    await appendSettlerAuditLog(
      tx,
      'OPERATOR_RESCUE_RECONCILIATION_CLEARED',
      'sweep_batch',
      params.sweepBatchId,
      {
        vaultId: params.vaultId,
        operatorId: params.operatorId.trim(),
        reason: params.note.trim(),
        reconciliationRunId: recon.run_id,
        reconciliationRunSeq: reconRunSeq.toString(10),
        reconciliationLedger: recon.ledger,
        reconciliationStatus: recon.status,
        reconciliationDeltaStroops: recon.delta_stroops,
        reconciliationRescuedOutStroops: recon.rescued_out,
        requiredCumulativeRescuedStroops: requiredCumulativeRescued.toString(10),
        reconciliationOnChainBalance: recon.on_chain_balance,
        reconciliationCheckedAt: recon.checked_at.toISOString(),
        reconciledAt: row.last_reconciled_at?.toISOString() ?? null,
        sweepId: row.sweep_id.trim(),
        expectedNonce: row.expected_nonce,
        confirmedLedger: targetConfirmedLedger.toString(10),
        amountStroops: row.amount_stroops,
        evidence: params.evidence ?? {},
      },
    );

    if (params.beforeCommitHook) {
      await params.beforeCommitHook(tx);
    }

    return mapSweepBatchRow(row);
  });
}

/**
 * Find any active or ambiguous sweep batch on a vault (Safeguard S-3).
 * While ANY row exists in PREPARING, SUBMITTING, SUBMITTED, or RECONCILIATION_REQUIRED,
 * no replacement batch or new sweep_id may be created.
 */
export async function findActiveSweepBatchForVault(
  queryable: Pool | PoolClient,
  vaultId: string,
): Promise<SweepBatchEntity | null> {
  const res = await queryable.query<RawSweepBatchRow>(
    `SELECT ${SWEEP_BATCH_SELECT_COLUMNS}
     FROM sweep_batches
     WHERE vault_id = $1
       AND state IN ('PREPARING', 'SUBMITTING', 'SUBMITTED', 'RECONCILIATION_REQUIRED')
     ORDER BY created_at ASC
     LIMIT 1`,
    [vaultId],
  );
  const row = res.rows[0];
  return row ? mapSweepBatchRow(row) : null;
}

export async function getSweepBatchById(
  queryable: Pool | PoolClient,
  sweepBatchId: string,
): Promise<SweepBatchEntity | null> {
  const res = await queryable.query<RawSweepBatchRow>(
    `SELECT ${SWEEP_BATCH_SELECT_COLUMNS}
     FROM sweep_batches
     WHERE sweep_batch_id = $1`,
    [sweepBatchId],
  );
  const row = res.rows[0];
  return row ? mapSweepBatchRow(row) : null;
}

export async function getSweepBatchDeposits(
  queryable: Pool | PoolClient,
  sweepBatchId: string,
): Promise<SweepBatchDepositMember[]> {
  const res = await queryable.query<{
    sweep_batch_id: string;
    deposit_id: string;
    amount_stroops: string;
    created_at: Date;
  }>(
    `SELECT sweep_batch_id, deposit_id, amount_stroops, created_at
     FROM sweep_batch_deposits
     WHERE sweep_batch_id = $1
     ORDER BY deposit_id ASC`,
    [sweepBatchId],
  );

  return res.rows.map((r) => ({
    sweepBatchId: r.sweep_batch_id,
    depositId: r.deposit_id,
    amountStroops: parsePositiveI128(r.amount_stroops),
    createdAt: r.created_at,
  }));
}

export async function getSweepAttempts(
  queryable: Pool | PoolClient,
  sweepBatchId: string,
): Promise<SweepAttemptRecord[]> {
  const res = await queryable.query<{
    attempt_id: string;
    sweep_batch_id: string;
    vault_id: string;
    phase: SweepAttemptPhase;
    outcome: string;
    rpc_provider_id: string | null;
    tx_hash: string | null;
    source_account_seq: string | null;
    timeout_ledger: string | null;
    observed_chain_ledger: string | null;
    observed_on_chain_nonce: string | null;
    vault_error_code: number | null;
    fee_stroops: string | null;
    details: Record<string, unknown>;
    created_at: Date;
  }>(
    `SELECT attempt_id, sweep_batch_id, vault_id, phase, outcome,
            rpc_provider_id, tx_hash, source_account_seq, timeout_ledger,
            observed_chain_ledger, observed_on_chain_nonce, vault_error_code,
            fee_stroops, details, created_at
     FROM sweep_attempts
     WHERE sweep_batch_id = $1
     ORDER BY created_at ASC`,
    [sweepBatchId],
  );

  return res.rows.map((r) => ({
    attemptId: r.attempt_id,
    sweepBatchId: r.sweep_batch_id,
    vaultId: r.vault_id,
    phase: r.phase,
    outcome: r.outcome,
    rpcProviderId: r.rpc_provider_id,
    txHash: r.tx_hash !== null ? parseHexSha256(r.tx_hash.trim(), 'tx_hash') : null,
    sourceAccountSeq: r.source_account_seq,
    timeoutLedger: r.timeout_ledger !== null ? parseLedgerSeq(r.timeout_ledger) : null,
    observedChainLedger:
      r.observed_chain_ledger !== null ? parseLedgerSeq(r.observed_chain_ledger) : null,
    observedOnChainNonce:
      r.observed_on_chain_nonce !== null ? parseU64(r.observed_on_chain_nonce) : null,
    vaultErrorCode: r.vault_error_code,
    feeStroops: r.fee_stroops !== null ? parseU64(r.fee_stroops) : null,
    details: r.details ?? {},
    createdAt: r.created_at,
  }));
}

/**
 * Cryptographically verify immutable batch membership & exact sum parity (Safeguard S-2).
 */
export async function verifyBatchMembershipIntegrity(
  queryable: Pool | PoolClient,
  batch: SweepBatchEntity,
): Promise<SweepBatchDepositMember[]> {
  const members = await getSweepBatchDeposits(queryable, batch.sweepBatchId);
  if (members.length === 0) {
    throw new InvariantViolationError(
      `Batch ${batch.sweepBatchId} has zero immutable sweep_batch_deposits rows`,
    );
  }
  let sum = 0n;
  for (const m of members) {
    sum += m.amountStroops;
  }
  if (sum !== batch.amountStroops) {
    throw new InvariantViolationError(
      `Batch ${batch.sweepBatchId} membership sum (${sum.toString(10)}) !== batch.amountStroops (${batch.amountStroops.toString(10)})`,
    );
  }
  if (batch.membershipHash !== undefined && batch.membershipHash !== null) {
    const recomputed = computeBatchMembershipHash(members);
    if (recomputed !== batch.membershipHash) {
      throw new InvariantViolationError(
        `Batch ${batch.sweepBatchId} membership_hash mismatch (expected ${batch.membershipHash}, computed ${recomputed})`,
      );
    }
  }
  if (batch.vaultContractId !== undefined && batch.vaultContractId !== null) {
    const expectedSweepId = deriveSweepId({
      vaultContractId: batch.vaultContractId,
      expectedNonce: batch.expectedNonce,
      sweepBatchId: batch.sweepBatchId,
    });
    if (expectedSweepId !== batch.sweepId) {
      throw new InvariantViolationError(
        `Batch ${batch.sweepBatchId} sweep_id mismatch (stored ${batch.sweepId}, derived ${expectedSweepId})`,
      );
    }
  }
  return members;
}

export async function listEligibleDepositsForToken(
  queryable: Pool | PoolClient,
  vaultId: string,
  sacContractId: ContractId,
  limit: number,
): Promise<DepositEntity[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5_000) {
    throw new InvariantViolationError(`limit must be an integer within [1, 5000] (got ${limit})`);
  }
  const res = await queryable.query<{
    deposit_id: string;
    event_id: string;
    vault_id: string;
    sac_contract_id: string;
    classification: DepositEntity['classification'];
    customer_id: string | null;
    deposit_address_id: string | null;
    to_muxed_id: string | null;
    amount_stroops: string;
    status: DepositEntity['status'];
    sweep_batch_id: string | null;
    ledger: string;
    tx_hash: string;
    resolution_note: string | null;
  }>(
    `SELECT deposit_id, event_id, vault_id, sac_contract_id, classification,
            customer_id, deposit_address_id, to_muxed_id, amount_stroops,
            status, sweep_batch_id, ledger, tx_hash, resolution_note
     FROM deposits
     WHERE vault_id = $1
       AND sac_contract_id = $2
       AND classification = 'ATTRIBUTED'
       AND status = 'CONFIRMED'
       AND sweep_batch_id IS NULL
       AND customer_id IS NOT NULL
       AND deposit_address_id IS NOT NULL
     ORDER BY ledger ASC, deposit_id ASC
     LIMIT $3`,
    [vaultId, sacContractId, limit],
  );

  return res.rows.map((r) => ({
    depositId: r.deposit_id,
    eventId: validateEventId(r.event_id),
    vaultId: r.vault_id,
    sacContractId: parseContractId(r.sac_contract_id.trim()),
    classification: r.classification,
    customerId: r.customer_id,
    depositAddressId: r.deposit_address_id,
    toMuxedId: r.to_muxed_id !== null ? parseU64(r.to_muxed_id) : null,
    amountStroops: parsePositiveI128(r.amount_stroops),
    status: r.status,
    sweepBatchId: r.sweep_batch_id,
    ledger: parseLedgerSeq(r.ledger),
    txHash: parseHexSha256(r.tx_hash.trim(), 'tx_hash'),
    resolutionNote: r.resolution_note,
  }));
}

export async function getLatestReconciliationForToken(
  queryable: Pool | PoolClient,
  vaultId: string,
  sacContractId: ContractId,
): Promise<LatestReconciliationSnapshot | null> {
  const res = await queryable.query<{
    run_id: string;
    status: ReconciliationStatus;
    ledger: string;
    delta_stroops: string;
    checked_at: Date;
  }>(
    `SELECT run_id, status, ledger, delta_stroops, checked_at
     FROM reconciliation_runs
     WHERE vault_id = $1 AND sac_contract_id = $2
     ORDER BY run_seq DESC, checked_at DESC
     LIMIT 1`,
    [vaultId, sacContractId],
  );
  const row = res.rows[0];
  if (!row) {
    return null;
  }
  return {
    runId: row.run_id,
    status: row.status,
    ledger: parseLedgerSeq(row.ledger),
    deltaStroops: parseI128(row.delta_stroops),
    checkedAt: row.checked_at,
  };
}

/**
 * Approved Decision 3: Persist standalone pre-flight Wasm-hash health check and expanded
 * reconciliation_runs snapshot atomically. Automatically halts the vault fail-closed if
 * reconciliation status is WASM_MISMATCH_HALTED or DRIFT_HALTED.
 */
export async function recordPreflightHealthAndReconciliation(
  client: PoolClient,
  params: {
    readonly vaultId: string;
    readonly sacContractId: ContractId;
    readonly ledger: LedgerSeq;
    readonly observedWasmHash: HexSha256;
    readonly pausedOnChain: boolean;
    readonly openingBalance: I128;
    readonly attributedIn: NonNegativeI128;
    readonly unattributedIn: NonNegativeI128;
    readonly otherIn: NonNegativeI128;
    readonly sweptOut: NonNegativeI128;
    readonly rescuedOut: NonNegativeI128;
    readonly clawbackOut: NonNegativeI128;
    readonly evaluation: ReconciliationEvaluation;
    readonly beforeCommitHook?: (tx: PoolClient) => Promise<void>;
  },
): Promise<LatestReconciliationSnapshot> {
  return withClientTransaction(client, async (tx) => {
    const runId = crypto.randomUUID();

    // Canonical lock order: vaults first
    // On non-MATCH (DRIFT_HALTED / WASM_MISMATCH_HALTED): bump halted_at = now(), invalidate
    // last_health_check_at (and last_verified_wasm_hash on Wasm mismatch) so stale verification
    // cannot satisfy post-halt operator resume.
    // On MATCH: refresh health check + verified Wasm hash without ever auto-resuming a HALTED vault.
    await tx.query(
      `UPDATE vaults
       SET paused_on_chain = $2,
           last_verified_wasm_hash = CASE
             WHEN $4 = 'WASM_MISMATCH_HALTED' THEN NULL
             ELSE $3
           END,
           last_health_check_at = CASE
             WHEN $4 = 'MATCH' THEN now()
             ELSE NULL
           END,
           last_health_check_seq = CASE
             WHEN $4 = 'MATCH' THEN nextval('wflow_security_event_seq')
             ELSE NULL
           END,
           status = CASE
             WHEN $4 <> 'MATCH' AND status <> 'RETIRED' THEN 'HALTED'
             ELSE status
           END,
           halt_reason = CASE
             WHEN $4 <> 'MATCH' AND status <> 'RETIRED' THEN $4
             ELSE halt_reason
           END,
           halted_at = CASE
             WHEN $4 <> 'MATCH' AND status <> 'RETIRED' THEN now()
             ELSE halted_at
           END,
           halt_seq = CASE
             WHEN $4 <> 'MATCH' AND status <> 'RETIRED' THEN nextval('wflow_security_event_seq')
             ELSE halt_seq
           END,
           updated_at = now()
       WHERE vault_id = $1`,
      [params.vaultId, params.pausedOnChain, params.observedWasmHash, params.evaluation.status],
    );

    const runRes = await tx.query<{ checked_at: Date }>(
      `INSERT INTO reconciliation_runs (
         run_id, vault_id, sac_contract_id, ledger,
         wasm_hash_observed, wasm_hash_match,
         opening_balance, attributed_in, unattributed_in, other_in,
         swept_out, rescued_out, clawback_out,
         expected_balance, on_chain_balance, delta_stroops, status
       ) VALUES (
         $1, $2, $3, $4,
         $5, $6,
         $7::numeric, $8::numeric, $9::numeric, $10::numeric,
         $11::numeric, $12::numeric, $13::numeric,
         $14::numeric, $15::numeric, $16::numeric, $17
       )
       RETURNING checked_at`,
      [
        runId,
        params.vaultId,
        params.sacContractId,
        params.ledger.toString(10),
        params.observedWasmHash,
        params.evaluation.wasmHashMatch,
        params.openingBalance.toString(10),
        params.attributedIn.toString(10),
        params.unattributedIn.toString(10),
        params.otherIn.toString(10),
        params.sweptOut.toString(10),
        params.rescuedOut.toString(10),
        params.clawbackOut.toString(10),
        params.evaluation.expectedBalance.toString(10),
        params.evaluation.onChainBalance.toString(10),
        params.evaluation.deltaStroops.toString(10),
        params.evaluation.status,
      ],
    );

    if (params.evaluation.status !== 'MATCH') {
      await appendSettlerAuditLog(
        tx,
        `VAULT_HALTED_${params.evaluation.status}`,
        'vault',
        params.vaultId,
        {
          runId,
          sacContractId: params.sacContractId,
          ledger: params.ledger.toString(10),
          observedWasmHash: params.observedWasmHash,
          wasmHashMatch: params.evaluation.wasmHashMatch,
          expectedBalance: params.evaluation.expectedBalance.toString(10),
          onChainBalance: params.evaluation.onChainBalance.toString(10),
          deltaStroops: params.evaluation.deltaStroops.toString(10),
          totalSweptMatch: params.evaluation.totalSweptMatch,
          totalRescuedMatch: params.evaluation.totalRescuedMatch,
        },
      );
    }

    if (params.beforeCommitHook) {
      await params.beforeCommitHook(tx);
    }

    return {
      runId,
      status: params.evaluation.status,
      ledger: params.ledger,
      deltaStroops: params.evaluation.deltaStroops,
      checkedAt: runRes.rows[0]!.checked_at,
    };
  });
}

export async function haltVaultForSettlerSafety(
  client: PoolClient,
  params: {
    readonly vaultId: string;
    readonly haltReason: string;
    readonly auditAction: string;
    readonly details: Record<string, unknown>;
  },
): Promise<void> {
  await withClientTransaction(client, async (tx) => {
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
    await appendSettlerAuditLog(tx, params.auditAction, 'vault', params.vaultId, params.details);
  });
}

/**
 * Write-Ahead TX 1 (`PREPARING`):
 * - Acquires locks in canonical order: vaults -> sweep_batches -> deposits (ORDER BY deposit_id ASC) -> audit_logs.
 * - Enforces S-3: refuses if ANY unfinished/ambiguous batch exists on vault_id.
 * - Enforces S-1: snapshots destination_id and destination_address immutably onto sweep_batches.
 * - Enforces S-2: snapshots network_passphrase, vault_contract_id, expected_nonce, sweep_id,
 *   membership_hash, and immutable sweep_batch_deposits rows.
 */
export async function createPreparingSweepBatch(
  client: PoolClient,
  params: {
    readonly vaultId: string;
    readonly networkPassphrase: string;
    readonly vaultContractId: ContractId;
    readonly sacContractId: ContractId;
    readonly destination: ResolvedDestination;
    readonly expectedNonce: U64;
    readonly selectedDepositIds: readonly string[];
    readonly preSweepBalanceStroops: NonNegativeI128;
    readonly sweepBatchId?: string;
    /** Optional test hook executed inside TX 1 right before COMMIT (crash-injection tests). */
    readonly beforeCommitHook?: (tx: PoolClient) => Promise<void>;
  },
): Promise<{
  readonly batch: SweepBatchEntity;
  readonly members: readonly SweepBatchDepositMember[];
}> {
  if (params.selectedDepositIds.length === 0) {
    throw new InvariantViolationError('Cannot create a PREPARING sweep batch with 0 deposits');
  }
  const uniqueIds = [...new Set(params.selectedDepositIds)].sort((a, b) => a.localeCompare(b));
  if (uniqueIds.length !== params.selectedDepositIds.length) {
    throw new InvariantViolationError('Duplicate deposit IDs passed to createPreparingSweepBatch');
  }
  if (params.destination.destinationAddress === params.vaultContractId) {
    throw new InvariantViolationError('Sweep destination cannot equal vaultContractId');
  }

  const sweepBatchId = params.sweepBatchId ?? crypto.randomUUID();
  const sweepId = deriveSweepId({
    vaultContractId: params.vaultContractId,
    expectedNonce: params.expectedNonce,
    sweepBatchId,
  });

  return withClientTransaction(client, async (tx) => {
    // 1. Canonical lock order: lock vault row FOR UPDATE and verify ACTIVE & unpaused
    const vaultRes = await tx.query<{
      status: VaultStatus;
      paused_on_chain: boolean;
      network_passphrase: string;
      contract_id: string;
    }>(
      `SELECT status, paused_on_chain, network_passphrase, contract_id
       FROM vaults
       WHERE vault_id = $1
       FOR UPDATE`,
      [params.vaultId],
    );
    const vRow = vaultRes.rows[0];
    if (!vRow) {
      throw new SettlerConflictError(`Vault ${params.vaultId} not found`);
    }
    if (vRow.status !== 'ACTIVE' || vRow.paused_on_chain) {
      throw new SettlerConflictError(
        `Vault ${params.vaultId} is not sweep-eligible (status=${vRow.status}, paused_on_chain=${String(vRow.paused_on_chain)})`,
      );
    }
    if (
      vRow.network_passphrase !== params.networkPassphrase ||
      vRow.contract_id.trim() !== params.vaultContractId
    ) {
      throw new InvariantViolationError('Vault identity mismatch inside createPreparingSweepBatch');
    }

    // 2. Enforce Safeguard S-3: zero replacement batch while ANY earlier batch is unresolved/ambiguous
    const existingActive = await tx.query<{ sweep_batch_id: string; state: SweepBatchState }>(
      `SELECT sweep_batch_id, state
       FROM sweep_batches
       WHERE vault_id = $1
         AND state IN ('PREPARING', 'SUBMITTING', 'SUBMITTED', 'RECONCILIATION_REQUIRED')
       FOR UPDATE`,
      [params.vaultId],
    );
    if (existingActive.rows.length > 0) {
      throw new SettlerConflictError(
        `Refusing to create replacement batch: vault ${params.vaultId} has unresolved batch ${existingActive.rows[0]!.sweep_batch_id} in state ${existingActive.rows[0]!.state}`,
      );
    }

    // 3. Enforce Decision 4 inside TX: zero unreconciled wflow_rescue rows
    const unreconciledRescue = await findUnreconciledRescueForVault(tx, params.vaultId);
    if (unreconciledRescue) {
      throw new SettlerConflictError(
        `Refusing to create batch: vault ${params.vaultId} has unreconciled wflow_rescue (${unreconciledRescue.kind})`,
      );
    }

    // 4. Lock selected deposits strictly in deposit_id ASC order & verify eligibility invariants
    const depRes = await tx.query<{
      deposit_id: string;
      vault_id: string;
      sac_contract_id: string;
      classification: DepositEntity['classification'];
      customer_id: string | null;
      status: DepositEntity['status'];
      sweep_batch_id: string | null;
      amount_stroops: string;
    }>(
      `SELECT deposit_id, vault_id, sac_contract_id, classification,
              customer_id, status, sweep_batch_id, amount_stroops
       FROM deposits
       WHERE deposit_id = ANY($1::uuid[])
       ORDER BY deposit_id ASC
       FOR UPDATE`,
      [uniqueIds],
    );

    if (depRes.rows.length !== uniqueIds.length) {
      throw new SettlerConflictError(
        `Expected ${uniqueIds.length} deposits to lock, found ${depRes.rows.length}`,
      );
    }

    let totalAmount = 0n;
    const membersToInsert: Array<{ depositId: string; amountStroops: PositiveI128 }> = [];
    for (const d of depRes.rows) {
      if (d.vault_id !== params.vaultId || d.sac_contract_id.trim() !== params.sacContractId) {
        throw new InvariantViolationError(
          `Deposit ${d.deposit_id} does not belong to (${params.vaultId}, ${params.sacContractId})`,
        );
      }
      if (d.sweep_batch_id !== null) {
        throw new SettlerConflictError(
          `Deposit ${d.deposit_id} is already linked to batch ${d.sweep_batch_id}`,
        );
      }
      assertDepositTransition(d.status, 'SWEEP_QUEUED', {
        classification: d.classification,
        customerId: d.customer_id,
        sweepBatchId,
      });
      const amt = parsePositiveI128(d.amount_stroops);
      totalAmount += amt;
      membersToInsert.push({ depositId: d.deposit_id, amountStroops: amt });
    }

    const totalAmountI128 = parsePositiveI128(totalAmount);
    const membershipHash = computeBatchMembershipHash(membersToInsert);

    // 5. Insert PREPARING sweep_batches row with snapshotted destination & full identity
    const batchRes = await tx.query<RawSweepBatchRow>(
      `INSERT INTO sweep_batches (
         sweep_batch_id, vault_id, sac_contract_id,
         destination_address, destination_id,
         network_passphrase, vault_contract_id,
         expected_nonce, sweep_id, amount_stroops,
         is_rescue, reconstructed_from_chain, state,
         membership_hash, pre_sweep_balance_stroops
       ) VALUES (
         $1, $2, $3,
         $4, $5,
         $6, $7,
         $8::numeric, $9, $10::numeric,
         FALSE, FALSE, 'PREPARING',
         $11, $12::numeric
       )
       RETURNING ${SWEEP_BATCH_SELECT_COLUMNS}`,
      [
        sweepBatchId,
        params.vaultId,
        params.sacContractId,
        params.destination.destinationAddress,
        params.destination.destinationId,
        params.networkPassphrase,
        params.vaultContractId,
        params.expectedNonce.toString(10),
        sweepId,
        totalAmountI128.toString(10),
        membershipHash,
        params.preSweepBalanceStroops.toString(10),
      ],
    );

    // 6. Insert immutable sweep_batch_deposits membership rows
    const members: SweepBatchDepositMember[] = [];
    for (const m of membersToInsert) {
      const mRes = await tx.query<{ created_at: Date }>(
        `INSERT INTO sweep_batch_deposits (sweep_batch_id, deposit_id, amount_stroops)
         VALUES ($1, $2, $3::numeric)
         RETURNING created_at`,
        [sweepBatchId, m.depositId, m.amountStroops.toString(10)],
      );
      members.push({
        sweepBatchId,
        depositId: m.depositId,
        amountStroops: m.amountStroops,
        ...(mRes.rows[0]?.created_at !== undefined ? { createdAt: mRes.rows[0].created_at } : {}),
      });
    }

    // 7. Claim deposits -> SWEEP_QUEUED atomically
    const updDeps = await tx.query(
      `UPDATE deposits
       SET status = 'SWEEP_QUEUED',
           sweep_batch_id = $2,
           updated_at = now()
       WHERE deposit_id = ANY($1::uuid[])
         AND status = 'CONFIRMED'
         AND sweep_batch_id IS NULL`,
      [uniqueIds, sweepBatchId],
    );
    if (updDeps.rowCount !== uniqueIds.length) {
      throw new SettlerConflictError(
        `Deposit claim CAS mismatch: expected ${uniqueIds.length}, updated ${String(updDeps.rowCount)}`,
      );
    }

    // 8. Append durable sweep_attempts & audit_logs
    await insertSweepAttemptRow(tx, {
      sweepBatchId,
      vaultId: params.vaultId,
      phase: 'PREPARING',
      outcome: 'BATCH_CREATED',
      observedOnChainNonce: params.expectedNonce,
      details: {
        depositCount: members.length,
        amountStroops: totalAmountI128.toString(10),
        destinationId: params.destination.destinationId,
        destinationAddress: params.destination.destinationAddress,
        membershipHash,
      },
    });
    await appendSettlerAuditLog(tx, 'SWEEP_BATCH_CREATED', 'sweep_batch', sweepBatchId, {
      vaultId: params.vaultId,
      sacContractId: params.sacContractId,
      destinationId: params.destination.destinationId,
      destinationAddress: params.destination.destinationAddress,
      expectedNonce: params.expectedNonce.toString(10),
      sweepId,
      amountStroops: totalAmountI128.toString(10),
      depositCount: members.length,
      membershipHash,
    });

    if (params.beforeCommitHook) {
      await params.beforeCommitHook(tx);
    }

    return {
      batch: mapSweepBatchRow(batchRes.rows[0]!),
      members,
    };
  });
}

/**
 * Write-Ahead TX 2 (`PREPARING -> SUBMITTING`):
 * Commits deterministic tx_hash, signer_public_key, source_account_seq, timeout_ledger, and fee_stroops
 * STRICTLY BEFORE signed transaction XDR leaves memory for sendTransaction().
 * Never persists signed XDR.
 */
export async function commitBatchSubmittingWriteAhead(
  client: PoolClient,
  params: {
    readonly sweepBatchId: string;
    readonly txHash: HexSha256;
    readonly signerPublicKey: AccountAddress;
    readonly sourceAccountSeq: string;
    readonly timeoutLedger: LedgerSeq;
    readonly feeStroops: U64;
    readonly rpcProviderId: string;
    readonly observedChainLedger: LedgerSeq;
    readonly beforeCommitHook?: (tx: PoolClient) => Promise<void>;
  },
): Promise<SweepBatchEntity> {
  if (params.sourceAccountSeq.trim().length === 0) {
    throw new InvariantViolationError('sourceAccountSeq must be non-empty');
  }

  return withClientTransaction(client, async (tx) => {
    // R-03: Canonical lock order (vaults -> sweep_batches). Re-verify vault is still ACTIVE
    // and unpaused immediately before committing TX 2 (PREPARING -> SUBMITTING).
    const metaRes = await tx.query<{ vault_id: string }>(
      'SELECT vault_id FROM sweep_batches WHERE sweep_batch_id = $1',
      [params.sweepBatchId],
    );
    const metaRow = metaRes.rows[0];
    if (!metaRow) {
      throw new SettlerConflictError(`Batch ${params.sweepBatchId} not found`);
    }
    const vaultRes = await tx.query<{ status: VaultStatus; paused_on_chain: boolean }>(
      'SELECT status, paused_on_chain FROM vaults WHERE vault_id = $1 FOR UPDATE',
      [metaRow.vault_id],
    );
    const vRow = vaultRes.rows[0];
    if (!vRow || vRow.status !== 'ACTIVE' || vRow.paused_on_chain) {
      throw new SettlerConflictError(
        `Refusing TX 2 (PREPARING -> SUBMITTING) for batch ${params.sweepBatchId}: vault ${metaRow.vault_id} is ineligible (status=${String(vRow?.status)}, paused_on_chain=${String(vRow?.paused_on_chain)})`,
      );
    }

    const curRes = await tx.query<RawSweepBatchRow>(
      `SELECT ${SWEEP_BATCH_SELECT_COLUMNS}
       FROM sweep_batches
       WHERE sweep_batch_id = $1
       FOR UPDATE`,
      [params.sweepBatchId],
    );
    const curRow = curRes.rows[0];
    if (!curRow) {
      throw new SettlerConflictError(`Batch ${params.sweepBatchId} not found`);
    }
    const cur = mapSweepBatchRow(curRow);

    assertSweepBatchTransition(cur.state, 'SUBMITTING', {
      txHash: params.txHash,
      timeoutLedger: params.timeoutLedger,
    });
    await verifyBatchMembershipIntegrity(tx, cur);

    const updRes = await tx.query<RawSweepBatchRow>(
      `UPDATE sweep_batches
       SET state = 'SUBMITTING',
           tx_hash = $2,
           signer_public_key = $3,
           source_account_seq = $4,
           timeout_ledger = $5,
           fee_stroops = $6::numeric,
           submitted_at = now(),
           updated_at = now()
       WHERE sweep_batch_id = $1
         AND state = 'PREPARING'
         AND tx_hash IS NULL
       RETURNING ${SWEEP_BATCH_SELECT_COLUMNS}`,
      [
        params.sweepBatchId,
        params.txHash,
        params.signerPublicKey,
        params.sourceAccountSeq.trim(),
        params.timeoutLedger.toString(10),
        params.feeStroops.toString(10),
      ],
    );
    const updatedRow = updRes.rows[0];
    if (updRes.rowCount !== 1 || !updatedRow) {
      throw new SettlerConflictError(
        `CAS PREPARING -> SUBMITTING failed for batch ${params.sweepBatchId}`,
      );
    }

    await insertSweepAttemptRow(tx, {
      sweepBatchId: params.sweepBatchId,
      vaultId: cur.vaultId,
      phase: 'SUBMITTING',
      outcome: 'SIGNED_WRITE_AHEAD',
      rpcProviderId: params.rpcProviderId,
      txHash: params.txHash,
      sourceAccountSeq: params.sourceAccountSeq.trim(),
      timeoutLedger: params.timeoutLedger,
      observedChainLedger: params.observedChainLedger,
      observedOnChainNonce: cur.expectedNonce,
      feeStroops: params.feeStroops,
    });

    if (params.beforeCommitHook) {
      await params.beforeCommitHook(tx);
    }

    return mapSweepBatchRow(updatedRow);
  });
}

/**
 * Write-Ahead TX 3 (`SUBMITTING -> SUBMITTED`) after RPC returns PENDING or DUPLICATE.
 */
export async function transitionBatchToSubmitted(
  client: PoolClient,
  params: {
    readonly sweepBatchId: string;
    readonly rpcProviderId: string;
    readonly sendStatus: 'PENDING' | 'DUPLICATE';
    readonly observedChainLedger?: LedgerSeq | null;
    readonly beforeCommitHook?: (tx: PoolClient) => Promise<void>;
  },
): Promise<SweepBatchEntity> {
  return withClientTransaction(client, async (tx) => {
    const curRes = await tx.query<RawSweepBatchRow>(
      `SELECT ${SWEEP_BATCH_SELECT_COLUMNS}
       FROM sweep_batches
       WHERE sweep_batch_id = $1
       FOR UPDATE`,
      [params.sweepBatchId],
    );
    const curRow = curRes.rows[0];
    if (!curRow) {
      throw new SettlerConflictError(`Batch ${params.sweepBatchId} not found`);
    }
    const cur = mapSweepBatchRow(curRow);

    // If Stream B already confirmed the batch before TX 3 ran, return CONFIRMED cleanly (idempotent)
    if (cur.state === 'CONFIRMED') {
      return cur;
    }

    assertSweepBatchTransition(cur.state, 'SUBMITTED', { txHash: cur.txHash });

    const updRes = await tx.query<RawSweepBatchRow>(
      `UPDATE sweep_batches
       SET state = 'SUBMITTED',
           updated_at = now()
       WHERE sweep_batch_id = $1 AND state = 'SUBMITTING'
       RETURNING ${SWEEP_BATCH_SELECT_COLUMNS}`,
      [params.sweepBatchId],
    );
    if (updRes.rowCount !== 1 || !updRes.rows[0]) {
      throw new SettlerConflictError(
        `CAS SUBMITTING -> SUBMITTED failed for batch ${params.sweepBatchId}`,
      );
    }

    await insertSweepAttemptRow(tx, {
      sweepBatchId: params.sweepBatchId,
      vaultId: cur.vaultId,
      phase: 'SUBMIT',
      outcome: `SEND_${params.sendStatus}`,
      rpcProviderId: params.rpcProviderId,
      txHash: cur.txHash,
      sourceAccountSeq: cur.sourceAccountSeq,
      timeoutLedger: cur.timeoutLedger,
      observedChainLedger: params.observedChainLedger ?? null,
    });

    if (params.beforeCommitHook) {
      await params.beforeCommitHook(tx);
    }

    return mapSweepBatchRow(updRes.rows[0]);
  });
}

/**
 * Move an in-flight batch (`SUBMITTING` or `SUBMITTED`) into `RECONCILIATION_REQUIRED` without unlinking deposits.
 */
export async function transitionBatchToReconciliationRequired(
  client: PoolClient,
  params: {
    readonly sweepBatchId: string;
    readonly errorCode: string;
    readonly errorDetail: string;
    readonly rpcProviderId?: string | null;
    readonly observedChainLedger?: LedgerSeq | null;
    readonly observedOnChainNonce?: U64 | null;
    readonly vaultErrorCode?: number | null;
    readonly details?: Record<string, unknown>;
  },
): Promise<SweepBatchEntity> {
  return withClientTransaction(client, async (tx) => {
    const curRes = await tx.query<RawSweepBatchRow>(
      `SELECT ${SWEEP_BATCH_SELECT_COLUMNS}
       FROM sweep_batches
       WHERE sweep_batch_id = $1
       FOR UPDATE`,
      [params.sweepBatchId],
    );
    const curRow = curRes.rows[0];
    if (!curRow) {
      throw new SettlerConflictError(`Batch ${params.sweepBatchId} not found`);
    }
    const cur = mapSweepBatchRow(curRow);

    if (cur.state === 'CONFIRMED' || cur.state === 'RECONCILIATION_REQUIRED') {
      return cur;
    }

    assertSweepBatchTransition(cur.state, 'RECONCILIATION_REQUIRED', { txHash: cur.txHash });

    const updRes = await tx.query<RawSweepBatchRow>(
      `UPDATE sweep_batches
       SET state = 'RECONCILIATION_REQUIRED',
           error_code = $3,
           error_detail = $4,
           updated_at = now()
       WHERE sweep_batch_id = $1 AND state = $2
       RETURNING ${SWEEP_BATCH_SELECT_COLUMNS}`,
      [params.sweepBatchId, cur.state, params.errorCode, params.errorDetail],
    );
    if (updRes.rowCount !== 1 || !updRes.rows[0]) {
      throw new SettlerConflictError(
        `CAS ${cur.state} -> RECONCILIATION_REQUIRED failed for batch ${params.sweepBatchId}`,
      );
    }

    await insertSweepAttemptRow(tx, {
      sweepBatchId: params.sweepBatchId,
      vaultId: cur.vaultId,
      phase: 'RECONCILE',
      outcome: params.errorCode,
      rpcProviderId: params.rpcProviderId ?? null,
      txHash: cur.txHash,
      sourceAccountSeq: cur.sourceAccountSeq,
      timeoutLedger: cur.timeoutLedger,
      observedChainLedger: params.observedChainLedger ?? null,
      observedOnChainNonce: params.observedOnChainNonce ?? null,
      vaultErrorCode: params.vaultErrorCode ?? null,
      details: { errorDetail: params.errorDetail, ...(params.details ?? {}) },
    });

    return mapSweepBatchRow(updRes.rows[0]);
  });
}

/**
 * Safe pre-sign abort (`PREPARING` with `tx_hash IS NULL` -> `FAILED_RETRYABLE`) + unlink deposits.
 * Immutable sweep_batch_deposits rows are preserved for audit history.
 */
export async function abortPreparingBatchToRetryable(
  client: PoolClient,
  params: {
    readonly sweepBatchId: string;
    readonly errorCode: string;
    readonly errorDetail: string;
    readonly vaultErrorCode?: number | null;
    readonly rpcProviderId?: string | null;
    readonly details?: Record<string, unknown>;
    readonly beforeCommitHook?: (tx: PoolClient) => Promise<void>;
  },
): Promise<{ readonly batch: SweepBatchEntity; readonly unlinkedDepositCount: number }> {
  return withClientTransaction(client, async (tx) => {
    const curRes = await tx.query<RawSweepBatchRow>(
      `SELECT ${SWEEP_BATCH_SELECT_COLUMNS}
       FROM sweep_batches
       WHERE sweep_batch_id = $1
       FOR UPDATE`,
      [params.sweepBatchId],
    );
    const curRow = curRes.rows[0];
    if (!curRow) {
      throw new SettlerConflictError(`Batch ${params.sweepBatchId} not found`);
    }
    const cur = mapSweepBatchRow(curRow);
    if (cur.isRescue) {
      throw new InvariantViolationError(
        `Ordinary settler transition forbidden on rescue batch ${params.sweepBatchId}`,
      );
    }

    assertSweepBatchTransition(cur.state, 'FAILED_RETRYABLE', { txHash: cur.txHash });

    const updRes = await tx.query<RawSweepBatchRow>(
      `UPDATE sweep_batches
       SET state = 'FAILED_RETRYABLE',
           error_code = $2,
           error_detail = $3,
           updated_at = now()
       WHERE sweep_batch_id = $1 AND state = 'PREPARING' AND tx_hash IS NULL AND is_rescue = FALSE
       RETURNING ${SWEEP_BATCH_SELECT_COLUMNS}`,
      [params.sweepBatchId, params.errorCode, params.errorDetail],
    );
    if (updRes.rowCount !== 1 || !updRes.rows[0]) {
      throw new SettlerConflictError(
        `CAS PREPARING -> FAILED_RETRYABLE failed for batch ${params.sweepBatchId}`,
      );
    }

    // Lock deposits in canonical deposit_id ASC order and verify DepositTransition
    const depsRes = await tx.query<{
      deposit_id: string;
      classification: DepositEntity['classification'];
      status: DepositEntity['status'];
    }>(
      `SELECT deposit_id, classification, status
       FROM deposits
       WHERE sweep_batch_id = $1
       ORDER BY deposit_id ASC
       FOR UPDATE`,
      [params.sweepBatchId],
    );
    for (const d of depsRes.rows) {
      assertDepositTransition(d.status, 'CONFIRMED', {
        classification: d.classification,
        linkedBatchState: 'FAILED_RETRYABLE',
      });
    }

    const unlinkRes = await tx.query(
      `UPDATE deposits
       SET status = 'CONFIRMED',
           sweep_batch_id = NULL,
           updated_at = now()
       WHERE sweep_batch_id = $1 AND status = 'SWEEP_QUEUED'`,
      [params.sweepBatchId],
    );

    await insertSweepAttemptRow(tx, {
      sweepBatchId: params.sweepBatchId,
      vaultId: cur.vaultId,
      phase: 'FAILED',
      outcome: params.errorCode,
      rpcProviderId: params.rpcProviderId ?? null,
      vaultErrorCode: params.vaultErrorCode ?? null,
      details: {
        errorDetail: params.errorDetail,
        unlinkedDepositCount: unlinkRes.rowCount ?? 0,
        ...(params.details ?? {}),
      },
    });

    if (params.beforeCommitHook) {
      await params.beforeCommitHook(tx);
    }

    return {
      batch: mapSweepBatchRow(updRes.rows[0]),
      unlinkedDepositCount: unlinkRes.rowCount ?? 0,
    };
  });
}

/**
 * Confirm a sweep batch (`SUBMITTED` or `RECONCILIATION_REQUIRED` -> `CONFIRMED`) once indexed
 * wflow_sweep event and membership integrity are verified, marking linked deposits SWEPT.
 * Explicitly forbids touching is_rescue = TRUE rows so ordinary settler operations can never
 * clear rescue reconciliation timestamps.
 */
export async function confirmSweepBatchWithEvent(
  client: PoolClient,
  params: {
    readonly sweepBatchId: string;
    readonly vaultEventId: EventId;
    readonly confirmedLedger: LedgerSeq;
    readonly onChainNonce?: U64 | null;
    readonly postSweepBalanceStroops?: NonNegativeI128 | null;
    readonly rpcProviderId?: string | null;
    readonly beforeCommitHook?: (tx: PoolClient) => Promise<void>;
  },
): Promise<{ readonly batch: SweepBatchEntity; readonly sweptDepositCount: number }> {
  return withClientTransaction(client, async (tx) => {
    const curRes = await tx.query<RawSweepBatchRow>(
      `SELECT ${SWEEP_BATCH_SELECT_COLUMNS}
       FROM sweep_batches
       WHERE sweep_batch_id = $1
       FOR UPDATE`,
      [params.sweepBatchId],
    );
    const curRow = curRes.rows[0];
    if (!curRow) {
      throw new SettlerConflictError(`Batch ${params.sweepBatchId} not found`);
    }
    const cur = mapSweepBatchRow(curRow);
    if (cur.isRescue) {
      throw new InvariantViolationError(
        `confirmSweepBatchWithEvent cannot modify rescue batch ${params.sweepBatchId}; use audited operator rescue reconciliation`,
      );
    }

    await verifyBatchMembershipIntegrity(tx, cur);

    if (cur.state === 'CONFIRMED') {
      // Idempotently attach post_sweep_balance_stroops / last_reconciled_at if not yet set (strictly is_rescue = FALSE)
      const updExisting = await tx.query<RawSweepBatchRow>(
        `UPDATE sweep_batches
         SET post_sweep_balance_stroops = COALESCE(post_sweep_balance_stroops, $2::numeric),
             last_reconciled_at = COALESCE(last_reconciled_at, now()),
             updated_at = now()
         WHERE sweep_batch_id = $1 AND is_rescue = FALSE
         RETURNING ${SWEEP_BATCH_SELECT_COLUMNS}`,
        [
          params.sweepBatchId,
          params.postSweepBalanceStroops !== undefined && params.postSweepBalanceStroops !== null
            ? params.postSweepBalanceStroops.toString(10)
            : null,
        ],
      );
      return {
        batch: mapSweepBatchRow(updExisting.rows[0]!),
        sweptDepositCount: 0,
      };
    }

    assertSweepBatchTransition(cur.state, 'CONFIRMED', {
      confirmedLedger: params.confirmedLedger,
      vaultEventId: params.vaultEventId,
      expectedNonce: cur.expectedNonce,
      onChainNonce: params.onChainNonce ?? null,
      matchingSweepIdOnChain: true,
    });

    const updRes = await tx.query<RawSweepBatchRow>(
      `UPDATE sweep_batches
       SET state = 'CONFIRMED',
           confirmed_ledger = $3,
           vault_event_id = $4,
           post_sweep_balance_stroops = $5::numeric,
           last_reconciled_at = now(),
           updated_at = now()
       WHERE sweep_batch_id = $1 AND state = $2
       RETURNING ${SWEEP_BATCH_SELECT_COLUMNS}`,
      [
        params.sweepBatchId,
        cur.state,
        params.confirmedLedger.toString(10),
        params.vaultEventId,
        params.postSweepBalanceStroops !== undefined && params.postSweepBalanceStroops !== null
          ? params.postSweepBalanceStroops.toString(10)
          : null,
      ],
    );
    if (updRes.rowCount !== 1 || !updRes.rows[0]) {
      throw new SettlerConflictError(
        `CAS ${cur.state} -> CONFIRMED failed for batch ${params.sweepBatchId}`,
      );
    }

    const depsRes = await tx.query<{
      deposit_id: string;
      classification: DepositEntity['classification'];
      status: DepositEntity['status'];
    }>(
      `SELECT deposit_id, classification, status
       FROM deposits
       WHERE sweep_batch_id = $1
       ORDER BY deposit_id ASC
       FOR UPDATE`,
      [params.sweepBatchId],
    );
    for (const d of depsRes.rows) {
      assertDepositTransition(d.status, 'SWEPT', {
        classification: d.classification,
        linkedBatchState: 'CONFIRMED',
        vaultEventId: params.vaultEventId,
      });
    }

    const sweptRes = await tx.query(
      `UPDATE deposits
       SET status = 'SWEPT',
           updated_at = now()
       WHERE sweep_batch_id = $1 AND status = 'SWEEP_QUEUED'`,
      [params.sweepBatchId],
    );

    await insertSweepAttemptRow(tx, {
      sweepBatchId: params.sweepBatchId,
      vaultId: cur.vaultId,
      phase: 'CONFIRMED',
      outcome: 'SWEEP_CONFIRMED',
      rpcProviderId: params.rpcProviderId ?? null,
      txHash: cur.txHash,
      sourceAccountSeq: cur.sourceAccountSeq,
      timeoutLedger: cur.timeoutLedger,
      observedChainLedger: params.confirmedLedger,
      observedOnChainNonce: params.onChainNonce ?? null,
      details: {
        vaultEventId: params.vaultEventId,
        sweptDepositCount: sweptRes.rowCount ?? 0,
      },
    });

    if (params.beforeCommitHook) {
      await params.beforeCommitHook(tx);
    }

    return {
      batch: mapSweepBatchRow(updRes.rows[0]),
      sweptDepositCount: sweptRes.rowCount ?? 0,
    };
  });
}

/**
 * Recovery resolution `RECONCILIATION_REQUIRED -> FAILED_RETRYABLE` + deposit unlink.
 * Strictly enforces packages/core::assertSweepBatchTransition (Approved Refinement G-2 + archival safety).
 */
export async function resolveBatchFailedRetryableAndUnlink(
  client: PoolClient,
  params: {
    readonly sweepBatchId: string;
    readonly transitionContext: SweepBatchTransitionContext;
    readonly errorCode: string;
    readonly errorDetail: string;
    readonly rpcProviderId?: string | null;
    readonly vaultErrorCode?: number | null;
    readonly details?: Record<string, unknown>;
    readonly beforeCommitHook?: (tx: PoolClient) => Promise<void>;
  },
): Promise<{ readonly batch: SweepBatchEntity; readonly unlinkedDepositCount: number }> {
  return withClientTransaction(client, async (tx) => {
    // R-04: Canonical lock order (vaults -> sweep_batches -> deposits).
    // Refuse to unlink deposits when the parent vault is HALTED!
    const metaRes = await tx.query<{ vault_id: string }>(
      'SELECT vault_id FROM sweep_batches WHERE sweep_batch_id = $1',
      [params.sweepBatchId],
    );
    const metaRow = metaRes.rows[0];
    if (!metaRow) {
      throw new SettlerConflictError(`Batch ${params.sweepBatchId} not found`);
    }
    const vRes = await tx.query<{ status: VaultStatus }>(
      'SELECT status FROM vaults WHERE vault_id = $1 FOR UPDATE',
      [metaRow.vault_id],
    );
    if (vRes.rows[0]?.status === 'HALTED') {
      throw new SettlerConflictError(
        `Refusing to release deposits for FAILED_RETRYABLE batch ${params.sweepBatchId} while vault ${metaRow.vault_id} is HALTED`,
      );
    }

    const curRes = await tx.query<RawSweepBatchRow>(
      `SELECT ${SWEEP_BATCH_SELECT_COLUMNS}
       FROM sweep_batches
       WHERE sweep_batch_id = $1
       FOR UPDATE`,
      [params.sweepBatchId],
    );
    const curRow = curRes.rows[0];
    if (!curRow) {
      throw new SettlerConflictError(`Batch ${params.sweepBatchId} not found`);
    }
    const cur = mapSweepBatchRow(curRow);
    if (cur.isRescue) {
      throw new InvariantViolationError(
        `resolveBatchFailedRetryableAndUnlink cannot modify rescue batch ${params.sweepBatchId}`,
      );
    }

    assertSweepBatchTransition(cur.state, 'FAILED_RETRYABLE', {
      ...params.transitionContext,
      timeoutLedger: cur.timeoutLedger,
      expectedNonce: cur.expectedNonce,
    });

    const updRes = await tx.query<RawSweepBatchRow>(
      `UPDATE sweep_batches
       SET state = 'FAILED_RETRYABLE',
           error_code = $2,
           error_detail = $3,
           last_reconciled_at = now(),
           updated_at = now()
       WHERE sweep_batch_id = $1 AND state = 'RECONCILIATION_REQUIRED'
       RETURNING ${SWEEP_BATCH_SELECT_COLUMNS}`,
      [params.sweepBatchId, params.errorCode, params.errorDetail],
    );
    if (updRes.rowCount !== 1 || !updRes.rows[0]) {
      throw new SettlerConflictError(
        `CAS RECONCILIATION_REQUIRED -> FAILED_RETRYABLE failed for batch ${params.sweepBatchId}`,
      );
    }

    const depsRes = await tx.query<{
      deposit_id: string;
      classification: DepositEntity['classification'];
      status: DepositEntity['status'];
    }>(
      `SELECT deposit_id, classification, status
       FROM deposits
       WHERE sweep_batch_id = $1
       ORDER BY deposit_id ASC
       FOR UPDATE`,
      [params.sweepBatchId],
    );
    for (const d of depsRes.rows) {
      assertDepositTransition(d.status, 'CONFIRMED', {
        classification: d.classification,
        linkedBatchState: 'FAILED_RETRYABLE',
      });
    }

    const unlinkRes = await tx.query(
      `UPDATE deposits
       SET status = 'CONFIRMED',
           sweep_batch_id = NULL,
           updated_at = now()
       WHERE sweep_batch_id = $1 AND status = 'SWEEP_QUEUED'`,
      [params.sweepBatchId],
    );

    await insertSweepAttemptRow(tx, {
      sweepBatchId: params.sweepBatchId,
      vaultId: cur.vaultId,
      phase: 'FAILED',
      outcome: params.errorCode,
      rpcProviderId: params.rpcProviderId ?? null,
      txHash: cur.txHash,
      sourceAccountSeq: cur.sourceAccountSeq,
      timeoutLedger: cur.timeoutLedger,
      observedChainLedger: params.transitionContext.latestLedger ?? null,
      observedOnChainNonce: params.transitionContext.onChainNonce ?? null,
      vaultErrorCode: params.vaultErrorCode ?? null,
      details: {
        errorDetail: params.errorDetail,
        txStatus: params.transitionContext.txStatus ?? null,
        sweepRecordState: params.transitionContext.sweepRecordState ?? null,
        unlinkedDepositCount: unlinkRes.rowCount ?? 0,
        ...(params.details ?? {}),
      },
    });

    if (params.beforeCommitHook) {
      await params.beforeCommitHook(tx);
    }

    return {
      batch: mapSweepBatchRow(updRes.rows[0]),
      unlinkedDepositCount: unlinkRes.rowCount ?? 0,
    };
  });
}

/**
 * Recovery resolution `RECONCILIATION_REQUIRED -> FAILED_TERMINAL` when a different sweep_id
 * is proven to have consumed expectedNonce on-chain.
 * Safety Guard: refuses to unlink deposits while the parent vault is HALTED!
 */
export async function resolveBatchFailedTerminal(
  client: PoolClient,
  params: {
    readonly sweepBatchId: string;
    readonly onChainNonce: U64;
    readonly competingEventId: EventId;
    readonly competingSweepId: HexSha256;
    readonly unlinkDeposits: boolean;
    readonly errorCode: string;
    readonly errorDetail: string;
    readonly rpcProviderId?: string | null;
    readonly observedChainLedger?: LedgerSeq | null;
    readonly beforeCommitHook?: (tx: PoolClient) => Promise<void>;
  },
): Promise<{ readonly batch: SweepBatchEntity; readonly unlinkedDepositCount: number }> {
  return withClientTransaction(client, async (tx) => {
    const curRes = await tx.query<RawSweepBatchRow>(
      `SELECT ${SWEEP_BATCH_SELECT_COLUMNS}
       FROM sweep_batches
       WHERE sweep_batch_id = $1
       FOR UPDATE`,
      [params.sweepBatchId],
    );
    const curRow = curRes.rows[0];
    if (!curRow) {
      throw new SettlerConflictError(`Batch ${params.sweepBatchId} not found`);
    }
    const cur = mapSweepBatchRow(curRow);
    if (cur.isRescue) {
      throw new InvariantViolationError(
        `resolveBatchFailedTerminal cannot modify rescue batch ${params.sweepBatchId}`,
      );
    }

    if (params.competingSweepId === cur.sweepId) {
      throw new InvariantViolationError(
        'Cannot mark batch FAILED_TERMINAL when competingSweepId equals batch.sweepId',
      );
    }

    assertSweepBatchTransition(cur.state, 'FAILED_TERMINAL', {
      expectedNonce: cur.expectedNonce,
      onChainNonce: params.onChainNonce,
      matchingSweepIdOnChain: false,
    });

    if (params.unlinkDeposits) {
      const vRes = await tx.query<{ status: VaultStatus }>(
        'SELECT status FROM vaults WHERE vault_id = $1 FOR UPDATE',
        [cur.vaultId],
      );
      if (vRes.rows[0]?.status === 'HALTED') {
        throw new SettlerConflictError(
          `Refusing to unlink deposits for FAILED_TERMINAL batch ${params.sweepBatchId} while vault ${cur.vaultId} is HALTED`,
        );
      }
    }

    const updRes = await tx.query<RawSweepBatchRow>(
      `UPDATE sweep_batches
       SET state = 'FAILED_TERMINAL',
           error_code = $2,
           error_detail = $3,
           last_reconciled_at = now(),
           updated_at = now()
       WHERE sweep_batch_id = $1 AND state = 'RECONCILIATION_REQUIRED'
       RETURNING ${SWEEP_BATCH_SELECT_COLUMNS}`,
      [params.sweepBatchId, params.errorCode, params.errorDetail],
    );
    if (updRes.rowCount !== 1 || !updRes.rows[0]) {
      throw new SettlerConflictError(
        `CAS RECONCILIATION_REQUIRED -> FAILED_TERMINAL failed for batch ${params.sweepBatchId}`,
      );
    }

    let unlinkedDepositCount = 0;
    if (params.unlinkDeposits) {
      const depsRes = await tx.query<{
        deposit_id: string;
        classification: DepositEntity['classification'];
        status: DepositEntity['status'];
      }>(
        `SELECT deposit_id, classification, status
         FROM deposits
         WHERE sweep_batch_id = $1
         ORDER BY deposit_id ASC
         FOR UPDATE`,
        [params.sweepBatchId],
      );
      for (const d of depsRes.rows) {
        assertDepositTransition(d.status, 'CONFIRMED', {
          classification: d.classification,
          linkedBatchState: 'FAILED_TERMINAL',
        });
      }
      const unlinkRes = await tx.query(
        `UPDATE deposits
         SET status = 'CONFIRMED',
             sweep_batch_id = NULL,
             updated_at = now()
         WHERE sweep_batch_id = $1 AND status = 'SWEEP_QUEUED'`,
        [params.sweepBatchId],
      );
      unlinkedDepositCount = unlinkRes.rowCount ?? 0;
    }

    await insertSweepAttemptRow(tx, {
      sweepBatchId: params.sweepBatchId,
      vaultId: cur.vaultId,
      phase: 'FAILED',
      outcome: params.errorCode,
      rpcProviderId: params.rpcProviderId ?? null,
      txHash: cur.txHash,
      sourceAccountSeq: cur.sourceAccountSeq,
      timeoutLedger: cur.timeoutLedger,
      observedChainLedger: params.observedChainLedger ?? null,
      observedOnChainNonce: params.onChainNonce,
      details: {
        errorDetail: params.errorDetail,
        competingEventId: params.competingEventId,
        competingSweepId: params.competingSweepId,
        unlinkedDepositCount,
      },
    });

    if (params.beforeCommitHook) {
      await params.beforeCommitHook(tx);
    }

    return {
      batch: mapSweepBatchRow(updRes.rows[0]),
      unlinkedDepositCount,
    };
  });
}

export async function recordSweepAttempt(
  client: PoolClient,
  params: Parameters<typeof insertSweepAttemptRow>[1],
): Promise<SweepAttemptRecord> {
  return withClientTransaction(client, async (tx) => insertSweepAttemptRow(tx, params));
}

export interface IndexedVaultActionEvent {
  readonly eventId: EventId;
  readonly eventType: 'wflow_sweep' | 'wflow_rescue';
  readonly sweepId: HexSha256;
  readonly nonce: U64;
  readonly tokenContractId: ContractId;
  readonly destinationAddress: StellarAddress;
  readonly amountStroops: PositiveI128;
  readonly ledger: LedgerSeq;
  readonly txHash: HexSha256;
}

/**
 * Look up an indexed VAULT_CONTRACT wflow_sweep or wflow_rescue event by (vault_id, sweep_nonce).
 * Uses idx_chain_events_vault_type_nonce from 0001_init.sql.
 * Note: Indexed events NEVER replace authoritative RPC nonce/sweep_record checks; they provide
 * the durable event_id and attribute parity proof for confirmation/conflict resolution.
 */
export async function findIndexedVaultActionByNonce(
  queryable: Pool | PoolClient,
  vaultId: string,
  nonce: U64,
): Promise<IndexedVaultActionEvent | null> {
  const res = await queryable.query<{
    event_id: string;
    event_type: 'wflow_sweep' | 'wflow_rescue';
    sweep_id: string | null;
    sweep_nonce: string | null;
    token_contract_id: string | null;
    to_address: string | null;
    amount_stroops: string | null;
    ledger: string;
    tx_hash: string;
  }>(
    `SELECT event_id, event_type, sweep_id, sweep_nonce,
            token_contract_id, to_address, amount_stroops, ledger, tx_hash
     FROM chain_events
     WHERE vault_id = $1
       AND event_type IN ('wflow_sweep', 'wflow_rescue')
       AND sweep_nonce = $2::numeric
     ORDER BY ledger ASC, event_id ASC
     LIMIT 1`,
    [vaultId, nonce.toString(10)],
  );

  const row = res.rows[0];
  if (!row) {
    return null;
  }
  if (
    row.sweep_id === null ||
    row.sweep_nonce === null ||
    row.token_contract_id === null ||
    row.to_address === null ||
    row.amount_stroops === null
  ) {
    throw new InvariantViolationError(
      `Indexed ${row.event_type} event ${row.event_id} is missing required sweep metadata`,
    );
  }

  return {
    eventId: validateEventId(row.event_id),
    eventType: row.event_type,
    sweepId: parseHexSha256(row.sweep_id.trim(), 'chain_events.sweep_id'),
    nonce: parseU64(row.sweep_nonce),
    tokenContractId: parseContractId(row.token_contract_id.trim()),
    destinationAddress: parseStellarAddress(row.to_address.trim()),
    amountStroops: parsePositiveI128(row.amount_stroops),
    ledger: parseLedgerSeq(row.ledger),
    txHash: parseHexSha256(row.tx_hash.trim(), 'chain_events.tx_hash'),
  };
}

/**
 * Return the highest indexed sweep_nonce across wflow_sweep and wflow_rescue events for vaultId,
 * or null if no sweep/rescue events have been indexed yet.
 */
export async function getMaxIndexedVaultNonce(
  queryable: Pool | PoolClient,
  vaultId: string,
): Promise<U64 | null> {
  const res = await queryable.query<{ max_nonce: string | null }>(
    `SELECT MAX(sweep_nonce)::text AS max_nonce
     FROM chain_events
     WHERE vault_id = $1
       AND event_type IN ('wflow_sweep', 'wflow_rescue')
       AND sweep_nonce IS NOT NULL`,
    [vaultId],
  );
  const raw = res.rows[0]?.max_nonce;
  return raw !== null && raw !== undefined ? parseU64(raw) : null;
}

/**
 * Sync observed on-chain pause status (e.g. after simulation or txFAILED returns VaultPaused #4)
 * without ever unhalting a HALTED vault.
 */
export async function syncVaultObservedPauseState(
  client: PoolClient,
  params: {
    readonly vaultId: string;
    readonly pausedOnChain: boolean;
    readonly source: string;
    readonly details?: Record<string, unknown>;
  },
): Promise<void> {
  await withClientTransaction(client, async (tx) => {
    await tx.query(
      `UPDATE vaults
       SET paused_on_chain = $2,
           updated_at = now()
       WHERE vault_id = $1`,
      [params.vaultId, params.pausedOnChain],
    );
    await appendSettlerAuditLog(
      tx,
      'VAULT_ONCHAIN_PAUSE_OBSERVED_BY_SETTLER',
      'vault',
      params.vaultId,
      {
        pausedOnChain: params.pausedOnChain,
        source: params.source,
        ...(params.details ?? {}),
      },
    );
  });
}
