import type { AccountAddress, ContractId, HexSha256, StellarAddress, WAddress } from './addresses.js';
import type {
  DecimalI128String,
  DecimalU64String,
  I128,
  LedgerSeq,
  NonNegativeI128,
  NonZeroU64,
  PositiveI128,
  U64,
} from './numeric.js';
import { formatI128, formatLedgerSeq, formatU64 } from './numeric.js';

declare const eventIdBrand: unique symbol;
export type EventId = string & { readonly [eventIdBrand]: 'EventId' };

// --- Immutable WFlowVault v1 Constants (mirrors contracts/wflow-vault/src/types.rs) ---
export const VAULT_PROTOCOL_TAG = 'WFLOWVLT';
export const VAULT_VERSION = 1;
export const MAX_ALLOWED_TOKENS = 16;
export const MAX_ALLOWED_DESTINATIONS = 16;
export const LEDGERS_PER_DAY_APPROX = 17_280;

export enum VaultErrorCode {
  AlreadyInitialized = 1,
  NotInitialized = 2,
  Unauthorized = 3,
  VaultPaused = 4,
  InvalidAmount = 5,
  InvalidConfig = 6,
  TokenNotAllowed = 7,
  DestinationNotAllowed = 8,
  SelfDestinationNotAllowed = 9,
  TokenAllowlistFull = 10,
  DestinationAllowlistFull = 11,
  ExceedsSingleSweepLimit = 12,
  ExceedsWindowLimit = 13,
  InvalidNonce = 14,
  SweepIdAlreadyUsed = 15,
  InsufficientVaultBalance = 16,
  ArithmeticOverflow = 17,
  NoPendingAdmin = 18,
  SelfRoleNotAllowed = 19,
}

// --- Schema-Aligned Domain Enums (1:1 with db/migrations/0001_init.sql) ---
export const VAULT_STATUSES = [
  'PENDING_ACTIVATION',
  'ACTIVE',
  'PAUSED',
  'HALTED',
  'RETIRED',
] as const;
export type VaultStatus = (typeof VAULT_STATUSES)[number];

export const CUSTOMER_STATUSES = ['ACTIVE', 'SUSPENDED'] as const;
export type CustomerStatus = (typeof CUSTOMER_STATUSES)[number];

export const DEPOSIT_ADDRESS_STATUSES = ['ACTIVE', 'DISABLED'] as const;
export type DepositAddressStatus = (typeof DEPOSIT_ADDRESS_STATUSES)[number];

export const STREAM_KINDS = ['SAC_TOKEN', 'VAULT_CONTRACT'] as const;
export type StreamKind = (typeof STREAM_KINDS)[number];

export const CHECKPOINT_STATUSES = [
  'RUNNING',
  'RETENTION_GAP_HALTED',
  'BACKFILLING',
  'ERROR_HALTED',
] as const;
export type CheckpointStatus = (typeof CHECKPOINT_STATUSES)[number];

export const CHAIN_EVENT_TYPES = [
  'transfer',
  'mint',
  'clawback',
  'wflow_sweep',
  'wflow_rescue',
  'wflow_pause',
] as const;
export type ChainEventType = (typeof CHAIN_EVENT_TYPES)[number];

export const DEPOSIT_CLASSIFICATIONS = [
  'ATTRIBUTED',
  'DISABLED_ADDRESS_DEPOSIT',
  'UNATTRIBUTED_NO_MUXED_ID',
  'UNATTRIBUTED_UNKNOWN_ID',
  'OTHER_INCOMING_CREDIT',
] as const;
export type DepositClassification = (typeof DEPOSIT_CLASSIFICATIONS)[number];

export const DEPOSIT_STATUSES = [
  'CONFIRMED',
  'QUARANTINED',
  'SWEEP_QUEUED',
  'SWEPT',
  'MANUALLY_RESOLVED',
] as const;
export type DepositStatus = (typeof DEPOSIT_STATUSES)[number];

export const SWEEP_BATCH_STATES = [
  'PREPARING',
  'SUBMITTING',
  'SUBMITTED',
  'CONFIRMED',
  'FAILED_RETRYABLE',
  'FAILED_TERMINAL',
  'RECONCILIATION_REQUIRED',
] as const;
export type SweepBatchState = (typeof SWEEP_BATCH_STATES)[number];

export const RECONCILIATION_STATUSES = [
  'MATCH',
  'DRIFT_HALTED',
  'WASM_MISMATCH_HALTED',
] as const;
export type ReconciliationStatus = (typeof RECONCILIATION_STATUSES)[number];

export const SWEEP_ATTEMPT_PHASES = [
  'PREPARING',
  'SIMULATE',
  'SUBMITTING',
  'SUBMIT',
  'POLL',
  'RECONCILE',
  'CONFIRMED',
  'FAILED',
] as const;
export type SweepAttemptPhase = (typeof SWEEP_ATTEMPT_PHASES)[number];

export const API_KEY_ROLES = ['provisioner', 'reader', 'operator'] as const;
export type ApiKeyRole = (typeof API_KEY_ROLES)[number];

// --- Core Domain Entities (Exact bigint internally) ---
export interface VaultEntity {
  readonly vaultId: string;
  readonly networkPassphrase: string;
  readonly contractId: ContractId;
  readonly expectedWasmHash: HexSha256;
  readonly status: VaultStatus;
  readonly haltReason: string | null;
  readonly adminAddress: StellarAddress;
  readonly sweeperAddress: StellarAddress;
  readonly pauserAddress: StellarAddress;
  readonly activationSweepTxHash: HexSha256 | null;
  readonly openingLedger: LedgerSeq;
  readonly pausedOnChain: boolean;
  readonly lastVerifiedWasmHash: HexSha256 | null;
  readonly lastHealthCheckAt: Date | null;
}

export interface VaultTokenEntity {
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
}

export interface VaultDestinationEntity {
  readonly id: string;
  readonly vaultId: string;
  readonly destinationAddress: StellarAddress;
  readonly label: string;
  readonly enabled: boolean;
}

export interface CustomerEntity {
  readonly customerId: string;
  readonly externalRef: string;
  readonly status: CustomerStatus;
}

export interface DepositAddressEntity {
  readonly id: string;
  readonly vaultId: string;
  readonly customerId: string;
  readonly muxedId: NonZeroU64;
  readonly wAddress: WAddress;
  readonly status: DepositAddressStatus;
}

export interface DepositEntity {
  readonly depositId: string;
  readonly eventId: EventId;
  readonly vaultId: string;
  readonly sacContractId: ContractId;
  readonly classification: DepositClassification;
  readonly customerId: string | null;
  readonly depositAddressId: string | null;
  readonly toMuxedId: U64 | null;
  readonly amountStroops: PositiveI128;
  readonly status: DepositStatus;
  readonly sweepBatchId: string | null;
  readonly ledger: LedgerSeq;
  readonly txHash: HexSha256;
  readonly resolutionNote: string | null;
}

export interface SweepBatchEntity {
  readonly sweepBatchId: string;
  readonly vaultId: string;
  readonly sacContractId: ContractId;
  readonly destinationAddress: StellarAddress;
  readonly destinationId?: string | null;
  readonly networkPassphrase?: string | null;
  readonly vaultContractId?: ContractId | null;
  readonly expectedNonce: U64;
  readonly sweepId: HexSha256;
  readonly amountStroops: PositiveI128;
  readonly isRescue: boolean;
  readonly reconstructedFromChain: boolean;
  readonly state: SweepBatchState;
  readonly txHash: HexSha256 | null;
  readonly signerPublicKey?: AccountAddress | null;
  readonly sourceAccountSeq: string | null;
  readonly timeoutLedger: LedgerSeq | null;
  readonly feeStroops?: U64 | null;
  readonly membershipHash?: HexSha256 | null;
  readonly lastReconciledAt?: Date | null;
  readonly rescueReconciledBy?: string | null;
  readonly rescueReconciliationNote?: string | null;
  readonly rescueReconciliationRunId?: string | null;
  readonly preSweepBalanceStroops?: NonNegativeI128 | null;
  readonly postSweepBalanceStroops?: NonNegativeI128 | null;
  readonly confirmedLedger: LedgerSeq | null;
  readonly vaultEventId: EventId | null;
  readonly errorCode: string | null;
  readonly errorDetail: string | null;
}

export interface SweepBatchDepositMember {
  readonly sweepBatchId: string;
  readonly depositId: string;
  readonly amountStroops: PositiveI128;
  readonly createdAt?: Date;
}

export interface SweepAttemptRecord {
  readonly attemptId: string;
  readonly sweepBatchId: string;
  readonly vaultId: string;
  readonly phase: SweepAttemptPhase;
  readonly outcome: string;
  readonly rpcProviderId: string | null;
  readonly txHash: HexSha256 | null;
  readonly sourceAccountSeq: string | null;
  readonly timeoutLedger: LedgerSeq | null;
  readonly observedChainLedger: LedgerSeq | null;
  readonly observedOnChainNonce: U64 | null;
  readonly vaultErrorCode: number | null;
  readonly feeStroops: U64 | null;
  readonly details: Record<string, unknown>;
  readonly createdAt?: Date;
}

export interface WFlowTokenConfig {
  readonly enabled: boolean;
  readonly maxSingleSweep: PositiveI128;
  readonly windowLedgers: number;
  readonly windowLimit: PositiveI128;
}

export interface WFlowSweepRecord {
  readonly nonce: U64;
  readonly ledger: LedgerSeq;
  readonly token: ContractId;
  readonly destination: StellarAddress;
  readonly amount: PositiveI128;
  readonly isRescue: boolean;
}

export interface WFlowVaultInfo {
  readonly protocolTag: string;
  readonly version: number;
  readonly networkIdHex: HexSha256;
  readonly admin: StellarAddress;
  readonly pendingAdmin: StellarAddress | null;
  readonly sweeper: StellarAddress;
  readonly pauser: StellarAddress;
  readonly paused: boolean;
  readonly sweepNonce: U64;
  readonly tokenCount: number;
  readonly destinationCount: number;
  readonly maxAllowedTokens: number;
  readonly maxAllowedDestinations: number;
}

// --- JSON / API Decimal-String DTOs (Zero JS Number for u64/i128/amounts) ---
export interface DepositDto {
  readonly depositId: string;
  readonly eventId: EventId;
  readonly vaultId: string;
  readonly sacContractId: ContractId;
  readonly classification: DepositClassification;
  readonly customerId: string | null;
  readonly depositAddressId: string | null;
  readonly toMuxedId: DecimalU64String | null;
  readonly amountStroops: DecimalI128String;
  readonly status: DepositStatus;
  readonly sweepBatchId: string | null;
  readonly ledger: string;
  readonly txHash: HexSha256;
  readonly resolutionNote: string | null;
}

export interface SweepBatchDto {
  readonly sweepBatchId: string;
  readonly vaultId: string;
  readonly sacContractId: ContractId;
  readonly destinationAddress: StellarAddress;
  readonly expectedNonce: DecimalU64String;
  readonly sweepId: HexSha256;
  readonly amountStroops: DecimalI128String;
  readonly isRescue: boolean;
  readonly reconstructedFromChain: boolean;
  readonly state: SweepBatchState;
  readonly txHash: HexSha256 | null;
  readonly timeoutLedger: string | null;
  readonly confirmedLedger: string | null;
  readonly vaultEventId: EventId | null;
  readonly errorCode: string | null;
  readonly errorDetail: string | null;
}

export function toDepositDto(deposit: DepositEntity): DepositDto {
  return {
    depositId: deposit.depositId,
    eventId: deposit.eventId,
    vaultId: deposit.vaultId,
    sacContractId: deposit.sacContractId,
    classification: deposit.classification,
    customerId: deposit.customerId,
    depositAddressId: deposit.depositAddressId,
    toMuxedId: deposit.toMuxedId !== null ? formatU64(deposit.toMuxedId) : null,
    amountStroops: formatI128(deposit.amountStroops),
    status: deposit.status,
    sweepBatchId: deposit.sweepBatchId,
    ledger: formatLedgerSeq(deposit.ledger),
    txHash: deposit.txHash,
    resolutionNote: deposit.resolutionNote,
  };
}

export function toSweepBatchDto(batch: SweepBatchEntity): SweepBatchDto {
  return {
    sweepBatchId: batch.sweepBatchId,
    vaultId: batch.vaultId,
    sacContractId: batch.sacContractId,
    destinationAddress: batch.destinationAddress,
    expectedNonce: formatU64(batch.expectedNonce),
    sweepId: batch.sweepId,
    amountStroops: formatI128(batch.amountStroops),
    isRescue: batch.isRescue,
    reconstructedFromChain: batch.reconstructedFromChain,
    state: batch.state,
    txHash: batch.txHash,
    timeoutLedger: batch.timeoutLedger !== null ? formatLedgerSeq(batch.timeoutLedger) : null,
    confirmedLedger: batch.confirmedLedger !== null ? formatLedgerSeq(batch.confirmedLedger) : null,
    vaultEventId: batch.vaultEventId,
    errorCode: batch.errorCode,
    errorDetail: batch.errorDetail,
  };
}

// Re-export AccountAddress for convenience alongside StellarAddress
export type { AccountAddress, ContractId, HexSha256, I128, StellarAddress, WAddress };
