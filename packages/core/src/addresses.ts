import { StrKey } from '@stellar/stellar-sdk';
import { InvalidAddressError, InvariantViolationError } from './errors.js';

declare const contractIdBrand: unique symbol;
declare const accountAddressBrand: unique symbol;
declare const wAddressBrand: unique symbol;
declare const hexSha256Brand: unique symbol;

export type ContractId = string & { readonly [contractIdBrand]: 'ContractId' };
export type AccountAddress = string & { readonly [accountAddressBrand]: 'AccountAddress' };
export type StellarAddress = ContractId | AccountAddress;
export type WAddress = string & { readonly [wAddressBrand]: 'WAddress' };
export type HexSha256 = string & { readonly [hexSha256Brand]: 'HexSha256' };

const CONTRACT_ID_RE = /^C[A-Z2-7]{55}$/;
const ACCOUNT_ADDRESS_RE = /^G[A-Z2-7]{55}$/;
const W_ADDRESS_RE = /^W[A-Z2-7]{68}$/;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/;

export function parseContractId(value: string): ContractId {
  if (typeof value !== 'string' || !CONTRACT_ID_RE.test(value) || !StrKey.isValidContract(value)) {
    throw new InvalidAddressError(`Invalid Stellar contract C-address: "${String(value)}"`);
  }
  return value as ContractId;
}

export function parseAccountAddress(value: string): AccountAddress {
  if (
    typeof value !== 'string' ||
    !ACCOUNT_ADDRESS_RE.test(value) ||
    !StrKey.isValidEd25519PublicKey(value)
  ) {
    throw new InvalidAddressError(`Invalid Stellar account G-address: "${String(value)}"`);
  }
  return value as AccountAddress;
}

/**
 * Parse a valid non-muxed Stellar address (either G... account or C... contract).
 * Explicitly rejects muxed M..., W..., and secret S... keys.
 */
export function parseStellarAddress(value: string): StellarAddress {
  if (typeof value === 'string') {
    if (CONTRACT_ID_RE.test(value) && StrKey.isValidContract(value)) {
      return value as ContractId;
    }
    if (ACCOUNT_ADDRESS_RE.test(value) && StrKey.isValidEd25519PublicKey(value)) {
      return value as AccountAddress;
    }
  }
  throw new InvalidAddressError(
    `Invalid non-muxed Stellar address (expected G... or C...): "${String(value)}"`,
  );
}

export function parseWAddress(value: string): WAddress {
  if (
    typeof value !== 'string' ||
    !W_ADDRESS_RE.test(value) ||
    !StrKey.isValidMuxedContract(value)
  ) {
    throw new InvalidAddressError(`Invalid CAP-84 W-address: "${String(value)}"`);
  }
  return value as WAddress;
}

export function parseHexSha256(value: string, label = 'sha256'): HexSha256 {
  if (typeof value !== 'string' || !HEX_SHA256_RE.test(value)) {
    throw new InvariantViolationError(
      `Invalid lowercase 64-char hex ${label}: "${String(value)}"`,
    );
  }
  return value as HexSha256;
}

/**
 * Mirrors WFlowVault on-chain self-address guards (SelfRoleNotAllowed / SelfDestinationNotAllowed).
 */
export function assertNotSelfAddress(
  vaultContractId: ContractId,
  candidateAddress: StellarAddress,
  contextLabel: string,
): void {
  if (candidateAddress === vaultContractId) {
    throw new InvariantViolationError(
      `Vault contract address ${vaultContractId} cannot be used as ${contextLabel}`,
      { vaultContractId, contextLabel },
    );
  }
}
