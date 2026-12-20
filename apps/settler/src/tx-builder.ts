import {
  Account,
  Address,
  Contract,
  Memo,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  rpc,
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
  type VaultErrorCode,
  InvariantViolationError,
  deriveSweepId,
  parseRpcLedgerSeq,
  parseU64,
} from '../../../packages/core/src/index.js';
import type { FailoverSettlerRpcManager } from './rpc-client.js';

export interface BuildSweepTxParams {
  readonly sourceAccount: AccountAddress;
  readonly sourceAccountSeq: string;
  readonly networkPassphrase: string;
  readonly vaultContractId: ContractId;
  readonly sweepBatchId: string;
  readonly expectedNonce: U64;
  readonly sweepId: HexSha256;
  readonly sacContractId: ContractId;
  readonly destinationAddress: StellarAddress;
  readonly amountStroops: PositiveI128;
  readonly timeoutLedger: LedgerSeq;
  readonly baseFeeStroops?: U64;
  readonly timeBoundsSeconds?: number;
}

export type BuildAndSimulateResult =
  | {
      readonly kind: 'READY_TO_SIGN';
      readonly providerId: string;
      readonly preparedTransactionXdr: string;
      readonly feeStroops: U64;
      readonly timeoutLedger: LedgerSeq;
      readonly sourceAccountSeq: string;
      readonly latestLedger: LedgerSeq;
    }
  | {
      readonly kind: 'RESTORE_REQUIRED';
      readonly providerId: string;
      readonly latestLedger: LedgerSeq;
      readonly restoreLedgerKeys: readonly string[];
      readonly detail: string;
    }
  | {
      readonly kind: 'SIMULATION_ERROR';
      readonly providerId: string;
      readonly latestLedger: LedgerSeq;
      readonly errorMessage: string;
      readonly vaultErrorCode: VaultErrorCode | null;
    }
  | {
      readonly kind: 'FEE_EXCEEDS_CAP';
      readonly providerId: string;
      readonly latestLedger: LedgerSeq;
      readonly assembledFeeStroops: U64;
      readonly maxFeeStroops: U64;
    };

/**
 * Construct an unsigned WFlowVault::sweep() transaction with:
 * - Memo.none()
 * - Consensus-enforced CAP-21 LedgerBounds { minLedger: 0, maxLedger: timeoutLedger }
 * - Bounded wall-clock TimeBounds safety envelope
 * - Exact u64 / BytesN<32> / Address / i128 ScVal encoding (zero JS Number loss)
 */
export function buildRawSweepTransaction(params: BuildSweepTxParams): Transaction {
  if (params.destinationAddress === params.vaultContractId) {
    throw new InvariantViolationError('Sweep destination cannot equal vaultContractId');
  }
  const expectedSweepId = deriveSweepId({
    vaultContractId: params.vaultContractId,
    expectedNonce: params.expectedNonce,
    sweepBatchId: params.sweepBatchId,
  });
  if (params.sweepId !== expectedSweepId) {
    throw new InvariantViolationError(
      `Sweep ID mismatch in tx-builder: got ${params.sweepId}, expected ${expectedSweepId}`,
    );
  }
  if (params.timeoutLedger <= 0n || params.timeoutLedger > 0xffff_ffffn) {
    throw new InvariantViolationError(
      `timeoutLedger must be a positive u32 ledger sequence (got ${params.timeoutLedger.toString(10)})`,
    );
  }

  const baseFee = params.baseFeeStroops ?? parseU64('100000');
  const timeBoundsSeconds = params.timeBoundsSeconds ?? 300;
  if (!Number.isSafeInteger(timeBoundsSeconds) || timeBoundsSeconds <= 0) {
    throw new InvariantViolationError(`Invalid timeBoundsSeconds: ${String(timeBoundsSeconds)}`);
  }

  const contract = new Contract(params.vaultContractId);
  const sweepOp = contract.call(
    'sweep',
    nativeToScVal(params.expectedNonce, { type: 'u64' }),
    xdr.ScVal.scvBytes(Uint8Array.from(Buffer.from(params.sweepId, 'hex'))),
    Address.fromString(params.sacContractId).toScVal(),
    Address.fromString(params.destinationAddress).toScVal(),
    nativeToScVal(params.amountStroops, { type: 'i128' }),
  );

  const account = new Account(params.sourceAccount, params.sourceAccountSeq);
  return new TransactionBuilder(account, {
    fee: baseFee.toString(10),
    networkPassphrase: params.networkPassphrase,
  })
    .addOperation(sweepOp)
    .addMemo(Memo.none())
    .setLedgerbounds(0, Number(params.timeoutLedger))
    .setTimeout(timeBoundsSeconds)
    .build();
}

/**
 * Explicitly simulate and assemble a WFlowVault::sweep() transaction.
 *
 * CRITICAL SAFETY RULES:
 * - NEVER calls server.prepareTransaction() (which silently assembles even when restorePreamble is present).
 * - ALWAYS calls simulateTransaction() explicitly and rejects RESTORE_REQUIRED fail-closed BEFORE assembly.
 * - Verifies CAP-21 LedgerBounds, Memo.none(), and exact BigInt fee cap after rpc.assembleTransaction().
 */
export async function buildAndSimulateSweepTransaction(
  rpcManager: FailoverSettlerRpcManager,
  params: BuildSweepTxParams & { readonly maxFeeStroops: U64 },
): Promise<BuildAndSimulateResult> {
  const rawTx = buildRawSweepTransaction(params);
  const sim = await rpcManager.simulateTransaction(rawTx.toXDR());

  if (sim.kind === 'RESTORE_REQUIRED') {
    return {
      kind: 'RESTORE_REQUIRED',
      providerId: sim.providerId,
      latestLedger: sim.latestLedger,
      restoreLedgerKeys: sim.restoreLedgerKeys,
      detail: sim.detail,
    };
  }

  if (sim.kind === 'ERROR') {
    return {
      kind: 'SIMULATION_ERROR',
      providerId: sim.providerId,
      latestLedger: sim.latestLedger,
      errorMessage: sim.errorMessage,
      vaultErrorCode: sim.vaultErrorCode,
    };
  }

  const assembled = rpc.assembleTransaction(rawTx, sim.rawResponse).build();

  // Verify assembleTransaction preserved consensus-enforced CAP-21 LedgerBounds & Memo.none()
  if (
    !assembled.ledgerBounds ||
    assembled.ledgerBounds.minLedger !== 0 ||
    parseRpcLedgerSeq(assembled.ledgerBounds.maxLedger) !== params.timeoutLedger
  ) {
    throw new InvariantViolationError(
      'rpc.assembleTransaction did not preserve CAP-21 LedgerBounds on assembled sweep transaction',
    );
  }
  if (assembled.memo.type !== 'none') {
    throw new InvariantViolationError('Assembled sweep transaction does not have Memo.none()');
  }

  const assembledFee = parseU64(assembled.fee);
  if (assembledFee > params.maxFeeStroops) {
    return {
      kind: 'FEE_EXCEEDS_CAP',
      providerId: sim.providerId,
      latestLedger: sim.latestLedger,
      assembledFeeStroops: assembledFee,
      maxFeeStroops: params.maxFeeStroops,
    };
  }

  return {
    kind: 'READY_TO_SIGN',
    providerId: sim.providerId,
    preparedTransactionXdr: assembled.toXDR(),
    feeStroops: assembledFee,
    timeoutLedger: params.timeoutLedger,
    sourceAccountSeq: params.sourceAccountSeq,
    latestLedger: sim.latestLedger,
  };
}
