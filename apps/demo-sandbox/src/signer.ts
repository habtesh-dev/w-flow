import crypto from 'node:crypto';
import {
  Address,
  Contract,
  FeeBumpTransaction,
  Keypair,
  Memo,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  scValToBigInt,
  xdr,
} from '@stellar/stellar-sdk';
import { z } from 'zod';
import {
  type AccountAddress,
  type ContractId,
  type HexSha256,
  type LedgerSeq,
  type PositiveI128,
  type U64,
  encodeWAddress,
  parseAccountAddress,
  parseContractId,
  parseHexSha256,
  parseU64,
} from '../../../packages/core/src/index.js';
import {
  LocalTestnetKeypairSigner,
  type SignedSweepTransaction,
  type SweepSignContext,
} from '../../settler/src/signer.js';
import {
  APPROVED_TESTNET_PASSPHRASE,
  type DemoSandboxConfig,
  type LoadedSandboxSecrets,
} from './config.js';

export type SandboxScenarioKind =
  | 'CAP84_DEPOSIT_AND_SETTLE'
  | 'NEGATIVE_UNAUTHORIZED_SWEEP';

export type SandboxSignerErrorCode =
  | 'ARBITRARY_INPUT_FORBIDDEN'
  | 'MAINNET_FORBIDDEN'
  | 'INVALID_XDR'
  | 'UNSUPPORTED_ENVELOPE_TYPE'
  | 'PRE_SIGNED_ENVELOPE_FORBIDDEN'
  | 'SOURCE_MISMATCH'
  | 'FEE_EXCEEDS_CAP'
  | 'NON_EMPTY_MEMO_FORBIDDEN'
  | 'INVALID_LEDGER_BOUNDS'
  | 'INVALID_OPERATION_COUNT'
  | 'OP_SOURCE_HIJACK_FORBIDDEN'
  | 'INVALID_OPERATION_TYPE'
  | 'CONTRACT_MISMATCH'
  | 'FUNCTION_MISMATCH'
  | 'ARG_MISMATCH'
  | 'INVALID_AUTH_SCOPE'
  | 'WRITABLE_FOOTPRINT_FORBIDDEN'
  | 'ROLE_SEPARATION_VIOLATION';

export class SandboxSignerError extends Error {
  readonly code: SandboxSignerErrorCode;

  constructor(code: SandboxSignerErrorCode, message: string) {
    super(`[SANDBOX_SIGNER:${code}] ${message}`);
    this.name = 'SandboxSignerError';
    this.code = code;
  }
}

/**
 * Strict client trigger schema: clients can ONLY select a predefined scenario
 * and optional idempotency requestId. Arbitrary XDR, contracts, assets,
 * destinations, amounts, or function names are rejected outright.
 */
const ClientTriggerSchema = z
  .object({
    scenario: z.enum(['CAP84_DEPOSIT_AND_SETTLE', 'NEGATIVE_UNAUTHORIZED_SWEEP']),
    requestId: z
      .string()
      .regex(/^[A-Za-z0-9._-]{1,64}$/, 'requestId must be 1..64 safe ASCII chars')
      .optional(),
  })
  .strict();

export interface ValidatedClientTrigger {
  readonly scenario: SandboxScenarioKind;
  readonly requestId?: string;
}

export function parseClientScenarioTrigger(rawBody: unknown): ValidatedClientTrigger {
  const parsed = ClientTriggerSchema.safeParse(rawBody);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
    throw new SandboxSignerError(
      'ARBITRARY_INPUT_FORBIDDEN',
      `Client requests may only select a predefined scenario and optional requestId; arbitrary XDR, contracts, assets, destinations, amounts, or function names are forbidden (${details})`,
    );
  }
  return parsed.data.requestId !== undefined
    ? { scenario: parsed.data.scenario, requestId: parsed.data.requestId }
    : { scenario: parsed.data.scenario };
}

function extractSymbolString(sym: unknown): string {
  if (typeof sym === 'string') return sym;
  if (sym instanceof Uint8Array) return Buffer.from(sym).toString('utf8');
  if (typeof sym === 'object' && sym !== null && 'bytes' in sym) {
    const bytes = (sym as { bytes?: unknown }).bytes;
    if (bytes instanceof Uint8Array) return Buffer.from(bytes).toString('utf8');
  }
  return String(sym ?? '');
}

function extractRawBytes(val: unknown): Uint8Array | null {
  if (val instanceof Uint8Array) return val;
  if (typeof val === 'object' && val !== null && 'value' in val) {
    const inner = (val as { value?: unknown }).value;
    if (inner instanceof Uint8Array) return inner;
  }
  return null;
}

function parseUnsignedTestnetTx(
  xdrBase64: string,
  expectedSource: AccountAddress,
  maxFeeStroops: U64,
  expectedMaxLedger: LedgerSeq,
): Transaction {
  let txOrFeeBump: Transaction | FeeBumpTransaction;
  try {
    txOrFeeBump = TransactionBuilder.fromXDR(xdrBase64, APPROVED_TESTNET_PASSPHRASE);
  } catch {
    throw new SandboxSignerError('INVALID_XDR', 'Prepared transaction XDR could not be parsed for Stellar Testnet');
  }
  if (txOrFeeBump instanceof FeeBumpTransaction) {
    throw new SandboxSignerError('UNSUPPORTED_ENVELOPE_TYPE', 'FeeBump transactions are forbidden in sandbox signer');
  }
  const tx = txOrFeeBump;
  if (tx.signatures.length > 0) {
    throw new SandboxSignerError('PRE_SIGNED_ENVELOPE_FORBIDDEN', 'Prepared transaction must not carry existing signatures');
  }
  if (tx.source !== expectedSource) {
    throw new SandboxSignerError(
      'SOURCE_MISMATCH',
      `Transaction source (${tx.source}) does not match expected sandbox account (${expectedSource})`,
    );
  }
  const fee = BigInt(tx.fee);
  if (fee <= 0n || fee > maxFeeStroops) {
    throw new SandboxSignerError(
      'FEE_EXCEEDS_CAP',
      `Transaction fee (${fee.toString(10)}) exceeds sandbox cap (${maxFeeStroops.toString(10)})`,
    );
  }
  if (tx.memo.type !== 'none') {
    throw new SandboxSignerError('NON_EMPTY_MEMO_FORBIDDEN', 'Only Memo.none() is permitted in CAP-84 sandbox transactions');
  }
  const ledgerBounds = tx.ledgerBounds;
  if (
    !ledgerBounds ||
    ledgerBounds.maxLedger <= 0 ||
    BigInt(ledgerBounds.maxLedger) > expectedMaxLedger
  ) {
    throw new SandboxSignerError(
      'INVALID_LEDGER_BOUNDS',
      `Transaction ledgerBounds.maxLedger must be bounded <= ${expectedMaxLedger.toString(10)}`,
    );
  }
  if (tx.operations.length !== 1) {
    throw new SandboxSignerError(
      'INVALID_OPERATION_COUNT',
      `Expected exactly 1 operation, got ${tx.operations.length}`,
    );
  }
  const op = tx.operations[0]!;
  if (op.source !== undefined) {
    throw new SandboxSignerError('OP_SOURCE_HIJACK_FORBIDDEN', 'Operation-level source override is forbidden');
  }
  return tx;
}

export interface SignedSandboxTransaction {
  readonly signedTransactionXdr: string;
  readonly txHash: HexSha256;
}

export interface NegativeUnauthorizedSweepBuildParams {
  readonly depositorAccount: {
    accountId(): string;
    sequenceNumber(): string;
    incrementSequenceNumber(): void;
  };
  readonly currentLedger: LedgerSeq;
  readonly observedSweepNonce: U64;
  readonly requestTag: string;
}

/**
 * Restricted Testnet-only sandbox signing boundary.
 *
 * Secret isolation:
 * - Holds ONLY `DEMO_DEPOSITOR_SECRET_KEY` (unprivileged) and `DEMO_SWEEPER_SECRET_KEY`
 *   (delegated into existing `LocalTestnetKeypairSigner`), both isolated in ES private fields.
 * - Never accepts Admin or Pauser keys.
 * - Never exposes raw signing for arbitrary client XDR.
 */
export class RestrictedSandboxSigner {
  readonly config: DemoSandboxConfig;
  readonly #depositorKeypair: Keypair;
  readonly #sweeperSigner: LocalTestnetKeypairSigner;

  constructor(config: DemoSandboxConfig, secrets: LoadedSandboxSecrets) {
    if (config.networkPassphrase !== APPROVED_TESTNET_PASSPHRASE) {
      throw new SandboxSignerError('MAINNET_FORBIDDEN', 'RestrictedSandboxSigner is strictly Stellar Testnet only');
    }
    if (!StrKey.isValidEd25519SecretSeed(secrets.depositorSecretKey)) {
      throw new SandboxSignerError('ROLE_SEPARATION_VIOLATION', 'Invalid depositor secret seed');
    }
    const depKp = Keypair.fromSecret(secrets.depositorSecretKey);
    const sweeperSigner = new LocalTestnetKeypairSigner({
      signerId: `sandbox-sweeper:${config.sweeperPublicKey.slice(0, 8)}`,
      secretKey: secrets.sweeperSecretKey,
    });

    if (depKp.publicKey() !== config.depositorPublicKey) {
      throw new SandboxSignerError('ROLE_SEPARATION_VIOLATION', 'Depositor secret does not match configured depositorPublicKey');
    }
    if (sweeperSigner.publicKey !== config.sweeperPublicKey) {
      throw new SandboxSignerError('ROLE_SEPARATION_VIOLATION', 'Sweeper secret does not match configured sweeperPublicKey');
    }
    if (depKp.publicKey() === sweeperSigner.publicKey) {
      throw new SandboxSignerError('ROLE_SEPARATION_VIOLATION', 'Depositor and Sweeper keys must be distinct');
    }

    this.config = config;
    this.#depositorKeypair = depKp;
    this.#sweeperSigner = sweeperSigner;
  }

  /**
   * Build the unsigned fixed-template CAP-84 deposit transaction (1 XLM by default,
   * Memo.none(), exact sandbox vault W-address) prior to Soroban simulation.
   */
  buildUnsignedCap84DepositTx(params: {
    readonly depositorAccount: {
      accountId(): string;
      sequenceNumber(): string;
      incrementSequenceNumber(): void;
    };
    readonly muxedId: U64;
    readonly currentLedger: LedgerSeq;
  }): { readonly unsignedXdr: string; readonly wAddress: string; readonly maxLedger: LedgerSeq } {
    if (params.depositorAccount.accountId() !== this.config.depositorPublicKey) {
      throw new SandboxSignerError('SOURCE_MISMATCH', 'Depositor account object does not match configured depositorPublicKey');
    }
    const wAddress = encodeWAddress(this.config.vaultContractId, params.muxedId);
    const maxLedger = (params.currentLedger + BigInt(this.config.txTimeoutLedgers)) as LedgerSeq;
    const sacContract = new Contract(this.config.xlmSacContractId);

    const tx = new TransactionBuilder(params.depositorAccount, {
      fee: '100000',
      networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
    })
      .addMemo(Memo.none())
      .addOperation(
        sacContract.call(
          'transfer',
          Address.fromString(this.config.depositorPublicKey).toScVal(),
          Address.fromString(wAddress).toScVal(),
          nativeToScVal(this.config.fixedDepositAmountStroops, { type: 'i128' }),
        ),
      )
      .setLedgerbounds(0, Number(maxLedger))
      .setTimeout(0)
      .build();

    return { unsignedXdr: tx.toXDR(), wAddress, maxLedger };
  }

  /**
   * Independently parse and validate a simulated/prepared CAP-84 SAC deposit XDR
   * before signing with the unprivileged sandbox depositor key.
   */
  signPreparedCap84Deposit(
    preparedTransactionXdr: string,
    params: {
      readonly muxedId: U64;
      readonly maxLedger: LedgerSeq;
    },
  ): SignedSandboxTransaction {
    const tx = parseUnsignedTestnetTx(
      preparedTransactionXdr,
      this.config.depositorPublicKey,
      this.config.maxFeeStroops,
      params.maxLedger,
    );

    const op = tx.operations[0]!;
    if (op.type !== 'invokeHostFunction') {
      throw new SandboxSignerError('INVALID_OPERATION_TYPE', `Expected invokeHostFunction, got ${op.type}`);
    }
    if (op.func.type !== 'hostFunctionTypeInvokeContract') {
      throw new SandboxSignerError('INVALID_OPERATION_TYPE', 'Expected hostFunctionTypeInvokeContract');
    }

    const invoke = op.func.invokeContract;
    const targetContractId = parseContractId(Address.fromScAddress(invoke.contractAddress).toString());
    if (targetContractId !== this.config.xlmSacContractId) {
      throw new SandboxSignerError(
        'CONTRACT_MISMATCH',
        `Deposit target contract (${targetContractId}) must equal approved XLM SAC (${this.config.xlmSacContractId})`,
      );
    }
    const fnName = extractSymbolString(invoke.functionName);
    if (fnName !== 'transfer') {
      throw new SandboxSignerError('FUNCTION_MISMATCH', `Expected SAC function "transfer", got "${fnName}"`);
    }
    if (invoke.args.length !== 3) {
      throw new SandboxSignerError('ARG_MISMATCH', `Expected 3 SAC transfer args, got ${invoke.args.length}`);
    }

    const fromArg = invoke.args[0]!;
    const toArg = invoke.args[1]!;
    const amtArg = invoke.args[2]!;

    if (fromArg.type !== 'scvAddress') {
      throw new SandboxSignerError('ARG_MISMATCH', 'transfer arg[0] (from) must be scvAddress');
    }
    const fromAddr = parseAccountAddress(Address.fromScAddress(fromArg.address).toString());
    if (fromAddr !== this.config.depositorPublicKey) {
      throw new SandboxSignerError('ARG_MISMATCH', 'transfer arg[0] (from) must equal sandbox depositor');
    }

    if (toArg.type !== 'scvAddress' || toArg.address.type !== 'scAddressTypeMuxedContract') {
      throw new SandboxSignerError('ARG_MISMATCH', 'transfer arg[1] (to) must be a CAP-84 muxed contract W-address');
    }
    const muxed = toArg.address.muxedContract;
    const rawContractBytes = extractRawBytes(muxed.contractId);
    if (!rawContractBytes) {
      throw new SandboxSignerError('ARG_MISMATCH', 'transfer arg[1] (to) missing muxed contract bytes');
    }
    const destContractId = parseContractId(StrKey.encodeContract(rawContractBytes));
    const destMuxedId = parseU64(muxed.id);
    if (destContractId !== this.config.vaultContractId || destMuxedId !== params.muxedId) {
      throw new SandboxSignerError(
        'ARG_MISMATCH',
        'transfer arg[1] (to) does not match approved sandbox vault contract ID and muxed ID',
      );
    }

    if (amtArg.type !== 'scvI128') {
      throw new SandboxSignerError('ARG_MISMATCH', 'transfer arg[2] (amount) must be scvI128');
    }
    const amount = scValToBigInt(amtArg);
    if (amount !== this.config.fixedDepositAmountStroops) {
      throw new SandboxSignerError(
        'ARG_MISMATCH',
        `transfer amount (${amount.toString(10)}) must equal fixed sandbox deposit (${this.config.fixedDepositAmountStroops.toString(10)})`,
      );
    }

    const authEntries = op.auth ?? [];
    if (authEntries.length > 1) {
      throw new SandboxSignerError('INVALID_AUTH_SCOPE', `Expected at most 1 auth entry, got ${authEntries.length}`);
    }
    if (authEntries.length === 1) {
      const entry = authEntries[0]!;
      if (entry.credentials.type !== 'sorobanCredentialsSourceAccount') {
        throw new SandboxSignerError('INVALID_AUTH_SCOPE', 'Only sorobanCredentialsSourceAccount is allowed');
      }
      if (entry.rootInvocation.subInvocations.length > 0) {
        throw new SandboxSignerError('INVALID_AUTH_SCOPE', 'Nested subInvocations are forbidden on deposit auth');
      }
      const rootFn = entry.rootInvocation.function;
      if (rootFn.type !== 'sorobanAuthorizedFunctionTypeContractFn') {
        throw new SandboxSignerError('INVALID_AUTH_SCOPE', 'Unexpected auth function type');
      }
      const authContract = parseContractId(Address.fromScAddress(rootFn.contractFn.contractAddress).toString());
      if (
        authContract !== this.config.xlmSacContractId ||
        extractSymbolString(rootFn.contractFn.functionName) !== 'transfer'
      ) {
        throw new SandboxSignerError('INVALID_AUTH_SCOPE', 'Auth entry contract/function does not match XLM SAC transfer');
      }
    }

    tx.sign(this.#depositorKeypair);
    const txHash = parseHexSha256(Buffer.from(tx.hash()).toString('hex'), 'signedDepositTxHash');
    return { signedTransactionXdr: tx.toXDR(), txHash };
  }

  /**
   * Sign an authorized sweep strictly for the approved sandbox vault, XLM SAC,
   * allowlisted sandbox treasury, and bounded sandbox amount by delegating to
   * the existing `LocalTestnetKeypairSigner` (inheriting full raw-XDR validation).
   */
  async signPreparedAuthorizedSweep(
    preparedTransactionXdr: string,
    context: SweepSignContext,
  ): Promise<SignedSweepTransaction> {
    if (context.networkPassphrase !== APPROVED_TESTNET_PASSPHRASE) {
      throw new SandboxSignerError('MAINNET_FORBIDDEN', 'Only Stellar Testnet sweeps are permitted');
    }
    if (context.vaultContractId !== this.config.vaultContractId) {
      throw new SandboxSignerError('CONTRACT_MISMATCH', 'Sweep context vaultContractId does not match approved sandbox vault');
    }
    if (context.sacContractId !== this.config.xlmSacContractId) {
      throw new SandboxSignerError('CONTRACT_MISMATCH', 'Sweep context sacContractId does not match approved XLM SAC');
    }
    if (context.destinationAddress !== this.config.treasuryAddress) {
      throw new SandboxSignerError('ARG_MISMATCH', 'Sweep destination must equal approved sandbox treasury');
    }
    if (context.amountStroops > this.config.fixedDepositAmountStroops) {
      throw new SandboxSignerError('ARG_MISMATCH', 'Sweep amount exceeds fixed sandbox deposit cap');
    }
    if (context.maxFeeStroops > this.config.maxFeeStroops) {
      throw new SandboxSignerError('FEE_EXCEEDS_CAP', 'Sweep maxFeeStroops exceeds sandbox fee cap');
    }
    return this.#sweeperSigner.signSweepTransaction(preparedTransactionXdr, context);
  }

  /**
   * Construct, independently validate, and sign the genuine negative-test transaction:
   * an unauthorized invocation of `WFlowVault::sweep` signed ONLY by the unprivileged
   * depositor account (non-Sweeper), with `auth: []`, non-allowlisted destination
   * (`depositorPublicKey`), `amount = 1` stroop, and a read-only Soroban footprint
   * (`readWrite: []`) so state mutation and fund transfer are structurally impossible.
   *
   * On Stellar Testnet, Soroban Host traps at `sweeper.require_auth()`
   * (`contracts/wflow-vault/src/lib.rs:201`) with `Error(Auth, InvalidAction)`.
   */
  buildAndSignNegativeUnauthorizedSweep(
    params: NegativeUnauthorizedSweepBuildParams,
  ): SignedSandboxTransaction & {
    readonly maxLedger: LedgerSeq;
    readonly sweepIdHex: HexSha256;
    readonly targetContractId: ContractId;
    readonly unauthorizedCaller: AccountAddress;
  } {
    if (params.depositorAccount.accountId() !== this.config.depositorPublicKey) {
      throw new SandboxSignerError('SOURCE_MISMATCH', 'Negative test must use unprivileged depositor account');
    }
    if (this.config.depositorPublicKey === this.config.sweeperPublicKey) {
      throw new SandboxSignerError('ROLE_SEPARATION_VIOLATION', 'Unauthorized caller must never equal Sweeper');
    }

    const maxLedger = (params.currentLedger + BigInt(this.config.txTimeoutLedgers)) as LedgerSeq;
    const sweepIdBytes = crypto
      .createHash('sha256')
      .update(`wflow:sandbox:negative-auth:${this.config.vaultContractId}:${params.observedSweepNonce.toString(10)}:${params.requestTag}`)
      .digest();
    const sweepIdHex = parseHexSha256(sweepIdBytes.toString('hex'), 'negativeSweepId');

    const vaultContract = new Contract(this.config.vaultContractId);
    const invokeOp = Operation.invokeHostFunction({
      func: xdr.HostFunction.hostFunctionTypeInvokeContract(
        new xdr.InvokeContractArgs({
          contractAddress: vaultContract.address().toScAddress(),
          functionName: 'sweep',
          args: [
            xdr.ScVal.scvU64(xdr.Uint64.fromString(params.observedSweepNonce.toString(10))),
            xdr.ScVal.scvBytes(sweepIdBytes),
            Address.fromString(this.config.xlmSacContractId).toScVal(),
            Address.fromString(this.config.depositorPublicKey).toScVal(), // non-allowlisted defense-in-depth
            nativeToScVal(1n as PositiveI128, { type: 'i128' }),
          ],
        }),
      ),
      auth: [], // Deliberately zero Sweeper authorization entries
    });

    // Minimal read-only Soroban footprint (ContractInstance + pinned ContractCode ONLY; ZERO writable keys)
    const wasmCodeKey = xdr.LedgerKey.contractCode(
      new xdr.LedgerKeyContractCode({
        hash: Buffer.from(this.config.pinnedWasmSha256, 'hex'),
      }),
    );
    const sorobanData = new xdr.SorobanTransactionData({
      ext: xdr.SorobanTransactionDataExt.v0(),
      resources: new xdr.SorobanResources({
        footprint: new xdr.LedgerFootprint({
          readOnly: [vaultContract.getFootprint(), wasmCodeKey],
          readWrite: [],
        }),
        instructions: 2_500_000,
        diskReadBytes: 32_768,
        writeBytes: 0,
      }),
      resourceFee: xdr.Int64.fromString('300000'),
    });

    const unsignedTx = new TransactionBuilder(params.depositorAccount, {
      fee: '100000',
      networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
    })
      .addMemo(Memo.none())
      .addOperation(invokeOp)
      .setSorobanData(sorobanData)
      .setLedgerbounds(0, Number(maxLedger))
      .setTimeout(0)
      .build();

    // Independently re-parse and verify safety invariants before signing with depositor key
    const validatedTx = this.validateNegativeUnauthorizedSweepXdr(
      unsignedTx.toXDR(),
      maxLedger,
      sweepIdHex,
      params.observedSweepNonce,
    );

    validatedTx.sign(this.#depositorKeypair);
    const txHash = parseHexSha256(Buffer.from(validatedTx.hash()).toString('hex'), 'negativeTxHash');
    return {
      signedTransactionXdr: validatedTx.toXDR(),
      txHash,
      maxLedger,
      sweepIdHex,
      targetContractId: this.config.vaultContractId,
      unauthorizedCaller: this.config.depositorPublicKey,
    };
  }

  validateNegativeUnauthorizedSweepXdr(
    unsignedXdr: string,
    maxLedger: LedgerSeq,
    expectedSweepId: HexSha256,
    expectedNonce: U64,
  ): Transaction {
    const tx = parseUnsignedTestnetTx(
      unsignedXdr,
      this.config.depositorPublicKey,
      this.config.maxFeeStroops,
      maxLedger,
    );

    const op = tx.operations[0]!;
    if (op.type !== 'invokeHostFunction' || op.func.type !== 'hostFunctionTypeInvokeContract') {
      throw new SandboxSignerError('INVALID_OPERATION_TYPE', 'Negative test must invoke WFlowVault::sweep');
    }
    if ((op.auth ?? []).length !== 0) {
      throw new SandboxSignerError('INVALID_AUTH_SCOPE', 'Negative unauthorized sweep must carry zero auth entries');
    }

    const invoke = op.func.invokeContract;
    const contractId = parseContractId(Address.fromScAddress(invoke.contractAddress).toString());
    if (contractId !== this.config.vaultContractId) {
      throw new SandboxSignerError('CONTRACT_MISMATCH', 'Negative test must target approved sandbox vault');
    }
    if (extractSymbolString(invoke.functionName) !== 'sweep') {
      throw new SandboxSignerError('FUNCTION_MISMATCH', 'Negative test function must be "sweep"');
    }
    if (invoke.args.length !== 5) {
      throw new SandboxSignerError('ARG_MISMATCH', 'Negative sweep requires 5 arguments');
    }

    const nonceArg = invoke.args[0]!;
    const sweepIdArg = invoke.args[1]!;
    const tokenArg = invoke.args[2]!;
    const destArg = invoke.args[3]!;
    const amtArg = invoke.args[4]!;

    if (nonceArg.type !== 'scvU64' || parseU64(scValToBigInt(nonceArg)) !== expectedNonce) {
      throw new SandboxSignerError('ARG_MISMATCH', 'Negative test nonce mismatch');
    }
    const rawSweepId = sweepIdArg.type === 'scvBytes' ? extractRawBytes(sweepIdArg.bytes) : null;
    if (!rawSweepId || Buffer.from(rawSweepId).toString('hex') !== expectedSweepId) {
      throw new SandboxSignerError('ARG_MISMATCH', 'Negative test sweepId mismatch');
    }
    if (
      tokenArg.type !== 'scvAddress' ||
      parseContractId(Address.fromScAddress(tokenArg.address).toString()) !== this.config.xlmSacContractId
    ) {
      throw new SandboxSignerError('ARG_MISMATCH', 'Negative test token must be approved XLM SAC');
    }
    if (
      destArg.type !== 'scvAddress' ||
      parseAccountAddress(Address.fromScAddress(destArg.address).toString()) !== this.config.depositorPublicKey
    ) {
      throw new SandboxSignerError(
        'ARG_MISMATCH',
        'Negative test destination must be non-allowlisted depositor account (defense-in-depth)',
      );
    }
    if (amtArg.type !== 'scvI128' || scValToBigInt(amtArg) !== 1n) {
      throw new SandboxSignerError('ARG_MISMATCH', 'Negative test amount must be 1 stroop');
    }

    // Ensure Soroban footprint has ZERO writable keys and ZERO write bytes
    const txEnv = tx.toEnvelope();
    if (txEnv.type !== 'envelopeTypeTx') {
      throw new SandboxSignerError('UNSUPPORTED_ENVELOPE_TYPE', 'Expected v1 transaction envelope');
    }
    const rawExt = txEnv.v1.tx.ext;
    if (rawExt.type !== 'sorobanData') {
      throw new SandboxSignerError('WRITABLE_FOOTPRINT_FORBIDDEN', 'Negative test must carry explicit SorobanTransactionData');
    }
    const resources = rawExt.sorobanData.resources;
    if (resources.footprint.readWrite.length !== 0 || resources.writeBytes !== 0) {
      throw new SandboxSignerError(
        'WRITABLE_FOOTPRINT_FORBIDDEN',
        'Negative unauthorized sweep must have zero readWrite footprint keys and writeBytes=0',
      );
    }

    return tx;
  }

  toJSON(): {
    readonly networkPassphrase: string;
    readonly vaultContractId: ContractId;
    readonly xlmSacContractId: ContractId;
    readonly treasuryAddress: AccountAddress;
    readonly sweeperPublicKey: AccountAddress;
    readonly depositorPublicKey: AccountAddress;
  } {
    return {
      networkPassphrase: this.config.networkPassphrase,
      vaultContractId: this.config.vaultContractId,
      xlmSacContractId: this.config.xlmSacContractId,
      treasuryAddress: this.config.treasuryAddress,
      sweeperPublicKey: this.config.sweeperPublicKey,
      depositorPublicKey: this.config.depositorPublicKey,
    };
  }
}
