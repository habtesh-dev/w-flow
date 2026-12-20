import {
  Address,
  FeeBumpTransaction,
  Keypair,
  Networks,
  StrKey,
  Transaction,
  TransactionBuilder,
  scValToBigInt,
  xdr,
} from '@stellar/stellar-sdk';
import {
  type AccountAddress,
  type ContractId,
  type HexSha256,
  type LedgerSeq,
  type PositiveI128,
  type StellarAddress,
  type U64,
  deriveSweepId,
  parseAccountAddress,
  parseContractId,
  parseHexSha256,
  parsePositiveI128,
  parseStellarAddress,
  parseU64,
} from '../../../packages/core/src/index.js';
import { assertNoPrivilegedKeysInSettlerEnv } from './config.js';

export type SignerValidationCode =
  | 'MAINNET_FORBIDDEN'
  | 'INVALID_NETWORK_PASSPHRASE'
  | 'INVALID_XDR'
  | 'UNSUPPORTED_ENVELOPE_TYPE'
  | 'PRE_SIGNED_ENVELOPE_FORBIDDEN'
  | 'INVALID_SOURCE_ACCOUNT'
  | 'EXTRA_SIGNERS_FORBIDDEN'
  | 'FEE_EXCEEDS_CAP'
  | 'NON_EMPTY_MEMO_FORBIDDEN'
  | 'INVALID_LEDGER_BOUNDS'
  | 'INVALID_TIME_BOUNDS'
  | 'UNEXPECTED_PRECONDITIONS'
  | 'INVALID_OPERATION_COUNT'
  | 'OP_SOURCE_HIJACK_FORBIDDEN'
  | 'INVALID_OPERATION_TYPE'
  | 'CONTRACT_MISMATCH'
  | 'FUNCTION_MISMATCH'
  | 'INVALID_ARGS_COUNT'
  | 'ARG_NONCE_MISMATCH'
  | 'ARG_SWEEP_ID_MISMATCH'
  | 'ARG_TOKEN_MISMATCH'
  | 'ARG_DESTINATION_MISMATCH'
  | 'ARG_AMOUNT_MISMATCH'
  | 'TOO_MANY_AUTH_ENTRIES'
  | 'INVALID_AUTH_CREDENTIALS'
  | 'INVALID_AUTH_FUNCTION'
  | 'SUB_INVOCATIONS_FORBIDDEN'
  | 'AUTH_ARGS_MISMATCH'
  | 'INVALID_SOROBAN_DATA';

export class SignerValidationError extends Error {
  readonly code: SignerValidationCode;

  constructor(code: SignerValidationCode, message: string) {
    super(`[SIGNER_VALIDATION:${code}] ${message}`);
    this.name = 'SignerValidationError';
    this.code = code;
  }
}

export interface SweepSignContext {
  readonly vaultId: string;
  readonly vaultContractId: ContractId;
  readonly networkPassphrase: string;
  readonly sweepBatchId: string;
  readonly expectedNonce: U64;
  readonly sweepId: HexSha256;
  readonly sacContractId: ContractId;
  readonly destinationAddress: StellarAddress;
  readonly amountStroops: PositiveI128;
  readonly maxLedger: LedgerSeq;
  readonly maxFeeStroops: U64;
}

export interface SignedSweepTransaction {
  readonly signedTransactionXdr: string;
  readonly txHash: HexSha256;
}

/**
 * Pluggable Sweeper-only signing boundary.
 * Implementations MUST independently validate preparedTransactionXdr before signing
 * and MUST NEVER perform DB, RPC, or filesystem I/O inside signSweepTransaction().
 */
export interface VaultSigner {
  readonly signerId: string;
  readonly publicKey: AccountAddress;
  signSweepTransaction(
    preparedTransactionXdr: string,
    context: SweepSignContext,
  ): Promise<SignedSweepTransaction>;
}

function extractRawBytes(scBytes: unknown): Uint8Array | null {
  if (scBytes instanceof Uint8Array) {
    return scBytes;
  }
  if (typeof scBytes === 'object' && scBytes !== null && 'value' in scBytes) {
    const val = (scBytes as { value?: unknown }).value;
    if (val instanceof Uint8Array) {
      return val;
    }
  }
  return null;
}

function extractSymbolString(sym: unknown): string {
  if (typeof sym === 'string') {
    return sym;
  }
  if (sym instanceof Uint8Array) {
    return Buffer.from(sym).toString('utf8');
  }
  if (typeof sym === 'object' && sym !== null) {
    if ('bytes' in sym && (sym as { bytes?: unknown }).bytes instanceof Uint8Array) {
      return Buffer.from((sym as { bytes: Uint8Array }).bytes).toString('utf8');
    }
    return String(sym);
  }
  return '';
}

function validateFiveSweepArgs(
  args: readonly xdr.ScVal[],
  context: SweepSignContext,
  derivedSweepId: HexSha256,
  prefix: 'op' | 'auth',
): void {
  const errCode = (base: SignerValidationCode): SignerValidationCode =>
    prefix === 'auth' ? 'AUTH_ARGS_MISMATCH' : base;

  if (args.length !== 5) {
    throw new SignerValidationError(
      errCode('INVALID_ARGS_COUNT'),
      `Expected 5 sweep arguments in ${prefix}, got ${args.length}`,
    );
  }

  // arg[0]: expected_nonce (u64)
  const a0 = args[0]!;
  if (a0.type !== 'scvU64') {
    throw new SignerValidationError(
      errCode('ARG_NONCE_MISMATCH'),
      `Expected scvU64 for expected_nonce in ${prefix}, got ${a0.type}`,
    );
  }
  const argNonce = parseU64(scValToBigInt(a0));
  if (argNonce !== context.expectedNonce) {
    throw new SignerValidationError(
      errCode('ARG_NONCE_MISMATCH'),
      `Nonce mismatch in ${prefix}: xdr=${argNonce.toString(10)} expected=${context.expectedNonce.toString(10)}`,
    );
  }

  // arg[1]: sweep_id (BytesN<32>) — must match BOTH context.sweepId AND independently derived sweep_id
  const a1 = args[1]!;
  if (a1.type !== 'scvBytes') {
    throw new SignerValidationError(
      errCode('ARG_SWEEP_ID_MISMATCH'),
      `Expected scvBytes for sweep_id in ${prefix}, got ${a1.type}`,
    );
  }
  const rawSweepBytes = extractRawBytes(a1.bytes);
  if (!rawSweepBytes || rawSweepBytes.length !== 32) {
    throw new SignerValidationError(
      errCode('ARG_SWEEP_ID_MISMATCH'),
      `Expected 32-byte sweep_id in ${prefix}, got ${String(rawSweepBytes?.length ?? 0)} bytes`,
    );
  }
  const argSweepId = parseHexSha256(Buffer.from(rawSweepBytes).toString('hex'), 'xdrSweepId');
  if (argSweepId !== context.sweepId || argSweepId !== derivedSweepId) {
    throw new SignerValidationError(
      errCode('ARG_SWEEP_ID_MISMATCH'),
      `sweep_id mismatch in ${prefix}: xdr=${argSweepId} context=${context.sweepId} derived=${derivedSweepId}`,
    );
  }

  // arg[2]: token (Address -> C...)
  const a2 = args[2]!;
  if (a2.type !== 'scvAddress') {
    throw new SignerValidationError(
      errCode('ARG_TOKEN_MISMATCH'),
      `Expected scvAddress for token in ${prefix}, got ${a2.type}`,
    );
  }
  let argToken: ContractId;
  try {
    argToken = parseContractId(Address.fromScAddress(a2.address).toString());
  } catch {
    throw new SignerValidationError(
      errCode('ARG_TOKEN_MISMATCH'),
      `Token argument in ${prefix} is not a valid C-address`,
    );
  }
  if (argToken !== context.sacContractId) {
    throw new SignerValidationError(
      errCode('ARG_TOKEN_MISMATCH'),
      `Token mismatch in ${prefix}: xdr=${argToken} expected=${context.sacContractId}`,
    );
  }

  // arg[3]: destination (Address -> G... or C..., never vault itself)
  const a3 = args[3]!;
  if (a3.type !== 'scvAddress') {
    throw new SignerValidationError(
      errCode('ARG_DESTINATION_MISMATCH'),
      `Expected scvAddress for destination in ${prefix}, got ${a3.type}`,
    );
  }
  let argDest: StellarAddress;
  try {
    argDest = parseStellarAddress(Address.fromScAddress(a3.address).toString());
  } catch {
    throw new SignerValidationError(
      errCode('ARG_DESTINATION_MISMATCH'),
      `Destination argument in ${prefix} is not a valid G/C address`,
    );
  }
  if (argDest !== context.destinationAddress || argDest === context.vaultContractId) {
    throw new SignerValidationError(
      errCode('ARG_DESTINATION_MISMATCH'),
      `Destination mismatch or self-destination in ${prefix}: xdr=${argDest} expected=${context.destinationAddress}`,
    );
  }

  // arg[4]: amount (i128 > 0)
  const a4 = args[4]!;
  if (a4.type !== 'scvI128') {
    throw new SignerValidationError(
      errCode('ARG_AMOUNT_MISMATCH'),
      `Expected scvI128 for amount in ${prefix}, got ${a4.type}`,
    );
  }
  let argAmount: PositiveI128;
  try {
    argAmount = parsePositiveI128(scValToBigInt(a4));
  } catch {
    throw new SignerValidationError(
      errCode('ARG_AMOUNT_MISMATCH'),
      `Amount argument in ${prefix} must be positive i128`,
    );
  }
  if (argAmount !== context.amountStroops) {
    throw new SignerValidationError(
      errCode('ARG_AMOUNT_MISMATCH'),
      `Amount mismatch in ${prefix}: xdr=${argAmount.toString(10)} expected=${context.amountStroops.toString(10)}`,
    );
  }
}

/**
 * Independent 11-point raw-XDR validation (Safeguard S-4).
 * Decodes preparedTransactionXdr directly from base64 XDR without trusting any
 * orchestrator metadata, returning the parsed Transaction only if every check passes.
 */
export function validatePreparedSweepXdr(
  preparedTransactionXdr: string,
  expectedSignerPublicKey: AccountAddress,
  context: SweepSignContext,
  options: { readonly allowMainnet?: boolean } = {},
): Transaction {
  // 1. Network passphrase & Mainnet prohibition (R-06: normalized trimmed check too)
  if (typeof context.networkPassphrase !== 'string' || context.networkPassphrase.trim().length === 0) {
    throw new SignerValidationError(
      'INVALID_NETWORK_PASSPHRASE',
      'networkPassphrase must be non-empty',
    );
  }
  if (
    !options.allowMainnet &&
    (context.networkPassphrase === Networks.PUBLIC ||
      context.networkPassphrase.trim() === Networks.PUBLIC)
  ) {
    throw new SignerValidationError(
      'MAINNET_FORBIDDEN',
      'LocalTestnetKeypairSigner strictly refuses to sign Mainnet (Networks.PUBLIC) transactions',
    );
  }

  // Independent sweep_id derivation check
  const derivedSweepId = deriveSweepId({
    vaultContractId: context.vaultContractId,
    expectedNonce: context.expectedNonce,
    sweepBatchId: context.sweepBatchId,
  });
  if (context.sweepId !== derivedSweepId) {
    throw new SignerValidationError(
      'ARG_SWEEP_ID_MISMATCH',
      `Context sweepId ${context.sweepId} does not match deterministic derivation ${derivedSweepId}`,
    );
  }

  // 2. Parse XDR & enforce plain Transaction envelope (reject FeeBumpTransaction)
  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(preparedTransactionXdr, context.networkPassphrase);
  } catch (err) {
    throw new SignerValidationError(
      'INVALID_XDR',
      `Failed to parse preparedTransactionXdr: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (parsed instanceof FeeBumpTransaction || 'innerTransaction' in parsed || !(parsed instanceof Transaction)) {
    throw new SignerValidationError(
      'UNSUPPORTED_ENVELOPE_TYPE',
      'FeeBumpTransaction envelopes are forbidden in v1 settlement signing',
    );
  }

  const tx = parsed;

  // 3. Reject pre-signed envelopes
  if (tx.signatures.length > 0) {
    throw new SignerValidationError(
      'PRE_SIGNED_ENVELOPE_FORBIDDEN',
      `Prepared transaction must have 0 pre-existing signatures (found ${tx.signatures.length})`,
    );
  }

  // 4. Source account (strictly classic Ed25519 G... matching signer; reject raw muxed M... envelopes) & extraSigners empty
  const rawEnv = tx.toEnvelope();
  if (rawEnv.type !== 'envelopeTypeTx' || rawEnv.v1.tx.sourceAccount.type !== 'keyTypeEd25519') {
    throw new SignerValidationError(
      'INVALID_SOURCE_ACCOUNT',
      `Transaction envelope sourceAccount must be classic keyTypeEd25519 (got envelope=${rawEnv.type})`,
    );
  }
  if (!StrKey.isValidEd25519PublicKey(tx.source) || tx.source !== expectedSignerPublicKey) {
    throw new SignerValidationError(
      'INVALID_SOURCE_ACCOUNT',
      `Transaction source (${tx.source}) must be classic G-account matching signer ${expectedSignerPublicKey}`,
    );
  }
  const extraSigners = tx.extraSigners ?? [];
  if (extraSigners.length > 0) {
    throw new SignerValidationError(
      'EXTRA_SIGNERS_FORBIDDEN',
      `extraSigners must be empty (found ${extraSigners.length})`,
    );
  }

  // 5. Exact BigInt fee cap
  let txFee: U64;
  try {
    txFee = parseU64(tx.fee);
  } catch {
    throw new SignerValidationError('FEE_EXCEEDS_CAP', `Invalid transaction fee string: ${tx.fee}`);
  }
  if (txFee > context.maxFeeStroops) {
    throw new SignerValidationError(
      'FEE_EXCEEDS_CAP',
      `Transaction fee ${txFee.toString(10)} stroops exceeds maxFeeStroops ${context.maxFeeStroops.toString(10)}`,
    );
  }

  // 5b. R-06: Inspect raw SorobanTransactionData extension (ext) resourceFee bounds
  const txExt = rawEnv.v1.tx.ext;
  if (txExt.type !== 'v0' && txExt.type !== 'sorobanData') {
    throw new SignerValidationError(
      'INVALID_SOROBAN_DATA',
      `Unsupported transaction ext variant: ${String((txExt as { type?: unknown }).type)}`,
    );
  }
  if (txExt.type === 'sorobanData') {
    let resourceFee: bigint;
    try {
      resourceFee = BigInt(txExt.sorobanData.resourceFee.toString());
    } catch {
      throw new SignerValidationError(
        'INVALID_SOROBAN_DATA',
        'Invalid SorobanTransactionData resourceFee',
      );
    }
    if (resourceFee < 0n || resourceFee > txFee) {
      throw new SignerValidationError(
        'INVALID_SOROBAN_DATA',
        `SorobanTransactionData resourceFee (${resourceFee.toString(10)}) must be within [0, txFee=${txFee.toString(10)}]`,
      );
    }
  }

  // 6. Memo must be Memo.none()
  if (tx.memo.type !== 'none') {
    throw new SignerValidationError(
      'NON_EMPTY_MEMO_FORBIDDEN',
      `Transaction memo must be Memo.none(), got "${tx.memo.type}"`,
    );
  }

  // 7. Consensus-enforced CAP-21 LedgerBounds + finite TimeBounds + no unexpected preconditions
  if (!tx.ledgerBounds) {
    throw new SignerValidationError(
      'INVALID_LEDGER_BOUNDS',
      'CAP-21 ledgerBounds must be set on every sweep transaction',
    );
  }
  if (tx.ledgerBounds.minLedger !== 0) {
    throw new SignerValidationError(
      'INVALID_LEDGER_BOUNDS',
      `ledgerBounds.minLedger must be 0, got ${String(tx.ledgerBounds.minLedger)}`,
    );
  }
  if (
    !Number.isSafeInteger(tx.ledgerBounds.maxLedger) ||
    tx.ledgerBounds.maxLedger <= 0 ||
    BigInt(tx.ledgerBounds.maxLedger) !== context.maxLedger
  ) {
    throw new SignerValidationError(
      'INVALID_LEDGER_BOUNDS',
      `ledgerBounds.maxLedger (${String(tx.ledgerBounds.maxLedger)}) must be finite > 0 and equal context.maxLedger (${context.maxLedger.toString(10)})`,
    );
  }

  if (!tx.timeBounds) {
    throw new SignerValidationError(
      'INVALID_TIME_BOUNDS',
      'Finite timeBounds must be set alongside CAP-21 ledgerBounds',
    );
  }
  let minTime: bigint;
  let maxTime: bigint;
  try {
    minTime = BigInt(tx.timeBounds.minTime);
    maxTime = BigInt(tx.timeBounds.maxTime);
  } catch {
    throw new SignerValidationError(
      'INVALID_TIME_BOUNDS',
      `Invalid timeBounds: minTime=${String(tx.timeBounds.minTime)}, maxTime=${String(tx.timeBounds.maxTime)}`,
    );
  }
  if (minTime < 0n || maxTime <= 0n || minTime > maxTime) {
    throw new SignerValidationError(
      'INVALID_TIME_BOUNDS',
      `timeBounds must satisfy 0 <= minTime (${minTime.toString(10)}) <= maxTime (${maxTime.toString(10)}) and maxTime > 0`,
    );
  }

  if (
    tx.minAccountSequence !== undefined ||
    (tx.minAccountSequenceAge !== undefined &&
      BigInt(tx.minAccountSequenceAge) !== 0n) ||
    (tx.minAccountSequenceLedgerGap !== undefined && tx.minAccountSequenceLedgerGap !== 0)
  ) {
    throw new SignerValidationError(
      'UNEXPECTED_PRECONDITIONS',
      'Unexpected minAccountSequence / age / ledgerGap preconditions on sweep transaction',
    );
  }

  // 8. Strictly 1 operation: invokeHostFunction -> hostFunctionTypeInvokeContract
  if (tx.operations.length !== 1) {
    throw new SignerValidationError(
      'INVALID_OPERATION_COUNT',
      `Expected exactly 1 operation, got ${tx.operations.length}`,
    );
  }

  const op = tx.operations[0]!;
  if (op.source !== undefined && op.source !== expectedSignerPublicKey) {
    throw new SignerValidationError(
      'OP_SOURCE_HIJACK_FORBIDDEN',
      `Operation source (${op.source}) must be omitted or match signer ${expectedSignerPublicKey}`,
    );
  }
  if (op.type !== 'invokeHostFunction') {
    throw new SignerValidationError(
      'INVALID_OPERATION_TYPE',
      `Expected invokeHostFunction operation, got "${op.type}"`,
    );
  }
  if (op.func.type !== 'hostFunctionTypeInvokeContract') {
    throw new SignerValidationError(
      'INVALID_OPERATION_TYPE',
      `Expected hostFunctionTypeInvokeContract, got "${op.func.type}"`,
    );
  }

  // 9. Contract identity & functionName === 'sweep'
  const invoke = op.func.invokeContract;
  let targetContractId: ContractId;
  try {
    targetContractId = parseContractId(Address.fromScAddress(invoke.contractAddress).toString());
  } catch {
    throw new SignerValidationError(
      'CONTRACT_MISMATCH',
      'invokeContract target is not a valid C-address',
    );
  }
  if (targetContractId !== context.vaultContractId) {
    throw new SignerValidationError(
      'CONTRACT_MISMATCH',
      `Target contract (${targetContractId}) does not match vaultContractId (${context.vaultContractId})`,
    );
  }
  const fnName = extractSymbolString(invoke.functionName);
  if (fnName !== 'sweep') {
    throw new SignerValidationError(
      'FUNCTION_MISMATCH',
      `Only WFlowVault::sweep may be signed by Sweeper (got "${fnName}")`,
    );
  }

  // 10. Complete 5-argument parity from raw ScVals
  validateFiveSweepArgs(invoke.args, context, derivedSweepId, 'op');

  // 11. CAP-46-11 / Protocol 30 SorobanAuthorizationEntry scope inspection
  const authEntries = op.auth ?? [];
  if (authEntries.length > 1) {
    throw new SignerValidationError(
      'TOO_MANY_AUTH_ENTRIES',
      `Expected at most 1 SorobanAuthorizationEntry, got ${authEntries.length}`,
    );
  }
  if (authEntries.length === 1) {
    const entry = authEntries[0]!;
    const credType = entry.credentials.type;
    if (credType !== 'sorobanCredentialsSourceAccount') {
      throw new SignerValidationError(
        'INVALID_AUTH_CREDENTIALS',
        `Only sorobanCredentialsSourceAccount is allowed in v1 (got "${credType}")`,
      );
    }

    const rootInv = entry.rootInvocation;
    const subInvocations = rootInv.subInvocations;
    if (subInvocations.length > 0) {
      throw new SignerValidationError(
        'SUB_INVOCATIONS_FORBIDDEN',
        `Nested Soroban subInvocations are strictly forbidden on Sweeper auth (found ${subInvocations.length})`,
      );
    }

    const rootFn = rootInv.function;
    if (rootFn.type !== 'sorobanAuthorizedFunctionTypeContractFn') {
      throw new SignerValidationError(
        'INVALID_AUTH_FUNCTION',
        `Expected sorobanAuthorizedFunctionTypeContractFn, got "${rootFn.type}"`,
      );
    }

    const contractFn = rootFn.contractFn;
    let authContractId: ContractId;
    try {
      authContractId = parseContractId(Address.fromScAddress(contractFn.contractAddress).toString());
    } catch {
      throw new SignerValidationError(
        'AUTH_ARGS_MISMATCH',
        'Auth entry contractAddress is not a valid C-address',
      );
    }
    if (authContractId !== context.vaultContractId) {
      throw new SignerValidationError(
        'AUTH_ARGS_MISMATCH',
        `Auth entry contract (${authContractId}) does not match vaultContractId (${context.vaultContractId})`,
      );
    }
    const authFnName = extractSymbolString(contractFn.functionName);
    if (authFnName !== 'sweep') {
      throw new SignerValidationError(
        'AUTH_ARGS_MISMATCH',
        `Auth entry function ("${authFnName}") must be "sweep"`,
      );
    }
    validateFiveSweepArgs(contractFn.args, context, derivedSweepId, 'auth');
  }

  return tx;
}

/**
 * Local dev / Stellar Testnet Sweeper signer.
 * Strictly refuses Networks.PUBLIC (Mainnet) and isolates the secret key in an ES private field.
 * Future production deployments swap this class for an HSM/KMS VaultSigner adapter with zero
 * changes to apps/settler orchestration.
 */
export class LocalTestnetKeypairSigner implements VaultSigner {
  readonly signerId: string;
  readonly publicKey: AccountAddress;
  readonly #keypair: Keypair;

  constructor(params: { readonly signerId?: string; readonly secretKey: string }) {
    const trimmed = params.secretKey.trim();
    if (!StrKey.isValidEd25519SecretSeed(trimmed)) {
      throw new Error('Invalid Stellar Ed25519 secret seed supplied to LocalTestnetKeypairSigner');
    }
    const kp = Keypair.fromSecret(trimmed);
    this.#keypair = kp;
    this.publicKey = parseAccountAddress(kp.publicKey());
    this.signerId = params.signerId ?? `local-testnet:${this.publicKey.slice(0, 8)}`;
  }

  async signSweepTransaction(
    preparedTransactionXdr: string,
    context: SweepSignContext,
  ): Promise<SignedSweepTransaction> {
    const validatedTx = validatePreparedSweepXdr(
      preparedTransactionXdr,
      this.publicKey,
      context,
      { allowMainnet: false },
    );

    validatedTx.sign(this.#keypair);
    const txHash = parseHexSha256(Buffer.from(validatedTx.hash()).toString('hex'), 'signedTxHash');
    return {
      signedTransactionXdr: validatedTx.toXDR(),
      txHash,
    };
  }

  toJSON(): { readonly signerId: string; readonly publicKey: AccountAddress } {
    return {
      signerId: this.signerId,
      publicKey: this.publicKey,
    };
  }
}

export function createLocalTestnetSignerFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): LocalTestnetKeypairSigner {
  assertNoPrivilegedKeysInSettlerEnv(env);
  const raw = env['SWEEPER_SECRET_KEY']?.trim();
  if (!raw) {
    throw new Error('SWEEPER_SECRET_KEY is required to construct LocalTestnetKeypairSigner');
  }
  return new LocalTestnetKeypairSigner({ secretKey: raw });
}
