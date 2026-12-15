import {
  Address,
  Asset,
  Networks,
  StrKey,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';

export const MAX_U64 = (1n << 64n) - 1n;
export const TESTNET_RPC_URL = 'https://soroban-testnet.stellar.org';
export const TESTNET_FRIENDBOT_URL = 'https://friendbot.stellar.org';
export const TESTNET_USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

/**
 * Derive official Stellar Testnet SAC contract IDs deterministically using the SDK.
 */
export function getOfficialTestnetSacIds() {
  const xlmSac = Asset.native().contractId(Networks.TESTNET);
  const usdcSac = new Asset('USDC', TESTNET_USDC_ISSUER).contractId(Networks.TESTNET);
  return { xlmSac, usdcSac };
}

/**
 * Parse and validate an unsigned 64-bit integer customer ID strictly as BigInt.
 * Rejects JS numbers above MAX_SAFE_INTEGER to prevent silent precision loss.
 */
export function parseU64CustomerId(input) {
  if (typeof input === 'number') {
    if (!Number.isInteger(input) || input < 0 || !Number.isSafeInteger(input)) {
      throw new RangeError('Numeric customerId must be a safe non-negative integer; pass BigInt or string for u64 > 2^53-1');
    }
    return BigInt(input);
  }
  if (typeof input === 'string') {
    if (!/^\d+$/.test(input)) {
      throw new RangeError(`Invalid decimal u64 customerId string: ${input}`);
    }
    const val = BigInt(input);
    if (val > MAX_U64) {
      throw new RangeError(`customerId exceeds u64 max: ${input}`);
    }
    return val;
  }
  if (typeof input === 'bigint') {
    if (input < 0n || input > MAX_U64) {
      throw new RangeError(`customerId out of u64 range: ${input.toString()}`);
    }
    return input;
  }
  throw new TypeError(`Unsupported customerId type: ${typeof input}`);
}

/**
 * Derive a reproducible CAP-84 / SEP-23 W-address from a base C-address and u64 customer ID.
 */
export function encodeWAddress(baseContractId, customerId) {
  if (!StrKey.isValidContract(baseContractId)) {
    throw new Error(`Invalid base C-address: ${baseContractId}`);
  }
  const id = parseU64CustomerId(customerId);
  const rawContract = StrKey.decodeContract(baseContractId);
  const payload = new Uint8Array(40);
  payload.set(rawContract, 0);
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  view.setBigUint64(32, id, false); // big-endian per SEP-23 / CAP-84
  return StrKey.encodeMuxedContract(payload);
}

/**
 * Decode and validate a CAP-84 / SEP-23 W-address into { baseContractId, customerId }.
 */
export function decodeWAddress(wAddress) {
  if (!StrKey.isValidMuxedContract(wAddress)) {
    throw new Error(`Invalid W-address: ${wAddress}`);
  }
  const payload = StrKey.decodeMuxedContract(wAddress);
  if (payload.length !== 40) {
    throw new Error(`Unexpected muxed contract payload length: ${payload.length}`);
  }
  const baseContractId = StrKey.encodeContract(payload.subarray(0, 32));
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const customerId = view.getBigUint64(32, false);
  return { baseContractId, customerId };
}

/**
 * Build a Stellar RPC getEvents filter for SAC transfer events to a base C-address.
 * Uses 4th-segment '**' wildcard so 4-topic SAC events (["transfer", from, to, asset]) match reliably.
 */
export function buildSacTransferFilter({ sacContractId, targetBaseContractId }) {
  if (!StrKey.isValidContract(sacContractId)) {
    throw new Error(`Invalid SAC contract ID: ${sacContractId}`);
  }
  if (!StrKey.isValidContract(targetBaseContractId)) {
    throw new Error(`Invalid target base C-address: ${targetBaseContractId}`);
  }
  return {
    type: 'contract',
    contractIds: [sacContractId],
    topics: [
      [
        xdr.ScVal.scvSymbol('transfer').toXDR('base64'),
        '*',
        Address.fromString(targetBaseContractId).toScVal().toXDR('base64'),
        '**',
      ],
    ],
  };
}

function toScVal(item) {
  if (typeof item === 'string') {
    return xdr.ScVal.fromXDR(item, 'base64');
  }
  return item;
}

/**
 * Decode a SAC transfer event returned by Stellar RPC getEvents.
 * Enforces contract allowlist and strictly preserves BigInt precision for amount and to_muxed_id.
 */
export function decodeSacTransferEvent(event, { allowedSacContractIds, expectedBaseContractId } = {}) {
  const contractId =
    typeof event.contractId === 'string'
      ? event.contractId
      : event.contractId?.contractId?.() ?? String(event.contractId ?? '');

  if (allowedSacContractIds && !allowedSacContractIds.has(contractId)) {
    throw new Error(`Rejected event from non-allowlisted contract: ${contractId}`);
  }

  const topics = (event.topic ?? []).map(toScVal);
  if (topics.length < 3) {
    throw new Error(`Expected at least 3 transfer topics, got ${topics.length}`);
  }

  const eventName = scValToNative(topics[0]);
  if (eventName !== 'transfer') {
    throw new Error(`Unexpected event topic[0]: ${String(eventName)}`);
  }

  const from = scValToNative(topics[1]);
  const to = scValToNative(topics[2]);
  const asset = topics.length >= 4 ? scValToNative(topics[3]) : null;

  if (expectedBaseContractId && to !== expectedBaseContractId) {
    throw new Error(`Destination mismatch: expected ${expectedBaseContractId}, got ${to}`);
  }

  const valueScVal = toScVal(event.value);
  const nativeValue = scValToNative(valueScVal);

  let amount;
  let toMuxedId = null;
  let isMuxed = false;

  if (typeof nativeValue === 'bigint') {
    amount = nativeValue;
  } else if (typeof nativeValue === 'object' && nativeValue !== null) {
    if (typeof nativeValue.amount !== 'bigint') {
      throw new Error(`Muxed transfer map missing i128 BigInt amount (got ${typeof nativeValue.amount})`);
    }
    amount = nativeValue.amount;
    if ('to_muxed_id' in nativeValue && nativeValue.to_muxed_id !== undefined && nativeValue.to_muxed_id !== null) {
      if (typeof nativeValue.to_muxed_id !== 'bigint') {
        throw new Error(`Expected u64 BigInt for to_muxed_id, got ${typeof nativeValue.to_muxed_id}`);
      }
      toMuxedId = nativeValue.to_muxed_id;
      isMuxed = true;
    }
  } else {
    throw new Error(`Unexpected transfer value native type: ${typeof nativeValue}`);
  }

  return {
    eventId: event.id,
    pagingToken: event.pagingToken ?? event.id,
    ledger: event.ledger,
    ledgerClosedAt: event.ledgerClosedAt,
    txHash: event.txHash,
    contractId,
    eventName,
    from,
    to,
    asset,
    amount,
    toMuxedId,
    isMuxed,
  };
}

/**
 * In-memory idempotent deposit ingestion state with duplicate suppression and cursor tracking.
 */
export class DepositIngestionState {
  constructor({ allowedSacContractIds, expectedBaseContractId }) {
    this.allowedSacContractIds = new Set(allowedSacContractIds);
    this.expectedBaseContractId = expectedBaseContractId;
    this.seenEventIds = new Set();
    this.deposits = [];
    this.duplicateEventIds = [];
    this.lastCursor = null;
    this.lastLedger = null;
  }

  ingestPage(events, { responseCursor = null, endLedger = null } = {}) {
    const newlyAccepted = [];
    const duplicates = [];
    let stoppedAtEndLedger = false;

    for (const rawEvent of events) {
      if (endLedger !== null && rawEvent.ledger >= endLedger) {
        stoppedAtEndLedger = true;
        break;
      }

      const decoded = decodeSacTransferEvent(rawEvent, {
        allowedSacContractIds: this.allowedSacContractIds,
        expectedBaseContractId: this.expectedBaseContractId,
      });

      if (this.seenEventIds.has(decoded.eventId)) {
        this.duplicateEventIds.push(decoded.eventId);
        duplicates.push(decoded);
      } else {
        this.seenEventIds.add(decoded.eventId);
        this.deposits.push(decoded);
        newlyAccepted.push(decoded);
      }

      // Advance checkpoint to this processed event
      this.lastCursor = decoded.pagingToken;
      this.lastLedger = decoded.ledger;
    }

    if (!stoppedAtEndLedger && events.length === 0 && responseCursor) {
      this.lastCursor = responseCursor;
    }

    return { newlyAccepted, duplicates, stoppedAtEndLedger };
  }
}

/**
 * Poll Stellar RPC getEvents with retention-window validation, cursor recovery,
 * client-side endLedger enforcement, and idempotent event ingestion.
 */
export async function pollSacDeposits(
  server,
  {
    filter,
    state,
    startLedger = null,
    endLedger = null,
    limit = 10,
    maxPages = 20,
    useSavedCursor = true,
  },
) {
  const health = await server.getHealth();
  const oldestLedger = health.oldestLedger;

  if (!useSavedCursor || !state.lastCursor) {
    if (startLedger === null) {
      throw new Error('startLedger is required when not resuming from a saved cursor');
    }
    if (typeof oldestLedger === 'number' && startLedger < oldestLedger) {
      throw new Error(
        `Retention gap detected: startLedger (${startLedger}) < RPC oldestLedger (${oldestLedger}); archival backfill required`,
      );
    }
  } else if (
    typeof oldestLedger === 'number' &&
    state.lastLedger !== null &&
    state.lastLedger < oldestLedger
  ) {
    throw new Error(
      `Retention gap detected: lastLedger (${state.lastLedger}) < RPC oldestLedger (${oldestLedger}); archival backfill required`,
    );
  }

  const pageSummaries = [];
  let cursor = useSavedCursor ? state.lastCursor : null;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const request = cursor
      ? { filters: [filter], cursor, limit }
      : {
          filters: [filter],
          startLedger,
          ...(endLedger !== null ? { endLedger } : {}),
          limit,
        };

    const response = await server.getEvents(request);
    const events = response.events ?? [];
    const result = state.ingestPage(events, {
      responseCursor: response.cursor ?? null,
      endLedger,
    });

    pageSummaries.push({
      pageIndex,
      mode: cursor ? 'cursor' : 'startLedger',
      requestCursor: cursor,
      requestStartLedger: cursor ? null : startLedger,
      returnedCount: events.length,
      acceptedCount: result.newlyAccepted.length,
      duplicateCount: result.duplicates.length,
      responseCursor: response.cursor ?? null,
      stateCursorAfter: state.lastCursor,
      stoppedAtEndLedger: result.stoppedAtEndLedger,
    });

    if (result.stoppedAtEndLedger || events.length === 0) {
      break;
    }

    const nextCursor = state.lastCursor ?? response.cursor ?? null;
    if (!nextCursor || nextCursor === cursor) {
      break;
    }
    cursor = nextCursor;
  }

  return { health, pageSummaries };
}
