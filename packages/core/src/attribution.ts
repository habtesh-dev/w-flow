import type { DecodedSacMintEvent, DecodedSacTransferEvent } from './events.js';
import { deriveDepositId } from './identifiers.js';
import type { U64 } from './numeric.js';
import type { DepositAddressStatus, DepositEntity } from './types.js';

export interface DepositAddressLookup {
  readonly id: string;
  readonly customerId: string;
  readonly status: DepositAddressStatus;
}

export type AttributionOutcome =
  | {
      readonly kind: 'SELF_TRANSFER_IGNORED';
      readonly eventId: DecodedSacTransferEvent['eventId'];
    }
  | {
      readonly kind: 'DEPOSIT';
      readonly deposit: DepositEntity;
    };

/**
 * Pure deterministic deposit attribution & quarantine classifier.
 *
 * Rules:
 * - Self-transfer (VAULT_C -> VAULT_C) never credits a customer deposit.
 * - SAC mint (including CAP-67 issuer transfer with to_muxed_id) -> OTHER_INCOMING_CREDIT / QUARANTINED.
 * - SAC transfer with bare i128 (to_muxed_id === null) -> UNATTRIBUTED_NO_MUXED_ID / QUARANTINED.
 * - SAC transfer with unknown to_muxed_id (including 0n) -> UNATTRIBUTED_UNKNOWN_ID / QUARANTINED.
 * - SAC transfer with DISABLED deposit_address -> DISABLED_ADDRESS_DEPOSIT / QUARANTINED.
 * - SAC transfer with ACTIVE deposit_address -> ATTRIBUTED / CONFIRMED (sole automated sweep path).
 */
export function attributeIncomingSacEvent(params: {
  readonly event: DecodedSacTransferEvent | DecodedSacMintEvent;
  readonly networkPassphrase: string;
  readonly vaultId: string;
  readonly lookupDepositAddress: (muxedId: U64) => DepositAddressLookup | null;
}): AttributionOutcome {
  const { event, networkPassphrase, vaultId, lookupDepositAddress } = params;

  if (event.eventType === 'transfer' && event.isSelfTransfer) {
    return {
      kind: 'SELF_TRANSFER_IGNORED',
      eventId: event.eventId,
    };
  }

  const depositId = deriveDepositId(networkPassphrase, event.eventId);

  if (event.eventType === 'mint') {
    return {
      kind: 'DEPOSIT',
      deposit: {
        depositId,
        eventId: event.eventId,
        vaultId,
        sacContractId: event.contractId,
        classification: 'OTHER_INCOMING_CREDIT',
        customerId: null,
        depositAddressId: null,
        toMuxedId: event.toMuxedId,
        amountStroops: event.amount,
        status: 'QUARANTINED',
        sweepBatchId: null,
        ledger: event.ledger,
        txHash: event.txHash,
        resolutionNote: null,
      },
    };
  }

  if (event.toMuxedId === null) {
    return {
      kind: 'DEPOSIT',
      deposit: {
        depositId,
        eventId: event.eventId,
        vaultId,
        sacContractId: event.contractId,
        classification: 'UNATTRIBUTED_NO_MUXED_ID',
        customerId: null,
        depositAddressId: null,
        toMuxedId: null,
        amountStroops: event.amount,
        status: 'QUARANTINED',
        sweepBatchId: null,
        ledger: event.ledger,
        txHash: event.txHash,
        resolutionNote: null,
      },
    };
  }

  const matched = lookupDepositAddress(event.toMuxedId);
  if (matched === null) {
    return {
      kind: 'DEPOSIT',
      deposit: {
        depositId,
        eventId: event.eventId,
        vaultId,
        sacContractId: event.contractId,
        classification: 'UNATTRIBUTED_UNKNOWN_ID',
        customerId: null,
        depositAddressId: null,
        toMuxedId: event.toMuxedId,
        amountStroops: event.amount,
        status: 'QUARANTINED',
        sweepBatchId: null,
        ledger: event.ledger,
        txHash: event.txHash,
        resolutionNote: null,
      },
    };
  }

  if (matched.status === 'DISABLED') {
    return {
      kind: 'DEPOSIT',
      deposit: {
        depositId,
        eventId: event.eventId,
        vaultId,
        sacContractId: event.contractId,
        classification: 'DISABLED_ADDRESS_DEPOSIT',
        customerId: matched.customerId,
        depositAddressId: matched.id,
        toMuxedId: event.toMuxedId,
        amountStroops: event.amount,
        status: 'QUARANTINED',
        sweepBatchId: null,
        ledger: event.ledger,
        txHash: event.txHash,
        resolutionNote: null,
      },
    };
  }

  return {
    kind: 'DEPOSIT',
    deposit: {
      depositId,
      eventId: event.eventId,
      vaultId,
      sacContractId: event.contractId,
      classification: 'ATTRIBUTED',
      customerId: matched.customerId,
      depositAddressId: matched.id,
      toMuxedId: event.toMuxedId,
      amountStroops: event.amount,
      status: 'CONFIRMED',
      sweepBatchId: null,
      ledger: event.ledger,
      txHash: event.txHash,
      resolutionNote: null,
    },
  };
}
