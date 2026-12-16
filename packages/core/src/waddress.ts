import crypto from 'node:crypto';
import { StrKey } from '@stellar/stellar-sdk';
import {
  type ContractId,
  type WAddress,
  parseContractId,
  parseWAddress,
} from './addresses.js';
import { InvalidAddressError, InvariantViolationError } from './errors.js';
import {
  type DecimalU64String,
  type NonZeroU64,
  type U64,
  formatU64,
  parseNonZeroU64,
  parseU64,
} from './numeric.js';

export interface DecodedWAddress {
  readonly baseContractId: ContractId;
  readonly customerId: U64;
  readonly customerIdDecimal: DecimalU64String;
}

export interface ProvisionedWAddress {
  readonly baseContractId: ContractId;
  readonly muxedId: NonZeroU64;
  readonly muxedIdDecimal: DecimalU64String;
  readonly wAddress: WAddress;
}

export type RandomBytesProvider = (size: number) => Uint8Array;

/**
 * Encode a CAP-84 / SEP-23 69-char W-address from a valid C-address and full-range u64 ID [0, 2^64-1].
 * Rejects JavaScript Number inputs unconditionally.
 */
export function encodeWAddress(baseContractId: string | ContractId, customerId: string | bigint): WAddress {
  const validContract = parseContractId(baseContractId);
  const id = parseU64(customerId);
  const rawContract = StrKey.decodeContract(validContract);
  if (rawContract.length !== 32) {
    throw new InvalidAddressError(`Unexpected decoded C-address byte length: ${rawContract.length}`);
  }

  const payload = new Uint8Array(40);
  payload.set(rawContract, 0);
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  view.setBigUint64(32, id, false); // Big-endian u64 per SEP-23 / CAP-0084

  const encoded = StrKey.encodeMuxedContract(payload);
  return parseWAddress(encoded);
}

/**
 * Decode and validate a CAP-84 / SEP-23 W-address into { baseContractId, customerId, customerIdDecimal }.
 * Supports the full u64 range [0n, 2^64 - 1] so externally crafted id=0 addresses decode cleanly
 * and route to UNATTRIBUTED_UNKNOWN_ID rather than halting indexing.
 */
export function decodeWAddress(wAddress: string): DecodedWAddress {
  const validW = parseWAddress(wAddress);
  const payload = StrKey.decodeMuxedContract(validW);
  if (payload.length !== 40) {
    throw new InvalidAddressError(
      `Unexpected muxed contract payload length: ${payload.length} (expected 40)`,
    );
  }

  const baseContractId = parseContractId(StrKey.encodeContract(payload.subarray(0, 32)));
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const customerId = parseU64(view.getBigUint64(32, false));

  return {
    baseContractId,
    customerId,
    customerIdDecimal: formatU64(customerId),
  };
}

/**
 * Generate an unpredictable CSPRNG non-zero u64 customer muxed ID (>= 1, <= 2^64 - 1).
 */
export function generateRandomMuxedId(
  randomBytesFn: RandomBytesProvider = (size) => crypto.randomBytes(size),
  maxAttempts = 16,
): NonZeroU64 {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const bytes = randomBytesFn(8);
    if (bytes.length !== 8) {
      throw new InvariantViolationError(`Random bytes provider returned ${bytes.length} bytes (expected 8)`);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const candidate = view.getBigUint64(0, false);
    if (candidate !== 0n) {
      return parseNonZeroU64(candidate);
    }
  }
  throw new InvariantViolationError(
    `Failed to draw non-zero u64 muxed ID after ${maxAttempts} attempts`,
  );
}

/**
 * Provision a customer W-address with mandatory non-zero u64 validation and encode->decode round-trip proof.
 */
export function provisionWAddress(
  baseContractId: string | ContractId,
  muxedId?: string | bigint,
  randomBytesFn?: RandomBytesProvider,
): ProvisionedWAddress {
  const validContract = parseContractId(baseContractId);
  const id =
    muxedId !== undefined ? parseNonZeroU64(muxedId) : generateRandomMuxedId(randomBytesFn);
  const wAddress = encodeWAddress(validContract, id);

  // Mandatory encode -> decode round-trip invariant
  const roundTrip = decodeWAddress(wAddress);
  if (roundTrip.baseContractId !== validContract || roundTrip.customerId !== id) {
    throw new InvariantViolationError('W-address encode/decode round-trip verification failed', {
      expectedContract: validContract,
      observedContract: roundTrip.baseContractId,
      expectedMuxedId: id.toString(10),
      observedMuxedId: roundTrip.customerId.toString(10),
    });
  }

  return {
    baseContractId: validContract,
    muxedId: id,
    muxedIdDecimal: formatU64(id),
    wAddress,
  };
}
