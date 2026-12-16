import { Address, scValToNative, xdr } from '@stellar/stellar-sdk';
import {
  type ContractId,
  type HexSha256,
  type StellarAddress,
  parseContractId,
  parseHexSha256,
  parseStellarAddress,
} from './addresses.js';
import { EventDecodeError } from './errors.js';
import { type RpcEventFilterShape, validateEventId } from './identifiers.js';
import {
  type LedgerSeq,
  type PositiveI128,
  type U64,
  parsePositiveI128,
  parseRpcLedgerSeq,
  parseU64,
} from './numeric.js';
import type { EventId } from './types.js';

export interface RawRpcEventInput {
  readonly id: string;
  readonly pagingToken?: string;
  readonly ledger: number;
  readonly ledgerClosedAt: string;
  readonly txHash: string;
  readonly contractId: string | { contractId?: () => string };
  readonly topic: readonly (string | xdr.ScVal)[];
  readonly value: string | xdr.ScVal;
}

interface DecodedEventBase {
  readonly eventId: EventId;
  readonly pagingToken: string;
  readonly ledger: LedgerSeq;
  readonly ledgerClosedAt: string;
  readonly txHash: HexSha256;
  readonly contractId: ContractId;
}

export interface DecodedSacTransferEvent extends DecodedEventBase {
  readonly streamKind: 'SAC_TOKEN';
  readonly eventType: 'transfer';
  readonly from: StellarAddress;
  readonly to: ContractId;
  readonly assetDescriptor: string;
  readonly amount: PositiveI128;
  readonly toMuxedId: U64 | null;
  readonly isMuxed: boolean;
  readonly isSelfTransfer: boolean;
}

export interface DecodedSacMintEvent extends DecodedEventBase {
  readonly streamKind: 'SAC_TOKEN';
  readonly eventType: 'mint';
  readonly to: ContractId;
  readonly assetDescriptor: string;
  readonly amount: PositiveI128;
  readonly toMuxedId: U64 | null;
  readonly isMuxed: boolean;
}

export interface DecodedSacClawbackEvent extends DecodedEventBase {
  readonly streamKind: 'SAC_TOKEN';
  readonly eventType: 'clawback';
  readonly from: ContractId;
  readonly assetDescriptor: string;
  readonly amount: PositiveI128;
}

export interface DecodedVaultSweepEvent extends DecodedEventBase {
  readonly streamKind: 'VAULT_CONTRACT';
  readonly eventType: 'wflow_sweep';
  readonly token: ContractId;
  readonly destination: StellarAddress;
  readonly sweepId: HexSha256;
  readonly amount: PositiveI128;
  readonly nonce: U64;
  readonly eventLedgerField: LedgerSeq;
}

export interface DecodedVaultRescueEvent extends DecodedEventBase {
  readonly streamKind: 'VAULT_CONTRACT';
  readonly eventType: 'wflow_rescue';
  readonly token: ContractId;
  readonly destination: StellarAddress;
  readonly sweepId: HexSha256;
  readonly amount: PositiveI128;
  readonly nonce: U64;
  readonly eventLedgerField: LedgerSeq;
}

export interface DecodedVaultPauseEvent extends DecodedEventBase {
  readonly streamKind: 'VAULT_CONTRACT';
  readonly eventType: 'wflow_pause';
  readonly caller: StellarAddress;
  readonly paused: boolean;
  readonly eventLedgerField: LedgerSeq;
}

export type DecodedSacEvent =
  | DecodedSacTransferEvent
  | DecodedSacMintEvent
  | DecodedSacClawbackEvent;

export type DecodedVaultContractEvent =
  | DecodedVaultSweepEvent
  | DecodedVaultRescueEvent
  | DecodedVaultPauseEvent;

export type DecodedChainEvent = DecodedSacEvent | DecodedVaultContractEvent;

/**
 * Build exact Protocol 30 / CAP-67 per-token SAC event filter (1 filter, 1 contractId, 3 topic arrays):
 *   1. Incoming 4-topic transfer:  ["transfer", "*", VAULT_C, "*"]
 *   2. Incoming 3-topic mint:      ["mint", VAULT_C, "*"]
 *   3. Outgoing 3-topic clawback:  ["clawback", VAULT_C, "*"]
 */
export function buildSacTokenEventFilter(params: {
  readonly sacContractId: string | ContractId;
  readonly vaultContractId: string | ContractId;
}): RpcEventFilterShape {
  const sacId = parseContractId(params.sacContractId);
  const vaultId = parseContractId(params.vaultContractId);
  const vaultTopic = Address.fromString(vaultId).toScVal().toXDR('base64');

  return {
    type: 'contract',
    contractIds: [sacId],
    topics: [
      [xdr.ScVal.scvSymbol('transfer').toXDR('base64'), '*', vaultTopic, '*'],
      [xdr.ScVal.scvSymbol('mint').toXDR('base64'), vaultTopic, '*'],
      [xdr.ScVal.scvSymbol('clawback').toXDR('base64'), vaultTopic, '*'],
    ],
  };
}

/**
 * Build exact WFlowVault v1 contract event filter (1 filter, 1 contractId, 3 topic arrays):
 *   1. 3-topic wflow_sweep:  ["wflow_sweep", "*", "*"]
 *   2. 3-topic wflow_rescue: ["wflow_rescue", "*", "*"]
 *   3. 1-topic wflow_pause:  ["wflow_pause"]
 */
export function buildVaultContractEventFilter(params: {
  readonly vaultContractId: string | ContractId;
}): RpcEventFilterShape {
  const vaultId = parseContractId(params.vaultContractId);
  return {
    type: 'contract',
    contractIds: [vaultId],
    topics: [
      [xdr.ScVal.scvSymbol('wflow_sweep').toXDR('base64'), '*', '*'],
      [xdr.ScVal.scvSymbol('wflow_rescue').toXDR('base64'), '*', '*'],
      [xdr.ScVal.scvSymbol('wflow_pause').toXDR('base64')],
    ],
  };
}

function toScValOrThrow(item: string | xdr.ScVal, label: string): xdr.ScVal {
  try {
    return typeof item === 'string' ? xdr.ScVal.fromXDR(item, 'base64') : item;
  } catch (err) {
    throw new EventDecodeError(
      `Malformed XDR for ${label}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function extractContractId(raw: RawRpcEventInput['contractId']): ContractId {
  const str =
    typeof raw === 'string'
      ? raw
      : typeof raw?.contractId === 'function'
        ? raw.contractId()
        : '';
  try {
    return parseContractId(str);
  } catch (err) {
    throw new EventDecodeError(
      `Invalid event contractId: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function decodeBaseEnvelope(raw: RawRpcEventInput): DecodedEventBase {
  try {
    const eventId = validateEventId(raw.id);
    const pagingToken =
      raw.pagingToken !== undefined && raw.pagingToken.length > 0 ? raw.pagingToken : eventId;
    const ledger = parseRpcLedgerSeq(raw.ledger);
    const txHash = parseHexSha256(raw.txHash.toLowerCase(), 'txHash');
    const contractId = extractContractId(raw.contractId);
    if (typeof raw.ledgerClosedAt !== 'string' || raw.ledgerClosedAt.trim().length === 0) {
      throw new EventDecodeError('Missing ledgerClosedAt timestamp');
    }
    return {
      eventId,
      pagingToken,
      ledger,
      ledgerClosedAt: raw.ledgerClosedAt,
      txHash,
      contractId,
    };
  } catch (err) {
    if (err instanceof EventDecodeError) {
      throw err;
    }
    throw new EventDecodeError(
      `Invalid event envelope: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function decodeSacAmountAndMuxedId(
  valueScVal: xdr.ScVal,
  allowMuxedMap: boolean,
): { amount: PositiveI128; toMuxedId: U64 | null; isMuxed: boolean } {
  let nativeValue: unknown;
  try {
    nativeValue = scValToNative(valueScVal);
  } catch (err) {
    throw new EventDecodeError(
      `Failed to decode SAC value ScVal: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (typeof nativeValue === 'bigint') {
    try {
      return {
        amount: parsePositiveI128(nativeValue),
        toMuxedId: null,
        isMuxed: false,
      };
    } catch (err) {
      throw new EventDecodeError(
        `Invalid SAC amount: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (allowMuxedMap && typeof nativeValue === 'object' && nativeValue !== null) {
    const map = nativeValue as Record<string, unknown>;
    if (typeof map['amount'] !== 'bigint') {
      throw new EventDecodeError(
        `SAC muxed event map missing i128 bigint amount (got ${typeof map['amount']})`,
      );
    }

    let amount: PositiveI128;
    try {
      amount = parsePositiveI128(map['amount']);
    } catch (err) {
      throw new EventDecodeError(
        `Invalid SAC muxed amount: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    let toMuxedId: U64 | null = null;
    let isMuxed = false;
    if ('to_muxed_id' in map && map['to_muxed_id'] !== undefined && map['to_muxed_id'] !== null) {
      if (typeof map['to_muxed_id'] !== 'bigint') {
        throw new EventDecodeError(
          `Expected bigint u64 for to_muxed_id, got ${typeof map['to_muxed_id']}`,
        );
      }
      try {
        toMuxedId = parseU64(map['to_muxed_id']);
      } catch (err) {
        throw new EventDecodeError(
          `Invalid to_muxed_id: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      isMuxed = true;
    }

    return { amount, toMuxedId, isMuxed };
  }

  throw new EventDecodeError(
    `Unexpected SAC event value type: ${typeof nativeValue}`,
  );
}

/**
 * Strictly decode a Protocol 30 SAC event (transfer, mint, or clawback).
 * Throws EventDecodeError on ANY contract, topic, asset, or payload violation (zero silent skips).
 */
export function decodeSacEvent(
  rawEvent: RawRpcEventInput,
  context: {
    readonly expectedSacContractId: ContractId;
    readonly expectedVaultContractId: ContractId;
    readonly expectedAssetDescriptor: string;
  },
): DecodedSacEvent {
  const base = decodeBaseEnvelope(rawEvent);
  if (base.contractId !== context.expectedSacContractId) {
    throw new EventDecodeError(
      `Rejected SAC event from unexpected contract ${base.contractId} (expected ${context.expectedSacContractId})`,
    );
  }

  const topics = (rawEvent.topic ?? []).map((t, idx) =>
    scValToNative(toScValOrThrow(t, `topic[${idx}]`)),
  );
  if (topics.length < 3) {
    throw new EventDecodeError(`Expected at least 3 SAC topics, got ${topics.length}`);
  }

  const eventName = topics[0];
  const valueScVal = toScValOrThrow(rawEvent.value, 'value');

  if (eventName === 'transfer') {
    if (topics.length !== 4) {
      throw new EventDecodeError(`Expected exactly 4 topics for SAC transfer, got ${topics.length}`);
    }
    let from: StellarAddress;
    let to: ContractId;
    try {
      from = parseStellarAddress(String(topics[1] ?? ''));
      to = parseContractId(String(topics[2] ?? ''));
    } catch (err) {
      throw new EventDecodeError(
        `Invalid SAC transfer address topic: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (to !== context.expectedVaultContractId) {
      throw new EventDecodeError(
        `SAC transfer destination ${to} does not match vault ${context.expectedVaultContractId}`,
      );
    }
    const assetDescriptor = String(topics[3] ?? '');
    if (assetDescriptor !== context.expectedAssetDescriptor) {
      throw new EventDecodeError(
        `SAC transfer asset descriptor mismatch: observed "${assetDescriptor}" !== expected "${context.expectedAssetDescriptor}"`,
      );
    }

    const { amount, toMuxedId, isMuxed } = decodeSacAmountAndMuxedId(valueScVal, true);
    return {
      ...base,
      streamKind: 'SAC_TOKEN',
      eventType: 'transfer',
      from,
      to,
      assetDescriptor,
      amount,
      toMuxedId,
      isMuxed,
      isSelfTransfer: from === context.expectedVaultContractId && to === context.expectedVaultContractId,
    };
  }

  if (eventName === 'mint') {
    if (topics.length !== 3) {
      throw new EventDecodeError(`Expected exactly 3 topics for CAP-67 SAC mint, got ${topics.length}`);
    }
    let to: ContractId;
    try {
      to = parseContractId(String(topics[1] ?? ''));
    } catch (err) {
      throw new EventDecodeError(
        `Invalid SAC mint recipient topic: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (to !== context.expectedVaultContractId) {
      throw new EventDecodeError(
        `SAC mint recipient ${to} does not match vault ${context.expectedVaultContractId}`,
      );
    }
    const assetDescriptor = String(topics[2] ?? '');
    if (assetDescriptor !== context.expectedAssetDescriptor) {
      throw new EventDecodeError(
        `SAC mint asset descriptor mismatch: observed "${assetDescriptor}" !== expected "${context.expectedAssetDescriptor}"`,
      );
    }

    // CAP-67: issuer transfer to W-address emits mint with muxed map payload
    const { amount, toMuxedId, isMuxed } = decodeSacAmountAndMuxedId(valueScVal, true);
    return {
      ...base,
      streamKind: 'SAC_TOKEN',
      eventType: 'mint',
      to,
      assetDescriptor,
      amount,
      toMuxedId,
      isMuxed,
    };
  }

  if (eventName === 'clawback') {
    if (topics.length !== 3) {
      throw new EventDecodeError(
        `Expected exactly 3 topics for CAP-67 SAC clawback, got ${topics.length}`,
      );
    }
    let from: ContractId;
    try {
      from = parseContractId(String(topics[1] ?? ''));
    } catch (err) {
      throw new EventDecodeError(
        `Invalid SAC clawback source topic: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (from !== context.expectedVaultContractId) {
      throw new EventDecodeError(
        `SAC clawback source ${from} does not match vault ${context.expectedVaultContractId}`,
      );
    }
    const assetDescriptor = String(topics[2] ?? '');
    if (assetDescriptor !== context.expectedAssetDescriptor) {
      throw new EventDecodeError(
        `SAC clawback asset descriptor mismatch: observed "${assetDescriptor}" !== expected "${context.expectedAssetDescriptor}"`,
      );
    }

    const { amount } = decodeSacAmountAndMuxedId(valueScVal, false);
    return {
      ...base,
      streamKind: 'SAC_TOKEN',
      eventType: 'clawback',
      from,
      assetDescriptor,
      amount,
    };
  }

  throw new EventDecodeError(`Unsupported SAC event topic[0]: "${String(eventName)}"`);
}

function decodeSweepOrRescueMap(valueScVal: xdr.ScVal): {
  sweepId: HexSha256;
  amount: PositiveI128;
  nonce: U64;
  eventLedgerField: LedgerSeq;
} {
  let native: unknown;
  try {
    native = scValToNative(valueScVal);
  } catch (err) {
    throw new EventDecodeError(
      `Failed to decode vault event value: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (typeof native !== 'object' || native === null) {
    throw new EventDecodeError('Expected ScMap payload for wflow_sweep/wflow_rescue');
  }
  const map = native as Record<string, unknown>;
  const rawSweepId = map['sweep_id'];
  if (!(rawSweepId instanceof Uint8Array) || rawSweepId.length !== 32) {
    throw new EventDecodeError('Vault event sweep_id must be a 32-byte Uint8Array');
  }
  if (typeof map['amount'] !== 'bigint') {
    throw new EventDecodeError(`Vault event amount must be bigint, got ${typeof map['amount']}`);
  }
  if (typeof map['nonce'] !== 'bigint') {
    throw new EventDecodeError(`Vault event nonce must be bigint, got ${typeof map['nonce']}`);
  }
  if (typeof map['ledger'] !== 'number') {
    throw new EventDecodeError(`Vault event ledger must be u32 number, got ${typeof map['ledger']}`);
  }

  try {
    return {
      sweepId: parseHexSha256(Buffer.from(rawSweepId).toString('hex'), 'sweep_id'),
      amount: parsePositiveI128(map['amount']),
      nonce: parseU64(map['nonce']),
      eventLedgerField: parseRpcLedgerSeq(map['ledger']),
    };
  } catch (err) {
    throw new EventDecodeError(
      `Invalid vault sweep/rescue field: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Strictly decode a WFlowVault v1 contract event (wflow_sweep, wflow_rescue, wflow_pause).
 * Throws EventDecodeError on ANY contract, topic, or payload violation (zero silent skips).
 */
export function decodeVaultContractEvent(
  rawEvent: RawRpcEventInput,
  context: { readonly expectedVaultContractId: ContractId },
): DecodedVaultContractEvent {
  const base = decodeBaseEnvelope(rawEvent);
  if (base.contractId !== context.expectedVaultContractId) {
    throw new EventDecodeError(
      `Rejected vault event from unexpected contract ${base.contractId} (expected ${context.expectedVaultContractId})`,
    );
  }

  const topics = (rawEvent.topic ?? []).map((t, idx) =>
    scValToNative(toScValOrThrow(t, `topic[${idx}]`)),
  );
  if (topics.length === 0) {
    throw new EventDecodeError('Vault contract event has empty topic array');
  }

  const eventName = topics[0];
  const valueScVal = toScValOrThrow(rawEvent.value, 'value');

  if (eventName === 'wflow_sweep' || eventName === 'wflow_rescue') {
    if (topics.length !== 3) {
      throw new EventDecodeError(
        `Expected exactly 3 topics for ${eventName}, got ${topics.length}`,
      );
    }
    let token: ContractId;
    let destination: StellarAddress;
    try {
      token = parseContractId(String(topics[1] ?? ''));
      destination = parseStellarAddress(String(topics[2] ?? ''));
    } catch (err) {
      throw new EventDecodeError(
        `Invalid ${eventName} topic address: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const fields = decodeSweepOrRescueMap(valueScVal);
    return {
      ...base,
      streamKind: 'VAULT_CONTRACT',
      eventType: eventName,
      token,
      destination,
      ...fields,
    };
  }

  if (eventName === 'wflow_pause') {
    if (topics.length !== 1) {
      throw new EventDecodeError(
        `Expected exactly 1 topic for wflow_pause, got ${topics.length}`,
      );
    }
    let native: unknown;
    try {
      native = scValToNative(valueScVal);
    } catch (err) {
      throw new EventDecodeError(
        `Failed to decode wflow_pause value: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (typeof native !== 'object' || native === null) {
      throw new EventDecodeError('Expected ScMap payload for wflow_pause');
    }
    const map = native as Record<string, unknown>;
    if (typeof map['paused'] !== 'boolean') {
      throw new EventDecodeError('wflow_pause paused field must be boolean');
    }
    if (typeof map['ledger'] !== 'number') {
      throw new EventDecodeError('wflow_pause ledger field must be u32 number');
    }

    let caller: StellarAddress;
    let eventLedgerField: LedgerSeq;
    try {
      caller = parseStellarAddress(String(map['caller'] ?? ''));
      eventLedgerField = parseRpcLedgerSeq(map['ledger']);
    } catch (err) {
      throw new EventDecodeError(
        `Invalid wflow_pause field: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return {
      ...base,
      streamKind: 'VAULT_CONTRACT',
      eventType: 'wflow_pause',
      caller,
      paused: map['paused'],
      eventLedgerField,
    };
  }

  throw new EventDecodeError(`Unsupported WFlowVault event topic[0]: "${String(eventName)}"`);
}
