import crypto from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  type CheckpointStatus,
  type ContractId,
  type DecodedChainEvent,
  type DepositAddressLookup,
  type EventId,
  type HexSha256,
  type LedgerSeq,
  type NonNegativeI128,
  type StreamKind,
  type U64,
  InvariantViolationError,
  attributeIncomingSacEvent,
  buildSacTokenEventFilter,
  buildVaultContractEventFilter,
  computeFilterFingerprint,
  parseContractId,
  parseHexSha256,
  parseLedgerSeq,
  parseNonNegativeI128,
  parsePositiveI128,
  parseU64,
  validateEventId,
} from '../../core/src/index.js';
import { withClientTransaction } from './pool.js';

export class CheckpointConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckpointConflictError';
  }
}

export interface StreamKey {
  readonly vaultId: string;
  readonly streamKind: StreamKind;
  readonly targetContractId: ContractId;
}

export interface MonitoredStreamDescriptor extends StreamKey {
  readonly networkPassphrase: string;
  readonly vaultContractId: ContractId;
  readonly assetDescriptor: string | null;
  readonly initialLedger: LedgerSeq;
  readonly expectedFilterFingerprint: HexSha256;
}

export interface PersistedCheckpoint {
  readonly vaultId: string;
  readonly streamKind: StreamKind;
  readonly targetContractId: ContractId;
  readonly filterFingerprint: HexSha256;
  readonly rpcProviderId: string;
  readonly lastCursor: string | null;
  readonly lastProcessedLedger: LedgerSeq;
  readonly lastEventId: EventId | null;
  readonly lastChainLedger: LedgerSeq | null;
  readonly lastPollAt: Date | null;
  readonly status: CheckpointStatus;
  readonly lastError: string | null;
}

export interface IndexedPageCommitParams {
  readonly stream: MonitoredStreamDescriptor;
  readonly expectedCheckpoint: PersistedCheckpoint;
  readonly rpcProviderId: string;
  readonly events: readonly DecodedChainEvent[];
  readonly rawPayloadsByEventId: ReadonlyMap<string, unknown>;
  readonly nextCursor: string | null;
  readonly nextProcessedLedger: LedgerSeq;
  readonly nextEventId: EventId | null;
  readonly observedChainLedger: LedgerSeq;
  readonly allowedCheckpointStatuses?: readonly CheckpointStatus[];
  /** Optional hook executed inside the transaction right before COMMIT (used for crash-rollback tests). */
  readonly beforeCommitHook?: (client: PoolClient) => Promise<void>;
}

export interface IndexedPageCommitResult {
  readonly insertedEventCount: number;
  readonly duplicateEventCount: number;
  readonly insertedDepositCount: number;
  readonly haltedVaultReasons: readonly string[];
  readonly nonceConflictBatchIds: readonly string[];
  readonly updatedCheckpoint: PersistedCheckpoint;
}

export interface TokenAccountingSummary {
  readonly vaultId: string;
  readonly sacContractId: ContractId;
  readonly attributedIn: NonNegativeI128;
  readonly unattributedIn: NonNegativeI128;
  readonly otherIn: NonNegativeI128;
  readonly sweptOut: NonNegativeI128;
  readonly rescuedOut: NonNegativeI128;
  readonly clawbackOut: NonNegativeI128;
  readonly confirmedUnsweptAttributed: NonNegativeI128;
  /**
   * CONSERVATIVE ACCOUNTING ESTIMATE ONLY (max(0, confirmedUnsweptAttributed - clawbackOut)).
   * Never sufficient on its own to re-enable settlement after a clawback halt;
   * actual on-chain SAC balance reconciliation is mandatory before settlement can resume.
   */
  readonly conservativeNetAvailableEstimate: NonNegativeI128;
}

interface RawCheckpointRow {
  vault_id: string;
  stream_kind: StreamKind;
  target_contract_id: string;
  filter_fingerprint: string;
  rpc_provider_id: string;
  last_cursor: string | null;
  last_processed_ledger: string;
  last_event_id: string | null;
  last_chain_ledger: string | null;
  last_poll_at: Date | null;
  status: CheckpointStatus;
  last_error: string | null;
}

function mapCheckpointRow(row: RawCheckpointRow): PersistedCheckpoint {
  return {
    vaultId: row.vault_id,
    streamKind: row.stream_kind,
    targetContractId: parseContractId(row.target_contract_id.trim()),
    filterFingerprint: parseHexSha256(row.filter_fingerprint.trim(), 'filter_fingerprint'),
    rpcProviderId: row.rpc_provider_id,
    lastCursor: row.last_cursor,
    lastProcessedLedger: parseLedgerSeq(row.last_processed_ledger),
    lastEventId: row.last_event_id !== null ? validateEventId(row.last_event_id) : null,
    lastChainLedger:
      row.last_chain_ledger !== null ? parseLedgerSeq(row.last_chain_ledger) : null,
    lastPollAt: row.last_poll_at,
    status: row.status,
    lastError: row.last_error,
  };
}

/**
 * Discover all non-RETIRED vaults and their VAULT_CONTRACT + index_enabled SAC_TOKEN streams.
 */
export async function discoverMonitoredStreams(pool: Pool): Promise<MonitoredStreamDescriptor[]> {
  const vaultsRes = await pool.query<{
    vault_id: string;
    network_passphrase: string;
    contract_id: string;
    opening_ledger: string;
  }>(
    `SELECT vault_id, network_passphrase, contract_id, opening_ledger
     FROM vaults
     WHERE status <> 'RETIRED'
     ORDER BY created_at ASC, vault_id ASC`,
  );

  const tokensRes = await pool.query<{
    vault_id: string;
    sac_contract_id: string;
    asset_descriptor: string;
    onboarding_ledger: string;
  }>(
    `SELECT vt.vault_id, vt.sac_contract_id, vt.asset_descriptor, vt.onboarding_ledger
     FROM vault_tokens vt
     INNER JOIN vaults v ON v.vault_id = vt.vault_id
     WHERE v.status <> 'RETIRED' AND vt.index_enabled = TRUE
     ORDER BY vt.created_at ASC, vt.sac_contract_id ASC`,
  );

  const tokensByVault = new Map<string, typeof tokensRes.rows>();
  for (const row of tokensRes.rows) {
    const existing = tokensByVault.get(row.vault_id);
    if (existing) {
      existing.push(row);
    } else {
      tokensByVault.set(row.vault_id, [row]);
    }
  }

  const streams: MonitoredStreamDescriptor[] = [];
  for (const vault of vaultsRes.rows) {
    const vaultContractId = parseContractId(vault.contract_id.trim());
    const vaultFilter = buildVaultContractEventFilter({ vaultContractId });
    streams.push({
      vaultId: vault.vault_id,
      streamKind: 'VAULT_CONTRACT',
      targetContractId: vaultContractId,
      networkPassphrase: vault.network_passphrase,
      vaultContractId,
      assetDescriptor: null,
      initialLedger: parseLedgerSeq(vault.opening_ledger),
      expectedFilterFingerprint: computeFilterFingerprint(vaultFilter),
    });

    for (const token of tokensByVault.get(vault.vault_id) ?? []) {
      const sacContractId = parseContractId(token.sac_contract_id.trim());
      const sacFilter = buildSacTokenEventFilter({ sacContractId, vaultContractId });
      streams.push({
        vaultId: vault.vault_id,
        streamKind: 'SAC_TOKEN',
        targetContractId: sacContractId,
        networkPassphrase: vault.network_passphrase,
        vaultContractId,
        assetDescriptor: token.asset_descriptor,
        initialLedger: parseLedgerSeq(token.onboarding_ledger),
        expectedFilterFingerprint: computeFilterFingerprint(sacFilter),
      });
    }
  }

  return streams;
}

export async function getStreamCheckpoint(
  queryable: Pool | PoolClient,
  key: StreamKey,
): Promise<PersistedCheckpoint | null> {
  const res = await queryable.query<RawCheckpointRow>(
    `SELECT vault_id, stream_kind, target_contract_id, filter_fingerprint,
            rpc_provider_id, last_cursor, last_processed_ledger, last_event_id,
            last_chain_ledger, last_poll_at, status, last_error
     FROM indexer_checkpoints
     WHERE vault_id = $1 AND stream_kind = $2 AND target_contract_id = $3`,
    [key.vaultId, key.streamKind, key.targetContractId],
  );
  const row = res.rows[0];
  return row ? mapCheckpointRow(row) : null;
}

/**
 * Idempotently initialize a checkpoint row if missing, returning the persisted row.
 */
export async function ensureStreamCheckpoint(
  queryable: Pool | PoolClient,
  stream: MonitoredStreamDescriptor,
  defaultRpcProviderId: string,
): Promise<PersistedCheckpoint> {
  await queryable.query(
    `INSERT INTO indexer_checkpoints (
       vault_id, stream_kind, target_contract_id, filter_fingerprint,
       rpc_provider_id, last_cursor, last_processed_ledger, last_event_id,
       status, last_error, updated_at
     ) VALUES ($1, $2, $3, $4, $5, NULL, $6, NULL, 'RUNNING', NULL, now())
     ON CONFLICT (vault_id, stream_kind, target_contract_id) DO NOTHING`,
    [
      stream.vaultId,
      stream.streamKind,
      stream.targetContractId,
      stream.expectedFilterFingerprint,
      defaultRpcProviderId,
      stream.initialLedger.toString(10),
    ],
  );

  const row = await getStreamCheckpoint(queryable, stream);
  if (!row) {
    throw new InvariantViolationError('Failed to load stream checkpoint immediately after seed');
  }
  return row;
}

async function appendSystemAuditLog(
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

/**
 * Halt a stream fail-closed in an isolated transaction WITHOUT modifying last_cursor,
 * last_processed_ledger, or last_event_id. Optionally halts the parent vault as well.
 */
export async function haltStreamFailClosed(
  client: PoolClient,
  params: {
    readonly stream: StreamKey;
    readonly nextStatus: 'ERROR_HALTED' | 'RETENTION_GAP_HALTED';
    readonly errorMessage: string;
    readonly auditAction: string;
    readonly auditDetails: Record<string, unknown>;
    readonly haltVaultReason?: string;
  },
): Promise<PersistedCheckpoint> {
  return withClientTransaction(client, async (tx) => {
    // Canonical lock order: lock parent vaults row BEFORE indexer_checkpoints to avoid
    // deadlocks with operator resume and database resume-guard triggers (SEC-L1).
    await tx.query(
      params.haltVaultReason
        ? 'SELECT vault_id FROM vaults WHERE vault_id = $1 FOR UPDATE'
        : 'SELECT vault_id FROM vaults WHERE vault_id = $1 FOR SHARE',
      [params.stream.vaultId],
    );

    const res = await tx.query<RawCheckpointRow>(
      `UPDATE indexer_checkpoints
       SET status = $4,
           last_error = $5,
           last_poll_at = now(),
           updated_at = now()
       WHERE vault_id = $1 AND stream_kind = $2 AND target_contract_id = $3
       RETURNING vault_id, stream_kind, target_contract_id, filter_fingerprint,
                 rpc_provider_id, last_cursor, last_processed_ledger, last_event_id,
                 last_chain_ledger, last_poll_at, status, last_error`,
      [
        params.stream.vaultId,
        params.stream.streamKind,
        params.stream.targetContractId,
        params.nextStatus,
        params.errorMessage,
      ],
    );

    const updated = res.rows[0];
    if (!updated) {
      throw new CheckpointConflictError('Target checkpoint row missing while halting stream');
    }

    if (params.haltVaultReason) {
      await tx.query(
        `UPDATE vaults
         SET status = 'HALTED',
             halt_reason = $2,
             halted_at = now(),
             halt_seq = nextval('wflow_security_event_seq'),
             updated_at = now()
         WHERE vault_id = $1 AND status <> 'RETIRED'`,
        [params.stream.vaultId, params.haltVaultReason],
      );
    }

    await appendSystemAuditLog(
      tx,
      params.auditAction,
      'indexer_checkpoint',
      `${params.stream.vaultId}:${params.stream.streamKind}:${params.stream.targetContractId}`,
      params.auditDetails,
    );

    return mapCheckpointRow(updated);
  });
}

/**
 * Explicitly authorize a filter-fingerprint reset with mandatory operator audit trail.
 * Rejects any fromLedger > last_processed_ledger so historical events cannot be silently skipped.
 */
export async function authorizeAuditedFilterReset(
  client: PoolClient,
  params: {
    readonly stream: MonitoredStreamDescriptor;
    readonly operatorId: string;
    readonly reason: string;
    readonly fromLedger: LedgerSeq;
    readonly toLedger: LedgerSeq;
    /** Optional hook executed inside the transaction right before COMMIT (concurrency tests). */
    readonly beforeCommitHook?: (tx: PoolClient) => Promise<void>;
  },
): Promise<PersistedCheckpoint> {
  if (params.operatorId.trim().length === 0) {
    throw new InvariantViolationError('operatorId is required for audited filter reset');
  }
  if (params.reason.trim().length === 0) {
    throw new InvariantViolationError('reason is required for audited filter reset');
  }
  if (params.toLedger < params.fromLedger) {
    throw new InvariantViolationError('toLedger must be >= fromLedger for filter reset');
  }

  return withClientTransaction(client, async (tx) => {
    // Canonical lock order (SEC-L1): lock parent vaults row FOR UPDATE BEFORE locking
    // indexer_checkpoints so concurrent recordControlledOperatorVaultResume() calls strictly
    // serialize without deadlock and can NEVER leave an ACTIVE vault with a BACKFILLING stream.
    const vaultRes = await tx.query<{ status: string }>(
      `SELECT status
       FROM vaults
       WHERE vault_id = $1
       FOR UPDATE`,
      [params.stream.vaultId],
    );
    const vaultRow = vaultRes.rows[0];
    if (!vaultRow) {
      throw new CheckpointConflictError('Parent vault not found for filter reset');
    }

    const curRes = await tx.query<RawCheckpointRow>(
      `SELECT vault_id, stream_kind, target_contract_id, filter_fingerprint,
              rpc_provider_id, last_cursor, last_processed_ledger, last_event_id,
              last_chain_ledger, last_poll_at, status, last_error
       FROM indexer_checkpoints
       WHERE vault_id = $1 AND stream_kind = $2 AND target_contract_id = $3
       FOR UPDATE`,
      [params.stream.vaultId, params.stream.streamKind, params.stream.targetContractId],
    );
    const curRow = curRes.rows[0];
    if (!curRow) {
      throw new CheckpointConflictError('Checkpoint not found for filter reset');
    }
    const current = mapCheckpointRow(curRow);

    if (params.fromLedger > current.lastProcessedLedger) {
      throw new InvariantViolationError(
        `Filter reset fromLedger (${params.fromLedger.toString(10)}) exceeds persisted last_processed_ledger (${current.lastProcessedLedger.toString(10)}); refusing to skip ledgers`,
      );
    }

    // Fail-closed invariant: if the vault is ACTIVE when a stream enters BACKFILLING,
    // transition the vault to HALTED so ACTIVE + BACKFILLING can never coexist.
    if (vaultRow.status === 'ACTIVE') {
      await tx.query(
        `UPDATE vaults
         SET status = 'HALTED',
             halt_reason = 'FILTER_RESET_BACKFILL_REQUIRED',
             halted_at = now(),
             halt_seq = nextval('wflow_security_event_seq'),
             updated_at = now()
         WHERE vault_id = $1 AND status = 'ACTIVE'`,
        [params.stream.vaultId],
      );
    }

    await appendSystemAuditLog(
      tx,
      'OPERATOR_FILTER_RESET_AUTHORIZED',
      'indexer_checkpoint',
      `${params.stream.vaultId}:${params.stream.streamKind}:${params.stream.targetContractId}`,
      {
        operatorId: params.operatorId.trim(),
        reason: params.reason.trim(),
        oldFilterFingerprint: current.filterFingerprint,
        newFilterFingerprint: params.stream.expectedFilterFingerprint,
        fromLedger: params.fromLedger.toString(10),
        toLedger: params.toLedger.toString(10),
        previousProcessedLedger: current.lastProcessedLedger.toString(10),
        haltedActiveVault: vaultRow.status === 'ACTIVE',
      },
    );

    const updRes = await tx.query<RawCheckpointRow>(
      `UPDATE indexer_checkpoints
       SET filter_fingerprint = $4,
           last_cursor = NULL,
           status = 'BACKFILLING',
           last_error = NULL,
           updated_at = now()
       WHERE vault_id = $1 AND stream_kind = $2 AND target_contract_id = $3
       RETURNING vault_id, stream_kind, target_contract_id, filter_fingerprint,
                 rpc_provider_id, last_cursor, last_processed_ledger, last_event_id,
                 last_chain_ledger, last_poll_at, status, last_error`,
      [
        params.stream.vaultId,
        params.stream.streamKind,
        params.stream.targetContractId,
        params.stream.expectedFilterFingerprint,
      ],
    );

    const updated = updRes.rows[0];
    if (!updated) {
      throw new CheckpointConflictError('Failed to update checkpoint during filter reset');
    }
    if (params.beforeCommitHook) {
      await params.beforeCommitHook(tx);
    }
    return mapCheckpointRow(updated);
  });
}

export async function transitionCheckpointStatus(
  client: PoolClient,
  key: StreamKey,
  expectedStatus: CheckpointStatus,
  nextStatus: CheckpointStatus,
): Promise<PersistedCheckpoint> {
  return withClientTransaction(client, async (tx) => {
    // Canonical lock order: lock parent vaults row BEFORE indexer_checkpoints to avoid
    // deadlocks with operator resume and database resume-guard triggers (SEC-L1).
    await tx.query('SELECT vault_id FROM vaults WHERE vault_id = $1 FOR SHARE', [key.vaultId]);

    const res = await tx.query<RawCheckpointRow>(
      `UPDATE indexer_checkpoints
       SET status = $5,
           last_error = CASE WHEN $5 = 'RUNNING' THEN NULL ELSE last_error END,
           updated_at = now()
       WHERE vault_id = $1
         AND stream_kind = $2
         AND target_contract_id = $3
         AND status = $4
       RETURNING vault_id, stream_kind, target_contract_id, filter_fingerprint,
                 rpc_provider_id, last_cursor, last_processed_ledger, last_event_id,
                 last_chain_ledger, last_poll_at, status, last_error`,
      [key.vaultId, key.streamKind, key.targetContractId, expectedStatus, nextStatus],
    );
    const row = res.rows[0];
    if (!row) {
      throw new CheckpointConflictError(
        `Checkpoint status CAS failed: expected ${expectedStatus} -> ${nextStatus}`,
      );
    }
    return mapCheckpointRow(row);
  });
}

function collectOrderedAffectedVaultIds(
  stream: MonitoredStreamDescriptor,
  events: readonly DecodedChainEvent[],
): readonly string[] {
  if (events.length === 0) {
    return [];
  }
  const vaultIds = new Set<string>([stream.vaultId]);
  return [...vaultIds].sort((a, b) => a.localeCompare(b));
}

function pageContainsVaultMutatingEvent(events: readonly DecodedChainEvent[]): boolean {
  return events.some(
    (ev) =>
      ev.eventType === 'clawback' ||
      ev.eventType === 'wflow_pause' ||
      ev.eventType === 'wflow_sweep' ||
      ev.eventType === 'wflow_rescue',
  );
}

/**
 * Atomically commit a fully decoded RPC page of events, derived deposits, vault state effects,
 * and checkpoint compare-and-swap advancement in ONE PostgreSQL transaction.
 *
 * Mandatory Safeguards:
 * - Must be invoked on the PoolClient already holding pg_try_advisory_lock(deriveStreamLockKey).
 * - Enforces canonical lock order (DIFF-01): acquires parent `vaults` row lock(s) in deterministic
 *   vault_id order BEFORE `indexer_checkpoints FOR UPDATE` whenever events will update `vaults`
 *   (`FOR NO KEY UPDATE`) or insert FK-referencing rows into `chain_events`/`deposits`
 *   (`FOR KEY SHARE`), eliminating deadlocks with `recordControlledOperatorVaultResume()` and
 *   migration 0006's `trg_vaults_block_resume_while_backfilling`.
 * - Verifies expected persisted checkpoint inside the transaction (FOR UPDATE + full CAS WHERE)
 *   and rolls back completely on any mismatch (never relies on SQL GREATEST alone).
 * - Never marks a competing submitted batch FAILED_TERMINAL or unlinks its deposits on wflow_rescue;
 *   transitions competing batch to RECONCILIATION_REQUIRED and halts the vault fail-closed.
 */
export async function commitIndexedPage(
  client: PoolClient,
  params: IndexedPageCommitParams,
): Promise<IndexedPageCommitResult> {
  const {
    stream,
    expectedCheckpoint,
    rpcProviderId,
    events,
    rawPayloadsByEventId,
    nextCursor,
    nextProcessedLedger,
    nextEventId,
    observedChainLedger,
    allowedCheckpointStatuses = ['RUNNING'],
    beforeCommitHook,
  } = params;

  if (nextProcessedLedger < expectedCheckpoint.lastProcessedLedger) {
    throw new InvariantViolationError(
      `Checkpoint regression forbidden: nextProcessedLedger (${nextProcessedLedger.toString(10)}) < expected (${expectedCheckpoint.lastProcessedLedger.toString(10)})`,
    );
  }

  const affectedVaultIds = collectOrderedAffectedVaultIds(stream, events);
  const hasVaultMutation = pageContainsVaultMutatingEvent(events);

  return withClientTransaction(client, async (tx) => {
    // 0. Canonical lock order (DIFF-01): lock affected parent vault row(s) in deterministic
    //    vault_id order BEFORE locking indexer_checkpoints FOR UPDATE.
    //    - Vault-mutating events (clawback, wflow_pause, wflow_sweep, wflow_rescue): FOR NO KEY UPDATE
    //      (matches subsequent UPDATE vaults without lock upgrade and serializes with FOR UPDATE).
    //    - Non-vault-mutating events (transfer, mint): FOR KEY SHARE (matches subsequent FK check
    //      on chain_events/deposits inserts without blocking concurrent transfers on other streams,
    //      while still serializing cleanly ahead of FOR UPDATE on vaults).
    //    - Empty pages (events.length === 0): skip vault lock entirely (no vaults touch or FK insert).
    if (affectedVaultIds.length > 0) {
      await tx.query(
        hasVaultMutation
          ? `SELECT vault_id
             FROM vaults
             WHERE vault_id = ANY($1::uuid[])
             ORDER BY vault_id ASC
             FOR NO KEY UPDATE`
          : `SELECT vault_id
             FROM vaults
             WHERE vault_id = ANY($1::uuid[])
             ORDER BY vault_id ASC
             FOR KEY SHARE`,
        [affectedVaultIds],
      );
    }

    // 1. Lock and verify expected persisted checkpoint inside TX (Compare-and-Swap pre-check)
    const lockRes = await tx.query<RawCheckpointRow>(
      `SELECT vault_id, stream_kind, target_contract_id, filter_fingerprint,
              rpc_provider_id, last_cursor, last_processed_ledger, last_event_id,
              last_chain_ledger, last_poll_at, status, last_error
       FROM indexer_checkpoints
       WHERE vault_id = $1 AND stream_kind = $2 AND target_contract_id = $3
       FOR UPDATE`,
      [stream.vaultId, stream.streamKind, stream.targetContractId],
    );
    const lockedRow = lockRes.rows[0];
    if (!lockedRow) {
      throw new CheckpointConflictError('Checkpoint row missing inside atomic page commit');
    }
    const locked = mapCheckpointRow(lockedRow);

    if (!allowedCheckpointStatuses.includes(locked.status)) {
      throw new CheckpointConflictError(
        `Checkpoint status "${locked.status}" is not in allowed set [${allowedCheckpointStatuses.join(', ')}]`,
      );
    }
    if (
      locked.status !== expectedCheckpoint.status ||
      locked.filterFingerprint !== expectedCheckpoint.filterFingerprint ||
      locked.lastProcessedLedger !== expectedCheckpoint.lastProcessedLedger ||
      locked.lastCursor !== expectedCheckpoint.lastCursor ||
      locked.lastEventId !== expectedCheckpoint.lastEventId
    ) {
      throw new CheckpointConflictError(
        'Persisted checkpoint changed concurrently before page commit; rolling back entire page',
      );
    }

    // Load deposit_addresses lookup cache once per page for SAC_TOKEN streams
    const muxedIdSet = new Set<string>();
    for (const ev of events) {
      if (ev.streamKind === 'SAC_TOKEN' && ev.eventType === 'transfer' && ev.toMuxedId !== null) {
        muxedIdSet.add(ev.toMuxedId.toString(10));
      }
    }
    const addressMap = new Map<string, DepositAddressLookup>();
    if (muxedIdSet.size > 0) {
      const addrRes = await tx.query<{
        id: string;
        customer_id: string;
        muxed_id: string;
        status: 'ACTIVE' | 'DISABLED';
      }>(
        `SELECT id, customer_id, muxed_id, status
         FROM deposit_addresses
         WHERE vault_id = $1 AND muxed_id = ANY($2::numeric[])`,
        [stream.vaultId, [...muxedIdSet]],
      );
      for (const row of addrRes.rows) {
        addressMap.set(row.muxed_id, {
          id: row.id,
          customerId: row.customer_id,
          status: row.status,
        });
      }
    }

    let insertedEventCount = 0;
    let duplicateEventCount = 0;
    let insertedDepositCount = 0;
    const haltedVaultReasons: string[] = [];
    const nonceConflictBatchIds: string[] = [];

    // 2. Insert decoded events and apply deterministic side effects for newly inserted events only
    for (const ev of events) {
      const rawPayload = rawPayloadsByEventId.get(ev.eventId) ?? {};
      const fromAddress =
        ev.eventType === 'transfer'
          ? ev.from
          : ev.eventType === 'clawback'
            ? ev.from
            : ev.eventType === 'wflow_sweep' || ev.eventType === 'wflow_rescue'
              ? stream.vaultContractId
              : ev.eventType === 'wflow_pause'
                ? ev.caller
                : null;
      const toAddress =
        ev.eventType === 'transfer' || ev.eventType === 'mint'
          ? ev.to
          : ev.eventType === 'wflow_sweep' || ev.eventType === 'wflow_rescue'
            ? ev.destination
            : null;
      const assetDescriptor =
        ev.streamKind === 'SAC_TOKEN' ? ev.assetDescriptor : null;
      const amountStroops =
        ev.eventType === 'wflow_pause' ? null : ev.amount.toString(10);
      const toMuxedId =
        ev.eventType === 'transfer' || ev.eventType === 'mint'
          ? ev.toMuxedId !== null
            ? ev.toMuxedId.toString(10)
            : null
          : null;
      const sweepId =
        ev.eventType === 'wflow_sweep' || ev.eventType === 'wflow_rescue' ? ev.sweepId : null;
      const sweepNonce =
        ev.eventType === 'wflow_sweep' || ev.eventType === 'wflow_rescue'
          ? ev.nonce.toString(10)
          : null;
      const tokenContractId =
        ev.streamKind === 'SAC_TOKEN'
          ? ev.contractId
          : ev.eventType === 'wflow_sweep' || ev.eventType === 'wflow_rescue'
            ? ev.token
            : null;
      const pausedState = ev.eventType === 'wflow_pause' ? ev.paused : null;

      const insertRes = await tx.query<{ event_id: string }>(
        `INSERT INTO chain_events (
           event_id, vault_id, stream_kind, contract_id, event_type,
           ledger, ledger_closed_at, tx_hash, from_address, to_address,
           asset_descriptor, amount_stroops, to_muxed_id, sweep_id, sweep_nonce,
           token_contract_id, paused_state, raw_payload
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7::timestamptz, $8, $9, $10,
           $11, $12::numeric, $13::numeric, $14, $15::numeric,
           $16, $17, $18::jsonb
         )
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [
          ev.eventId,
          stream.vaultId,
          ev.streamKind,
          ev.contractId,
          ev.eventType,
          ev.ledger.toString(10),
          ev.ledgerClosedAt,
          ev.txHash,
          fromAddress,
          toAddress,
          assetDescriptor,
          amountStroops,
          toMuxedId,
          sweepId,
          sweepNonce,
          tokenContractId,
          pausedState,
          JSON.stringify(rawPayload),
        ],
      );

      if (insertRes.rowCount === 0) {
        duplicateEventCount += 1;
        continue;
      }
      insertedEventCount += 1;

      // Side effects for newly inserted events
      if (ev.eventType === 'transfer' || ev.eventType === 'mint') {
        const outcome = attributeIncomingSacEvent({
          event: ev,
          networkPassphrase: stream.networkPassphrase,
          vaultId: stream.vaultId,
          lookupDepositAddress: (muxedId: U64) => addressMap.get(muxedId.toString(10)) ?? null,
        });

        if (outcome.kind === 'DEPOSIT') {
          const dep = outcome.deposit;
          const depRes = await tx.query<{ deposit_id: string }>(
            `INSERT INTO deposits (
               deposit_id, event_id, vault_id, sac_contract_id, classification,
               customer_id, deposit_address_id, to_muxed_id, amount_stroops,
               status, sweep_batch_id, ledger, tx_hash, resolution_note
             ) VALUES (
               $1, $2, $3, $4, $5,
               $6, $7, $8::numeric, $9::numeric,
               $10, NULL, $11, $12, NULL
             )
             ON CONFLICT (event_id) DO NOTHING
             RETURNING deposit_id`,
            [
              dep.depositId,
              dep.eventId,
              dep.vaultId,
              dep.sacContractId,
              dep.classification,
              dep.customerId,
              dep.depositAddressId,
              dep.toMuxedId !== null ? dep.toMuxedId.toString(10) : null,
              dep.amountStroops.toString(10),
              dep.status,
              dep.ledger.toString(10),
              dep.txHash,
            ],
          );
          if ((depRes.rowCount ?? 0) > 0) {
            insertedDepositCount += 1;
          }
        }
      } else if (ev.eventType === 'clawback') {
        // Requirement C & Safeguard 2: Preserve historical deposits immutably,
        // halt the vault immediately, and require on-chain SAC balance reconciliation before resuming.
        await tx.query(
          `UPDATE vaults
           SET status = 'HALTED',
               halt_reason = 'CLAWBACK_HALTED',
               halted_at = now(),
               halt_seq = nextval('wflow_security_event_seq'),
               updated_at = now()
           WHERE vault_id = $1 AND status <> 'RETIRED'`,
          [stream.vaultId],
        );
        haltedVaultReasons.push('CLAWBACK_HALTED');
        await appendSystemAuditLog(tx, 'VAULT_HALTED_CLAWBACK', 'vault', stream.vaultId, {
          eventId: ev.eventId,
          sacContractId: ev.contractId,
          amountStroops: ev.amount.toString(10),
          ledger: ev.ledger.toString(10),
          txHash: ev.txHash,
        });
      } else if (ev.eventType === 'wflow_pause') {
        // Deterministic (ledger, event_id) monotonic guard:
        // Stellar RPC event IDs are zero-padded `<toid>-<index>`, so ordering by
        // (ledger DESC, event_id DESC) deterministically breaks ties even within the same ledger
        // and prevents older backfilled pause events from overwriting newer on-chain state.
        const latestPauseRes = await tx.query<{ ledger: string; event_id: string }>(
          `SELECT ledger, event_id
           FROM chain_events
           WHERE vault_id = $1 AND event_type = 'wflow_pause'
           ORDER BY ledger DESC, event_id DESC
           LIMIT 1`,
          [stream.vaultId],
        );
        const latestPause = latestPauseRes.rows[0];
        const latestPauseLedger = latestPause ? parseLedgerSeq(latestPause.ledger) : ev.ledger;
        const isLatestPause =
          !latestPause ||
          ev.ledger > latestPauseLedger ||
          (ev.ledger === latestPauseLedger && ev.eventId >= latestPause.event_id);
        if (isLatestPause) {
          await tx.query(
            `UPDATE vaults
             SET paused_on_chain = $2,
                 updated_at = now()
             WHERE vault_id = $1`,
            [stream.vaultId, ev.paused],
          );
        }
        await appendSystemAuditLog(tx, 'VAULT_ONCHAIN_PAUSE_CHANGED', 'vault', stream.vaultId, {
          eventId: ev.eventId,
          caller: ev.caller,
          paused: ev.paused,
          ledger: ev.ledger.toString(10),
          txHash: ev.txHash,
        });
      } else if (ev.eventType === 'wflow_sweep' || ev.eventType === 'wflow_rescue') {
        // Requirement A & F-06: Vault-scoped sweep_id lookup with full attribute parity enforcement
        const matchBySweepId = await tx.query<{
          sweep_batch_id: string;
          sac_contract_id: string;
          destination_address: string;
          expected_nonce: string;
          amount_stroops: string;
          is_rescue: boolean;
          state: string;
        }>(
          `SELECT sweep_batch_id, sac_contract_id, destination_address,
                  expected_nonce, amount_stroops, is_rescue, state
           FROM sweep_batches
           WHERE vault_id = $1 AND sweep_id = $2
           FOR UPDATE`,
          [stream.vaultId, ev.sweepId],
        );

        const matchedRow = matchBySweepId.rows[0];
        if (matchedRow) {
          const expectedIsRescue = ev.eventType === 'wflow_rescue';
          const mismatches: string[] = [];
          if (matchedRow.sac_contract_id.trim() !== ev.token) {
            mismatches.push(`token(db=${matchedRow.sac_contract_id.trim()},chain=${ev.token})`);
          }
          if (matchedRow.destination_address.trim() !== ev.destination) {
            mismatches.push(
              `destination(db=${matchedRow.destination_address.trim()},chain=${ev.destination})`,
            );
          }
          if (parseU64(matchedRow.expected_nonce) !== ev.nonce) {
            mismatches.push(
              `nonce(db=${matchedRow.expected_nonce},chain=${ev.nonce.toString(10)})`,
            );
          }
          if (parsePositiveI128(matchedRow.amount_stroops) !== ev.amount) {
            mismatches.push(
              `amount(db=${matchedRow.amount_stroops},chain=${ev.amount.toString(10)})`,
            );
          }
          if (matchedRow.is_rescue !== expectedIsRescue) {
            mismatches.push(`is_rescue(db=${String(matchedRow.is_rescue)},chain=${String(expectedIsRescue)})`);
          }

          if (mismatches.length > 0) {
            // F-06: Never auto-confirm a local batch or mark deposits SWEPT when on-chain attributes diverge.
            await tx.query(
              `UPDATE sweep_batches
               SET state = 'RECONCILIATION_REQUIRED',
                   error_code = 'SWEEP_EVENT_ATTRIBUTE_MISMATCH',
                   error_detail = $2,
                   updated_at = now()
               WHERE sweep_batch_id = $1`,
              [
                matchedRow.sweep_batch_id,
                `On-chain ${ev.eventType} event_id=${ev.eventId} mismatched local batch: ${mismatches.join('; ')}`,
              ],
            );
            nonceConflictBatchIds.push(matchedRow.sweep_batch_id);
            await tx.query(
              `UPDATE vaults
               SET status = 'HALTED',
                   halt_reason = 'SWEEP_ATTRIBUTE_MISMATCH_RECONCILIATION_REQUIRED',
                   halted_at = now(),
                   halt_seq = nextval('wflow_security_event_seq'),
                   updated_at = now()
               WHERE vault_id = $1 AND status <> 'RETIRED'`,
              [stream.vaultId],
            );
            haltedVaultReasons.push('SWEEP_ATTRIBUTE_MISMATCH_RECONCILIATION_REQUIRED');
            await appendSystemAuditLog(
              tx,
              'VAULT_HALTED_SWEEP_ATTRIBUTE_MISMATCH',
              'vault',
              stream.vaultId,
              {
                sweepBatchId: matchedRow.sweep_batch_id,
                sweepId: ev.sweepId,
                eventId: ev.eventId,
                mismatches,
                ledger: ev.ledger.toString(10),
                txHash: ev.txHash,
              },
            );
          } else if (matchedRow.state !== 'CONFIRMED') {
            await tx.query(
              `UPDATE sweep_batches
               SET state = 'CONFIRMED',
                   confirmed_ledger = $2,
                   vault_event_id = $3,
                   tx_hash = COALESCE(tx_hash, $4),
                   updated_at = now()
               WHERE sweep_batch_id = $1`,
              [matchedRow.sweep_batch_id, ev.ledger.toString(10), ev.eventId, ev.txHash],
            );
            await tx.query(
              `UPDATE deposits
               SET status = 'SWEPT',
                   updated_at = now()
               WHERE sweep_batch_id = $1 AND status = 'SWEEP_QUEUED'`,
              [matchedRow.sweep_batch_id],
            );
          } else {
            await tx.query(
              `UPDATE sweep_batches
               SET vault_event_id = COALESCE(vault_event_id, $2),
                   updated_at = now()
               WHERE sweep_batch_id = $1`,
              [matchedRow.sweep_batch_id, ev.eventId],
            );
          }
        } else {
          // F-06: Check for cross-vault sweep_id collision before nonce lookup or reconstruction
          const crossVaultRes = await tx.query<{ sweep_batch_id: string; vault_id: string }>(
            `SELECT sweep_batch_id, vault_id
             FROM sweep_batches
             WHERE sweep_id = $1 AND vault_id <> $2
             LIMIT 1`,
            [ev.sweepId, stream.vaultId],
          );
          const crossVaultMatch = crossVaultRes.rows[0];
          if (crossVaultMatch) {
            await tx.query(
              `UPDATE vaults
               SET status = 'HALTED',
                   halt_reason = 'CROSS_VAULT_SWEEP_ID_COLLISION',
                   halted_at = now(),
                   halt_seq = nextval('wflow_security_event_seq'),
                   updated_at = now()
               WHERE vault_id = $1 AND status <> 'RETIRED'`,
              [stream.vaultId],
            );
            haltedVaultReasons.push('CROSS_VAULT_SWEEP_ID_COLLISION');
            await appendSystemAuditLog(
              tx,
              'VAULT_HALTED_CROSS_VAULT_SWEEP_ID_COLLISION',
              'vault',
              stream.vaultId,
              {
                foreignVaultId: crossVaultMatch.vault_id,
                foreignSweepBatchId: crossVaultMatch.sweep_batch_id,
                sweepId: ev.sweepId,
                eventId: ev.eventId,
                nonce: ev.nonce.toString(10),
                ledger: ev.ledger.toString(10),
                txHash: ev.txHash,
              },
            );
            continue;
          }

          // Check whether any active local sweep_batch occupies (vault_id, expected_nonce = ev.nonce)
          const activeNonceRes = await tx.query<{
            sweep_batch_id: string;
            sweep_id: string;
            state: string;
          }>(
            `SELECT sweep_batch_id, sweep_id, state
             FROM sweep_batches
             WHERE vault_id = $1
               AND expected_nonce = $2::numeric
               AND state IN ('PREPARING', 'SUBMITTING', 'SUBMITTED', 'CONFIRMED', 'RECONCILIATION_REQUIRED')
             FOR UPDATE`,
            [stream.vaultId, ev.nonce.toString(10)],
          );

          const competing = activeNonceRes.rows[0];
          if (competing) {
            // MANDATORY REQUIREMENT A:
            // NEVER mark a competing local batch FAILED_TERMINAL and NEVER unlink SWEEP_QUEUED deposits
            // solely from observing a rescue/sweep event. Halt the vault and force full reconciliation.
            if (competing.state !== 'CONFIRMED' && competing.state !== 'RECONCILIATION_REQUIRED') {
              await tx.query(
                `UPDATE sweep_batches
                 SET state = 'RECONCILIATION_REQUIRED',
                     error_code = 'COMPETING_ONCHAIN_NONCE_EVENT',
                     error_detail = $2,
                     updated_at = now()
                 WHERE sweep_batch_id = $1`,
                [
                  competing.sweep_batch_id,
                  `Competing ${ev.eventType} event_id=${ev.eventId} sweep_id=${ev.sweepId} observed at nonce=${ev.nonce.toString(10)}`,
                ],
              );
            }
            nonceConflictBatchIds.push(competing.sweep_batch_id);

            await tx.query(
              `UPDATE vaults
               SET status = 'HALTED',
                   halt_reason = 'NONCE_CONFLICT_RECONCILIATION_REQUIRED',
                   halted_at = now(),
                   halt_seq = nextval('wflow_security_event_seq'),
                   updated_at = now()
               WHERE vault_id = $1 AND status <> 'RETIRED'`,
              [stream.vaultId],
            );
            haltedVaultReasons.push('NONCE_CONFLICT_RECONCILIATION_REQUIRED');
            await appendSystemAuditLog(tx, 'VAULT_HALTED_NONCE_CONFLICT', 'vault', stream.vaultId, {
              localSweepBatchId: competing.sweep_batch_id,
              localSweepId: competing.sweep_id,
              localPreviousState: competing.state,
              onChainEventId: ev.eventId,
              onChainEventType: ev.eventType,
              onChainSweepId: ev.sweepId,
              nonce: ev.nonce.toString(10),
              ledger: ev.ledger.toString(10),
              txHash: ev.txHash,
            });
          } else {
            // No competing local batch occupies this nonce -> safe to materialize chain-confirmed row
            const reconstructedBatchId = crypto.randomUUID();
            const isRescue = ev.eventType === 'wflow_rescue';
            await tx.query(
              `INSERT INTO sweep_batches (
                 sweep_batch_id, vault_id, sac_contract_id, destination_address,
                 expected_nonce, sweep_id, amount_stroops, is_rescue,
                 reconstructed_from_chain, state, tx_hash, confirmed_ledger, vault_event_id
               ) VALUES (
                 $1, $2, $3, $4,
                 $5::numeric, $6, $7::numeric, $8,
                 TRUE, 'CONFIRMED', $9, $10, $11
               )`,
              [
                reconstructedBatchId,
                stream.vaultId,
                ev.token,
                ev.destination,
                ev.nonce.toString(10),
                ev.sweepId,
                ev.amount.toString(10),
                isRescue,
                ev.txHash,
                ev.ledger.toString(10),
                ev.eventId,
              ],
            );

            if (isRescue) {
              await appendSystemAuditLog(
                tx,
                'OUT_OF_BAND_RESCUE_INDEXED',
                'sweep_batch',
                reconstructedBatchId,
                {
                  eventId: ev.eventId,
                  sweepId: ev.sweepId,
                  nonce: ev.nonce.toString(10),
                  token: ev.token,
                  destination: ev.destination,
                  amountStroops: ev.amount.toString(10),
                  ledger: ev.ledger.toString(10),
                  txHash: ev.txHash,
                },
              );
            } else {
              // Unmatched wflow_sweep (e.g., post-restore gap) -> auto-halt vault to prevent double-sweeping
              await tx.query(
                `UPDATE vaults
                 SET status = 'HALTED',
                     halt_reason = 'POST_RESTORE_SWEEP_RECONCILIATION_REQUIRED',
                     halted_at = now(),
                     halt_seq = nextval('wflow_security_event_seq'),
                     updated_at = now()
                 WHERE vault_id = $1 AND status <> 'RETIRED'`,
                [stream.vaultId],
              );
              haltedVaultReasons.push('POST_RESTORE_SWEEP_RECONCILIATION_REQUIRED');
              await appendSystemAuditLog(
                tx,
                'VAULT_HALTED_POST_RESTORE_SWEEP',
                'vault',
                stream.vaultId,
                {
                  reconstructedSweepBatchId: reconstructedBatchId,
                  eventId: ev.eventId,
                  sweepId: ev.sweepId,
                  nonce: ev.nonce.toString(10),
                  amountStroops: ev.amount.toString(10),
                  ledger: ev.ledger.toString(10),
                  txHash: ev.txHash,
                },
              );
            }
          }
        }
      }
    }

    // 3. Compare-and-Swap checkpoint update (strict predicate + non-regression guard)
    const casRes = await tx.query<RawCheckpointRow>(
      `UPDATE indexer_checkpoints
       SET rpc_provider_id = $4,
           last_cursor = $5,
           last_processed_ledger = $6,
           last_event_id = $7,
           last_chain_ledger = GREATEST(COALESCE(last_chain_ledger, 0), $8::bigint),
           last_poll_at = now(),
           last_error = NULL,
           updated_at = now()
       WHERE vault_id = $1
         AND stream_kind = $2
         AND target_contract_id = $3
         AND status = $9
         AND filter_fingerprint = $10
         AND last_processed_ledger = $11
         AND last_cursor IS NOT DISTINCT FROM $12
         AND last_event_id IS NOT DISTINCT FROM $13
       RETURNING vault_id, stream_kind, target_contract_id, filter_fingerprint,
                 rpc_provider_id, last_cursor, last_processed_ledger, last_event_id,
                 last_chain_ledger, last_poll_at, status, last_error`,
      [
        stream.vaultId,
        stream.streamKind,
        stream.targetContractId,
        rpcProviderId,
        nextCursor,
        nextProcessedLedger.toString(10),
        nextEventId,
        observedChainLedger.toString(10),
        expectedCheckpoint.status,
        expectedCheckpoint.filterFingerprint,
        expectedCheckpoint.lastProcessedLedger.toString(10),
        expectedCheckpoint.lastCursor,
        expectedCheckpoint.lastEventId,
      ],
    );

    const updatedRow = casRes.rows[0];
    if (casRes.rowCount !== 1 || !updatedRow) {
      throw new CheckpointConflictError(
        'Checkpoint compare-and-swap UPDATE matched 0 rows; rolling back entire page',
      );
    }

    if (beforeCommitHook) {
      await beforeCommitHook(tx);
    }

    return {
      insertedEventCount,
      duplicateEventCount,
      insertedDepositCount,
      haltedVaultReasons,
      nonceConflictBatchIds,
      updatedCheckpoint: mapCheckpointRow(updatedRow),
    };
  });
}

/**
 * Compute exact bigint token accounting summary from indexed PostgreSQL records.
 * Explicitly returns conservativeNetAvailableEstimate as a conservative accounting estimate ONLY;
 * actual on-chain SAC balance reconciliation is required before settlement eligibility can resume.
 */
export async function getTokenAccountingSummary(
  queryable: Pool | PoolClient,
  vaultId: string,
  sacContractId: ContractId,
): Promise<TokenAccountingSummary> {
  const depRes = await queryable.query<{
    attributed_in: string;
    unattributed_in: string;
    other_in: string;
    confirmed_unswept_attributed: string;
  }>(
    `SELECT
       COALESCE(SUM(CASE WHEN classification IN ('ATTRIBUTED', 'DISABLED_ADDRESS_DEPOSIT') THEN amount_stroops ELSE 0 END), 0) AS attributed_in,
       COALESCE(SUM(CASE WHEN classification IN ('UNATTRIBUTED_NO_MUXED_ID', 'UNATTRIBUTED_UNKNOWN_ID') THEN amount_stroops ELSE 0 END), 0) AS unattributed_in,
       COALESCE(SUM(CASE WHEN classification = 'OTHER_INCOMING_CREDIT' THEN amount_stroops ELSE 0 END), 0) AS other_in,
       COALESCE(SUM(CASE WHEN classification = 'ATTRIBUTED' AND status = 'CONFIRMED' AND sweep_batch_id IS NULL THEN amount_stroops ELSE 0 END), 0) AS confirmed_unswept_attributed
     FROM deposits
     WHERE vault_id = $1 AND sac_contract_id = $2`,
    [vaultId, sacContractId],
  );

  const evRes = await queryable.query<{
    swept_out: string;
    rescued_out: string;
    clawback_out: string;
  }>(
    `SELECT
       COALESCE(SUM(CASE WHEN event_type = 'wflow_sweep' THEN amount_stroops ELSE 0 END), 0) AS swept_out,
       COALESCE(SUM(CASE WHEN event_type = 'wflow_rescue' THEN amount_stroops ELSE 0 END), 0) AS rescued_out,
       COALESCE(SUM(CASE WHEN event_type = 'clawback' THEN amount_stroops ELSE 0 END), 0) AS clawback_out
     FROM chain_events
     WHERE vault_id = $1 AND token_contract_id = $2`,
    [vaultId, sacContractId],
  );

  const d = depRes.rows[0];
  const e = evRes.rows[0];

  const attributedIn = parseNonNegativeI128(d?.attributed_in ?? '0');
  const unattributedIn = parseNonNegativeI128(d?.unattributed_in ?? '0');
  const otherIn = parseNonNegativeI128(d?.other_in ?? '0');
  const confirmedUnsweptAttributed = parseNonNegativeI128(d?.confirmed_unswept_attributed ?? '0');
  const sweptOut = parseNonNegativeI128(e?.swept_out ?? '0');
  const rescuedOut = parseNonNegativeI128(e?.rescued_out ?? '0');
  const clawbackOut = parseNonNegativeI128(e?.clawback_out ?? '0');

  const rawNet =
    confirmedUnsweptAttributed > clawbackOut ? confirmedUnsweptAttributed - clawbackOut : 0n;
  const conservativeNetAvailableEstimate = parseNonNegativeI128(rawNet);

  return {
    vaultId,
    sacContractId,
    attributedIn,
    unattributedIn,
    otherIn,
    sweptOut,
    rescuedOut,
    clawbackOut,
    confirmedUnsweptAttributed,
    conservativeNetAvailableEstimate,
  };
}
