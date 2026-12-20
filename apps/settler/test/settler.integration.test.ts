import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import {
  Address,
  Keypair,
  Networks,
  SorobanDataBuilder,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToBigInt,
  xdr,
} from '@stellar/stellar-sdk';
import {
  type AccountAddress,
  type ContractId,
  type HexSha256,
  type StellarAddress,
  VaultErrorCode,
  type WFlowSweepRecord,
  type WFlowTokenConfig,
  encodeTokenConfigScVal,
  encodeWAddress,
  parseAccountAddress,
  parseContractId,
  parseHexSha256,
  parseLedgerSeq,
  parsePositiveI128,
  parseStellarAddress,
  parseU64,
} from '../../../packages/core/src/index.js';
import {
  SettlerConflictError,
  type SettlementVaultRecord,
  createDbPool,
  findActiveSweepBatchForVault,
  getSweepAttempts,
  getSweepBatchById,
  getSweepBatchDeposits,
  listSettlementVaults,
  loadDbEnv,
  resolveBatchFailedRetryableAndUnlink,
  runMigrations,
} from '../../../packages/db/src/index.js';
import {
  type ContractWasmHashSnapshot,
  FailoverSettlerRpcManager,
  type GetTransactionOutcome,
  LocalTestnetKeypairSigner,
  PINNED_WFLOW_VAULT_WASM_SHA256,
  type SendTransactionOutcome,
  type SettlerAccountSnapshot,
  type SettlerConfig,
  type SettlerRpcHealth,
  type SettlerRpcProvider,
  SettlerRpcArchivalError,
  SettlerRpcTransientError,
  SignerValidationError,
  type SimulationOutcome,
  type VaultSigner,
  runVaultSettlementCycle,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '..', '..', '..', 'db', 'migrations');

const TESTNET = Networks.TESTNET;
const VAULT_C = parseContractId('CABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34HS3K');
const VAULT2_C = parseContractId('CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA');
const SAC_C = parseContractId('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');
const WASM_HASH = PINNED_WFLOW_VAULT_WASM_SHA256;

function makeSimSuccess(
  retval: xdr.ScVal,
  latestLedger: number,
  minResourceFee = '150000',
): rpc.Api.SimulateTransactionSuccessResponse {
  const sorobanData = new SorobanDataBuilder()
    .setResources(100_000, 1_000, 1_000)
    .setResourceFee(minResourceFee)
    .build();
  const parsed = rpc.parseRawSimulation({
    id: 'sim-mem',
    latestLedger,
    minResourceFee,
    transactionData: sorobanData.toXDR('base64'),
    results: [{ xdr: retval.toXDR('base64'), auth: [] }],
  });
  if (!rpc.Api.isSimulationSuccess(parsed)) {
    throw new Error('Failed to build synthetic SimulateTransactionSuccessResponse');
  }
  return parsed;
}

function encodeVaultInfoScVal(params: {
  readonly admin: StellarAddress;
  readonly sweeper: StellarAddress;
  readonly pauser: StellarAddress;
  readonly paused: boolean;
  readonly sweepNonce: bigint;
  readonly tokenCount?: number;
  readonly destinationCount?: number;
  readonly networkIdHex?: HexSha256 | null;
}): xdr.ScVal {
  const netId = params.networkIdHex
    ? Buffer.from(params.networkIdHex, 'hex')
    : crypto.createHash('sha256').update(TESTNET).digest();
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('admin'), val: Address.fromString(params.admin).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('destination_count'), val: nativeToScVal(params.destinationCount ?? 1, { type: 'u32' }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('max_allowed_destinations'), val: nativeToScVal(16, { type: 'u32' }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('max_allowed_tokens'), val: nativeToScVal(16, { type: 'u32' }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('network_id'), val: xdr.ScVal.scvBytes(Uint8Array.from(netId)) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('paused'), val: xdr.ScVal.scvBool(params.paused) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('pauser'), val: Address.fromString(params.pauser).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('pending_admin'), val: xdr.ScVal.scvVoid() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('protocol_tag'), val: xdr.ScVal.scvString('WFLOWVLT') }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('sweep_nonce'), val: nativeToScVal(params.sweepNonce, { type: 'u64' }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('sweeper'), val: Address.fromString(params.sweeper).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('token_count'), val: nativeToScVal(params.tokenCount ?? 1, { type: 'u32' }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('version'), val: nativeToScVal(1, { type: 'u32' }) }),
  ]);
}

function encodeSweepRecordScVal(rec: WFlowSweepRecord): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('amount'), val: nativeToScVal(rec.amount, { type: 'i128' }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('destination'), val: Address.fromString(rec.destination).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('is_rescue'), val: xdr.ScVal.scvBool(rec.isRescue) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('ledger'), val: nativeToScVal(Number(rec.ledger), { type: 'u32' }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('nonce'), val: nativeToScVal(rec.nonce, { type: 'u64' }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('token'), val: Address.fromString(rec.token).toScVal() }),
  ]);
}

interface MockVaultChainState {
  vaultId: string;
  contractId: ContractId;
  wasmHash: HexSha256;
  admin: StellarAddress;
  sweeper: StellarAddress;
  pauser: StellarAddress;
  paused: boolean;
  sweepNonce: bigint;
  tokenConfigs: Map<string, WFlowTokenConfig>;
  allowedDestinations: Set<string>;
  balances: Map<string, bigint>;
  windowSpent: Map<string, bigint>;
  totalSwept: Map<string, bigint>;
  totalRescued: Map<string, bigint>;
  sweepRecords: Map<string, WFlowSweepRecord>;
}

/**
 * Controllable deterministic in-memory Stellar RPC provider simulating WFlowVault state,
 * account sequence enforcement (detecting tx_bad_seq!), send/poll behaviors, and fault injection.
 */
class InMemorySettlerRpcProvider implements SettlerRpcProvider {
  readonly providerId: string;
  latestLedger: bigint = 1010n;
  oldestLedger: bigint = 900n;
  readonly accountSeqs = new Map<string, bigint>();
  readonly vaults = new Map<string, MockVaultChainState>();
  readonly txOutcomes = new Map<string, GetTransactionOutcome>();
  readonly sentTxHashes: string[] = [];
  readonly observedAccountSeqs: string[] = [];

  // Fault injection switches
  sweepSimBehavior: 'NORMAL' | 'RESTORE_REQUIRED' | 'ERROR_PAUSED' | 'HIGH_FEE' = 'NORMAL';
  sweepRecordArchivalError = false;
  failAllRequests = false;
  overrideSendTxHash: HexSha256 | null = null;
  overrideVaultInfoNetworkIdHex: HexSha256 | null = null;
  onSendAttempt: ((step: string) => void) | null = null;
  sendPlan: Array<'EXECUTE' | 'TRY_AGAIN_LATER' | 'DUPLICATE' | 'TRANSIENT_TIMEOUT' | 'ERROR' | 'PENDING_DROP' | 'PENDING_FINALIZED_FAIL'> = [];
  pendingFailCode: VaultErrorCode | null = VaultErrorCode.ExceedsWindowLimit;
  onExecuteSweep: ((args: {
    vaultContractId: ContractId;
    vaultId: string;
    nonce: bigint;
    sweepId: HexSha256;
    token: ContractId;
    destination: StellarAddress;
    amount: bigint;
    ledger: bigint;
    txHash: HexSha256;
  }) => Promise<void>) | null = null;
  sendDelayMs = 0;

  constructor(providerId: string) {
    this.providerId = providerId;
  }

  private assertNotFailed(): void {
    if (this.failAllRequests) {
      throw new SettlerRpcTransientError(this.providerId, 'Simulated total provider outage');
    }
  }

  async getHealth(): Promise<SettlerRpcHealth> {
    this.assertNotFailed();
    return {
      providerId: this.providerId,
      status: 'healthy',
      oldestLedger: parseLedgerSeq(this.oldestLedger),
      latestLedger: parseLedgerSeq(this.latestLedger),
      ledgerRetentionWindow: 120_960,
    };
  }

  async getAccount(accountId: AccountAddress): Promise<SettlerAccountSnapshot> {
    this.assertNotFailed();
    const seq = this.accountSeqs.get(accountId) ?? 100n;
    return {
      providerId: this.providerId,
      accountId,
      sequence: seq.toString(10),
      latestLedger: parseLedgerSeq(this.latestLedger),
    };
  }

  async getContractWasmHash(contractId: ContractId): Promise<ContractWasmHashSnapshot> {
    this.assertNotFailed();
    const v = this.vaults.get(contractId);
    if (!v) {
      throw new SettlerRpcArchivalError(this.providerId, `Vault ${contractId} missing/archived`);
    }
    return {
      providerId: this.providerId,
      wasmHash: v.wasmHash,
      latestLedger: parseLedgerSeq(this.latestLedger),
    };
  }

  async simulateTransaction(transactionXdr: string): Promise<SimulationOutcome> {
    this.assertNotFailed();
    const parsed = TransactionBuilder.fromXDR(transactionXdr, TESTNET);
    if ('innerTransaction' in parsed) {
      throw new Error('Unexpected FeeBumpTransaction in mock');
    }
    const op = parsed.operations[0]!;
    if (op.type !== 'invokeHostFunction' || op.func.type !== 'hostFunctionTypeInvokeContract') {
      throw new Error('Unexpected op type in mock');
    }
    const inv = op.func.invokeContract;
    const contractId = parseContractId(Address.fromScAddress(inv.contractAddress).toString());
    const fn = String(inv.functionName);
    const v = this.vaults.get(contractId);
    if (!v) {
      return {
        kind: 'ERROR',
        providerId: this.providerId,
        latestLedger: parseLedgerSeq(this.latestLedger),
        errorMessage: `Unknown vault ${contractId}`,
        vaultErrorCode: null,
      };
    }

    if (fn === 'sweep') {
      if (this.sweepSimBehavior === 'RESTORE_REQUIRED') {
        return {
          kind: 'RESTORE_REQUIRED',
          providerId: this.providerId,
          latestLedger: parseLedgerSeq(this.latestLedger),
          minRestoreFeeStroops: parseU64('50000'),
          restoreLedgerKeys: ['mock-archived-sweep-id-key'],
          detail: 'Simulated restorePreamble on UsedSweepId persistent entry',
        };
      }
      if (this.sweepSimBehavior === 'ERROR_PAUSED') {
        return {
          kind: 'ERROR',
          providerId: this.providerId,
          latestLedger: parseLedgerSeq(this.latestLedger),
          errorMessage: 'HostError: Error(Contract, #4) VaultPaused',
          vaultErrorCode: VaultErrorCode.VaultPaused,
        };
      }
      const fee = this.sweepSimBehavior === 'HIGH_FEE' ? '5000000' : '150000';
      const retval = nativeToScVal(v.sweepNonce, { type: 'u64' });
      return {
        kind: 'SUCCESS',
        providerId: this.providerId,
        rawResponse: makeSimSuccess(retval, Number(this.latestLedger), fee),
        minResourceFeeStroops: parseU64(fee),
        latestLedger: parseLedgerSeq(this.latestLedger),
        returnValueXdr: retval.toXDR('base64'),
      };
    }

    let retval: xdr.ScVal;
    if (fn === 'vault_info') {
      retval = encodeVaultInfoScVal({
        admin: v.admin,
        sweeper: v.sweeper,
        pauser: v.pauser,
        paused: v.paused,
        sweepNonce: v.sweepNonce,
        tokenCount: v.tokenConfigs.size,
        destinationCount: v.allowedDestinations.size,
        networkIdHex: this.overrideVaultInfoNetworkIdHex,
      });
    } else if (fn === 'sweep_nonce') {
      retval = nativeToScVal(v.sweepNonce, { type: 'u64' });
    } else if (fn === 'token_config') {
      const tok = Address.fromScAddress((inv.args[0] as xdr.ScVal & { address: xdr.ScAddress }).address).toString();
      const cfg = v.tokenConfigs.get(tok);
      retval = cfg ? encodeTokenConfigScVal(cfg) : xdr.ScVal.scvVoid();
    } else if (fn === 'is_destination_allowed') {
      const dest = Address.fromScAddress((inv.args[0] as xdr.ScVal & { address: xdr.ScAddress }).address).toString();
      retval = xdr.ScVal.scvBool(v.allowedDestinations.has(dest));
    } else if (fn === 'vault_balance') {
      const tok = Address.fromScAddress((inv.args[0] as xdr.ScVal & { address: xdr.ScAddress }).address).toString();
      retval = nativeToScVal(v.balances.get(tok) ?? 0n, { type: 'i128' });
    } else if (fn === 'window_spent') {
      const tok = Address.fromScAddress((inv.args[0] as xdr.ScVal & { address: xdr.ScAddress }).address).toString();
      retval = nativeToScVal(v.windowSpent.get(tok) ?? 0n, { type: 'i128' });
    } else if (fn === 'total_swept') {
      const tok = Address.fromScAddress((inv.args[0] as xdr.ScVal & { address: xdr.ScAddress }).address).toString();
      retval = nativeToScVal(v.totalSwept.get(tok) ?? 0n, { type: 'i128' });
    } else if (fn === 'total_rescued') {
      const tok = Address.fromScAddress((inv.args[0] as xdr.ScVal & { address: xdr.ScAddress }).address).toString();
      retval = nativeToScVal(v.totalRescued.get(tok) ?? 0n, { type: 'i128' });
    } else if (fn === 'sweep_record') {
      if (this.sweepRecordArchivalError) {
        return {
          kind: 'RESTORE_REQUIRED',
          providerId: this.providerId,
          latestLedger: parseLedgerSeq(this.latestLedger),
          minRestoreFeeStroops: parseU64('50000'),
          restoreLedgerKeys: ['archived-used-sweep-id'],
          detail: 'Simulated archival error reading sweep_record()',
        };
      }
      const rawBytes = (inv.args[0] as xdr.ScVal & { bytes: { value: Uint8Array } }).bytes.value;
      const sweepIdHex = Buffer.from(rawBytes).toString('hex');
      const rec = v.sweepRecords.get(sweepIdHex);
      retval = rec ? encodeSweepRecordScVal(rec) : xdr.ScVal.scvVoid();
    } else {
      throw new Error(`Unsupported mock method ${fn}`);
    }

    return {
      kind: 'SUCCESS',
      providerId: this.providerId,
      rawResponse: makeSimSuccess(retval, Number(this.latestLedger), '100000'),
      minResourceFeeStroops: parseU64('100000'),
      latestLedger: parseLedgerSeq(this.latestLedger),
      returnValueXdr: retval.toXDR('base64'),
    };
  }

  async sendTransaction(signedTransactionXdr: string): Promise<SendTransactionOutcome> {
    this.assertNotFailed();
    if (this.sendDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.sendDelayMs));
    }
    const parsed = TransactionBuilder.fromXDR(signedTransactionXdr, TESTNET);
    if ('innerTransaction' in parsed) {
      throw new Error('Unexpected FeeBump');
    }
    const txHash = parseHexSha256(Buffer.from(parsed.hash()).toString('hex'), 'mockTxHash');
    const returnedTxHash = this.overrideSendTxHash ?? txHash;
    this.sentTxHashes.push(txHash);
    this.observedAccountSeqs.push(parsed.sequence);

    const step = this.sendPlan.shift() ?? 'EXECUTE';
    this.onSendAttempt?.(step);
    if (step === 'TRANSIENT_TIMEOUT') {
      throw new SettlerRpcTransientError(this.providerId, 'Simulated sendTransaction timeout');
    }
    if (step === 'TRY_AGAIN_LATER') {
      return {
        status: 'TRY_AGAIN_LATER',
        providerId: this.providerId,
        txHash: returnedTxHash,
        latestLedger: parseLedgerSeq(this.latestLedger),
      };
    }
    if (step === 'ERROR') {
      return {
        status: 'ERROR',
        providerId: this.providerId,
        txHash: returnedTxHash,
        latestLedger: parseLedgerSeq(this.latestLedger),
        errorResultXdr: null,
        errorSummary: 'txBadSeq',
      };
    }

    // Check classic account sequence number (proves shared-signer lock prevents tx_bad_seq!)
    const expectedNextSeq = (this.accountSeqs.get(parsed.source) ?? 100n) + 1n;
    const txSeq = BigInt(parsed.sequence);
    if (step !== 'DUPLICATE' && txSeq !== expectedNextSeq) {
      return {
        status: 'ERROR',
        providerId: this.providerId,
        txHash: returnedTxHash,
        latestLedger: parseLedgerSeq(this.latestLedger),
        errorResultXdr: null,
        errorSummary: `txBadSeq(got=${txSeq.toString(10)},expected=${expectedNextSeq.toString(10)})`,
      };
    }

    if (step === 'PENDING_DROP') {
      // Never lands on-chain; sequence not consumed
      return {
        status: 'PENDING',
        providerId: this.providerId,
        txHash: returnedTxHash,
        latestLedger: parseLedgerSeq(this.latestLedger),
      };
    }

    if (step === 'PENDING_FINALIZED_FAIL') {
      // Finalized txFAILED: consumes classic account sequence, rolls back vault SweepNonce & UsedSweepId!
      this.accountSeqs.set(parsed.source, txSeq);
      this.latestLedger += 1n;
      this.txOutcomes.set(txHash, {
        status: 'FAILED',
        providerId: this.providerId,
        ledger: parseLedgerSeq(this.latestLedger),
        latestLedger: parseLedgerSeq(this.latestLedger),
        oldestLedger: parseLedgerSeq(this.oldestLedger),
        resultXdr: null,
        vaultErrorCode: this.pendingFailCode,
      });
      return {
        status: 'PENDING',
        providerId: this.providerId,
        txHash: returnedTxHash,
        latestLedger: parseLedgerSeq(this.latestLedger),
      };
    }

    // EXECUTE (or DUPLICATE after earlier acceptance): execute atomic WFlowVault::sweep state transition
    if (!this.txOutcomes.has(txHash)) {
      const op = parsed.operations[0]!;
      if (op.type !== 'invokeHostFunction' || op.func.type !== 'hostFunctionTypeInvokeContract') {
        throw new Error('Bad op');
      }
      const inv = op.func.invokeContract;
      const contractId = parseContractId(Address.fromScAddress(inv.contractAddress).toString());
      const v = this.vaults.get(contractId)!;
      const nonce = scValToBigInt(inv.args[0]!);
      const sweepId = parseHexSha256(
        Buffer.from((inv.args[1] as xdr.ScVal & { bytes: { value: Uint8Array } }).bytes.value).toString('hex'),
      );
      const token = parseContractId(Address.fromScAddress((inv.args[2] as xdr.ScVal & { address: xdr.ScAddress }).address).toString());
      const destination = parseStellarAddress(
        Address.fromScAddress((inv.args[3] as xdr.ScVal & { address: xdr.ScAddress }).address).toString(),
      );
      const amount = scValToBigInt(inv.args[4]!);

      this.accountSeqs.set(parsed.source, txSeq);
      this.latestLedger += 1n;
      const execLedger = this.latestLedger;
      v.sweepNonce = nonce + 1n;
      v.balances.set(token, (v.balances.get(token) ?? 0n) - amount);
      v.windowSpent.set(token, (v.windowSpent.get(token) ?? 0n) + amount);
      v.totalSwept.set(token, (v.totalSwept.get(token) ?? 0n) + amount);
      v.sweepRecords.set(sweepId, {
        nonce: parseU64(nonce),
        ledger: parseLedgerSeq(execLedger),
        token,
        destination,
        amount: parsePositiveI128(amount),
        isRescue: false,
      });

      this.txOutcomes.set(txHash, {
        status: 'SUCCESS',
        providerId: this.providerId,
        ledger: parseLedgerSeq(execLedger),
        latestLedger: parseLedgerSeq(execLedger),
        oldestLedger: parseLedgerSeq(this.oldestLedger),
        returnValueXdr: nativeToScVal(nonce, { type: 'u64' }).toXDR('base64'),
      });

      if (this.onExecuteSweep) {
        await this.onExecuteSweep({
          vaultContractId: contractId,
          vaultId: v.vaultId,
          nonce,
          sweepId,
          token,
          destination,
          amount,
          ledger: execLedger,
          txHash,
        });
      }
    }

    return {
      status: step === 'DUPLICATE' ? 'DUPLICATE' : 'PENDING',
      providerId: this.providerId,
      txHash: returnedTxHash,
      latestLedger: parseLedgerSeq(this.latestLedger),
    };
  }

  async getTransaction(txHash: HexSha256): Promise<GetTransactionOutcome> {
    this.assertNotFailed();
    const found = this.txOutcomes.get(txHash);
    if (!found) {
      return {
        status: 'NOT_FOUND',
        providerId: this.providerId,
        latestLedger: parseLedgerSeq(this.latestLedger),
        oldestLedger: parseLedgerSeq(this.oldestLedger),
      };
    }
    return {
      ...found,
      latestLedger: parseLedgerSeq(this.latestLedger),
      oldestLedger: parseLedgerSeq(this.oldestLedger),
    };
  }
}

function makeTestConfig(databaseUrl: string): SettlerConfig {
  return {
    databaseUrl,
    networkPassphrase: TESTNET,
    primaryRpcUrl: 'https://soroban-testnet.stellar.org',
    primaryRpcProviderId: 'primary',
    secondaryRpcUrl: undefined,
    secondaryRpcProviderId: 'secondary',
    rpcTimeoutMs: 5_000,
    txTimeoutLedgers: 10n,
    txPollIntervalMs: 10,
    txMaxInlinePolls: 3,
    maxSendRetries: 2,
    maxFeeStroops: parseU64('1000000'),
    maxDepositsPerBatch: 500,
    maxIndexerLagLedgers: 5n,
    maxHealthAgeSeconds: 120,
    maxReconAgeSeconds: 300,
    pollIntervalMs: 500,
    maxConcurrentVaults: 2,
    shutdownTimeoutMs: 5_000,
    signerLockMaxAttempts: 25,
    signerLockRetryDelayMs: 40,
    logLevel: 'silent',
  };
}

describe('apps/settler PostgreSQL 16.16 integration, concurrency, crash-recovery & safety tests (3D.2)', () => {
  let adminPool: Pool;

  async function createFixture(options: {
    readonly sweeperKp?: Keypair;
    readonly vaultContractId?: ContractId;
  } = {}) {
    const env = loadDbEnv();
    const schemaName = `wflow_3d2_${crypto.randomBytes(6).toString('hex')}`;
    await adminPool.query(`CREATE SCHEMA ${schemaName}`);
    const pool = createDbPool(env.DATABASE_URL, { options: `-c search_path=${schemaName}` });
    await runMigrations(pool, MIGRATIONS_DIR);

    const adminG = parseAccountAddress(Keypair.random().publicKey());
    const pauserG = parseAccountAddress(Keypair.random().publicKey());
    const sweeperKp = options.sweeperKp ?? Keypair.random();
    const sweeperG = parseAccountAddress(sweeperKp.publicKey());
    const treasury1G = parseAccountAddress(Keypair.random().publicKey());
    const treasury2G = parseAccountAddress(Keypair.random().publicKey());
    const vaultContractId = options.vaultContractId ?? VAULT_C;
    const signer = new LocalTestnetKeypairSigner({ secretKey: sweeperKp.secret() });

    const seedVault = async (vContractId: ContractId): Promise<{
      vaultId: string;
      dest1Id: string;
      dest2Id: string;
      customerId: string;
      depAddrId: string;
    }> => {
      const vaultId = crypto.randomUUID();
      const dest1Id = crypto.randomUUID();
      const dest2Id = crypto.randomUUID();
      const customerId = crypto.randomUUID();
      const depAddrId = crypto.randomUUID();

      await pool.query(
        `INSERT INTO vaults (
           vault_id, network_passphrase, contract_id, expected_wasm_hash,
           status, admin_address, sweeper_address, pauser_address, opening_ledger
         ) VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $6, $7, 1000)`,
        [vaultId, TESTNET, vContractId, WASM_HASH, adminG, sweeperG, pauserG],
      );
      await pool.query(
        `INSERT INTO vault_destinations (id, vault_id, destination_address, label, enabled)
         VALUES ($1, $2, $3, 'treasury-1', TRUE), ($4, $2, $5, 'treasury-2', TRUE)`,
        [dest1Id, vaultId, treasury1G, dest2Id, treasury2G],
      );
      await pool.query(
        `INSERT INTO vault_tokens (
           id, vault_id, sac_contract_id, asset_descriptor, onboarding_ledger, opening_balance_stroops,
           max_single_sweep, window_ledgers, window_limit, min_sweep_threshold,
           sweep_enabled, index_enabled, default_destination_id
         ) VALUES ($1, $2, $3, 'native', 1000, 0, 50000000, 17280, 100000000, 10000000, TRUE, TRUE, $4)`,
        [crypto.randomUUID(), vaultId, SAC_C, dest1Id],
      );
      await pool.query(
        `INSERT INTO indexer_checkpoints (
           vault_id, stream_kind, target_contract_id, filter_fingerprint,
           rpc_provider_id, last_processed_ledger, last_chain_ledger, status
         ) VALUES
           ($1, 'SAC_TOKEN', $2, $3, 'primary', 1010, 1010, 'RUNNING'),
           ($1, 'VAULT_CONTRACT', $4, $5, 'primary', 1010, 1010, 'RUNNING')`,
        [vaultId, SAC_C, '11'.repeat(32), vContractId, '22'.repeat(32)],
      );
      await pool.query(
        `INSERT INTO customers (customer_id, external_ref, status) VALUES ($1, $2, 'ACTIVE')`,
        [customerId, `cust-${vaultId.slice(0, 8)}`],
      );
      await pool.query(
        `INSERT INTO deposit_addresses (id, customer_id, vault_id, muxed_id, w_address, status)
         VALUES ($1, $2, $3, 9007199254740999, $4, 'ACTIVE')`,
        [depAddrId, customerId, vaultId, encodeWAddress(vContractId, 9007199254740999n)],
      );
      return { vaultId, dest1Id, dest2Id, customerId, depAddrId };
    };

    const primary = await seedVault(vaultContractId);

    const seedDeposit = async (p: {
      vaultId: string;
      customerId: string | null;
      depAddrId: string | null;
      eventId: string;
      ledger: number;
      amount: bigint;
      classification?: string;
      status?: string;
    }): Promise<string> => {
      const txHash = crypto.randomBytes(32).toString('hex');
      const depId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO chain_events (
           event_id, vault_id, stream_kind, contract_id, event_type,
           ledger, ledger_closed_at, tx_hash, amount_stroops, to_muxed_id, token_contract_id, raw_payload
         ) VALUES ($1, $2, 'SAC_TOKEN', $3, 'transfer', $4, now(), $5, $6, $7, $3, '{}'::jsonb)`,
        [
          p.eventId,
          p.vaultId,
          SAC_C,
          p.ledger,
          txHash,
          p.amount.toString(10),
          p.classification && p.classification !== 'ATTRIBUTED' ? null : '9007199254740999',
        ],
      );
      await pool.query(
        `INSERT INTO deposits (
           deposit_id, event_id, vault_id, sac_contract_id, classification,
           customer_id, deposit_address_id, to_muxed_id, amount_stroops, status, ledger, tx_hash
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          depId,
          p.eventId,
          p.vaultId,
          SAC_C,
          p.classification ?? 'ATTRIBUTED',
          p.customerId,
          p.depAddrId,
          p.classification && p.classification !== 'ATTRIBUTED' ? null : '9007199254740999',
          p.amount.toString(10),
          p.status ?? 'CONFIRMED',
          p.ledger,
          txHash,
        ],
      );
      return depId;
    };

    const indexVaultActionEvent = async (p: {
      vaultId: string;
      vaultContractId: ContractId;
      eventId: string;
      eventType: 'wflow_sweep' | 'wflow_rescue';
      ledger: bigint;
      txHash: HexSha256;
      sweepId: HexSha256;
      nonce: bigint;
      token: ContractId;
      destination: StellarAddress;
      amount: bigint;
    }) => {
      await pool.query(
        `INSERT INTO chain_events (
           event_id, vault_id, stream_kind, contract_id, event_type,
           ledger, ledger_closed_at, tx_hash, to_address, amount_stroops,
           sweep_id, sweep_nonce, token_contract_id, raw_payload
         ) VALUES ($1, $2, 'VAULT_CONTRACT', $3, $4, $5, now(), $6, $7, $8, $9, $10, $11, '{}'::jsonb)
         ON CONFLICT (event_id) DO NOTHING`,
        [
          p.eventId,
          p.vaultId,
          p.vaultContractId,
          p.eventType,
          p.ledger.toString(10),
          p.txHash,
          p.destination,
          p.amount.toString(10),
          p.sweepId,
          p.nonce.toString(10),
          p.token,
        ],
      );
    };

    const rpcProvider = new InMemorySettlerRpcProvider('primary');
    rpcProvider.accountSeqs.set(sweeperG, 100n);
    const registerChainVault = (
      vId: string,
      vContractId: ContractId,
      initialBalance: bigint,
    ): MockVaultChainState => {
      const state: MockVaultChainState = {
        vaultId: vId,
        contractId: vContractId,
        wasmHash: WASM_HASH,
        admin: adminG,
        sweeper: sweeperG,
        pauser: pauserG,
        paused: false,
        sweepNonce: 0n,
        tokenConfigs: new Map([
          [
            SAC_C,
            {
              enabled: true,
              maxSingleSweep: parsePositiveI128('50000000'),
              windowLedgers: 17280,
              windowLimit: parsePositiveI128('100000000'),
            },
          ],
        ]),
        allowedDestinations: new Set([treasury1G, treasury2G]),
        balances: new Map([[SAC_C, initialBalance]]),
        windowSpent: new Map([[SAC_C, 0n]]),
        totalSwept: new Map([[SAC_C, 0n]]),
        totalRescued: new Map([[SAC_C, 0n]]),
        sweepRecords: new Map(),
      };
      rpcProvider.vaults.set(vContractId, state);
      return state;
    };

    const loadVaultRecord = async (vaultId: string): Promise<SettlementVaultRecord> => {
      const all = await listSettlementVaults(pool);
      const found = all.find((v) => v.vaultId === vaultId);
      assert.ok(found, `Vault ${vaultId} not found`);
      return found;
    };

    return {
      pool,
      config: makeTestConfig(env.DATABASE_URL),
      signer,
      sweeperKp,
      sweeperG,
      adminG,
      pauserG,
      treasury1G,
      treasury2G,
      rpcProvider,
      ...primary,
      seedVault,
      seedDeposit,
      indexVaultActionEvent,
      registerChainVault,
      loadVaultRecord,
      cleanup: async () => {
        await pool.end();
        await adminPool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
      },
    };
  }

  before(() => {
    const env = loadDbEnv();
    adminPool = createDbPool(env.DATABASE_URL);
  });

  after(async () => {
    await adminPool.end();
  });

  it('executes happy-path sweep excluding quarantined/manually-resolved deposits, confirms via indexed event, reconciles, and persists ZERO signed XDR', async () => {
    const fx = await createFixture();
    try {
      const dep1 = await fx.seedDeposit({
        vaultId: fx.vaultId,
        customerId: fx.customerId,
        depAddrId: fx.depAddrId,
        eventId: '1001-0',
        ledger: 1001,
        amount: 20_000_000n,
      });
      const dep2 = await fx.seedDeposit({
        vaultId: fx.vaultId,
        customerId: fx.customerId,
        depAddrId: fx.depAddrId,
        eventId: '1002-0',
        ledger: 1002,
        amount: 15_000_000n,
      });
      // Quarantined bare deposit + MANUALLY_RESOLVED deposit MUST NEVER be swept!
      const depQuar = await fx.seedDeposit({
        vaultId: fx.vaultId,
        customerId: null,
        depAddrId: null,
        eventId: '1003-0',
        ledger: 1003,
        amount: 5_000_000n,
        classification: 'UNATTRIBUTED_NO_MUXED_ID',
        status: 'QUARANTINED',
      });
      const depManRes = await fx.seedDeposit({
        vaultId: fx.vaultId,
        customerId: null,
        depAddrId: null,
        eventId: '1004-0',
        ledger: 1004,
        amount: 4_000_000n,
        classification: 'UNATTRIBUTED_UNKNOWN_ID',
        status: 'MANUALLY_RESOLVED',
      });

      const chainVault = fx.registerChainVault(fx.vaultId, VAULT_C, 44_000_000n);
      fx.rpcProvider.onExecuteSweep = async (ev) => {
        await fx.indexVaultActionEvent({
          vaultId: ev.vaultId,
          vaultContractId: ev.vaultContractId,
          eventId: `${ev.ledger.toString(10)}-0`,
          eventType: 'wflow_sweep',
          ledger: ev.ledger,
          txHash: ev.txHash,
          sweepId: ev.sweepId,
          nonce: ev.nonce,
          token: ev.token,
          destination: ev.destination,
          amount: ev.amount,
        });
      };

      const mgr = new FailoverSettlerRpcManager([fx.rpcProvider]);
      const vaultRec = await fx.loadVaultRecord(fx.vaultId);
      const res = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: vaultRec,
        config: fx.config,
      });

      assert.equal(res.outcome, 'SUBMITTED_AND_POLLED');
      assert.equal(res.recovery.outcome, 'CONFIRMED');
      assert.equal(res.recovery.sweptDepositCount, 2);

      // Verify on-chain & DB state: 35M swept, 9M quarantined/manually-resolved untouched
      assert.equal(chainVault.sweepNonce, 1n);
      assert.equal(chainVault.balances.get(SAC_C), 9_000_000n);
      assert.equal(chainVault.totalSwept.get(SAC_C), 35_000_000n);

      const batch = await getSweepBatchById(fx.pool, res.sweepBatchId);
      assert.equal(batch?.state, 'CONFIRMED');
      assert.equal(batch?.amountStroops, 35_000_000n);
      assert.equal(batch?.destinationAddress, fx.treasury1G);

      const members = await getSweepBatchDeposits(fx.pool, res.sweepBatchId);
      assert.deepEqual(members.map((m) => m.depositId).sort(), [dep1, dep2].sort());

      const depStatuses = await fx.pool.query<{ deposit_id: string; status: string }>(
        'SELECT deposit_id, status FROM deposits ORDER BY ledger ASC',
      );
      const byId = new Map(depStatuses.rows.map((r) => [r.deposit_id, r.status]));
      assert.equal(byId.get(dep1), 'SWEPT');
      assert.equal(byId.get(dep2), 'SWEPT');
      assert.equal(byId.get(depQuar), 'QUARANTINED');
      assert.equal(byId.get(depManRes), 'MANUALLY_RESOLVED');

      // Verify both pre-flight & post-sweep reconciliation_runs are MATCH with delta = 0
      const recons = await fx.pool.query<{ status: string; delta_stroops: string }>(
        'SELECT status, delta_stroops FROM reconciliation_runs ORDER BY checked_at ASC',
      );
      assert.equal(recons.rows.length, 2);
      assert.equal(recons.rows[0]?.status, 'MATCH');
      assert.equal(recons.rows[1]?.status, 'MATCH');
      assert.equal(recons.rows[1]?.delta_stroops, '0');

      // Security check: ZERO signed XDR or secret keys persisted anywhere in PostgreSQL
      const attempts = await getSweepAttempts(fx.pool, res.sweepBatchId);
      const serialized = JSON.stringify({ batch, attempts }, (_k, v) =>
        typeof v === 'bigint' ? v.toString(10) : v,
      );
      assert.equal(serialized.includes(fx.sweeperKp.secret()), false);
      assert.equal(serialized.includes('AAAAAgAAA'), false);
    } finally {
      await fx.cleanup();
    }
  });

  it('enforces authoritative on-chain pre-flight gates (pause, Wasm mismatch, role mismatch, BACKFILLING stream, nonce behind, rescue halt, drift)', async () => {
    const fx = await createFixture();
    try {
      await fx.seedDeposit({
        vaultId: fx.vaultId,
        customerId: fx.customerId,
        depAddrId: fx.depAddrId,
        eventId: '1001-0',
        ledger: 1001,
        amount: 20_000_000n,
      });
      const chainVault = fx.registerChainVault(fx.vaultId, VAULT_C, 20_000_000n);
      const mgr = new FailoverSettlerRpcManager([fx.rpcProvider]);

      // 1. Authoritative on-chain paused === true overrides DB paused_on_chain === false!
      chainVault.paused = true;
      const rPaused = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rPaused.outcome, 'SKIPPED_INELIGIBLE');
      assert.ok(rPaused.reasons.includes('VAULT_PAUSED_ON_CHAIN'));
      assert.equal((await fx.loadVaultRecord(fx.vaultId)).pausedOnChain, true);
      chainVault.paused = false;
      await fx.pool.query('UPDATE vaults SET paused_on_chain = FALSE WHERE vault_id = $1', [fx.vaultId]);

      // 2. BACKFILLING stream blocks new sweeps (G-3)
      await fx.pool.query(
        `UPDATE indexer_checkpoints SET status = 'BACKFILLING' WHERE vault_id = $1 AND stream_kind = 'SAC_TOKEN'`,
        [fx.vaultId],
      );
      const rBackfill = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rBackfill.outcome, 'SKIPPED_INELIGIBLE');
      assert.ok(rBackfill.reasons.includes('INDEXER_STREAM_BACKFILLING'));
      await fx.pool.query(
        `UPDATE indexer_checkpoints SET status = 'RUNNING' WHERE vault_id = $1`,
        [fx.vaultId],
      );

      // 3. Authoritative on-chain sweep_nonce ahead of indexed VAULT_CONTRACT -> DEFERRED
      chainVault.sweepNonce = 1n;
      const rBehind = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rBehind.outcome, 'DEFERRED_AWAITING_INDEXER_NONCE_CATCHUP');
      chainVault.sweepNonce = 0n;

      // 4. Authoritative on-chain balance drift -> HALTED (DRIFT_HALTED)
      chainVault.balances.set(SAC_C, 19_999_999n);
      const rDrift = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rDrift.outcome, 'HALTED_RECONCILIATION_FAILED');
      assert.equal((await fx.loadVaultRecord(fx.vaultId)).status, 'HALTED');
      chainVault.balances.set(SAC_C, 20_000_000n);
      await fx.pool.query(
        `UPDATE vaults SET status = 'ACTIVE', halt_reason = NULL WHERE vault_id = $1`,
        [fx.vaultId],
      );

      // 5. Authoritative Wasm-hash mismatch -> HALTED
      chainVault.wasmHash = parseHexSha256('99'.repeat(32));
      const rWasm = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rWasm.outcome, 'HALTED_ROLE_OR_WASM_MISMATCH');
      assert.equal((await fx.loadVaultRecord(fx.vaultId)).status, 'HALTED');
      chainVault.wasmHash = WASM_HASH;
      await fx.pool.query(
        `UPDATE vaults SET status = 'ACTIVE', halt_reason = NULL WHERE vault_id = $1`,
        [fx.vaultId],
      );

      // 6. Unreconciled wflow_rescue batch halts vault fail-closed even if delta === 0n (Approved Decision 4)
      await fx.pool.query(
        `INSERT INTO sweep_batches (
           sweep_batch_id, vault_id, sac_contract_id, destination_address,
           expected_nonce, sweep_id, amount_stroops, is_rescue, reconstructed_from_chain, state
         ) VALUES ($1, $2, $3, $4, 9, $5, 1000000, TRUE, TRUE, 'CONFIRMED')`,
        [crypto.randomUUID(), fx.vaultId, SAC_C, fx.treasury1G, 'aa'.repeat(32)],
      );
      const rRescue = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rRescue.outcome, 'HALTED_UNRECONCILED_RESCUE');
      assert.equal((await fx.loadVaultRecord(fx.vaultId)).haltReason, 'OUT_OF_BAND_RESCUE_RECONCILIATION_REQUIRED');
    } finally {
      await fx.cleanup();
    }
  });

  it('halts fail-closed on pre-sign simulation restorePreamble without ever signing, and snapshots destination immutably (S-1)', async () => {
    const fx = await createFixture();
    try {
      await fx.seedDeposit({
        vaultId: fx.vaultId,
        customerId: fx.customerId,
        depAddrId: fx.depAddrId,
        eventId: '1001-0',
        ledger: 1001,
        amount: 20_000_000n,
      });
      fx.registerChainVault(fx.vaultId, VAULT_C, 20_000_000n);
      const mgr = new FailoverSettlerRpcManager([fx.rpcProvider]);

      // Track whether signer is ever invoked during RESTORE_REQUIRED
      let signCalled = false;
      const spySigner = {
        signerId: fx.signer.signerId,
        publicKey: fx.signer.publicKey,
        signSweepTransaction: async (xdrStr: string, ctx: Parameters<typeof fx.signer.signSweepTransaction>[1]) => {
          signCalled = true;
          return fx.signer.signSweepTransaction(xdrStr, ctx);
        },
      };

      fx.rpcProvider.sweepSimBehavior = 'RESTORE_REQUIRED';
      const rRestore = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: spySigner,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rRestore.outcome, 'HALTED_ARCHIVAL_ERROR');
      assert.equal(signCalled, false);
      assert.equal((await fx.loadVaultRecord(fx.vaultId)).haltReason, 'ARCHIVAL_OR_RPC_ERROR_HALTED');
      assert.equal(await findActiveSweepBatchForVault(fx.pool, fx.vaultId), null);

      // Reset vault & verify Safeguard S-1: changing default_destination_id AFTER TX 1 does NOT redirect the batch!
      fx.rpcProvider.sweepSimBehavior = 'NORMAL';
      await fx.pool.query(
        `UPDATE vaults SET status = 'ACTIVE', halt_reason = NULL WHERE vault_id = $1`,
        [fx.vaultId],
      );
      let executedDestination: string | null = null;
      fx.rpcProvider.onExecuteSweep = async (ev) => {
        executedDestination = ev.destination;
        await fx.indexVaultActionEvent({
          vaultId: ev.vaultId,
          vaultContractId: ev.vaultContractId,
          eventId: `${ev.ledger.toString(10)}-0`,
          eventType: 'wflow_sweep',
          ledger: ev.ledger,
          txHash: ev.txHash,
          sweepId: ev.sweepId,
          nonce: ev.nonce,
          token: ev.token,
          destination: ev.destination,
          amount: ev.amount,
        });
      };

      const rSnap = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
        faultHooks: {
          afterTx1Commit: async () => {
            // Mutate vault_tokens.default_destination_id to treasury2 right after TX 1!
            await fx.pool.query(
              'UPDATE vault_tokens SET default_destination_id = $2 WHERE vault_id = $1',
              [fx.vaultId, fx.dest2Id],
            );
          },
        },
      });
      assert.equal(rSnap.outcome, 'SUBMITTED_AND_POLLED');
      assert.equal(rSnap.recovery.outcome, 'CONFIRMED');
      // Must still have swept to snapshotted treasury1G, NOT treasury2G!
      assert.equal(executedDestination, fx.treasury1G);
    } finally {
      await fx.cleanup();
    }
  });

  it('recovers cleanly across all 6 crash boundaries with ZERO duplicate sweeps and ZERO lost deposits', async () => {
    const fx = await createFixture();
    try {
      const dep1 = await fx.seedDeposit({
        vaultId: fx.vaultId,
        customerId: fx.customerId,
        depAddrId: fx.depAddrId,
        eventId: '1001-0',
        ledger: 1001,
        amount: 20_000_000n,
      });
      const chainVault = fx.registerChainVault(fx.vaultId, VAULT_C, 20_000_000n);
      fx.rpcProvider.onExecuteSweep = async (ev) => {
        await fx.indexVaultActionEvent({
          vaultId: ev.vaultId,
          vaultContractId: ev.vaultContractId,
          eventId: `${ev.ledger.toString(10)}-0`,
          eventType: 'wflow_sweep',
          ledger: ev.ledger,
          txHash: ev.txHash,
          sweepId: ev.sweepId,
          nonce: ev.nonce,
          token: ev.token,
          destination: ev.destination,
          amount: ev.amount,
        });
      };
      const mgr = new FailoverSettlerRpcManager([fx.rpcProvider]);

      // Crash 1: before TX 1 commit -> zero batch row
      await assert.rejects(
        () =>
          runVaultSettlementCycle({
            pool: fx.pool,
            rpcManager: mgr,
            signer: fx.signer,
            vault: {
              vaultId: fx.vaultId,
              networkPassphrase: TESTNET,
              contractId: VAULT_C,
              expectedWasmHash: WASM_HASH,
              status: 'ACTIVE',
              haltReason: null,
              adminAddress: fx.adminG,
              sweeperAddress: fx.sweeperG,
              pauserAddress: fx.pauserG,
              openingLedger: parseLedgerSeq('1000'),
              pausedOnChain: false,
              lastVerifiedWasmHash: WASM_HASH,
              lastHealthCheckAt: new Date(),
            },
            config: fx.config,
            faultHooks: {
              beforeTx1Commit: async () => {
                throw new Error('CRASH_1_BEFORE_TX1');
              },
            },
          }),
        /CRASH_1_BEFORE_TX1/,
      );
      assert.equal(await findActiveSweepBatchForVault(fx.pool, fx.vaultId), null);

      // Crash 2: after TX 1 (PREPARING, tx_hash IS NULL) -> restart aborts safely to FAILED_RETRYABLE
      await assert.rejects(
        async () =>
          runVaultSettlementCycle({
            pool: fx.pool,
            rpcManager: mgr,
            signer: fx.signer,
            vault: await fx.loadVaultRecord(fx.vaultId),
            config: fx.config,
            faultHooks: {
              afterTx1Commit: async () => {
                throw new Error('CRASH_2_AFTER_TX1');
              },
            },
          }),
        /CRASH_2_AFTER_TX1/,
      );
      const rec2 = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rec2.outcome, 'RECOVERED');
      assert.equal(rec2.recovery.outcome, 'ABORTED_PREPARING_TO_RETRYABLE');
      assert.equal(rec2.recovery.unlinkedDepositCount, 1);

      // Crash 3: after sign, BEFORE TX 2 commits -> signed tx never transmitted -> restart aborts cleanly
      await assert.rejects(
        async () =>
          runVaultSettlementCycle({
            pool: fx.pool,
            rpcManager: mgr,
            signer: fx.signer,
            vault: await fx.loadVaultRecord(fx.vaultId),
            config: fx.config,
            faultHooks: {
              afterSignBeforeTx2: async () => {
                throw new Error('CRASH_3_AFTER_SIGN_BEFORE_TX2');
              },
            },
          }),
        /CRASH_3_AFTER_SIGN_BEFORE_TX2/,
      );
      assert.equal(fx.rpcProvider.sentTxHashes.length, 0);
      const rec3 = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rec3.outcome, 'RECOVERED');
      assert.equal(rec3.recovery.outcome, 'ABORTED_PREPARING_TO_RETRYABLE');

      // Crash 4: AFTER TX 2 (SUBMITTING), BEFORE sendTransaction hits socket!
      await assert.rejects(
        async () =>
          runVaultSettlementCycle({
            pool: fx.pool,
            rpcManager: mgr,
            signer: fx.signer,
            vault: await fx.loadVaultRecord(fx.vaultId),
            config: fx.config,
            faultHooks: {
              afterTx2BeforeSend: async () => {
                throw new Error('CRASH_4_AFTER_TX2_BEFORE_SEND');
              },
            },
          }),
        /CRASH_4_AFTER_TX2_BEFORE_SEND/,
      );
      // Before timeoutLedger + 2: MUST stay locked (STILL_PENDING, zero replacement sweep_id!)
      const rec4Early = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rec4Early.outcome, 'RECOVERED');
      assert.equal(rec4Early.recovery.outcome, 'STILL_PENDING');

      // Advance chain past timeoutLedger + 2 -> proves non-execution & unlinks cleanly
      fx.rpcProvider.latestLedger += 20n;
      const rec4Expired = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rec4Expired.outcome, 'RECOVERED');
      assert.equal(rec4Expired.recovery.outcome, 'RESOLVED_FAILED_RETRYABLE');
      assert.equal(rec4Expired.recovery.unlinkedDepositCount, 1);

      // Update checkpoints to keep indexer caught up with latestLedger
      await fx.pool.query(
        'UPDATE indexer_checkpoints SET last_processed_ledger = $2, last_chain_ledger = $2 WHERE vault_id = $1',
        [fx.vaultId, fx.rpcProvider.latestLedger.toString(10)],
      );

      // Crash 5: AFTER sendTransaction landed on-chain, BEFORE TX 3 commits -> restart converges to CONFIRMED!
      // Crash 6: Also inject failure before confirm COMMIT on first recovery attempt -> second restart converges idempotently!
      await assert.rejects(
        async () =>
          runVaultSettlementCycle({
            pool: fx.pool,
            rpcManager: mgr,
            signer: fx.signer,
            vault: await fx.loadVaultRecord(fx.vaultId),
            config: fx.config,
            faultHooks: {
              afterSendBeforeTx3: async () => {
                throw new Error('CRASH_5_AFTER_SEND_BEFORE_TX3');
              },
            },
          }),
        /CRASH_5_AFTER_SEND_BEFORE_TX3/,
      );
      assert.equal(chainVault.sweepNonce, 1n);

      await assert.rejects(
        async () =>
          runVaultSettlementCycle({
            pool: fx.pool,
            rpcManager: mgr,
            signer: fx.signer,
            vault: await fx.loadVaultRecord(fx.vaultId),
            config: fx.config,
            faultHooks: {
              beforeConfirmCommit: async () => {
                throw new Error('CRASH_6_BEFORE_CONFIRM_COMMIT');
              },
            },
          }),
        /CRASH_6_BEFORE_CONFIRM_COMMIT/,
      );

      const recFinal = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(recFinal.outcome, 'RECOVERED');
      assert.equal(recFinal.recovery.outcome, 'CONFIRMED');
      assert.equal(chainVault.sweepNonce, 1n); // Exactly 1 on-chain sweep executed across all 6 crashes!
      assert.equal(fx.rpcProvider.sentTxHashes.length, 1);

      const depRow = await fx.pool.query<{ status: string }>(
        'SELECT status FROM deposits WHERE deposit_id = $1',
        [dep1],
      );
      assert.equal(depRow.rows[0]?.status, 'SWEPT');
    } finally {
      await fx.cleanup();
    }
  });

  it('handles exact-envelope timeout retry, finalized txFAILED (G-2), archival error halt, rescue conflict lock, and provider disagreement halt', async () => {
    const fx = await createFixture();
    try {
      const dep1 = await fx.seedDeposit({
        vaultId: fx.vaultId,
        customerId: fx.customerId,
        depAddrId: fx.depAddrId,
        eventId: '1001-0',
        ledger: 1001,
        amount: 20_000_000n,
      });
      const chainVault = fx.registerChainVault(fx.vaultId, VAULT_C, 20_000_000n);
      const mgr = new FailoverSettlerRpcManager([fx.rpcProvider]);

      // 1. Finalized txFAILED (#13 ExceedsWindowLimit) -> G-2 resolves cleanly to FAILED_RETRYABLE + unlinks
      fx.rpcProvider.sendPlan.push('PENDING_FINALIZED_FAIL');
      fx.rpcProvider.pendingFailCode = VaultErrorCode.ExceedsWindowLimit;
      const rFail = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rFail.outcome, 'SUBMITTED_AND_POLLED');
      assert.equal(rFail.recovery.outcome, 'RESOLVED_FAILED_RETRYABLE');
      assert.equal(rFail.recovery.reason, 'FINALIZED_TX_FAILED');
      assert.equal(chainVault.sweepNonce, 0n); // Rolled back on-chain!

      // 2. Transient send timeout -> retries EXACT SAME in-memory envelope (identical tx_hash!) -> DUPLICATE -> CONFIRMED
      fx.rpcProvider.sentTxHashes.length = 0;
      fx.rpcProvider.sendPlan.push('TRANSIENT_TIMEOUT', 'TRY_AGAIN_LATER', 'DUPLICATE');
      fx.rpcProvider.onExecuteSweep = async (ev) => {
        await fx.indexVaultActionEvent({
          vaultId: ev.vaultId,
          vaultContractId: ev.vaultContractId,
          eventId: `${ev.ledger.toString(10)}-0`,
          eventType: 'wflow_sweep',
          ledger: ev.ledger,
          txHash: ev.txHash,
          sweepId: ev.sweepId,
          nonce: ev.nonce,
          token: ev.token,
          destination: ev.destination,
          amount: ev.amount,
        });
      };
      const rRetry = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rRetry.outcome, 'SUBMITTED_AND_POLLED');
      assert.equal(rRetry.recovery.outcome, 'CONFIRMED');
      // All 3 send attempts used the EXACT SAME txHash (no replacement sweep_id!)
      assert.equal(fx.rpcProvider.sentTxHashes.length, 3);
      assert.equal(new Set(fx.rpcProvider.sentTxHashes).size, 1);

      // 3. Archival error reading sweep_record() during recovery -> HALTED, NEVER unlinks!
      const dep2 = await fx.seedDeposit({
        vaultId: fx.vaultId,
        customerId: fx.customerId,
        depAddrId: fx.depAddrId,
        eventId: '1015-0',
        ledger: 1015,
        amount: 20_000_000n,
      });
      chainVault.balances.set(SAC_C, 20_000_000n);
      await fx.pool.query(
        'UPDATE indexer_checkpoints SET last_processed_ledger = $2, last_chain_ledger = $2 WHERE vault_id = $1',
        [fx.vaultId, fx.rpcProvider.latestLedger.toString(10)],
      );

      fx.rpcProvider.sendPlan.push('PENDING_DROP');
      const rDrop = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: { ...fx.config, txMaxInlinePolls: 1 },
      });
      assert.equal(rDrop.outcome, 'SUBMITTED_AND_POLLED');
      assert.equal(rDrop.recovery.outcome, 'STILL_PENDING');

      fx.rpcProvider.latestLedger += 25n;
      fx.rpcProvider.sweepRecordArchivalError = true;
      const rArch = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rArch.outcome, 'RECOVERED');
      assert.equal(rArch.recovery.outcome, 'HALTED_ARCHIVAL_ERROR');
      assert.equal((await fx.loadVaultRecord(fx.vaultId)).haltReason, 'ARCHIVAL_OR_RPC_ERROR_HALTED');
      const dep2Status = await fx.pool.query<{ status: string }>(
        'SELECT status FROM deposits WHERE deposit_id = $1',
        [dep2],
      );
      assert.equal(dep2Status.rows[0]?.status, 'SWEEP_QUEUED');

      // 4. Primary vs Secondary provider disagreement -> HALTED (RPC_PROVIDER_DISAGREEMENT_HALTED), NEVER unlinks!
      fx.rpcProvider.sweepRecordArchivalError = false;
      const secondaryRpc = new InMemorySettlerRpcProvider('secondary');
      secondaryRpc.latestLedger = fx.rpcProvider.latestLedger;
      secondaryRpc.vaults.set(VAULT_C, {
        ...chainVault,
        sweepNonce: chainVault.sweepNonce + 1n, // Secondary disagrees on authoritative nonce!
      });
      await fx.pool.query(
        `UPDATE vaults SET status = 'ACTIVE', halt_reason = NULL WHERE vault_id = $1`,
        [fx.vaultId],
      );
      const dualMgr = new FailoverSettlerRpcManager([fx.rpcProvider, secondaryRpc]);
      const rDisagree = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: dualMgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rDisagree.outcome, 'RECOVERED');
      assert.equal(rDisagree.recovery.outcome, 'HALTED_PROVIDER_DISAGREEMENT');
      assert.equal(
        (await fx.loadVaultRecord(fx.vaultId)).haltReason,
        'RPC_PROVIDER_DISAGREEMENT_HALTED',
      );

      // 5. Competing out-of-band Admin wflow_rescue consumes nonce=1 -> vault stays HALTED & dep2 locked SWEEP_QUEUED!
      const rescueSweepId = parseHexSha256('ff'.repeat(32));
      chainVault.sweepNonce = 2n;
      await fx.indexVaultActionEvent({
        vaultId: fx.vaultId,
        vaultContractId: VAULT_C,
        eventId: '1040-0',
        eventType: 'wflow_rescue',
        ledger: 1040n,
        txHash: parseHexSha256('ee'.repeat(32)),
        sweepId: rescueSweepId,
        nonce: 1n,
        token: SAC_C,
        destination: fx.treasury1G,
        amount: 5_000_000n,
      });
      const rRescueConflict = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rRescueConflict.outcome, 'RECOVERED');
      assert.equal(rRescueConflict.recovery.outcome, 'HALTED_RESCUE_OR_NONCE_CONFLICT');
      assert.equal((await fx.loadVaultRecord(fx.vaultId)).status, 'HALTED');
      assert.equal(
        (await fx.pool.query<{ status: string }>('SELECT status FROM deposits WHERE deposit_id = $1', [dep2]))
          .rows[0]?.status,
        'SWEEP_QUEUED',
      );
      // Confirm dep1 stayed SWEPT throughout
      assert.equal(
        (await fx.pool.query<{ status: string }>('SELECT status FROM deposits WHERE deposit_id = $1', [dep1]))
          .rows[0]?.status,
        'SWEPT',
      );
    } finally {
      await fx.cleanup();
    }
  });

  it('prevents concurrent duplicate runs on same vault (LOCK_CONTENDED) and serializes multi-vault shared Sweeper account without tx_bad_seq', async () => {
    const fx = await createFixture();
    try {
      // Seed Vault 1 + Vault 2 sharing the exact same Sweeper G-account!
      const v2 = await fx.seedVault(VAULT2_C);
      await fx.seedDeposit({
        vaultId: fx.vaultId,
        customerId: fx.customerId,
        depAddrId: fx.depAddrId,
        eventId: '1001-0',
        ledger: 1001,
        amount: 20_000_000n,
      });
      await fx.seedDeposit({
        vaultId: v2.vaultId,
        customerId: v2.customerId,
        depAddrId: v2.depAddrId,
        eventId: '1002-0',
        ledger: 1002,
        amount: 25_000_000n,
      });

      fx.registerChainVault(fx.vaultId, VAULT_C, 20_000_000n);
      fx.registerChainVault(v2.vaultId, VAULT2_C, 25_000_000n);
      fx.rpcProvider.sendDelayMs = 60; // Force real overlap between parallel workers!
      fx.rpcProvider.onExecuteSweep = async (ev) => {
        await fx.indexVaultActionEvent({
          vaultId: ev.vaultId,
          vaultContractId: ev.vaultContractId,
          eventId: `${ev.ledger.toString(10)}-${ev.vaultId.slice(0, 4)}`,
          eventType: 'wflow_sweep',
          ledger: ev.ledger,
          txHash: ev.txHash,
          sweepId: ev.sweepId,
          nonce: ev.nonce,
          token: ev.token,
          destination: ev.destination,
          amount: ev.amount,
        });
      };

      const mgr = new FailoverSettlerRpcManager([fx.rpcProvider]);
      const vault1Rec = await fx.loadVaultRecord(fx.vaultId);
      const vault2Rec = await fx.loadVaultRecord(v2.vaultId);

      // 1. Two parallel workers on Vault 1 AND one parallel worker on Vault 2 sharing Sweeper G-account!
      const [r1a, r1b, r2] = await Promise.all([
        runVaultSettlementCycle({
          pool: fx.pool,
          rpcManager: mgr,
          signer: fx.signer,
          vault: vault1Rec,
          config: fx.config,
        }),
        runVaultSettlementCycle({
          pool: fx.pool,
          rpcManager: mgr,
          signer: fx.signer,
          vault: vault1Rec,
          config: fx.config,
        }),
        runVaultSettlementCycle({
          pool: fx.pool,
          rpcManager: mgr,
          signer: fx.signer,
          vault: vault2Rec,
          config: fx.config,
        }),
      ]);

      // Exactly ONE of (r1a, r1b) acquired Vault 1 lock and confirmed; the other got LOCK_CONTENDED!
      const v1Outcomes = [r1a.outcome, r1b.outcome].sort();
      assert.deepEqual(v1Outcomes, ['LOCK_CONTENDED', 'SUBMITTED_AND_POLLED']);
      const v1Winner = r1a.outcome === 'SUBMITTED_AND_POLLED' ? r1a : r1b;
      assert.equal(v1Winner.outcome, 'SUBMITTED_AND_POLLED');
      assert.equal(v1Winner.recovery.outcome, 'CONFIRMED');

      // Vault 2 also succeeded cleanly with ZERO tx_bad_seq collisions on the shared Sweeper account!
      assert.equal(r2.outcome, 'SUBMITTED_AND_POLLED');
      assert.equal(r2.recovery.outcome, 'CONFIRMED');
      assert.deepEqual(fx.rpcProvider.observedAccountSeqs.sort(), ['101', '102']);
    } finally {
      await fx.cleanup();
    }
  });

  it('reproduces and enforces R-01 (multi-provider consensus blocks deposit release/replacement) and R-02 (retry ledger window & txHash echo verification)', async () => {
    const fx = await createFixture();
    try {
      const dep1 = await fx.seedDeposit({
        vaultId: fx.vaultId,
        customerId: fx.customerId,
        depAddrId: fx.depAddrId,
        eventId: '1001-0',
        ledger: 1001,
        amount: 20_000_000n,
      });
      const chainVault = fx.registerChainVault(fx.vaultId, VAULT_C, 20_000_000n);
      const mgr = new FailoverSettlerRpcManager([fx.rpcProvider]);

      // --- R-02a: Retry aborted when latestLedger reaches timeoutLedger - 2 ---
      // Primary starts at latestLedger=1010 -> timeoutLedger = 1010 + 15 = 1025.
      // First attempt hits TRANSIENT_TIMEOUT and advances latestLedger to 1023 (1023 + 2 < 1025 is FALSE!).
      fx.rpcProvider.sendPlan.push('TRANSIENT_TIMEOUT');
      fx.rpcProvider.onSendAttempt = () => {
        fx.rpcProvider.latestLedger = 1023n;
      };
      const rWindowAbort = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: { ...fx.config, txMaxInlinePolls: 1, txTimeoutLedgers: 15n },
      });
      fx.rpcProvider.onSendAttempt = null;
      assert.equal(rWindowAbort.outcome, 'SUBMITTED_AND_POLLED');
      // Only 1 send attempt was actually transmitted (no blind retry past window!)
      assert.equal(fx.rpcProvider.sentTxHashes.length, 1);
      const attemptsR02a = await getSweepAttempts(fx.pool, rWindowAbort.sweepBatchId);
      assert.ok(attemptsR02a.some((a) => a.outcome === 'RETRY_ABORTED_LEDGER_WINDOW_EXCEEDED'));
      const batchR02a = await getSweepBatchById(fx.pool, rWindowAbort.sweepBatchId);
      assert.equal(batchR02a?.state, 'RECONCILIATION_REQUIRED');
      assert.ok(batchR02a?.txHash);
      const txHashR02a = batchR02a.txHash;

      // --- R-01a: Conflicting providers (Primary FAILED/nonce=0/CLEAN_NONE vs Secondary NOT_FOUND/nonce=1/FOUND) ---
      // Primary is at 1023 (<= timeoutLedger 1025, pre-expiry) claiming FAILED + nonce=0 + CLEAN_NONE.
      // Secondary is at 1026 claiming nonce=1 + FOUND.
      // BEFORE R-01 fix: Primary's FAILED could win or straddling expiry could release dep1!
      // AFTER R-01 fix: MUST halt HALTED_PROVIDER_DISAGREEMENT, keep dep1 SWEEP_QUEUED, and forbid replacement batch!
      fx.rpcProvider.txOutcomes.set(txHashR02a, {
        status: 'FAILED',
        providerId: 'primary',
        ledger: parseLedgerSeq('1015'),
        latestLedger: parseLedgerSeq('1023'),
        oldestLedger: parseLedgerSeq('900'),
        resultXdr: null,
        vaultErrorCode: VaultErrorCode.ExceedsWindowLimit,
      });
      const secondaryR01 = new InMemorySettlerRpcProvider('secondary');
      secondaryR01.latestLedger = 1026n;
      secondaryR01.vaults.set(VAULT_C, {
        ...chainVault,
        sweepNonce: 1n,
        sweepRecords: new Map([
          [
            batchR02a.sweepId,
            {
              nonce: parseU64('0'),
              ledger: parseLedgerSeq('1016'),
              token: SAC_C,
              destination: fx.treasury1G,
              amount: parsePositiveI128('20000000'),
              isRescue: false,
            },
          ],
        ]),
      });
      const dualMgrR01 = new FailoverSettlerRpcManager([fx.rpcProvider, secondaryR01]);
      const rConflict = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: dualMgrR01,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rConflict.outcome, 'RECOVERED');
      assert.equal(rConflict.recovery.outcome, 'HALTED_PROVIDER_DISAGREEMENT');
      assert.equal((await fx.loadVaultRecord(fx.vaultId)).status, 'HALTED');
      assert.equal(
        (await fx.pool.query<{ status: string }>('SELECT status FROM deposits WHERE deposit_id = $1', [dep1])).rows[0]
          ?.status,
        'SWEEP_QUEUED',
      );
      // Subsequent cycle MUST NOT create a replacement batch!
      const batchCountBefore = (
        await fx.pool.query<{ c: string }>('SELECT COUNT(*)::text AS c FROM sweep_batches WHERE vault_id = $1', [
          fx.vaultId,
        ])
      ).rows[0]?.c;
      const rNoReplace = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: dualMgrR01,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rNoReplace.outcome, 'RECOVERED');
      assert.equal(rNoReplace.recovery.outcome, 'HALTED_PROVIDER_DISAGREEMENT');
      const batchCountAfter = (
        await fx.pool.query<{ c: string }>('SELECT COUNT(*)::text AS c FROM sweep_batches WHERE vault_id = $1', [
          fx.vaultId,
        ])
      ).rows[0]?.c;
      assert.equal(batchCountAfter, batchCountBefore);

      // --- R-01b: Lagging secondary (1026 <= timeoutLedger 1025 + 2) prevents premature EXPIRED_NOT_FOUND release ---
      fx.rpcProvider.txOutcomes.delete(txHashR02a);
      fx.rpcProvider.latestLedger = 1040n; // Primary past expiry (1040 > 1027)
      secondaryR01.latestLedger = 1026n; // Secondary STILL <= 1027
      secondaryR01.vaults.set(VAULT_C, {
        ...chainVault,
        sweepNonce: 0n,
        sweepRecords: new Map(),
      });
      await fx.pool.query(`UPDATE vaults SET status = 'ACTIVE', halt_reason = NULL WHERE vault_id = $1`, [fx.vaultId]);
      const rLag = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: dualMgrR01,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rLag.outcome, 'RECOVERED');
      assert.equal(rLag.recovery.outcome, 'STILL_PENDING'); // minObservedLedger=1026 <= 1027 -> MUST NOT release!
      assert.equal(
        (await fx.pool.query<{ status: string }>('SELECT status FROM deposits WHERE deposit_id = $1', [dep1])).rows[0]
          ?.status,
        'SWEEP_QUEUED',
      );

      // --- R-01c: Unreachable secondary (allProvidersResponded=false) prevents unilateral EXPIRED_NOT_FOUND release ---
      secondaryR01.failAllRequests = true;
      const rDegraded = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: dualMgrR01,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rDegraded.outcome, 'RECOVERED');
      assert.equal(rDegraded.recovery.outcome, 'DEFERRED_TRANSIENT_RPC_ERROR');
      assert.equal(
        (await fx.pool.query<{ status: string }>('SELECT status FROM deposits WHERE deposit_id = $1', [dep1])).rows[0]
          ?.status,
        'SWEEP_QUEUED',
      );

      // Once BOTH providers agree past expiry (1040 > 1027) -> safe EXPIRED_NOT_FOUND release!
      secondaryR01.failAllRequests = false;
      secondaryR01.latestLedger = 1040n;
      const rSafeExpire = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: dualMgrR01,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rSafeExpire.outcome, 'RECOVERED');
      assert.equal(rSafeExpire.recovery.outcome, 'RESOLVED_FAILED_RETRYABLE');
      assert.equal(rSafeExpire.recovery.reason, 'EXPIRED_NOT_FOUND');

      // --- R-02b: Mismatched echoed txHash on sendTransaction -> NEVER SUBMITTED, escalates RECONCILIATION_REQUIRED ---
      await fx.pool.query(
        'UPDATE indexer_checkpoints SET last_processed_ledger = $2, last_chain_ledger = $2 WHERE vault_id = $1',
        [fx.vaultId, fx.rpcProvider.latestLedger.toString(10)],
      );
      fx.rpcProvider.overrideSendTxHash = parseHexSha256('de'.repeat(32));
      fx.rpcProvider.sendPlan.push('PENDING_DROP');
      const rHashMismatch = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: { ...fx.config, txMaxInlinePolls: 1 },
      });
      fx.rpcProvider.overrideSendTxHash = null;
      assert.equal(rHashMismatch.outcome, 'SUBMITTED_AND_POLLED');
      const batchR02b = await getSweepBatchById(fx.pool, rHashMismatch.sweepBatchId);
      assert.equal(batchR02b?.state, 'RECONCILIATION_REQUIRED');
      const attemptsR02b = await getSweepAttempts(fx.pool, rHashMismatch.sweepBatchId);
      assert.ok(attemptsR02b.some((a) => a.outcome === 'SEND_TX_HASH_MISMATCH'));
    } finally {
      await fx.cleanup();
    }
  });

  it('reproduces and enforces R-03 (vault reload/TX2 gate/live post-sweep pause), R-04 (HALTED & policy-mismatch lock), R-05 (SUBMITTED parity), R-07 (network_id), and R-08 (pre-TX-2 signer rejection)', async () => {
    const fx = await createFixture();
    try {
      const dep1 = await fx.seedDeposit({
        vaultId: fx.vaultId,
        customerId: fx.customerId,
        depAddrId: fx.depAddrId,
        eventId: '1001-0',
        ledger: 1001,
        amount: 20_000_000n,
      });
      const chainVault = fx.registerChainVault(fx.vaultId, VAULT_C, 20_000_000n);
      const mgr = new FailoverSettlerRpcManager([fx.rpcProvider]);

      // --- R-03a: Stale caller vault object (ACTIVE) when DB was halted -> reloaded inside lock -> SKIPPED_INELIGIBLE ---
      const staleActiveVault = await fx.loadVaultRecord(fx.vaultId);
      await fx.pool.query(
        `UPDATE vaults SET status = 'HALTED', halt_reason = 'OPERATOR_HALT' WHERE vault_id = $1`,
        [fx.vaultId],
      );
      const rStale = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: staleActiveVault, // Stale ACTIVE snapshot passed by scheduler!
        config: fx.config,
      });
      assert.equal(rStale.outcome, 'SKIPPED_INELIGIBLE');
      assert.ok(rStale.reasons.includes('VAULT_STATUS_HALTED'));
      assert.equal(fx.rpcProvider.sentTxHashes.length, 0);
      await fx.pool.query(`UPDATE vaults SET status = 'ACTIVE', halt_reason = NULL WHERE vault_id = $1`, [fx.vaultId]);

      // --- R-07: On-chain vault_info().network_id mismatch halts vault before batch creation ---
      fx.rpcProvider.overrideVaultInfoNetworkIdHex = parseHexSha256('11'.repeat(32));
      const rNetMismatch = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      fx.rpcProvider.overrideVaultInfoNetworkIdHex = null;
      assert.equal(rNetMismatch.outcome, 'HALTED_ROLE_OR_WASM_MISMATCH');
      assert.equal((await fx.loadVaultRecord(fx.vaultId)).haltReason, 'NETWORK_ID_MISMATCH_HALTED');
      assert.equal(await findActiveSweepBatchForVault(fx.pool, fx.vaultId), null);
      await fx.pool.query(`UPDATE vaults SET status = 'ACTIVE', halt_reason = NULL WHERE vault_id = $1`, [fx.vaultId]);

      // --- R-08: Pre-TX-2 SignerValidationError aborts PREPARING, halts vault, and writes audit_logs ---
      const rejectingSigner: VaultSigner = {
        signerId: 'mock-rejecting-signer',
        publicKey: fx.signer.publicKey,
        signSweepTransaction: async () => {
          throw new SignerValidationError('CONTRACT_MISMATCH', 'Simulated pre-TX-2 signer rejection');
        },
      };
      const rSignReject = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: rejectingSigner,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rSignReject.outcome, 'HALTED_SIGNER_VALIDATION_FAILURE');
      assert.equal(await findActiveSweepBatchForVault(fx.pool, fx.vaultId), null); // PREPARING aborted cleanly!
      assert.equal((await fx.loadVaultRecord(fx.vaultId)).haltReason, 'SIGNER_VALIDATION_REJECTED_HALTED');
      const r08Audit = await fx.pool.query<{ action: string }>(
        `SELECT action FROM audit_logs WHERE action = 'VAULT_HALTED_SIGNER_VALIDATION_FAILURE'`,
      );
      assert.equal(r08Audit.rows.length, 1);
      assert.equal(fx.rpcProvider.sentTxHashes.length, 0);
      await fx.pool.query(`UPDATE vaults SET status = 'ACTIVE', halt_reason = NULL WHERE vault_id = $1`, [fx.vaultId]);

      // --- R-03b: Vault halted right before TX 2 (after signing) -> TX 2 rejects & aborts PREPARING without transmitting ---
      const rMidHalt = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
        faultHooks: {
          afterSignBeforeTx2: async () => {
            await fx.pool.query(
              `UPDATE vaults SET status = 'HALTED', halt_reason = 'MID_FLIGHT_HALT' WHERE vault_id = $1`,
              [fx.vaultId],
            );
          },
        },
      });
      assert.equal(rMidHalt.outcome, 'ABORTED_PRE_SIGN');
      assert.equal(fx.rpcProvider.sentTxHashes.length, 0);
      assert.equal(await findActiveSweepBatchForVault(fx.pool, fx.vaultId), null);
      await fx.pool.query(`UPDATE vaults SET status = 'ACTIVE', halt_reason = NULL WHERE vault_id = $1`, [fx.vaultId]);

      // --- R-04b: Fresh finalized txFAILED with policy mismatch (#7 TokenNotAllowed) halts vault & keeps dep1 locked ---
      fx.rpcProvider.sendPlan.push('PENDING_FINALIZED_FAIL');
      fx.rpcProvider.pendingFailCode = VaultErrorCode.TokenNotAllowed;
      const rPolicyFail = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rPolicyFail.outcome, 'SUBMITTED_AND_POLLED');
      assert.equal(rPolicyFail.recovery.outcome, 'HALTED_VAULT_DEPOSITS_LOCKED');
      assert.equal((await fx.loadVaultRecord(fx.vaultId)).haltReason, 'ONCHAIN_CONTRACT_POLICY_MISMATCH_HALTED');
      assert.equal(
        (await fx.pool.query<{ status: string }>('SELECT status FROM deposits WHERE deposit_id = $1', [dep1])).rows[0]
          ?.status,
        'SWEEP_QUEUED',
      );

      // --- R-04a: While vault is HALTED, recovery MUST NOT release deposits AND direct repo call throws SettlerConflictError ---
      const rStillLocked = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rStillLocked.outcome, 'RECOVERED');
      assert.equal(rStillLocked.recovery.outcome, 'HALTED_VAULT_DEPOSITS_LOCKED');
      assert.equal(
        (await fx.pool.query<{ status: string }>('SELECT status FROM deposits WHERE deposit_id = $1', [dep1])).rows[0]
          ?.status,
        'SWEEP_QUEUED',
      );
      const lockedClient = await fx.pool.connect();
      try {
        await assert.rejects(
          () =>
            resolveBatchFailedRetryableAndUnlink(lockedClient, {
              sweepBatchId: rPolicyFail.sweepBatchId,
              transitionContext: {
                txStatus: 'FAILED',
                sweepRecordState: 'CLEAN_NONE',
                onChainNonce: parseU64('0'),
                expectedNonce: parseU64('0'),
              },
              errorCode: 'TEST_UNLINK_ON_HALTED',
              errorDetail: 'Must fail because vault is HALTED',
            }),
          SettlerConflictError,
        );
      } finally {
        lockedClient.release();
      }
      // Even after unhalting vault, recovery MUST still refuse to auto-unlink a policy-mismatch (#7) txFAILED batch!
      await fx.pool.query(`UPDATE vaults SET status = 'ACTIVE', halt_reason = NULL WHERE vault_id = $1`, [fx.vaultId]);
      const rPolicyStillLocked = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rPolicyStillLocked.outcome, 'RECOVERED');
      assert.equal(rPolicyStillLocked.recovery.outcome, 'HALTED_VAULT_DEPOSITS_LOCKED');

      // Once operator unhalts and explicitly clears the cleanly rolled-back batch (now ACTIVE), unlinking succeeds!
      await fx.pool.query(`UPDATE vaults SET status = 'ACTIVE', halt_reason = NULL WHERE vault_id = $1`, [fx.vaultId]);
      const releaseClient = await fx.pool.connect();
      try {
        const released = await resolveBatchFailedRetryableAndUnlink(releaseClient, {
          sweepBatchId: rPolicyFail.sweepBatchId,
          transitionContext: {
            txStatus: 'FAILED',
            sweepRecordState: 'CLEAN_NONE',
            onChainNonce: parseU64('0'),
            expectedNonce: parseU64('0'),
          },
          errorCode: 'OPERATOR_CLEARED_AFTER_POLICY_FIX',
          errorDetail: 'Cleared after operator verified on-chain token config',
        });
        assert.equal(released.unlinkedDepositCount, 1);
      } finally {
        releaseClient.release();
      }

      // --- R-05: SUBMITTED fast-path rejects indexed txHash mismatch OR missing on-chain sweep_record ---
      fx.rpcProvider.onExecuteSweep = async (ev) => {
        // Deliberately index a WRONG txHash on chain_events (same nonce & sweepId, wrong txHash!)
        await fx.indexVaultActionEvent({
          vaultId: ev.vaultId,
          vaultContractId: ev.vaultContractId,
          eventId: `${ev.ledger.toString(10)}-badtx`,
          eventType: 'wflow_sweep',
          ledger: ev.ledger,
          txHash: parseHexSha256('ba'.repeat(32)),
          sweepId: ev.sweepId,
          nonce: ev.nonce,
          token: ev.token,
          destination: ev.destination,
          amount: ev.amount,
        });
      };
      const rBadTxHash = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rBadTxHash.outcome, 'SUBMITTED_AND_POLLED');
      assert.equal(rBadTxHash.recovery.outcome, 'HALTED_ATTRIBUTE_MISMATCH');
      assert.equal((await fx.loadVaultRecord(fx.vaultId)).status, 'HALTED');

      // Fix indexed txHash, but delete on-chain sweep_record -> STILL HALTED_ATTRIBUTE_MISMATCH!
      const badBatch = await getSweepBatchById(fx.pool, rBadTxHash.sweepBatchId);
      assert.ok(badBatch?.txHash);
      await fx.pool.query(`UPDATE chain_events SET tx_hash = $1 WHERE vault_id = $2 AND sweep_nonce = 0`, [
        badBatch.txHash,
        fx.vaultId,
      ]);
      const savedRecord = chainVault.sweepRecords.get(badBatch.sweepId)!;
      chainVault.sweepRecords.delete(badBatch.sweepId);
      const rMissingRec = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rMissingRec.outcome, 'RECOVERED');
      assert.equal(rMissingRec.recovery.outcome, 'HALTED_ATTRIBUTE_MISMATCH');

      // --- R-03c: Post-sweep reconciliation persists LIVE pausedOnChain=true (never hardcoded false!) ---
      chainVault.sweepRecords.set(badBatch.sweepId, savedRecord);
      chainVault.paused = true; // Admin paused vault right after sweep executed!
      const rPauseObserved = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rPauseObserved.outcome, 'RECOVERED');
      assert.equal(rPauseObserved.recovery.outcome, 'CONFIRMED');
      // Now seed a second deposit, unpause -> sweep -> onExecuteSweep pauses vault during post-sweep recon!
      await fx.pool.query(
        `UPDATE vaults SET status = 'ACTIVE', halt_reason = NULL, paused_on_chain = FALSE WHERE vault_id = $1`,
        [fx.vaultId],
      );
      chainVault.paused = false;
      await fx.seedDeposit({
        vaultId: fx.vaultId,
        customerId: fx.customerId,
        depAddrId: fx.depAddrId,
        eventId: '1050-0',
        ledger: 1050,
        amount: 20_000_000n,
      });
      chainVault.balances.set(SAC_C, 20_000_000n);
      await fx.pool.query(
        'UPDATE indexer_checkpoints SET last_processed_ledger = $2, last_chain_ledger = $2 WHERE vault_id = $1',
        [fx.vaultId, fx.rpcProvider.latestLedger.toString(10)],
      );
      fx.rpcProvider.onExecuteSweep = async (ev) => {
        chainVault.paused = true; // Pauser pauses vault immediately after sweep lands!
        await fx.indexVaultActionEvent({
          vaultId: ev.vaultId,
          vaultContractId: ev.vaultContractId,
          eventId: `${ev.ledger.toString(10)}-0`,
          eventType: 'wflow_sweep',
          ledger: ev.ledger,
          txHash: ev.txHash,
          sweepId: ev.sweepId,
          nonce: ev.nonce,
          token: ev.token,
          destination: ev.destination,
          amount: ev.amount,
        });
      };
      const rPostPause = await runVaultSettlementCycle({
        pool: fx.pool,
        rpcManager: mgr,
        signer: fx.signer,
        vault: await fx.loadVaultRecord(fx.vaultId),
        config: fx.config,
      });
      assert.equal(rPostPause.outcome, 'SUBMITTED_AND_POLLED');
      assert.equal(rPostPause.recovery.outcome, 'CONFIRMED');
      assert.equal((await fx.loadVaultRecord(fx.vaultId)).pausedOnChain, true);
    } finally {
      await fx.cleanup();
    }
  });
});
