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
  StrKey,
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
  createDbLogger,
  createDbPool,
  getSweepBatchById,
  loadDbEnv,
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
  SettlementScheduler,
  SettlerStartupError,
  type SimulationOutcome,
  startSettlerService,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '..', '..', '..', 'db', 'migrations');

const TESTNET = Networks.TESTNET;
const VAULT1_C = parseContractId('CABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34HS3K');
const VAULT2_C = parseContractId('CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA');
const VAULT3_C = parseContractId('CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA');
const SAC_C = parseContractId('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');
const WASM_HASH = PINNED_WFLOW_VAULT_WASM_SHA256;

// Generate valid deterministic ContractIds via StrKey for multi-vault tests
function validContractId(seed: string): ContractId {
  return parseContractId(StrKey.encodeContract(crypto.createHash('sha256').update(seed).digest()));
}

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
    id: 'sim-sched',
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
}): xdr.ScVal {
  const netId = crypto.createHash('sha256').update(TESTNET).digest();
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('admin'), val: Address.fromString(params.admin).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('destination_count'), val: nativeToScVal(1, { type: 'u32' }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('max_allowed_destinations'), val: nativeToScVal(16, { type: 'u32' }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('max_allowed_tokens'), val: nativeToScVal(16, { type: 'u32' }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('network_id'), val: xdr.ScVal.scvBytes(Uint8Array.from(netId)) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('paused'), val: xdr.ScVal.scvBool(params.paused) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('pauser'), val: Address.fromString(params.pauser).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('pending_admin'), val: xdr.ScVal.scvVoid() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('protocol_tag'), val: xdr.ScVal.scvString('WFLOWVLT') }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('sweep_nonce'), val: nativeToScVal(params.sweepNonce, { type: 'u64' }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('sweeper'), val: Address.fromString(params.sweeper).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('token_count'), val: nativeToScVal(1, { type: 'u32' }) }),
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

interface MockChainVault {
  vaultId: string;
  contractId: ContractId;
  admin: StellarAddress;
  sweeper: StellarAddress;
  pauser: StellarAddress;
  paused: boolean;
  sweepNonce: bigint;
  tokenConfig: WFlowTokenConfig;
  allowedDestination: StellarAddress;
  balance: bigint;
  windowSpent: bigint;
  totalSwept: bigint;
  totalRescued: bigint;
  sweepRecords: Map<string, WFlowSweepRecord>;
}

class SchedulerMockRpcProvider implements SettlerRpcProvider {
  readonly providerId = 'primary';
  latestLedger = 1010n;
  oldestLedger = 900n;
  readonly accountSeqs = new Map<string, bigint>();
  readonly vaults = new Map<string, MockChainVault>();
  readonly txOutcomes = new Map<string, GetTransactionOutcome>();
  readonly observedAccountSeqs: string[] = [];
  readonly sentTxHashes: HexSha256[] = [];
  sendDelayMs = 0;
  onExecuteSweep: ((ev: {
    vaultId: string;
    vaultContractId: ContractId;
    nonce: bigint;
    sweepId: HexSha256;
    token: ContractId;
    destination: StellarAddress;
    amount: bigint;
    ledger: bigint;
    txHash: HexSha256;
  }) => Promise<void>) | null = null;

  async getHealth(): Promise<SettlerRpcHealth> {
    return {
      providerId: this.providerId,
      status: 'healthy',
      oldestLedger: parseLedgerSeq(this.oldestLedger),
      latestLedger: parseLedgerSeq(this.latestLedger),
      ledgerRetentionWindow: 120_960,
    };
  }

  async getAccount(accountId: AccountAddress): Promise<SettlerAccountSnapshot> {
    return {
      providerId: this.providerId,
      accountId,
      sequence: (this.accountSeqs.get(accountId) ?? 100n).toString(10),
      latestLedger: parseLedgerSeq(this.latestLedger),
    };
  }

  async getContractWasmHash(contractId: ContractId): Promise<ContractWasmHashSnapshot> {
    if (!this.vaults.has(contractId)) {
      throw new SettlerRpcArchivalError(this.providerId, `Vault ${contractId} missing`);
    }
    return {
      providerId: this.providerId,
      wasmHash: WASM_HASH,
      latestLedger: parseLedgerSeq(this.latestLedger),
    };
  }

  async simulateTransaction(transactionXdr: string): Promise<SimulationOutcome> {
    const parsed = TransactionBuilder.fromXDR(transactionXdr, TESTNET);
    if ('innerTransaction' in parsed) throw new Error('Unexpected FeeBump');
    const op = parsed.operations[0]!;
    if (op.type !== 'invokeHostFunction' || op.func.type !== 'hostFunctionTypeInvokeContract') {
      throw new Error('Unexpected op');
    }
    const inv = op.func.invokeContract;
    const contractId = parseContractId(Address.fromScAddress(inv.contractAddress).toString());
    const fn = String(inv.functionName);
    const v = this.vaults.get(contractId)!;

    let retval: xdr.ScVal;
    if (fn === 'sweep') {
      retval = nativeToScVal(v.sweepNonce, { type: 'u64' });
    } else if (fn === 'vault_info') {
      retval = encodeVaultInfoScVal({
        admin: v.admin,
        sweeper: v.sweeper,
        pauser: v.pauser,
        paused: v.paused,
        sweepNonce: v.sweepNonce,
      });
    } else if (fn === 'sweep_nonce') {
      retval = nativeToScVal(v.sweepNonce, { type: 'u64' });
    } else if (fn === 'token_config') {
      retval = encodeTokenConfigScVal(v.tokenConfig);
    } else if (fn === 'is_destination_allowed') {
      const dest = Address.fromScAddress((inv.args[0] as xdr.ScVal & { address: xdr.ScAddress }).address).toString();
      retval = xdr.ScVal.scvBool(dest === v.allowedDestination);
    } else if (fn === 'vault_balance') {
      retval = nativeToScVal(v.balance, { type: 'i128' });
    } else if (fn === 'window_spent') {
      retval = nativeToScVal(v.windowSpent, { type: 'i128' });
    } else if (fn === 'total_swept') {
      retval = nativeToScVal(v.totalSwept, { type: 'i128' });
    } else if (fn === 'total_rescued') {
      retval = nativeToScVal(v.totalRescued, { type: 'i128' });
    } else if (fn === 'sweep_record') {
      const rawBytes = (inv.args[0] as xdr.ScVal & { bytes: { value: Uint8Array } }).bytes.value;
      const rec = v.sweepRecords.get(Buffer.from(rawBytes).toString('hex'));
      retval = rec ? encodeSweepRecordScVal(rec) : xdr.ScVal.scvVoid();
    } else {
      throw new Error(`Unsupported mock fn ${fn}`);
    }

    return {
      kind: 'SUCCESS',
      providerId: this.providerId,
      rawResponse: makeSimSuccess(retval, Number(this.latestLedger), '120000'),
      minResourceFeeStroops: parseU64('120000'),
      latestLedger: parseLedgerSeq(this.latestLedger),
      returnValueXdr: retval.toXDR('base64'),
    };
  }

  async sendTransaction(signedTransactionXdr: string): Promise<SendTransactionOutcome> {
    if (this.sendDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.sendDelayMs));
    }
    const parsed = TransactionBuilder.fromXDR(signedTransactionXdr, TESTNET);
    if ('innerTransaction' in parsed) throw new Error('Unexpected FeeBump');
    const txHash = parseHexSha256(Buffer.from(parsed.hash()).toString('hex'));
    this.sentTxHashes.push(txHash);
    this.observedAccountSeqs.push(parsed.sequence);

    const expectedSeq = (this.accountSeqs.get(parsed.source) ?? 100n) + 1n;
    const txSeq = BigInt(parsed.sequence);
    if (txSeq !== expectedSeq) {
      return {
        status: 'ERROR',
        providerId: this.providerId,
        txHash,
        latestLedger: parseLedgerSeq(this.latestLedger),
        errorResultXdr: null,
        errorSummary: `txBadSeq(got=${txSeq.toString(10)},expected=${expectedSeq.toString(10)})`,
      };
    }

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
    v.balance -= amount;
    v.windowSpent += amount;
    v.totalSwept += amount;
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
        vaultId: v.vaultId,
        vaultContractId: contractId,
        nonce,
        sweepId,
        token,
        destination,
        amount,
        ledger: execLedger,
        txHash,
      });
    }

    return {
      status: 'PENDING',
      providerId: this.providerId,
      txHash,
      latestLedger: parseLedgerSeq(this.latestLedger),
    };
  }

  async getTransaction(txHash: HexSha256): Promise<GetTransactionOutcome> {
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

function makeConfig(databaseUrl: string, overrides: Partial<SettlerConfig> = {}): SettlerConfig {
  return {
    databaseUrl,
    networkPassphrase: TESTNET,
    primaryRpcUrl: 'https://soroban-testnet.stellar.org',
    primaryRpcProviderId: 'primary',
    secondaryRpcUrl: undefined,
    secondaryRpcProviderId: 'secondary',
    rpcTimeoutMs: 5_000,
    txTimeoutLedgers: 15n,
    txPollIntervalMs: 10,
    txMaxInlinePolls: 2,
    maxSendRetries: 1,
    maxFeeStroops: parseU64('1000000'),
    maxDepositsPerBatch: 500,
    maxIndexerLagLedgers: 5n,
    maxHealthAgeSeconds: 120,
    maxReconAgeSeconds: 300,
    pollIntervalMs: 250,
    maxConcurrentVaults: 2,
    shutdownTimeoutMs: 2_000,
    signerLockMaxAttempts: 25,
    signerLockRetryDelayMs: 25,
    logLevel: 'silent',
    ...overrides,
  };
}

describe('apps/settler SettlementScheduler PostgreSQL 16.16 integration tests (Phase 3D.3)', () => {
  let adminPool: Pool;

  before(() => {
    const env = loadDbEnv();
    adminPool = createDbPool(env.DATABASE_URL);
  });

  after(async () => {
    await adminPool.end();
  });

  async function createSchemaFixture() {
    const env = loadDbEnv();
    const schemaName = `test_sched_${crypto.randomBytes(6).toString('hex')}`;
    await adminPool.query(`CREATE SCHEMA ${schemaName}`);
    const sep = env.DATABASE_URL.includes('?') ? '&' : '?';
    const schemaUrl = `${env.DATABASE_URL}${sep}options=${encodeURIComponent(`-c search_path=${schemaName}`)}`;
    const pool = createDbPool(schemaUrl);
    await runMigrations(pool, MIGRATIONS_DIR, createDbLogger('silent'));

    const adminG = parseAccountAddress(Keypair.random().publicKey());
    const sweeperKp = Keypair.random();
    const sweeperG = parseAccountAddress(sweeperKp.publicKey());
    const pauserG = parseAccountAddress(Keypair.random().publicKey());
    const treasuryG = parseAccountAddress(Keypair.random().publicKey());
    const signer = new LocalTestnetKeypairSigner({ secretKey: sweeperKp.secret() });
    const rpcProvider = new SchedulerMockRpcProvider();
    const rpcManager = new FailoverSettlerRpcManager([rpcProvider]);

    const seedVault = async (params: {
      contractId: ContractId;
      status: 'ACTIVE' | 'PAUSED' | 'HALTED';
      pausedOnChain?: boolean;
      depositAmount?: bigint;
      eventLedger?: number;
    }) => {
      const vaultId = crypto.randomUUID();
      const destId = crypto.randomUUID();
      const customerId = crypto.randomUUID();
      const depAddrId = crypto.randomUUID();
      const depositId = crypto.randomUUID();
      const amount = params.depositAmount ?? 20_000_000n;

      await pool.query(
        `INSERT INTO vaults (
           vault_id, network_passphrase, contract_id, expected_wasm_hash,
           status, paused_on_chain, halt_reason, admin_address, sweeper_address, pauser_address, opening_ledger
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1000)`,
        [
          vaultId,
          TESTNET,
          params.contractId,
          WASM_HASH,
          params.status,
          params.pausedOnChain ?? params.status === 'PAUSED',
          params.status === 'HALTED' ? 'TEST_HALTED' : null,
          adminG,
          sweeperG,
          pauserG,
        ],
      );
      await pool.query(
        `INSERT INTO vault_destinations (id, vault_id, destination_address, label, enabled)
         VALUES ($1, $2, $3, 'treasury', TRUE)`,
        [destId, vaultId, treasuryG],
      );
      await pool.query(
        `INSERT INTO vault_tokens (
           id, vault_id, sac_contract_id, asset_descriptor, onboarding_ledger, opening_balance_stroops,
           max_single_sweep, window_ledgers, window_limit, min_sweep_threshold,
           sweep_enabled, index_enabled, default_destination_id
         ) VALUES ($1, $2, $3, 'native', 1000, 0, 50000000, 17280, 100000000, 10000000, TRUE, TRUE, $4)`,
        [crypto.randomUUID(), vaultId, SAC_C, destId],
      );
      await pool.query(
        `INSERT INTO indexer_checkpoints (
           vault_id, stream_kind, target_contract_id, filter_fingerprint,
           rpc_provider_id, last_processed_ledger, last_chain_ledger, status
         ) VALUES
           ($1, 'SAC_TOKEN', $2, $3, 'primary', 1010, 1010, 'RUNNING'),
           ($1, 'VAULT_CONTRACT', $4, $5, 'primary', 1010, 1010, 'RUNNING')`,
        [vaultId, SAC_C, '11'.repeat(32), params.contractId, '22'.repeat(32)],
      );
      await pool.query(
        `INSERT INTO customers (customer_id, external_ref, status) VALUES ($1, $2, 'ACTIVE')`,
        [customerId, `cust-${vaultId.slice(0, 8)}`],
      );
      await pool.query(
        `INSERT INTO deposit_addresses (id, customer_id, vault_id, muxed_id, w_address, status)
         VALUES ($1, $2, $3, 9007199254740999, $4, 'ACTIVE')`,
        [depAddrId, customerId, vaultId, encodeWAddress(params.contractId, 9007199254740999n)],
      );

      const evLedger = params.eventLedger ?? 1001;
      const evId = `${evLedger}-${vaultId.slice(0, 6)}`;
      await pool.query(
        `INSERT INTO chain_events (
           event_id, vault_id, stream_kind, contract_id, event_type,
           ledger, ledger_closed_at, tx_hash, from_address, to_address, to_muxed_id, amount_stroops, token_contract_id, raw_payload
         ) VALUES ($1, $2, 'SAC_TOKEN', $3, 'transfer', $4, now(), $5, $6, $7, 9007199254740999, $8::numeric, $3, '{}'::jsonb)`,
        [evId, vaultId, SAC_C, evLedger, 'aa'.repeat(32), adminG, params.contractId, amount.toString(10)],
      );
      await pool.query(
        `INSERT INTO deposits (
           deposit_id, event_id, vault_id, sac_contract_id, classification,
           customer_id, deposit_address_id, to_muxed_id, amount_stroops, status, ledger, tx_hash
         ) VALUES ($1, $2, $3, $4, 'ATTRIBUTED', $5, $6, 9007199254740999, $7::numeric, 'CONFIRMED', $8, $9)`,
        [depositId, evId, vaultId, SAC_C, customerId, depAddrId, amount.toString(10), evLedger, 'aa'.repeat(32)],
      );

      const chainVault: MockChainVault = {
        vaultId,
        contractId: params.contractId,
        admin: adminG,
        sweeper: sweeperG,
        pauser: pauserG,
        paused: params.pausedOnChain ?? params.status === 'PAUSED',
        sweepNonce: 0n,
        tokenConfig: {
          enabled: true,
          maxSingleSweep: parsePositiveI128('50000000'),
          windowLedgers: 17280,
          windowLimit: parsePositiveI128('100000000'),
        },
        allowedDestination: treasuryG,
        balance: amount,
        windowSpent: 0n,
        totalSwept: 0n,
        totalRescued: 0n,
        sweepRecords: new Map(),
      };
      rpcProvider.vaults.set(params.contractId, chainVault);

      return { vaultId, depositId, chainVault };
    };

    const indexSweepEvent = async (ev: {
      vaultId: string;
      vaultContractId: ContractId;
      nonce: bigint;
      sweepId: HexSha256;
      token: ContractId;
      destination: StellarAddress;
      amount: bigint;
      ledger: bigint;
      txHash: HexSha256;
    }) => {
      await pool.query(
        `INSERT INTO chain_events (
           event_id, vault_id, stream_kind, contract_id, event_type,
           ledger, ledger_closed_at, tx_hash, to_address, amount_stroops,
           sweep_id, sweep_nonce, token_contract_id, raw_payload
         ) VALUES ($1, $2, 'VAULT_CONTRACT', $3, 'wflow_sweep', $4, now(), $5, $6, $7::numeric, $8, $9::numeric, $10, '{}'::jsonb)`,
        [
          `${ev.ledger.toString(10)}-${ev.vaultId.slice(0, 6)}`,
          ev.vaultId,
          ev.vaultContractId,
          ev.ledger.toString(10),
          ev.txHash,
          ev.destination,
          ev.amount.toString(10),
          ev.sweepId,
          ev.nonce.toString(10),
          ev.token,
        ],
      );
      await pool.query(
        `UPDATE indexer_checkpoints
         SET last_processed_ledger = GREATEST(last_processed_ledger, $2::bigint),
             last_chain_ledger = GREATEST(COALESCE(last_chain_ledger, 0), $2::bigint)
         WHERE vault_id = $1`,
        [ev.vaultId, ev.ledger.toString(10)],
      );
    };

    return {
      schemaName,
      schemaUrl,
      pool,
      sweeperKp,
      treasuryG,
      signer,
      rpcProvider,
      rpcManager,
      seedVault,
      indexSweepEvent,
      cleanup: async () => {
        await pool.end();
        await adminPool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
      },
    };
  }

  it('schedules multiple vaults respecting HALTED/PAUSED gates, preserves lock ordering without tx_bad_seq, and still recovers active batches on HALTED vaults', async () => {
    const fx = await createSchemaFixture();
    try {
      const vActive1 = await fx.seedVault({ contractId: VAULT1_C, status: 'ACTIVE', depositAmount: 20_000_000n });
      const vActive2 = await fx.seedVault({ contractId: VAULT2_C, status: 'ACTIVE', depositAmount: 25_000_000n });
      const vHalted = await fx.seedVault({ contractId: VAULT3_C, status: 'HALTED', depositAmount: 15_000_000n });
      const vPaused = await fx.seedVault({ contractId: validContractId('vault-paused-4'), status: 'PAUSED', pausedOnChain: true, depositAmount: 18_000_000n });
      const vHaltedWithInFlight = await fx.seedVault({ contractId: validContractId('vault-halted-recover-5'), status: 'ACTIVE', depositAmount: 22_000_000n });

      // Put vHaltedWithInFlight into SUBMITTED on-chain (not yet indexed), then HALT it!
      fx.rpcProvider.onExecuteSweep = null; // Delay indexing for first pass on vHaltedWithInFlight
      let savedInFlightEvent: Parameters<typeof fx.indexSweepEvent>[0] | null = null;
      fx.rpcProvider.onExecuteSweep = async (ev) => {
        if (ev.vaultId === vHaltedWithInFlight.vaultId) {
          savedInFlightEvent = ev;
          return; // Intentionally omit indexing yet so batch stays SUBMITTED!
        }
        await fx.indexSweepEvent(ev);
      };

      fx.rpcProvider.sendDelayMs = 30; // Force real parallel overlap across shared Sweeper G-account
      const scheduler = new SettlementScheduler({
        pool: fx.pool,
        rpcManager: fx.rpcManager,
        signer: fx.signer,
        config: makeConfig(fx.schemaUrl, { maxConcurrentVaults: 4 }),
        logger: createDbLogger('silent'),
      });

      const tick1 = await scheduler.runTick();
      assert.equal(tick1.vaultsDiscovered, 5);
      assert.equal(tick1.errors.length, 0);

      const byVault1 = new Map(tick1.results.map((r) => [r.vaultId, r]));
      const r1 = byVault1.get(vActive1.vaultId)!;
      const r2 = byVault1.get(vActive2.vaultId)!;
      const rH = byVault1.get(vHalted.vaultId)!;
      const rP = byVault1.get(vPaused.vaultId)!;
      const rRecSetup = byVault1.get(vHaltedWithInFlight.vaultId)!;

      assert.equal(r1.outcome, 'SUBMITTED_AND_POLLED');
      assert.equal(r1.recovery.outcome, 'CONFIRMED');
      assert.equal(r2.outcome, 'SUBMITTED_AND_POLLED');
      assert.equal(r2.recovery.outcome, 'CONFIRMED');
      assert.equal(rH.outcome, 'SKIPPED_INELIGIBLE');
      assert.equal(rP.outcome, 'SKIPPED_INELIGIBLE');
      assert.equal(rRecSetup.outcome, 'SUBMITTED_AND_POLLED');
      assert.equal(rRecSetup.recovery.outcome, 'WAITING_FOR_INDEXER_CONFIRMATION');

      // Shared Sweeper G-account sequences incremented strictly sequentially (ZERO tx_bad_seq!)
      assert.deepEqual(fx.rpcProvider.observedAccountSeqs.sort(), ['101', '102', '103']);

      // Now HALT vHaltedWithInFlight AND deliver its indexed wflow_sweep event -> next scheduler tick MUST still confirm it!
      assert.ok(savedInFlightEvent);
      await fx.pool.query(
        `UPDATE vaults SET status = 'HALTED', halt_reason = 'POST_SUBMIT_HALT' WHERE vault_id = $1`,
        [vHaltedWithInFlight.vaultId],
      );
      await fx.indexSweepEvent(savedInFlightEvent);

      const tick2 = await scheduler.runTick();
      const rRecDone = tick2.results.find((r) => r.vaultId === vHaltedWithInFlight.vaultId)!;
      assert.equal(rRecDone.outcome, 'RECOVERED');
      assert.equal(rRecDone.recovery.outcome, 'CONFIRMED');
      assert.equal(
        (await getSweepBatchById(fx.pool, rRecSetup.sweepBatchId))?.state,
        'CONFIRMED',
      );
      // HALTED & PAUSED vaults still have 0 sweep batches!
      const haltedBatches = await fx.pool.query<{ c: string }>(
        'SELECT COUNT(*)::text AS c FROM sweep_batches WHERE vault_id IN ($1, $2)',
        [vHalted.vaultId, vPaused.vaultId],
      );
      assert.equal(haltedBatches.rows[0]?.c, '0');
    } finally {
      await fx.cleanup();
    }
  });

  it('recovers cleanly across scheduler restart without creating duplicate batches and validates startSettlerService against live PostgreSQL 16.16', async () => {
    const fx = await createSchemaFixture();
    try {
      const v1 = await fx.seedVault({ contractId: VAULT1_C, status: 'ACTIVE', depositAmount: 20_000_000n });

      let pendingEvent: Parameters<typeof fx.indexSweepEvent>[0] | null = null;
      fx.rpcProvider.onExecuteSweep = async (ev) => {
        pendingEvent = ev; // Indexer lag: sweep confirmed on-chain, event not indexed yet
      };

      // Scheduler Instance #1 boots, submits batch, stops cleanly while batch is SUBMITTED
      const sched1 = new SettlementScheduler({
        pool: fx.pool,
        rpcManager: fx.rpcManager,
        signer: fx.signer,
        config: makeConfig(fx.schemaUrl),
        logger: createDbLogger('silent'),
      });
      const t1 = await sched1.runTick();
      const firstRes = t1.results[0]!;
      assert.equal(firstRes.outcome, 'SUBMITTED_AND_POLLED');
      assert.equal(firstRes.recovery.outcome, 'WAITING_FOR_INDEXER_CONFIRMATION');
      const drain1 = await sched1.stop();
      assert.equal(drain1.drainedCleanly, true);
      assert.ok(pendingEvent);

      // Indexer catches up while settler process is down
      await fx.indexSweepEvent(pendingEvent);

      // Scheduler Instance #2 (fresh process restart via startSettlerService!) validates DB migrations,
      // discovers the vault, runs recovery-first, confirms the exact original batch (0 duplicates!), and drains cleanly!
      const handle = await startSettlerService({
        env: {
          DATABASE_URL: fx.schemaUrl,
          PRIMARY_RPC_URL: 'https://soroban-testnet.stellar.org',
          SWEEPER_SECRET_KEY: fx.sweeperKp.secret(),
          SETTLER_POLL_INTERVAL_MS: '500',
          SETTLER_SHUTDOWN_TIMEOUT_MS: '2000',
          LOG_LEVEL: 'silent',
        },
        loadDotEnv: false,
        rpcManager: fx.rpcManager,
        autoStart: false,
        registerSignalHandlers: false,
      });
      try {
        const restartTick = await handle.scheduler.runTick();
        assert.equal(restartTick.results.length, 1);
        assert.equal(restartTick.results[0]?.outcome, 'RECOVERED');
        if (restartTick.results[0]?.outcome === 'RECOVERED') {
          assert.equal(restartTick.results[0].recovery.outcome, 'CONFIRMED');
        }

        // Verify ONLY 1 sweep_batch ever existed (zero duplicate batch on restart!)
        const batchCount = await fx.pool.query<{ c: string }>(
          'SELECT COUNT(*)::text AS c FROM sweep_batches WHERE vault_id = $1',
          [v1.vaultId],
        );
        assert.equal(batchCount.rows[0]?.c, '1');
        assert.equal(
          (await fx.pool.query<{ status: string }>('SELECT status FROM deposits WHERE deposit_id = $1', [v1.depositId]))
            .rows[0]?.status,
          'SWEPT',
        );
      } finally {
        const shut = await handle.shutdown('SIGTERM');
        assert.equal(shut.exitCode, 0);
        assert.equal(shut.drain.drainedCleanly, true);
        assert.equal(shut.poolClosed, true);
      }

      // Also verify startSettlerService rejects an unmigrated fresh PostgreSQL schema with SettlerStartupError
      const emptySchema = `test_empty_${crypto.randomBytes(6).toString('hex')}`;
      await adminPool.query(`CREATE SCHEMA ${emptySchema}`);
      try {
        const env = loadDbEnv();
        const sep = env.DATABASE_URL.includes('?') ? '&' : '?';
        const emptyUrl = `${env.DATABASE_URL}${sep}options=${encodeURIComponent(`-c search_path=${emptySchema}`)}`;
        await assert.rejects(
          () =>
            startSettlerService({
              env: {
                DATABASE_URL: emptyUrl,
                PRIMARY_RPC_URL: 'https://soroban-testnet.stellar.org',
                SWEEPER_SECRET_KEY: fx.sweeperKp.secret(),
                LOG_LEVEL: 'silent',
              },
              loadDotEnv: false,
              registerSignalHandlers: false,
            }),
          SettlerStartupError,
        );
      } finally {
        await adminPool.query(`DROP SCHEMA IF EXISTS ${emptySchema} CASCADE`);
      }
    } finally {
      await fx.cleanup();
    }
  });
});
