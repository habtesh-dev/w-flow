import { nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import {
  type HexSha256,
  parseContractId,
  parseHexSha256,
  parseStellarAddress,
} from './addresses.js';
import { InvariantViolationError, WasmManifestError } from './errors.js';
import { parsePositiveI128, parseRpcLedgerSeq, parseU64 } from './numeric.js';
import {
  MAX_ALLOWED_DESTINATIONS,
  MAX_ALLOWED_TOKENS,
  VAULT_PROTOCOL_TAG,
  VAULT_VERSION,
  VaultErrorCode,
  type WFlowSweepRecord,
  type WFlowTokenConfig,
  type WFlowVaultInfo,
} from './types.js';

function toScVal(item: xdr.ScVal | string): xdr.ScVal {
  if (typeof item === 'string') {
    return xdr.ScVal.fromXDR(item, 'base64');
  }
  return item;
}

function bytesToHexSha256(raw: unknown, label: string): HexSha256 {
  if (raw instanceof Uint8Array) {
    return parseHexSha256(Buffer.from(raw).toString('hex'), label);
  }
  if (Array.isArray(raw)) {
    return parseHexSha256(Buffer.from(raw as number[]).toString('hex'), label);
  }
  throw new InvariantViolationError(`Expected 32-byte Uint8Array for ${label}`);
}

/**
 * Validate WFlowVault TokenConfig invariants matching contracts/wflow-vault/src/storage.rs.
 */
export function assertValidTokenConfig(cfg: WFlowTokenConfig): void {
  const maxSingle = parsePositiveI128(cfg.maxSingleSweep);
  const windowLimit = parsePositiveI128(cfg.windowLimit);
  if (
    typeof cfg.windowLedgers !== 'number' ||
    !Number.isInteger(cfg.windowLedgers) ||
    cfg.windowLedgers <= 0 ||
    cfg.windowLedgers > 0xffff_ffff
  ) {
    throw new InvariantViolationError(
      `Invalid windowLedgers (must be positive u32 integer): ${String(cfg.windowLedgers)}`,
    );
  }
  if (windowLimit < maxSingle) {
    throw new InvariantViolationError(
      `windowLimit (${windowLimit.toString(10)}) cannot be less than maxSingleSweep (${maxSingle.toString(10)})`,
    );
  }
}

export function assertWithinAllowlistCap(
  count: number,
  kind: 'tokens' | 'destinations',
): void {
  const maxAllowed = kind === 'tokens' ? MAX_ALLOWED_TOKENS : MAX_ALLOWED_DESTINATIONS;
  if (!Number.isInteger(count) || count < 0 || count > maxAllowed) {
    throw new InvariantViolationError(
      `Allowlist count for ${kind} (${String(count)}) out of bounds [0, ${maxAllowed}]`,
      { kind, count, maxAllowed },
    );
  }
}

/**
 * Encode WFlowVault TokenConfig struct to Soroban ScVal map (alphabetical field order per Soroban ABI).
 */
export function encodeTokenConfigScVal(cfg: WFlowTokenConfig): xdr.ScVal {
  assertValidTokenConfig(cfg);
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('enabled'),
      val: xdr.ScVal.scvBool(cfg.enabled),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('max_single_sweep'),
      val: nativeToScVal(cfg.maxSingleSweep, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('window_ledgers'),
      val: nativeToScVal(cfg.windowLedgers, { type: 'u32' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('window_limit'),
      val: nativeToScVal(cfg.windowLimit, { type: 'i128' }),
    }),
  ]);
}

export function decodeTokenConfigScVal(scVal: xdr.ScVal | string): WFlowTokenConfig | null {
  const val = toScVal(scVal);
  if (val.type === 'scvVoid') {
    return null;
  }
  const native = scValToNative(val) as Record<string, unknown> | null | undefined;
  if (native === null || native === undefined) {
    return null;
  }
  if (typeof native !== 'object') {
    throw new InvariantViolationError(`Expected TokenConfig map, got ${typeof native}`);
  }
  if (typeof native['enabled'] !== 'boolean') {
    throw new InvariantViolationError('TokenConfig missing boolean enabled field');
  }
  if (typeof native['max_single_sweep'] !== 'bigint') {
    throw new InvariantViolationError('TokenConfig max_single_sweep must decode as bigint');
  }
  if (typeof native['window_limit'] !== 'bigint') {
    throw new InvariantViolationError('TokenConfig window_limit must decode as bigint');
  }
  if (typeof native['window_ledgers'] !== 'number') {
    throw new InvariantViolationError('TokenConfig window_ledgers must decode as u32 number');
  }

  const cfg: WFlowTokenConfig = {
    enabled: native['enabled'],
    maxSingleSweep: parsePositiveI128(native['max_single_sweep']),
    windowLedgers: native['window_ledgers'],
    windowLimit: parsePositiveI128(native['window_limit']),
  };
  assertValidTokenConfig(cfg);
  return cfg;
}

export function decodeVaultInfoScVal(scVal: xdr.ScVal | string): WFlowVaultInfo {
  const native = scValToNative(toScVal(scVal)) as Record<string, unknown>;
  if (typeof native !== 'object' || native === null) {
    throw new InvariantViolationError('Expected VaultInfo map from ScVal');
  }

  const protocolTag = String(native['protocol_tag'] ?? '');
  const version = native['version'];
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    throw new InvariantViolationError(`Invalid VaultInfo version: ${String(version)}`);
  }
  if (typeof native['paused'] !== 'boolean') {
    throw new InvariantViolationError('VaultInfo paused must be boolean');
  }
  if (typeof native['sweep_nonce'] !== 'bigint') {
    throw new InvariantViolationError('VaultInfo sweep_nonce must decode as bigint');
  }
  if (typeof native['token_count'] !== 'number' || typeof native['destination_count'] !== 'number') {
    throw new InvariantViolationError('VaultInfo allowlist counts must be numbers');
  }
  if (
    typeof native['max_allowed_tokens'] !== 'number' ||
    typeof native['max_allowed_destinations'] !== 'number'
  ) {
    throw new InvariantViolationError('VaultInfo allowlist bounds must be numbers');
  }

  const rawPending = native['pending_admin'];
  const pendingAdmin =
    rawPending === null || rawPending === undefined
      ? null
      : parseStellarAddress(String(rawPending));

  return {
    protocolTag,
    version,
    networkIdHex: bytesToHexSha256(native['network_id'], 'network_id'),
    admin: parseStellarAddress(String(native['admin'] ?? '')),
    pendingAdmin,
    sweeper: parseStellarAddress(String(native['sweeper'] ?? '')),
    pauser: parseStellarAddress(String(native['pauser'] ?? '')),
    paused: native['paused'],
    sweepNonce: parseU64(native['sweep_nonce']),
    tokenCount: native['token_count'],
    destinationCount: native['destination_count'],
    maxAllowedTokens: native['max_allowed_tokens'],
    maxAllowedDestinations: native['max_allowed_destinations'],
  };
}

export function assertExpectedVaultInfoMetadata(info: WFlowVaultInfo): void {
  if (info.protocolTag !== VAULT_PROTOCOL_TAG) {
    throw new InvariantViolationError(
      `Unexpected vault protocol_tag: "${info.protocolTag}" (expected "${VAULT_PROTOCOL_TAG}")`,
    );
  }
  if (info.version !== VAULT_VERSION) {
    throw new InvariantViolationError(
      `Unexpected vault version: ${info.version} (expected ${VAULT_VERSION})`,
    );
  }
  if (
    info.maxAllowedTokens !== MAX_ALLOWED_TOKENS ||
    info.maxAllowedDestinations !== MAX_ALLOWED_DESTINATIONS
  ) {
    throw new InvariantViolationError('Unexpected vault compile-time allowlist caps', {
      maxAllowedTokens: info.maxAllowedTokens,
      maxAllowedDestinations: info.maxAllowedDestinations,
    });
  }
  assertWithinAllowlistCap(info.tokenCount, 'tokens');
  assertWithinAllowlistCap(info.destinationCount, 'destinations');
}

export function decodeSweepRecordScVal(scVal: xdr.ScVal | string): WFlowSweepRecord | null {
  const val = toScVal(scVal);
  if (val.type === 'scvVoid') {
    return null;
  }
  const native = scValToNative(val) as Record<string, unknown> | null | undefined;
  if (native === null || native === undefined) {
    return null;
  }
  if (typeof native !== 'object') {
    throw new InvariantViolationError(`Expected SweepRecord map, got ${typeof native}`);
  }
  if (typeof native['nonce'] !== 'bigint') {
    throw new InvariantViolationError('SweepRecord nonce must decode as bigint');
  }
  if (typeof native['amount'] !== 'bigint') {
    throw new InvariantViolationError('SweepRecord amount must decode as bigint');
  }
  if (typeof native['ledger'] !== 'number') {
    throw new InvariantViolationError('SweepRecord ledger must decode as u32 number');
  }
  if (typeof native['is_rescue'] !== 'boolean') {
    throw new InvariantViolationError('SweepRecord is_rescue must decode as boolean');
  }

  return {
    nonce: parseU64(native['nonce']),
    ledger: parseRpcLedgerSeq(native['ledger']),
    token: parseContractId(String(native['token'] ?? '')),
    destination: parseStellarAddress(String(native['destination'] ?? '')),
    amount: parsePositiveI128(native['amount']),
    isRescue: native['is_rescue'],
  };
}

/**
 * Extract the 32-byte lowercase hex Wasm hash from a Soroban ContractInstance ledger entry.
 * Rejects non-Wasm executables (e.g. contractExecutableStellarAsset) fail-closed.
 */
export function extractExecutableWasmHashHex(contractInstance: unknown): HexSha256 {
  if (typeof contractInstance !== 'object' || contractInstance === null) {
    throw new WasmManifestError('Missing ContractInstance object');
  }

  const inst = contractInstance as {
    executable?:
      | (() => { switch?: () => { name?: string }; wasmHash?: () => Uint8Array })
      | {
          type?: { name?: string } | string;
          switch?: () => { name?: string };
          wasmHash?: Uint8Array | (() => Uint8Array) | { toXDR: () => Uint8Array };
        };
  };

  const exec =
    typeof inst.executable === 'function' ? inst.executable() : inst.executable;
  if (!exec) {
    throw new WasmManifestError('Missing ContractInstance executable');
  }

  const execType =
    typeof exec.switch === 'function'
      ? exec.switch().name
      : typeof (exec as { type?: { name?: string } | string }).type === 'object'
        ? (exec as { type?: { name?: string } }).type?.name
        : (exec as { type?: string }).type;

  if (execType !== 'contractExecutableWasm') {
    throw new WasmManifestError(
      `Expected contractExecutableWasm executable, got "${String(execType)}"`,
    );
  }

  const rawHashField = exec.wasmHash;
  const rawBytes =
    typeof rawHashField === 'function'
      ? rawHashField.call(exec)
      : rawHashField instanceof Uint8Array
        ? rawHashField
        : rawHashField && typeof (rawHashField as { toXDR?: () => Uint8Array }).toXDR === 'function'
          ? (rawHashField as { toXDR: () => Uint8Array }).toXDR()
          : null;

  if (!(rawBytes instanceof Uint8Array) || rawBytes.length !== 32) {
    throw new WasmManifestError('ContractInstance wasmHash is missing or not 32 bytes');
  }

  return parseHexSha256(Buffer.from(rawBytes).toString('hex'), 'contractWasmHash');
}

const VAULT_ERROR_NAMES: Readonly<Record<number, string>> = {
  [VaultErrorCode.AlreadyInitialized]: 'AlreadyInitialized',
  [VaultErrorCode.NotInitialized]: 'NotInitialized',
  [VaultErrorCode.Unauthorized]: 'Unauthorized',
  [VaultErrorCode.VaultPaused]: 'VaultPaused',
  [VaultErrorCode.InvalidAmount]: 'InvalidAmount',
  [VaultErrorCode.InvalidConfig]: 'InvalidConfig',
  [VaultErrorCode.TokenNotAllowed]: 'TokenNotAllowed',
  [VaultErrorCode.DestinationNotAllowed]: 'DestinationNotAllowed',
  [VaultErrorCode.SelfDestinationNotAllowed]: 'SelfDestinationNotAllowed',
  [VaultErrorCode.TokenAllowlistFull]: 'TokenAllowlistFull',
  [VaultErrorCode.DestinationAllowlistFull]: 'DestinationAllowlistFull',
  [VaultErrorCode.ExceedsSingleSweepLimit]: 'ExceedsSingleSweepLimit',
  [VaultErrorCode.ExceedsWindowLimit]: 'ExceedsWindowLimit',
  [VaultErrorCode.InvalidNonce]: 'InvalidNonce',
  [VaultErrorCode.SweepIdAlreadyUsed]: 'SweepIdAlreadyUsed',
  [VaultErrorCode.InsufficientVaultBalance]: 'InsufficientVaultBalance',
  [VaultErrorCode.ArithmeticOverflow]: 'ArithmeticOverflow',
  [VaultErrorCode.NoPendingAdmin]: 'NoPendingAdmin',
  [VaultErrorCode.SelfRoleNotAllowed]: 'SelfRoleNotAllowed',
};

export function parseVaultErrorCode(code: number): VaultErrorCode | null {
  if (!Number.isInteger(code)) {
    return null;
  }
  return VAULT_ERROR_NAMES[code] !== undefined ? (code as VaultErrorCode) : null;
}

export function getVaultErrorName(code: number): string {
  return VAULT_ERROR_NAMES[code] ?? `UnknownVaultError(${String(code)})`;
}
