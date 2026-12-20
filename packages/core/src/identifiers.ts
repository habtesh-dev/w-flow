import crypto from 'node:crypto';
import {
  type AccountAddress,
  type ContractId,
  type HexSha256,
  parseAccountAddress,
  parseContractId,
  parseHexSha256,
} from './addresses.js';
import { InvariantViolationError } from './errors.js';
import { type PositiveI128, type U64, parsePositiveI128, parseU64 } from './numeric.js';
import type { EventId, StreamKind } from './types.js';

// Reserved migration advisory lock key from packages/db/src/migrator.ts
const RESERVED_MIGRATION_LOCK_KEY = 6_492_031_847_291_001n;

export interface RpcEventFilterShape {
  readonly type: 'contract' | 'system' | 'diagnostic';
  readonly contractIds: readonly string[];
  readonly topics: readonly (readonly string[])[];
}

export function validateEventId(raw: string): EventId {
  if (typeof raw !== 'string' || raw.length === 0 || raw.trim() !== raw) {
    throw new InvariantViolationError(
      `Event ID must be a non-empty trimmed string, got: "${String(raw)}"`,
    );
  }
  return raw as EventId;
}

function sha256Hex(preimage: string): HexSha256 {
  return parseHexSha256(crypto.createHash('sha256').update(preimage, 'utf8').digest('hex'));
}

function formatDeterministicUuidFromDigest(digest: Uint8Array): string {
  const bytes = Uint8Array.from(digest.subarray(0, 16));
  // RFC 4122 version 5 (name-based deterministic UUID) and variant 10xx
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Derive a deterministic RFC 4122 UUID for a deposit from (networkPassphrase, eventId).
 * Keyed strictly on Stellar RPC's globally unique event.id, never on tx_hash alone.
 */
export function deriveDepositId(networkPassphrase: string, eventId: string | EventId): string {
  if (typeof networkPassphrase !== 'string' || networkPassphrase.trim().length === 0) {
    throw new InvariantViolationError('networkPassphrase must be non-empty');
  }
  const validEventId = validateEventId(eventId);
  const digest = crypto
    .createHash('sha256')
    .update(`wflow:deposit:v1:${networkPassphrase}:${validEventId}`, 'utf8')
    .digest();
  return formatDeterministicUuidFromDigest(digest);
}

/**
 * Derive deterministic nonce-bound 32-byte sweep_id (BytesN<32> lowercase hex)
 * matching Phase 3 Architecture Section 7.1.
 */
export function deriveSweepId(params: {
  readonly vaultContractId: string | ContractId;
  readonly expectedNonce: string | bigint;
  readonly sweepBatchId: string;
}): HexSha256 {
  const vaultContract = parseContractId(params.vaultContractId);
  const nonce: U64 = parseU64(params.expectedNonce);
  if (typeof params.sweepBatchId !== 'string' || params.sweepBatchId.trim().length === 0) {
    throw new InvariantViolationError('sweepBatchId must be a non-empty string');
  }
  return sha256Hex(
    `wflow:sweep:v1:${vaultContract}:${nonce.toString(10)}:${params.sweepBatchId.trim()}`,
  );
}

/**
 * Produce deterministic canonical JSON with recursively sorted object keys.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new InvariantViolationError(`Non-finite number cannot be canonicalized: ${String(value)}`);
    }
    return JSON.stringify(value);
  }
  if (typeof value === 'bigint') {
    throw new InvariantViolationError(
      'Raw bigint cannot be JSON-canonicalized directly; serialize as a canonical decimal string first',
    );
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort((a, b) => a.localeCompare(b));
    const entries = keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(record[k])}`);
    return `{${entries.join(',')}}`;
  }
  throw new InvariantViolationError(`Unsupported value type in canonical JSON: ${typeof value}`);
}

/**
 * Compute deterministic SHA-256 fingerprint of a stream's RPC event filter.
 */
export function computeFilterFingerprint(filter: RpcEventFilterShape): HexSha256 {
  const normalized = {
    type: filter.type,
    contractIds: [...filter.contractIds].sort((a, b) => a.localeCompare(b)),
    topics: filter.topics.map((topicArr) => [...topicArr]),
  };
  return sha256Hex(`wflow:filter:v1:${canonicalizeJson(normalized)}`);
}

/**
 * Compute deterministic SHA-256 request hash for HTTP Idempotency-Key conflict detection.
 */
export function computeRequestHash(method: string, path: string, body: unknown): HexSha256 {
  const normalizedMethod = method.trim().toUpperCase();
  const normalizedPath = path.trim();
  if (normalizedMethod.length === 0 || normalizedPath.length === 0) {
    throw new InvariantViolationError('HTTP method and path must be non-empty');
  }
  return sha256Hex(`wflow:req:v1:${normalizedMethod}:${normalizedPath}:${canonicalizeJson(body ?? null)}`);
}

function digestToSignedInt64LockKey(preimage: string): bigint {
  const digest = crypto.createHash('sha256').update(preimage, 'utf8').digest();
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  let key = view.getBigInt64(0, false);
  if (key === RESERVED_MIGRATION_LOCK_KEY) {
    key ^= 1n;
  }
  return key;
}

/**
 * Deterministic PostgreSQL signed 64-bit advisory lock key for single-writer vault settlement.
 */
export function deriveVaultSettlerLockKey(vaultId: string): bigint {
  if (typeof vaultId !== 'string' || vaultId.trim().length === 0) {
    throw new InvariantViolationError('vaultId must be a non-empty string');
  }
  return digestToSignedInt64LockKey(`wflow:lock:settler:v1:${vaultId.trim()}`);
}

/**
 * Deterministic PostgreSQL signed 64-bit advisory lock key for single-writer per-contract stream indexing.
 */
export function deriveStreamLockKey(
  vaultId: string,
  streamKind: StreamKind,
  targetContractId: string | ContractId,
): bigint {
  if (typeof vaultId !== 'string' || vaultId.trim().length === 0) {
    throw new InvariantViolationError('vaultId must be a non-empty string');
  }
  const validContract = parseContractId(targetContractId);
  return digestToSignedInt64LockKey(
    `wflow:lock:stream:v1:${vaultId.trim()}:${streamKind}:${validContract}`,
  );
}

/**
 * Deterministic PostgreSQL signed 64-bit advisory lock key for serializing source-account
 * sequence usage when multiple vaults share the same Sweeper Stellar account (G...).
 */
export function deriveSignerAccountLockKey(signerPublicKey: string | AccountAddress): bigint {
  const validAccount = parseAccountAddress(signerPublicKey);
  return digestToSignedInt64LockKey(`wflow:lock:signer:v1:${validAccount}`);
}

/**
 * Deterministic PostgreSQL signed 64-bit advisory lock key for single-writer per-vault Keeper checks.
 * Domain-separated from Settler, Indexer stream, Signer, and Migration lock keys.
 */
export function deriveVaultKeeperLockKey(vaultId: string): bigint {
  if (typeof vaultId !== 'string' || vaultId.trim().length === 0) {
    throw new InvariantViolationError('vaultId must be a non-empty string');
  }
  return digestToSignedInt64LockKey(`wflow:lock:keeper:v1:${vaultId.trim()}`);
}

export interface BatchMembershipInput {
  readonly depositId: string;
  readonly amountStroops: PositiveI128 | bigint;
}

/**
 * Compute deterministic SHA-256 commitment over immutable sweep_batch_deposits membership (S-2).
 * Rejects empty lists, duplicate deposit IDs, blank IDs, or non-positive amounts fail-closed.
 */
export function computeBatchMembershipHash(members: readonly BatchMembershipInput[]): HexSha256 {
  if (members.length === 0) {
    throw new InvariantViolationError('Sweep batch membership must contain at least one deposit');
  }
  const normalized: Array<{ depositId: string; amount: string }> = [];
  const seen = new Set<string>();
  for (const m of members) {
    if (typeof m.depositId !== 'string' || m.depositId.trim().length === 0) {
      throw new InvariantViolationError('Batch member depositId must be a non-empty string');
    }
    const id = m.depositId.trim();
    if (seen.has(id)) {
      throw new InvariantViolationError(`Duplicate depositId in sweep batch membership: ${id}`);
    }
    seen.add(id);
    const amt = parsePositiveI128(m.amountStroops);
    normalized.push({ depositId: id, amount: amt.toString(10) });
  }
  normalized.sort((a, b) => a.depositId.localeCompare(b.depositId));
  const canonical = normalized.map((m) => `${m.depositId}:${m.amount}`).join('\n');
  return sha256Hex(`wflow:batch-members:v1:${canonical}`);
}
