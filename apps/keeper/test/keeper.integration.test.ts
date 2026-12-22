import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient } from 'pg';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import {
  type ContractId,
  type DecodedChainEvent,
  type HexSha256,
  InvariantViolationError,
  type WFlowVaultInfo,
  encodeWAddress,
  parseAccountAddress,
  parseContractId,
  parseHexSha256,
  parseI128,
  parseLedgerSeq,
  parseNonNegativeI128,
  parsePositiveI128,
  parseU64,
  validateEventId,
} from '../../../packages/core/src/index.js';
import {
  SettlerConflictError,
  authorizeAuditedFilterReset,
  commitIndexedPage,
  createDbLogger,
  createDbPool,
  discoverMonitoredStreams,
  getSettlementVaultById,
  getStreamCheckpoint,
  loadDbEnv,
  recordAuditedRescueReconciliation,
  recordControlledOperatorVaultResume,
  runMigrations,
} from '../../../packages/db/src/index.js';
import {
  ConsensusKeeperRpcClient,
  KEEPER_PINNED_WASM_SHA256,
  type KeeperConfig,
  KeeperRpcArchivalError,
  type KeeperRpcProvider,
  inspectAndReconcileVault,
  startKeeperService,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '..', '..', '..', 'db', 'migrations');
const TESTNET = Networks.TESTNET;
const VAULT_C = parseContractId('CABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34HS3K');
const SAC_C = parseContractId('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');
const SAC_B_C = parseContractId('CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75');
const UNCONFIGURED_SAC_C = parseContractId('CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA');
const NET_ID_HEX = parseHexSha256(crypto.createHash('sha256').update(TESTNET, 'utf8').digest('hex'));

async function getBackendPid(client: PoolClient): Promise<number> {
  const res = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  return res.rows[0]!.pid;
}

/**
 * Deterministically wait until PostgreSQL reports the target backend PID is actively
 * waiting on a Lock (`pg_stat_activity.wait_event_type = 'Lock'`). Avoids flaky blind sleeps.
 */
async function waitForBackendLockWait(
  pool: Pool,
  targetPid: number,
  timeoutMs = 5_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await pool.query<{ wait_event_type: string | null; wait_event: string | null }>(
      `SELECT wait_event_type, wait_event
       FROM pg_stat_activity
       WHERE pid = $1`,
      [targetPid],
    );
    const row = res.rows[0];
    if (row?.wait_event_type === 'Lock') {
      return row.wait_event ?? 'Lock';
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for backend PID ${targetPid} to enter PostgreSQL Lock wait`);
}

class ControllableKeeperRpcProvider implements KeeperRpcProvider {
  readonly providerId: string;
  ledger = 1010n;
  wasmHash: HexSha256 = KEEPER_PINNED_WASM_SHA256;
  paused = false;
  sweepNonce = 0n;
  balance = 20_000_000n;
  balancesByToken = new Map<ContractId, bigint>();
  totalSwept = 0n;
  totalRescued = 0n;
  failArchival = false;
  onBeforeProbe: (() => Promise<void>) | undefined = undefined;
  admin;
  sweeper;
  pauser;

  constructor(params: {
    providerId: string;
    admin: ReturnType<typeof parseAccountAddress>;
    sweeper: ReturnType<typeof parseAccountAddress>;
    pauser: ReturnType<typeof parseAccountAddress>;
  }) {
    this.providerId = params.providerId;
    this.admin = params.admin;
    this.sweeper = params.sweeper;
    this.pauser = params.pauser;
  }

  private checkArchival(): void {
    if (this.failArchival) {
      throw new KeeperRpcArchivalError(this.providerId, 'Simulated Hot Archive restorePreamble');
    }
  }

  async getHealth() {
    if (this.onBeforeProbe) {
      await this.onBeforeProbe();
    }
    this.checkArchival();
    return {
      providerId: this.providerId,
      status: 'healthy',
      oldestLedger: parseLedgerSeq('900'),
      latestLedger: parseLedgerSeq(this.ledger),
    };
  }

  async getContractWasmHash() {
    this.checkArchival();
    return { wasmHash: this.wasmHash, latestLedger: parseLedgerSeq(this.ledger) };
  }

  async readVaultInfo(): Promise<{ vaultInfo: WFlowVaultInfo; latestLedger: ReturnType<typeof parseLedgerSeq> }> {
    this.checkArchival();
    return {
      vaultInfo: {
        protocolTag: 'WFLOWVLT',
        version: 1,
        networkIdHex: NET_ID_HEX,
        admin: this.admin,
        pendingAdmin: null,
        sweeper: this.sweeper,
        pauser: this.pauser,
        paused: this.paused,
        sweepNonce: parseU64(this.sweepNonce),
        tokenCount: Math.max(1, this.balancesByToken.size),
        destinationCount: 1,
        maxAllowedTokens: 16,
        maxAllowedDestinations: 16,
      },
      latestLedger: parseLedgerSeq(this.ledger),
    };
  }

  async readVaultTokenState(params: { sacContractId: ContractId }) {
    this.checkArchival();
    const bal = this.balancesByToken.get(params.sacContractId) ?? this.balance;
    return {
      sacContractId: params.sacContractId,
      balanceStroops: parseI128(bal),
      totalSweptStroops: parseNonNegativeI128(this.totalSwept),
      totalRescuedStroops: parseNonNegativeI128(this.totalRescued),
      minObservedLedger: parseLedgerSeq(this.ledger),
    };
  }
}

function makeConfig(databaseUrl: string, overrides: Partial<KeeperConfig> = {}): KeeperConfig {
  return {
    databaseUrl,
    networkPassphrase: TESTNET,
    primaryRpcUrl: 'https://soroban-testnet.stellar.org',
    primaryRpcProviderId: 'primary',
    secondaryRpcUrl: undefined,
    secondaryRpcProviderId: 'secondary',
    rpcTimeoutMs: 5_000,
    pollIntervalMs: 500,
    maxConcurrentVaults: 2,
    shutdownTimeoutMs: 2_000,
    maxIndexerLagLedgers: 5n,
    maxIndexerStaleSeconds: 120,
    maxInFlightBatchAgeSeconds: 120,
    maxSweepBacklogAgeSeconds: 120,
    maxHealthAgeSeconds: 120,
    maxReconAgeSeconds: 300,
    maxProviderLedgerSkew: 5n,
    logLevel: 'silent',
    ...overrides,
  };
}

describe('apps/keeper PostgreSQL 16.16 integration tests (Phase 3E)', () => {
  let adminPool: Pool;

  before(() => {
    const env = loadDbEnv();
    adminPool = createDbPool(env.DATABASE_URL);
  });

  after(async () => {
    await adminPool.end();
  });

  async function createFixture() {
    const env = loadDbEnv();
    const schemaName = `test_keeper_${crypto.randomBytes(6).toString('hex')}`;
    await adminPool.query(`CREATE SCHEMA ${schemaName}`);
    const sep = env.DATABASE_URL.includes('?') ? '&' : '?';
    const schemaUrl = `${env.DATABASE_URL}${sep}options=${encodeURIComponent(`-c search_path=${schemaName}`)}`;
    const pool = createDbPool(schemaUrl);
    await runMigrations(pool, MIGRATIONS_DIR, createDbLogger('silent'));

    const adminG = parseAccountAddress(Keypair.random().publicKey());
    const sweeperG = parseAccountAddress(Keypair.random().publicKey());
    const pauserG = parseAccountAddress(Keypair.random().publicKey());
    const treasuryG = parseAccountAddress(Keypair.random().publicKey());

    const vaultId = crypto.randomUUID();
    const destId = crypto.randomUUID();
    const customerId = crypto.randomUUID();
    const depAddrId = crypto.randomUUID();
    const depositId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO vaults (
         vault_id, network_passphrase, contract_id, expected_wasm_hash,
         status, admin_address, sweeper_address, pauser_address, opening_ledger
       ) VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $6, $7, 1000)`,
      [vaultId, TESTNET, VAULT_C, KEEPER_PINNED_WASM_SHA256, adminG, sweeperG, pauserG],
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
      [vaultId, SAC_C, '11'.repeat(32), VAULT_C, '22'.repeat(32)],
    );
    await pool.query(
      `INSERT INTO customers (customer_id, external_ref, status) VALUES ($1, 'cust-k1', 'ACTIVE')`,
      [customerId],
    );
    await pool.query(
      `INSERT INTO deposit_addresses (id, customer_id, vault_id, muxed_id, w_address, status)
       VALUES ($1, $2, $3, 9007199254740999, $4, 'ACTIVE')`,
      [depAddrId, customerId, vaultId, encodeWAddress(VAULT_C, 9007199254740999n)],
    );
    await pool.query(
      `INSERT INTO chain_events (
         event_id, vault_id, stream_kind, contract_id, event_type,
         ledger, ledger_closed_at, tx_hash, from_address, to_address, to_muxed_id, amount_stroops, token_contract_id, raw_payload
       ) VALUES ('1001-0', $1, 'SAC_TOKEN', $2, 'transfer', 1001, now(), $3, $4, $5, 9007199254740999, 20000000, $2, '{}'::jsonb)`,
      [vaultId, SAC_C, 'aa'.repeat(32), adminG, VAULT_C],
    );
    await pool.query(
      `INSERT INTO deposits (
         deposit_id, event_id, vault_id, sac_contract_id, classification,
         customer_id, deposit_address_id, to_muxed_id, amount_stroops, status, ledger, tx_hash
       ) VALUES ($1, '1001-0', $2, $3, 'ATTRIBUTED', $4, $5, 9007199254740999, 20000000, 'CONFIRMED', 1001, $6)`,
      [depositId, vaultId, SAC_C, customerId, depAddrId, 'aa'.repeat(32)],
    );

    const primaryRpc = new ControllableKeeperRpcProvider({
      providerId: 'primary',
      admin: adminG,
      sweeper: sweeperG,
      pauser: pauserG,
    });
    const config = makeConfig(schemaUrl);

    return {
      schemaUrl,
      pool,
      vaultId,
      treasuryG,
      adminG,
      sweeperG,
      pauserG,
      primaryRpc,
      config,
      loadVault: async () => {
        const v = await getSettlementVaultById(pool, vaultId);
        assert.ok(v);
        return v;
      },
      cleanup: async () => {
        await pool.end();
        await adminPool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
      },
    };
  }

  it('reconciles healthy vaults, halts on accounting drift, NEVER auto-resumes halted vaults, and enforces controlled audited operator recovery', async () => {
    const fx = await createFixture();
    try {
      const rpcClient = new ConsensusKeeperRpcClient([fx.primaryRpc]);

      // 1. Healthy vault inspection -> HEALTHY + MATCH + delta=0 + eligible for issuance & sweeps
      const rHealthy = await inspectAndReconcileVault({
        pool: fx.pool,
        rpcClient,
        vault: await fx.loadVault(),
        config: fx.config,
      });
      assert.equal(rHealthy.outcome, 'INSPECTED');
      assert.equal(rHealthy.overallHealth, 'HEALTHY');
      assert.equal(rHealthy.reconciliationStatus, 'MATCH');
      assert.equal(rHealthy.tokenReconciliations[0]?.deltaStroops, '0');
      assert.equal(rHealthy.eligibility?.canIssueWAddress, true);
      assert.equal(rHealthy.eligibility?.canCreateNewSweep, true);

      // 2. Inject 1-stroop on-chain accounting drift -> DRIFT_HALTED + vault status HALTED + audit_logs
      fx.primaryRpc.balance = 19_999_999n;
      const rDrift = await inspectAndReconcileVault({
        pool: fx.pool,
        rpcClient,
        vault: await fx.loadVault(),
        config: fx.config,
      });
      assert.equal(rDrift.overallHealth, 'CRITICAL');
      assert.equal(rDrift.reconciliationStatus, 'DRIFT_HALTED');
      assert.equal(rDrift.vaultStatus, 'HALTED');
      assert.equal((await fx.loadVault()).status, 'HALTED');
      const driftRunId = rDrift.tokenReconciliations[0]!.runId!;

      // 3. Even after on-chain balance matches again, Keeper NEVER auto-resumes the HALTED vault!
      fx.primaryRpc.balance = 20_000_000n;
      const rMatchWhileHalted = await inspectAndReconcileVault({
        pool: fx.pool,
        rpcClient,
        vault: await fx.loadVault(),
        config: fx.config,
      });
      assert.equal(rMatchWhileHalted.reconciliationStatus, 'MATCH');
      assert.equal(rMatchWhileHalted.vaultStatus, 'HALTED');
      assert.equal(rMatchWhileHalted.overallHealth, 'HALTED');
      assert.equal((await fx.loadVault()).status, 'HALTED');
      const matchRunId = rMatchWhileHalted.tokenReconciliations[0]!.runId!;

      // 4. Controlled operator resume rejects DRIFT run, then succeeds with valid MATCH run + audit trail!
      const client = await fx.pool.connect();
      try {
        await assert.rejects(
          () =>
            recordControlledOperatorVaultResume(client, {
              vaultId: fx.vaultId,
              operatorId: 'op-lead',
              reason: 'Attempting resume with DRIFT run',
              reconciliationRunId: driftRunId,
            }),
          InvariantViolationError,
        );

        const resumed = await recordControlledOperatorVaultResume(client, {
          vaultId: fx.vaultId,
          operatorId: 'op-lead',
          reason: 'Verified balance parity after investigation',
          reconciliationRunId: matchRunId,
          evidence: { ticketId: 'INC-3E-01' },
        });
        assert.equal(resumed.newStatus, 'ACTIVE');
        assert.equal((await fx.loadVault()).status, 'ACTIVE');

        const resumeAudit = await fx.pool.query<{ action: string; details: Record<string, unknown> }>(
          `SELECT action, details FROM audit_logs WHERE action = 'OPERATOR_VAULT_RESUMED' AND resource_id = $1`,
          [fx.vaultId],
        );
        assert.equal(resumeAudit.rows.length, 1);
        assert.equal(resumeAudit.rows[0]?.details['operatorId'], 'op-lead');
      } finally {
        client.release();
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('detects unexpected on-chain & indexed rescue activity, blocks resume until audited clearance, and syncs pause state', async () => {
    const fx = await createFixture();
    try {
      const rpcClient = new ConsensusKeeperRpcClient([fx.primaryRpc]);

      // 1. Out-of-band on-chain rescue happens BEFORE indexer ingests wflow_rescue!
      fx.primaryRpc.totalRescued = 5_000_000n;
      fx.primaryRpc.balance = 15_000_000n;
      fx.primaryRpc.sweepNonce = 1n;
      const rOnChainRescue = await inspectAndReconcileVault({
        pool: fx.pool,
        rpcClient,
        vault: await fx.loadVault(),
        config: fx.config,
      });
      assert.equal(rOnChainRescue.vaultStatus, 'HALTED');
      assert.equal(rOnChainRescue.haltReason, 'OUT_OF_BAND_RESCUE_RECONCILIATION_REQUIRED');
      assert.ok(rOnChainRescue.alerts.some((a) => a.code === 'ONCHAIN_RESCUE_EXCEEDS_DB'));

      // 2. Repeated Keeper tick is idempotent (does NOT spam duplicate halt audit logs!)
      const auditCountBefore = (
        await fx.pool.query<{ c: string }>(
          `SELECT COUNT(*)::text AS c FROM audit_logs WHERE action = 'VAULT_HALTED_KEEPER_ONCHAIN_RESCUE_DETECTED'`,
        )
      ).rows[0]?.c;
      await inspectAndReconcileVault({
        pool: fx.pool,
        rpcClient,
        vault: await fx.loadVault(),
        config: fx.config,
      });
      const auditCountAfter = (
        await fx.pool.query<{ c: string }>(
          `SELECT COUNT(*)::text AS c FROM audit_logs WHERE action = 'VAULT_HALTED_KEEPER_ONCHAIN_RESCUE_DETECTED'`,
        )
      ).rows[0]?.c;
      assert.equal(auditCountAfter, auditCountBefore);

      // 3. Indexer ingests the wflow_rescue event + unreconciled rescue batch; Keeper reconciles MATCH (delta=0)
      //    yet vault stays HALTED and controlled resume REJECTS until audited rescue clearance!
      const rescueBatchId = crypto.randomUUID();
      const rescueSweepId = 'ee'.repeat(32);
      await fx.pool.query(
        `INSERT INTO chain_events (
           event_id, vault_id, stream_kind, contract_id, event_type,
           ledger, ledger_closed_at, tx_hash, to_address, amount_stroops,
           sweep_id, sweep_nonce, token_contract_id, raw_payload
         ) VALUES ('1011-0', $1, 'VAULT_CONTRACT', $2, 'wflow_rescue', 1011, now(), $3, $4, 5000000, $5, 0, $6, '{}'::jsonb)`,
        [fx.vaultId, VAULT_C, 'dd'.repeat(32), fx.treasuryG, rescueSweepId, SAC_C],
      );
      await fx.pool.query(
        `INSERT INTO sweep_batches (
           sweep_batch_id, vault_id, sac_contract_id, destination_address,
           expected_nonce, sweep_id, amount_stroops, is_rescue, reconstructed_from_chain,
           state, confirmed_ledger, vault_event_id
         ) VALUES ($1, $2, $3, $4, 0, $5, 5000000, TRUE, TRUE, 'CONFIRMED', 1011, '1011-0')`,
        [rescueBatchId, fx.vaultId, SAC_C, fx.treasuryG, rescueSweepId],
      );
      await fx.pool.query(
        `UPDATE indexer_checkpoints SET last_processed_ledger = 1011, last_chain_ledger = 1011 WHERE vault_id = $1`,
        [fx.vaultId],
      );
      fx.primaryRpc.ledger = 1011n;

      const rRescueIndexed = await inspectAndReconcileVault({
        pool: fx.pool,
        rpcClient,
        vault: await fx.loadVault(),
        config: fx.config,
      });
      assert.equal(rRescueIndexed.reconciliationStatus, 'MATCH');
      assert.equal(rRescueIndexed.vaultStatus, 'HALTED');
      assert.ok(rRescueIndexed.alerts.some((a) => a.code === 'UNRECONCILED_RESCUE_DETECTED'));
      const reconRunId = rRescueIndexed.tokenReconciliations[0]!.runId!;

      const client = await fx.pool.connect();
      try {
        // Controlled resume MUST reject while rescue batch lacks audited clearance
        await assert.rejects(
          () =>
            recordControlledOperatorVaultResume(client, {
              vaultId: fx.vaultId,
              operatorId: 'op-lead',
              reason: 'Trying to resume before clearing rescue',
              reconciliationRunId: reconRunId,
            }),
          SettlerConflictError,
        );

        // Clear rescue via audited workflow
        await recordAuditedRescueReconciliation(client, {
          vaultId: fx.vaultId,
          sweepBatchId: rescueBatchId,
          operatorId: 'op-lead',
          note: 'Audited emergency rescue of 5M stroops to treasury',
          reconciliationRunId: reconRunId,
          evidence: { incident: 'INC-RESCUE-9' },
        });

        // Pause on-chain -> Keeper syncs paused_on_chain=true -> resume MUST reject while paused!
        fx.primaryRpc.paused = true;
        const rPaused = await inspectAndReconcileVault({
          pool: fx.pool,
          rpcClient,
          vault: await fx.loadVault(),
          config: fx.config,
        });
        assert.equal(rPaused.pausedOnChain, true);
        assert.ok(rPaused.alerts.some((a) => a.code === 'VAULT_PAUSED_ON_CHAIN'));

        await assert.rejects(
          () =>
            recordControlledOperatorVaultResume(client, {
              vaultId: fx.vaultId,
              operatorId: 'op-lead',
              reason: 'Trying to resume while still paused on-chain',
              reconciliationRunId: reconRunId,
            }),
          SettlerConflictError,
        );

        // Unpause on-chain -> Keeper syncs paused_on_chain=false and records a fresh latest MATCH run!
        fx.primaryRpc.paused = false;
        const rUnpaused = await inspectAndReconcileVault({
          pool: fx.pool,
          rpcClient,
          vault: await fx.loadVault(),
          config: fx.config,
        });
        const latestMatchRunId = rUnpaused.tokenReconciliations[0]!.runId!;
        assert.notEqual(latestMatchRunId, reconRunId);

        // Superseded older reconRunId MUST now be rejected (A-01)
        await assert.rejects(
          () =>
            recordControlledOperatorVaultResume(client, {
              vaultId: fx.vaultId,
              operatorId: 'op-lead',
              reason: 'Attempting resume with superseded MATCH run',
              reconciliationRunId: reconRunId,
            }),
          InvariantViolationError,
        );

        // Fresh latest MATCH run succeeds cleanly!
        const resumed = await recordControlledOperatorVaultResume(client, {
          vaultId: fx.vaultId,
          operatorId: 'op-lead',
          reason: 'Rescue cleared and contract unpaused on-chain',
          reconciliationRunId: latestMatchRunId,
        });
        assert.equal(resumed.newStatus, 'ACTIVE');
      } finally {
        client.release();
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('detects delayed/missing indexer, stuck settler batch, archival/disagreement halts, and boots cleanly via startKeeperService', async () => {
    const fx = await createFixture();
    try {
      const rpcClient = new ConsensusKeeperRpcClient([fx.primaryRpc]);

      // 1. Indexer lag + stale checkpoint + delayed sweep backlog alerts (without false DRIFT_HALTED!)
      fx.primaryRpc.ledger = 1040n; // 30 ledgers ahead of checkpoint 1010 (> maxIndexerLagLedgers=5)
      await fx.pool.query(
        `UPDATE indexer_checkpoints SET updated_at = now() - interval '10 minutes' WHERE vault_id = $1`,
        [fx.vaultId],
      );
      await fx.pool.query(
        `UPDATE deposits SET created_at = now() - interval '15 minutes' WHERE vault_id = $1`,
        [fx.vaultId],
      );
      const rDelayed = await inspectAndReconcileVault({
        pool: fx.pool,
        rpcClient,
        vault: await fx.loadVault(),
        config: fx.config,
      });
      assert.equal(rDelayed.reconciliationStatus, 'DEFERRED');
      assert.equal(rDelayed.vaultStatus, 'ACTIVE'); // No false DRIFT_HALTED!
      assert.ok(rDelayed.alerts.some((a) => a.code === 'INDEXER_LAG_EXCEEDED'));
      assert.ok(rDelayed.alerts.some((a) => a.code === 'INDEXER_CHECKPOINT_STALE'));
      assert.ok(rDelayed.alerts.some((a) => a.code === 'SETTLER_SWEEP_BACKLOG_DELAYED'));

      // 2. Stuck in-flight RECONCILIATION_REQUIRED batch triggers CRITICAL SETTLER_BATCH_STUCK_IN_FLIGHT
      await fx.pool.query(
        `INSERT INTO sweep_batches (
           sweep_batch_id, vault_id, sac_contract_id, destination_address,
           expected_nonce, sweep_id, amount_stroops, state, tx_hash, timeout_ledger
         ) VALUES ($1, $2, $3, $4, 0, $5, 20000000, 'RECONCILIATION_REQUIRED', $6, 1020)`,
        [crypto.randomUUID(), fx.vaultId, SAC_C, fx.treasuryG, '11'.repeat(32), '22'.repeat(32)],
      );
      const rStuck = await inspectAndReconcileVault({
        pool: fx.pool,
        rpcClient,
        vault: await fx.loadVault(),
        config: fx.config,
      });
      assert.ok(rStuck.alerts.some((a) => a.code === 'SETTLER_BATCH_STUCK_IN_FLIGHT'));

      // 3. Archival uncertainty -> fail-closed HALT
      fx.primaryRpc.failArchival = true;
      const rArch = await inspectAndReconcileVault({
        pool: fx.pool,
        rpcClient,
        vault: await fx.loadVault(),
        config: fx.config,
      });
      assert.equal(rArch.vaultStatus, 'HALTED');
      assert.equal(rArch.haltReason, 'ARCHIVAL_OR_RPC_ERROR_HALTED');
      fx.primaryRpc.failArchival = false;

      // 4. Multi-provider disagreement -> fail-closed HALT
      await fx.pool.query(`UPDATE vaults SET status = 'ACTIVE', halt_reason = NULL WHERE vault_id = $1`, [
        fx.vaultId,
      ]);
      const secondaryRpc = new ControllableKeeperRpcProvider({
        providerId: 'secondary',
        admin: fx.adminG,
        sweeper: fx.sweeperG,
        pauser: fx.pauserG,
      });
      secondaryRpc.ledger = 1040n;
      secondaryRpc.balance = 19_000_000n; // Disagrees at exact same ledger 1040!
      const dualClient = new ConsensusKeeperRpcClient([fx.primaryRpc, secondaryRpc]);
      const rDisagree = await inspectAndReconcileVault({
        pool: fx.pool,
        rpcClient: dualClient,
        vault: await fx.loadVault(),
        config: fx.config,
      });
      assert.equal(rDisagree.vaultStatus, 'HALTED');
      assert.equal(rDisagree.haltReason, 'RPC_PROVIDER_DISAGREEMENT_HALTED');

      // 5. Full startKeeperService boot, tick, operational snapshot & graceful shutdown against PostgreSQL 16.16
      const handle = await startKeeperService({
        env: {
          DATABASE_URL: fx.schemaUrl,
          PRIMARY_RPC_URL: 'https://soroban-testnet.stellar.org',
          LOG_LEVEL: 'silent',
        },
        loadDotEnv: false,
        rpcClient,
        autoStart: false,
        registerSignalHandlers: false,
      });
      try {
        const tick = await handle.scheduler.runTick();
        assert.equal(tick.vaultsDiscovered, 1);
        assert.equal(tick.reports.length, 1);
        assert.equal(handle.scheduler.getOperationalSnapshot().vaults.length, 1);
      } finally {
        const shut = await handle.shutdown('SIGTERM');
        assert.equal(shut.exitCode, 0);
        assert.equal(shut.drain.drainedCleanly, true);
        assert.equal(shut.poolClosed, true);
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('Phase 4B.1 / A-01: enforces post-halt, latest-run, multi-token, Wasm/role invalidation, health freshness, wrong-token, active-batch, and concurrency invariants on controlled operator vault resume', async () => {
    const fx = await createFixture();
    try {
      const rpcClient = new ConsensusKeeperRpcClient([fx.primaryRpc]);

      // Configure a second token (SAC_B_C) on the same vault to test multi-token invariants
      await fx.pool.query(
        `INSERT INTO vault_tokens (
           id, vault_id, sac_contract_id, asset_descriptor, onboarding_ledger,
           opening_balance_stroops, max_single_sweep, window_ledgers, window_limit,
           min_sweep_threshold, sweep_enabled, index_enabled
         ) VALUES ($1, $2, $3, 'USDC:GA5Z...', 1000, 10000000, 50000000, 17280, 100000000, 1000000, TRUE, TRUE)`,
        [crypto.randomUUID(), fx.vaultId, SAC_B_C],
      );
      await fx.pool.query(
        `INSERT INTO indexer_checkpoints (
           vault_id, stream_kind, target_contract_id, filter_fingerprint,
           rpc_provider_id, last_processed_ledger, last_chain_ledger, status
         ) VALUES ($1, 'SAC_TOKEN', $2, $3, 'primary', 1010, 1010, 'RUNNING')`,
        [fx.vaultId, SAC_B_C, '33'.repeat(32)],
      );
      fx.primaryRpc.balancesByToken.set(SAC_C, 20_000_000n);
      fx.primaryRpc.balancesByToken.set(SAC_B_C, 10_000_000n);

      // 0. Baseline healthy multi-token inspection -> produces pre-halt MATCH runs for both tokens
      const rBaseline = await inspectAndReconcileVault({
        pool: fx.pool,
        rpcClient,
        vault: await fx.loadVault(),
        config: fx.config,
      });
      assert.equal(rBaseline.overallHealth, 'HEALTHY');
      const preHaltTokenAMatchId = rBaseline.tokenReconciliations.find(
        (t) => t.sacContractId === SAC_C,
      )!.runId!;

      const client = await fx.pool.connect();
      try {
        // A-01 Test #1 & #2: Old MATCH followed by newer DRIFT_HALTED on Token B (while Token A stays MATCH)
        fx.primaryRpc.balancesByToken.set(SAC_B_C, 9_999_999n); // 1-stroop drift on Token B
        const rTokenBDrift = await inspectAndReconcileVault({
          pool: fx.pool,
          rpcClient,
          vault: await fx.loadVault(),
          config: fx.config,
        });
        assert.equal(rTokenBDrift.vaultStatus, 'HALTED');
        const tokenAMatchDuringBDrift = rTokenBDrift.tokenReconciliations.find(
          (t) => t.sacContractId === SAC_C,
        )!.runId!;

        // Reject pre-halt MATCH
        await assert.rejects(
          () =>
            recordControlledOperatorVaultResume(client, {
              vaultId: fx.vaultId,
              operatorId: 'op-sec',
              reason: 'old pre-halt MATCH',
              reconciliationRunId: preHaltTokenAMatchId,
            }),
          (err: unknown) => err instanceof SettlerConflictError || err instanceof InvariantViolationError,
        );

        // Reject Token A's fresh POST-HALT MATCH while Token B remains DRIFT_HALTED!
        const postHaltTokenAOnlyMatchId = crypto.randomUUID();
        await fx.pool.query(
          `INSERT INTO reconciliation_runs (
             run_id, vault_id, sac_contract_id, ledger, wasm_hash_observed, wasm_hash_match,
             opening_balance, attributed_in, unattributed_in, other_in,
             swept_out, rescued_out, clawback_out, expected_balance, on_chain_balance,
             delta_stroops, status
           ) VALUES ($1, $2, $3, 1010, $4, TRUE, 0, 20000000, 0, 0, 0, 0, 0, 20000000, 20000000, 0, 'MATCH')`,
          [postHaltTokenAOnlyMatchId, fx.vaultId, SAC_C, KEEPER_PINNED_WASM_SHA256],
        );
        await fx.pool.query(
          `UPDATE vaults SET last_health_check_at = now(), last_health_check_seq = nextval('wflow_security_event_seq') WHERE vault_id = $1`,
          [fx.vaultId],
        );
        await assert.rejects(
          () =>
            recordControlledOperatorVaultResume(client, {
              vaultId: fx.vaultId,
              operatorId: 'op-sec',
              reason: 'Token A post-halt MATCH while Token B still DRIFT_HALTED',
              reconciliationRunId: postHaltTokenAOnlyMatchId,
            }),
          /latest reconciliation is DRIFT_HALTED/,
        );
        // Also reject Token A's pre-halt-boundary run from before Token B drifted
        await assert.rejects(
          () =>
            recordControlledOperatorVaultResume(client, {
              vaultId: fx.vaultId,
              operatorId: 'op-sec',
              reason: 'Token A pre-Token-B-drift MATCH',
              reconciliationRunId: tokenAMatchDuringBDrift,
            }),
          InvariantViolationError,
        );

        // Fix Token B -> Keeper runs fresh post-halt MATCH on BOTH tokens
        fx.primaryRpc.balancesByToken.set(SAC_B_C, 10_000_000n);
        const rBothFixed = await inspectAndReconcileVault({
          pool: fx.pool,
          rpcClient,
          vault: await fx.loadVault(),
          config: fx.config,
        });
        assert.equal(rBothFixed.reconciliationStatus, 'MATCH');
        const postHaltTokenAMatchId = rBothFixed.tokenReconciliations.find(
          (t) => t.sacContractId === SAC_C,
        )!.runId!;

        // A-01 Test #7 (Wrong/unconfigured token run): insert a post-halt MATCH run for UNCONFIGURED_SAC_C -> reject!
        const wrongTokenRunId = crypto.randomUUID();
        await fx.pool.query(
          `INSERT INTO reconciliation_runs (
             run_id, vault_id, sac_contract_id, ledger, wasm_hash_observed, wasm_hash_match,
             opening_balance, attributed_in, unattributed_in, other_in,
             swept_out, rescued_out, clawback_out, expected_balance, on_chain_balance,
             delta_stroops, status
           ) VALUES ($1, $2, $3, 1010, $4, TRUE, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 'MATCH')`,
          [wrongTokenRunId, fx.vaultId, UNCONFIGURED_SAC_C, KEEPER_PINNED_WASM_SHA256],
        );
        await assert.rejects(
          () =>
            recordControlledOperatorVaultResume(client, {
              vaultId: fx.vaultId,
              operatorId: 'op-sec',
              reason: 'wrong unconfigured token',
              reconciliationRunId: wrongTokenRunId,
            }),
          InvariantViolationError,
        );

        // A-01 Test #6 (Stale health check via nowMs > maxHealthAgeSeconds): reject!
        await assert.rejects(
          () =>
            recordControlledOperatorVaultResume(client, {
              vaultId: fx.vaultId,
              operatorId: 'op-sec',
              reason: 'stale health check',
              reconciliationRunId: postHaltTokenAMatchId,
              maxHealthAgeSeconds: 30,
              nowMs: Date.now() + 60_000,
            }),
          SettlerConflictError,
        );

        // A-01 Test #5 (Missing post-halt health check): clear last_health_check_at -> reject!
        await fx.pool.query(
          `UPDATE vaults SET last_health_check_at = NULL, last_health_check_seq = NULL WHERE vault_id = $1`,
          [fx.vaultId],
        );
        await assert.rejects(
          () =>
            recordControlledOperatorVaultResume(client, {
              vaultId: fx.vaultId,
              operatorId: 'op-sec',
              reason: 'missing health check',
              reconciliationRunId: postHaltTokenAMatchId,
            }),
          SettlerConflictError,
        );

        // Refresh health check, then test A-01 Test #9 (Active sweep batch blocks resume)
        const rBeforeBatch = await inspectAndReconcileVault({
          pool: fx.pool,
          rpcClient,
          vault: await fx.loadVault(),
          config: fx.config,
        });
        const freshMatchBeforeBatch = rBeforeBatch.tokenReconciliations[0]!.runId!;
        const activeBatchId = crypto.randomUUID();
        await fx.pool.query(
          `INSERT INTO sweep_batches (
             sweep_batch_id, vault_id, sac_contract_id, destination_address,
             expected_nonce, sweep_id, amount_stroops, state
           ) VALUES ($1, $2, $3, $4, 0, $5, 5000000, 'SUBMITTED')`,
          [activeBatchId, fx.vaultId, SAC_C, fx.treasuryG, '99'.repeat(32)],
        );
        await assert.rejects(
          () =>
            recordControlledOperatorVaultResume(client, {
              vaultId: fx.vaultId,
              operatorId: 'op-sec',
              reason: 'active sweep batch still in flight',
              reconciliationRunId: freshMatchBeforeBatch,
            }),
          SettlerConflictError,
        );
        await fx.pool.query(`UPDATE sweep_batches SET state = 'FAILED_TERMINAL' WHERE sweep_batch_id = $1`, [
          activeBatchId,
        ]);

        // A-01 Test #3 (Pre-halt MATCH after Wasm mismatch):
        //   Keeper MUST clear last_verified_wasm_hash & last_health_check_at and advance halt_seq!
        fx.primaryRpc.wasmHash = parseHexSha256('aa'.repeat(32));
        const rWasmBad = await inspectAndReconcileVault({
          pool: fx.pool,
          rpcClient,
          vault: await fx.loadVault(),
          config: fx.config,
        });
        assert.equal(rWasmBad.haltReason, 'WASM_MISMATCH_HALTED');
        const vAfterWasm = await fx.pool.query<{
          last_verified_wasm_hash: string | null;
          last_health_check_at: Date | null;
        }>('SELECT last_verified_wasm_hash, last_health_check_at FROM vaults WHERE vault_id = $1', [
          fx.vaultId,
        ]);
        assert.equal(vAfterWasm.rows[0]?.last_verified_wasm_hash, null);
        assert.equal(vAfterWasm.rows[0]?.last_health_check_at, null);
        await assert.rejects(
          () =>
            recordControlledOperatorVaultResume(client, {
              vaultId: fx.vaultId,
              operatorId: 'op-sec',
              reason: 'pre-halt MATCH after Wasm mismatch',
              reconciliationRunId: freshMatchBeforeBatch,
            }),
          SettlerConflictError,
        );

        // Restore Wasm, then trigger A-01 Test #4 (Pre-halt MATCH after role mismatch):
        fx.primaryRpc.wasmHash = KEEPER_PINNED_WASM_SHA256;
        const rAfterWasmFixed = await inspectAndReconcileVault({
          pool: fx.pool,
          rpcClient,
          vault: await fx.loadVault(),
          config: fx.config,
        });
        const matchBeforeRoleMismatch = rAfterWasmFixed.tokenReconciliations[0]!.runId!;

        const rogueSweeper = parseAccountAddress(Keypair.random().publicKey());
        fx.primaryRpc.sweeper = rogueSweeper;
        const rRoleBad = await inspectAndReconcileVault({
          pool: fx.pool,
          rpcClient,
          vault: await fx.loadVault(),
          config: fx.config,
        });
        assert.equal(rRoleBad.haltReason, 'ROLE_MISMATCH_HALTED');
        const vAfterRole = await fx.pool.query<{
          last_verified_wasm_hash: string | null;
          last_health_check_at: Date | null;
        }>('SELECT last_verified_wasm_hash, last_health_check_at FROM vaults WHERE vault_id = $1', [
          fx.vaultId,
        ]);
        assert.equal(vAfterRole.rows[0]?.last_verified_wasm_hash, null);
        assert.equal(vAfterRole.rows[0]?.last_health_check_at, null);
        await assert.rejects(
          () =>
            recordControlledOperatorVaultResume(client, {
              vaultId: fx.vaultId,
              operatorId: 'op-sec',
              reason: 'pre-halt MATCH after role mismatch',
              reconciliationRunId: matchBeforeRoleMismatch,
            }),
          SettlerConflictError,
        );

        // Restore valid sweeper -> run fresh complete Keeper inspection across BOTH tokens
        fx.primaryRpc.sweeper = fx.sweeperG;
        const rComplete = await inspectAndReconcileVault({
          pool: fx.pool,
          rpcClient,
          vault: await fx.loadVault(),
          config: fx.config,
        });
        assert.equal(rComplete.reconciliationStatus, 'MATCH');
        const finalTokenBRunId = rComplete.tokenReconciliations.find(
          (t) => t.sacContractId === SAC_B_C,
        )!.runId!;

        // A-01 Test #11 (Concurrent Keeper inspection and operator resume serialization):
        //   Hold Keeper inside RPC probe while holding deriveVaultKeeperLockKey(vaultId),
        //   attempt operator resume concurrently -> MUST reject with SettlerConflictError!
        let signalInProbe!: () => void;
        let releaseProbe!: () => void;
        const inProbe = new Promise<void>((r) => {
          signalInProbe = r;
        });
        const probeGate = new Promise<void>((r) => {
          releaseProbe = r;
        });
        fx.primaryRpc.onBeforeProbe = async () => {
          signalInProbe();
          await probeGate;
        };

        const keeperPromise = inspectAndReconcileVault({
          pool: fx.pool,
          rpcClient,
          vault: await fx.loadVault(),
          config: fx.config,
        });
        await inProbe;

        // While Keeper holds the advisory lock, operator resume MUST fail closed with lock contention
        await assert.rejects(
          () =>
            recordControlledOperatorVaultResume(client, {
              vaultId: fx.vaultId,
              operatorId: 'op-sec',
              reason: 'concurrent resume during active Keeper inspection',
              reconciliationRunId: finalTokenBRunId,
            }),
          SettlerConflictError,
        );

        // Release Keeper -> Keeper completes cleanly, creating latest MATCH runs
        fx.primaryRpc.onBeforeProbe = undefined;
        releaseProbe();
        const rAfterConcurrentKeeper = await keeperPromise;
        assert.equal(rAfterConcurrentKeeper.outcome, 'INSPECTED');
        const postConcurrentLatestRunId = rAfterConcurrentKeeper.tokenReconciliations.find(
          (t) => t.sacContractId === SAC_B_C,
        )!.runId!;

        // A-01 Test #10 (Successful recovery with fresh complete multi-token evidence): ALLOW!
        const resumed = await recordControlledOperatorVaultResume(client, {
          vaultId: fx.vaultId,
          operatorId: 'op-sec-lead',
          reason: 'All tokens reconciled post-halt with fresh Keeper verification',
          reconciliationRunId: postConcurrentLatestRunId,
          evidence: { incident: 'INC-4B1-OK' },
        });
        assert.equal(resumed.newStatus, 'ACTIVE');

        const finalVault = await fx.pool.query<{
          status: string;
          halted_at: Date | null;
          halt_seq: string | null;
        }>('SELECT status, halted_at, halt_seq::text FROM vaults WHERE vault_id = $1', [fx.vaultId]);
        assert.equal(finalVault.rows[0]?.status, 'ACTIVE');
        assert.equal(finalVault.rows[0]?.halted_at, null);
        assert.equal(finalVault.rows[0]?.halt_seq, null);
      } finally {
        client.release();
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('Phase 4B.4 / REV-01 & REV-06: second unindexed on-chain rescue advances halt_seq & invalidates verification, and BACKFILLING streams block operator resume', async () => {
    const fx = await createFixture();
    try {
      const rpcClient = new ConsensusKeeperRpcClient([fx.primaryRpc]);

      // --- REV-01: Exact two-rescue sequence ---
      // 1. Rescue #1 (5M stroops, nonce 0, ledger 1011) happens on-chain and is indexed
      fx.primaryRpc.totalRescued = 5_000_000n;
      fx.primaryRpc.balance = 15_000_000n;
      fx.primaryRpc.sweepNonce = 1n;
      fx.primaryRpc.ledger = 1011n;

      const rescue1BatchId = crypto.randomUUID();
      const rescue1SweepId = 'b1'.repeat(32);
      await fx.pool.query(
        `INSERT INTO chain_events (
           event_id, vault_id, stream_kind, contract_id, event_type,
           ledger, ledger_closed_at, tx_hash, to_address, amount_stroops,
           sweep_id, sweep_nonce, token_contract_id, raw_payload
         ) VALUES ('1011-0', $1, 'VAULT_CONTRACT', $2, 'wflow_rescue', 1011, now(), $3, $4, 5000000, $5, 0, $6, '{}'::jsonb)`,
        [fx.vaultId, VAULT_C, 'a1'.repeat(32), fx.treasuryG, rescue1SweepId, SAC_C],
      );
      await fx.pool.query(
        `INSERT INTO sweep_batches (
           sweep_batch_id, vault_id, sac_contract_id, destination_address,
           expected_nonce, sweep_id, amount_stroops, is_rescue, reconstructed_from_chain,
           state, confirmed_ledger, vault_event_id
         ) VALUES ($1, $2, $3, $4, 0, $5, 5000000, TRUE, TRUE, 'CONFIRMED', 1011, '1011-0')`,
        [rescue1BatchId, fx.vaultId, SAC_C, fx.treasuryG, rescue1SweepId],
      );
      await fx.pool.query(
        `UPDATE indexer_checkpoints SET last_processed_ledger = 1011, last_chain_ledger = 1011 WHERE vault_id = $1`,
        [fx.vaultId],
      );

      // 2. Keeper tick 1 halts vault on Rescue #1 and reconciles MATCH (run1)
      const r1 = await inspectAndReconcileVault({
        pool: fx.pool,
        rpcClient,
        vault: await fx.loadVault(),
        config: fx.config,
      });
      assert.equal(r1.vaultStatus, 'HALTED');
      assert.equal(r1.haltReason, 'OUT_OF_BAND_RESCUE_RECONCILIATION_REQUIRED');
      assert.equal(r1.reconciliationStatus, 'MATCH');
      const run1Id = r1.tokenReconciliations[0]!.runId!;

      const beforeRescue2 = await fx.pool.query<{
        halt_seq: string;
        last_verified_wasm_hash: string | null;
        last_health_check_at: Date | null;
      }>(
        'SELECT halt_seq::text, last_verified_wasm_hash, last_health_check_at FROM vaults WHERE vault_id = $1',
        [fx.vaultId],
      );
      const haltSeqAfterRescue1 = BigInt(beforeRescue2.rows[0]!.halt_seq);
      assert.equal(beforeRescue2.rows[0]!.last_verified_wasm_hash, KEEPER_PINNED_WASM_SHA256);
      assert.notEqual(beforeRescue2.rows[0]!.last_health_check_at, null);

      const client = await fx.pool.connect();
      try {
        // 3. Operator clears Rescue #1 using run1 (vault remains HALTED with same halt_reason)
        await recordAuditedRescueReconciliation(client, {
          vaultId: fx.vaultId,
          sweepBatchId: rescue1BatchId,
          operatorId: 'op-sec',
          note: 'Rescue #1 verified and cleared',
          reconciliationRunId: run1Id,
        });

        // 4. BEFORE operator resumes, Rescue #2 (3M stroops, nonce 1, ledger 1012) executes on-chain
        //    and is NOT YET indexed into PostgreSQL!
        fx.primaryRpc.totalRescued = 8_000_000n;
        fx.primaryRpc.balance = 12_000_000n;
        fx.primaryRpc.sweepNonce = 2n;
        fx.primaryRpc.ledger = 1012n;

        // 5. Keeper tick 2 detects ONCHAIN_RESCUE_EXCEEDS_DB; MUST advance halt_seq, invalidate
        //    verification, and MUST NOT refresh health-check-only evidence in DEFERRED branch!
        const r2 = await inspectAndReconcileVault({
          pool: fx.pool,
          rpcClient,
          vault: await fx.loadVault(),
          config: fx.config,
        });
        assert.equal(r2.vaultStatus, 'HALTED');
        assert.equal(r2.reconciliationStatus, 'DEFERRED');
        assert.ok(r2.alerts.some((a) => a.code === 'ONCHAIN_RESCUE_EXCEEDS_DB'));

        const afterRescue2 = await fx.pool.query<{
          halt_seq: string;
          last_verified_wasm_hash: string | null;
          last_health_check_at: Date | null;
          last_health_check_seq: string | null;
        }>(
          `SELECT halt_seq::text, last_verified_wasm_hash, last_health_check_at, last_health_check_seq::text
           FROM vaults WHERE vault_id = $1`,
          [fx.vaultId],
        );
        const haltSeqAfterRescue2 = BigInt(afterRescue2.rows[0]!.halt_seq);
        assert.ok(
          haltSeqAfterRescue2 > haltSeqAfterRescue1,
          'Second unindexed rescue MUST advance halt_seq even with identical halt_reason',
        );
        assert.equal(afterRescue2.rows[0]!.last_verified_wasm_hash, null);
        assert.equal(afterRescue2.rows[0]!.last_health_check_at, null);
        assert.equal(afterRescue2.rows[0]!.last_health_check_seq, null);

        // 6. Operator resume with pre-Rescue-#2 MATCH (run1) MUST be rejected fail-closed!
        await assert.rejects(
          () =>
            recordControlledOperatorVaultResume(client, {
              vaultId: fx.vaultId,
              operatorId: 'op-sec',
              reason: 'Attempting resume with stale pre-Rescue-#2 MATCH run1',
              reconciliationRunId: run1Id,
            }),
          (err: unknown) =>
            err instanceof SettlerConflictError || err instanceof InvariantViolationError,
        );

        // 7. Index Rescue #2 into PostgreSQL and advance checkpoints -> Keeper reconciles fresh MATCH (run2)
        const rescue2BatchId = crypto.randomUUID();
        const rescue2SweepId = 'b2'.repeat(32);
        await fx.pool.query(
          `INSERT INTO chain_events (
             event_id, vault_id, stream_kind, contract_id, event_type,
             ledger, ledger_closed_at, tx_hash, to_address, amount_stroops,
             sweep_id, sweep_nonce, token_contract_id, raw_payload
           ) VALUES ('1012-0', $1, 'VAULT_CONTRACT', $2, 'wflow_rescue', 1012, now(), $3, $4, 3000000, $5, 1, $6, '{}'::jsonb)`,
          [fx.vaultId, VAULT_C, 'a2'.repeat(32), fx.treasuryG, rescue2SweepId, SAC_C],
        );
        await fx.pool.query(
          `INSERT INTO sweep_batches (
             sweep_batch_id, vault_id, sac_contract_id, destination_address,
             expected_nonce, sweep_id, amount_stroops, is_rescue, reconstructed_from_chain,
             state, confirmed_ledger, vault_event_id
           ) VALUES ($1, $2, $3, $4, 1, $5, 3000000, TRUE, TRUE, 'CONFIRMED', 1012, '1012-0')`,
          [rescue2BatchId, fx.vaultId, SAC_C, fx.treasuryG, rescue2SweepId],
        );
        await fx.pool.query(
          `UPDATE indexer_checkpoints SET last_processed_ledger = 1012, last_chain_ledger = 1012 WHERE vault_id = $1`,
          [fx.vaultId],
        );

        const r3 = await inspectAndReconcileVault({
          pool: fx.pool,
          rpcClient,
          vault: await fx.loadVault(),
          config: fx.config,
        });
        assert.equal(r3.reconciliationStatus, 'MATCH');
        assert.equal(r3.vaultStatus, 'HALTED');
        const run2Id = r3.tokenReconciliations[0]!.runId!;
        assert.notEqual(run2Id, run1Id);

        // Resume MUST still reject until Rescue #2 is explicitly cleared
        await assert.rejects(
          () =>
            recordControlledOperatorVaultResume(client, {
              vaultId: fx.vaultId,
              operatorId: 'op-sec',
              reason: 'Resume before clearing Rescue #2',
              reconciliationRunId: run2Id,
            }),
          SettlerConflictError,
        );

        // Clear Rescue #2 with fresh run2
        await recordAuditedRescueReconciliation(client, {
          vaultId: fx.vaultId,
          sweepBatchId: rescue2BatchId,
          operatorId: 'op-sec',
          note: 'Rescue #2 verified and cleared',
          reconciliationRunId: run2Id,
        });

        // --- REV-06: BACKFILLING stream MUST block operator resume ---
        await fx.pool.query(
          `UPDATE indexer_checkpoints
           SET status = 'BACKFILLING'
           WHERE vault_id = $1 AND stream_kind = 'SAC_TOKEN'`,
          [fx.vaultId],
        );
        await assert.rejects(
          () =>
            recordControlledOperatorVaultResume(client, {
              vaultId: fx.vaultId,
              operatorId: 'op-sec',
              reason: 'Resume while SAC_TOKEN stream is BACKFILLING',
              reconciliationRunId: run2Id,
            }),
          (err: unknown) =>
            err instanceof SettlerConflictError && /backfilling=1/.test(err.message),
        );

        // Restore stream to RUNNING -> operator resume with run2 now succeeds cleanly!
        await fx.pool.query(
          `UPDATE indexer_checkpoints
           SET status = 'RUNNING'
           WHERE vault_id = $1 AND stream_kind = 'SAC_TOKEN'`,
          [fx.vaultId],
        );
        const resumed = await recordControlledOperatorVaultResume(client, {
          vaultId: fx.vaultId,
          operatorId: 'op-sec',
          reason: 'Rescue #2 indexed, reconciled, cleared, and all streams RUNNING',
          reconciliationRunId: run2Id,
        });
        assert.equal(resumed.newStatus, 'ACTIVE');
      } finally {
        client.release();
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('Final Hardening (SEC-L1, SEC-L4, ARCH-02): enforces DB backfill trigger, serializes concurrent resume vs filter reset without ACTIVE+BACKFILLING, and deduplicates identical uncleared rescue audit rows', async () => {
    const fx = await createFixture();
    try {
      const rpcClient = new ConsensusKeeperRpcClient([fx.primaryRpc]);

      // --- Part 1 (ARCH-02): Repeated Keeper ticks on same uncleared rescue deduplicate audit_logs ---
      fx.primaryRpc.totalRescued = 5_000_000n;
      fx.primaryRpc.balance = 15_000_000n;
      fx.primaryRpc.sweepNonce = 1n;
      fx.primaryRpc.ledger = 1011n;

      const rescue1BatchId = crypto.randomUUID();
      const rescue1SweepId = 'c1'.repeat(32);
      await fx.pool.query(
        `INSERT INTO chain_events (
           event_id, vault_id, stream_kind, contract_id, event_type,
           ledger, ledger_closed_at, tx_hash, to_address, amount_stroops,
           sweep_id, sweep_nonce, token_contract_id, raw_payload
         ) VALUES ('1011-0', $1, 'VAULT_CONTRACT', $2, 'wflow_rescue', 1011, now(), $3, $4, 5000000, $5, 0, $6, '{}'::jsonb)`,
        [fx.vaultId, VAULT_C, 'd1'.repeat(32), fx.treasuryG, rescue1SweepId, SAC_C],
      );
      await fx.pool.query(
        `INSERT INTO sweep_batches (
           sweep_batch_id, vault_id, sac_contract_id, destination_address,
           expected_nonce, sweep_id, amount_stroops, is_rescue, reconstructed_from_chain,
           state, confirmed_ledger, vault_event_id
         ) VALUES ($1, $2, $3, $4, 0, $5, 5000000, TRUE, TRUE, 'CONFIRMED', 1011, '1011-0')`,
        [rescue1BatchId, fx.vaultId, SAC_C, fx.treasuryG, rescue1SweepId],
      );
      await fx.pool.query(
        `UPDATE indexer_checkpoints SET last_processed_ledger = 1011, last_chain_ledger = 1011 WHERE vault_id = $1`,
        [fx.vaultId],
      );

      // Tick 1: halts vault, creates 1 audit row, produces valid post-halt MATCH run1
      const t1 = await inspectAndReconcileVault({
        pool: fx.pool,
        rpcClient,
        vault: await fx.loadVault(),
        config: fx.config,
      });
      assert.equal(t1.vaultStatus, 'HALTED');
      assert.equal(t1.reconciliationStatus, 'MATCH');
      assert.ok(t1.alerts.some((a) => a.code === 'UNRECONCILED_RESCUE_DETECTED'));
      const run1Id = t1.tokenReconciliations[0]!.runId!;

      const haltSeqAfterT1 = (
        await fx.pool.query<{ halt_seq: string }>(
          'SELECT halt_seq::text FROM vaults WHERE vault_id = $1',
          [fx.vaultId],
        )
      ).rows[0]!.halt_seq;

      // Tick 2 on exact same uncleared rescue: MUST stay HALTED, keep emitting CRITICAL alert,
      // preserve halt_seq, and NOT spam a duplicate VAULT_HALTED_KEEPER_UNRECONCILED_RESCUE row!
      const t2 = await inspectAndReconcileVault({
        pool: fx.pool,
        rpcClient,
        vault: await fx.loadVault(),
        config: fx.config,
      });
      assert.equal(t2.vaultStatus, 'HALTED');
      assert.ok(t2.alerts.some((a) => a.code === 'UNRECONCILED_RESCUE_DETECTED'));

      const auditCountAfterT2 = (
        await fx.pool.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM audit_logs
           WHERE resource_id = $1 AND action = 'VAULT_HALTED_KEEPER_UNRECONCILED_RESCUE'`,
          [fx.vaultId],
        )
      ).rows[0]!.cnt;
      assert.equal(auditCountAfterT2, '1');

      const haltSeqAfterT2 = (
        await fx.pool.query<{ halt_seq: string }>(
          'SELECT halt_seq::text FROM vaults WHERE vault_id = $1',
          [fx.vaultId],
        )
      ).rows[0]!.halt_seq;
      assert.equal(haltSeqAfterT2, haltSeqAfterT1);

      // Now a SECOND distinct rescue is indexed while Rescue #1 is still uncleared:
      // fingerprint changes -> MUST advance halt_seq, invalidate prior verification, and add 2nd audit row!
      fx.primaryRpc.totalRescued = 7_000_000n;
      fx.primaryRpc.balance = 13_000_000n;
      fx.primaryRpc.sweepNonce = 2n;
      fx.primaryRpc.ledger = 1012n;

      const rescue2BatchId = crypto.randomUUID();
      const rescue2SweepId = 'c2'.repeat(32);
      await fx.pool.query(
        `INSERT INTO chain_events (
           event_id, vault_id, stream_kind, contract_id, event_type,
           ledger, ledger_closed_at, tx_hash, to_address, amount_stroops,
           sweep_id, sweep_nonce, token_contract_id, raw_payload
         ) VALUES ('1012-0', $1, 'VAULT_CONTRACT', $2, 'wflow_rescue', 1012, now(), $3, $4, 2000000, $5, 1, $6, '{}'::jsonb)`,
        [fx.vaultId, VAULT_C, 'd2'.repeat(32), fx.treasuryG, rescue2SweepId, SAC_C],
      );
      await fx.pool.query(
        `INSERT INTO sweep_batches (
           sweep_batch_id, vault_id, sac_contract_id, destination_address,
           expected_nonce, sweep_id, amount_stroops, is_rescue, reconstructed_from_chain,
           state, confirmed_ledger, vault_event_id
         ) VALUES ($1, $2, $3, $4, 1, $5, 2000000, TRUE, TRUE, 'CONFIRMED', 1012, '1012-0')`,
        [rescue2BatchId, fx.vaultId, SAC_C, fx.treasuryG, rescue2SweepId],
      );
      await fx.pool.query(
        `UPDATE indexer_checkpoints SET last_processed_ledger = 1012, last_chain_ledger = 1012 WHERE vault_id = $1`,
        [fx.vaultId],
      );

      const t3 = await inspectAndReconcileVault({
        pool: fx.pool,
        rpcClient,
        vault: await fx.loadVault(),
        config: fx.config,
      });
      assert.equal(t3.vaultStatus, 'HALTED');
      assert.equal(t3.reconciliationStatus, 'MATCH');
      const run2Id = t3.tokenReconciliations[0]!.runId!;
      assert.notEqual(run2Id, run1Id);

      const auditCountAfterT3 = (
        await fx.pool.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM audit_logs
           WHERE resource_id = $1 AND action = 'VAULT_HALTED_KEEPER_UNRECONCILED_RESCUE'`,
          [fx.vaultId],
        )
      ).rows[0]!.cnt;
      assert.equal(auditCountAfterT3, '2');

      const haltSeqAfterT3 = (
        await fx.pool.query<{ halt_seq: string }>(
          'SELECT halt_seq::text FROM vaults WHERE vault_id = $1',
          [fx.vaultId],
        )
      ).rows[0]!.halt_seq;
      assert.ok(BigInt(haltSeqAfterT3) > BigInt(haltSeqAfterT2));

      // Clear both rescues using distinct post-rescue MATCH runs so we can test SEC-L4 & SEC-L1
      const c1 = await fx.pool.connect();
      const c2 = await fx.pool.connect();
      try {
        // Produce one more fresh MATCH run so each rescue batch has a unique reconciliation run (A-02)
        const t4 = await inspectAndReconcileVault({
          pool: fx.pool,
          rpcClient,
          vault: await fx.loadVault(),
          config: fx.config,
        });
        const run3Id = t4.tokenReconciliations[0]!.runId!;
        assert.notEqual(run3Id, run2Id);

        await recordAuditedRescueReconciliation(c1, {
          vaultId: fx.vaultId,
          sweepBatchId: rescue1BatchId,
          operatorId: 'op-sec',
          note: 'Rescue #1 cleared',
          reconciliationRunId: run2Id,
        });
        await recordAuditedRescueReconciliation(c1, {
          vaultId: fx.vaultId,
          sweepBatchId: rescue2BatchId,
          operatorId: 'op-sec',
          note: 'Rescue #2 cleared',
          reconciliationRunId: run3Id,
        });

        // --- Part 2 (SEC-L4): Direct SQL PostgreSQL trigger blocks HALTED -> ACTIVE while BACKFILLING ---
        await fx.pool.query(
          `UPDATE indexer_checkpoints
           SET status = 'BACKFILLING'
           WHERE vault_id = $1 AND stream_kind = 'SAC_TOKEN'`,
          [fx.vaultId],
        );

        await assert.rejects(
          () =>
            fx.pool.query(
              `UPDATE vaults SET status = 'ACTIVE', halt_reason = NULL WHERE vault_id = $1`,
              [fx.vaultId],
            ),
          (err: unknown) =>
            typeof err === 'object' &&
            err !== null &&
            'code' in err &&
            (err as { code: string }).code === '23514' &&
            /BACKFILLING/.test(String((err as { message?: string }).message)),
        );

        // Restore stream to RUNNING -> now test Part 3 (SEC-L1) deterministic concurrency!
        await fx.pool.query(
          `UPDATE indexer_checkpoints
           SET status = 'RUNNING'
           WHERE vault_id = $1 AND stream_kind = 'SAC_TOKEN'`,
          [fx.vaultId],
        );

        const streams = await discoverMonitoredStreams(fx.pool);
        const sacStream = streams.find(
          (s) => s.vaultId === fx.vaultId && s.streamKind === 'SAC_TOKEN',
        )!;
        assert.ok(sacStream);

        const c2Pid = await getBackendPid(c2);

        // --- Part 3A (SEC-L1): Interleaving A — FilterReset locks first, Resume runs concurrently ---
        let signalFilterResetInTx!: () => void;
        let releaseFilterResetTx!: () => void;
        const filterResetInTx = new Promise<void>((r) => {
          signalFilterResetInTx = r;
        });
        const filterResetGate = new Promise<void>((r) => {
          releaseFilterResetTx = r;
        });

        const filterResetPromise = authorizeAuditedFilterReset(c1, {
          stream: sacStream,
          operatorId: 'op-indexer',
          reason: 'Concurrent filter reset interleaving A',
          fromLedger: parseLedgerSeq('1010'),
          toLedger: parseLedgerSeq('1012'),
          beforeCommitHook: async () => {
            signalFilterResetInTx();
            await filterResetGate;
          },
        });
        await filterResetInTx;

        // Start operator resume on separate connection c2; wait deterministically until
        // PostgreSQL reports c2 blocked on vaults FOR UPDATE, then release c1!
        const concurrentResumePromise = recordControlledOperatorVaultResume(c2, {
          vaultId: fx.vaultId,
          operatorId: 'op-keeper',
          reason: 'Concurrent resume while filter reset commits BACKFILLING',
          reconciliationRunId: run3Id,
        });
        await waitForBackendLockWait(fx.pool, c2Pid);
        releaseFilterResetTx();

        const resetCp = await filterResetPromise;
        assert.equal(resetCp.status, 'BACKFILLING');

        await assert.rejects(
          () => concurrentResumePromise,
          (err: unknown) =>
            err instanceof SettlerConflictError && /backfilling=1/.test(err.message),
        );

        // Assert safe post-condition: HALTED + BACKFILLING (never ACTIVE + BACKFILLING)
        const stateAfterA = await fx.pool.query<{ v_status: string; cp_status: string }>(
          `SELECT v.status AS v_status, ic.status AS cp_status
           FROM vaults v
           JOIN indexer_checkpoints ic ON ic.vault_id = v.vault_id AND ic.stream_kind = 'SAC_TOKEN'
           WHERE v.vault_id = $1`,
          [fx.vaultId],
        );
        assert.equal(stateAfterA.rows[0]?.v_status, 'HALTED');
        assert.equal(stateAfterA.rows[0]?.cp_status, 'BACKFILLING');

        // --- Part 3B (SEC-L1): Interleaving B — Resume locks first, FilterReset runs concurrently ---
        // Restore stream to RUNNING so Resume is legitimately eligible
        await fx.pool.query(
          `UPDATE indexer_checkpoints
           SET status = 'RUNNING'
           WHERE vault_id = $1 AND stream_kind = 'SAC_TOKEN'`,
          [fx.vaultId],
        );

        let signalResumeInTx!: () => void;
        let releaseResumeTx!: () => void;
        const resumeInTx = new Promise<void>((r) => {
          signalResumeInTx = r;
        });
        const resumeGate = new Promise<void>((r) => {
          releaseResumeTx = r;
        });

        const resumeFirstPromise = recordControlledOperatorVaultResume(c1, {
          vaultId: fx.vaultId,
          operatorId: 'op-keeper',
          reason: 'Concurrent resume interleaving B',
          reconciliationRunId: run3Id,
          beforeCommitHook: async () => {
            signalResumeInTx();
            await resumeGate;
          },
        });
        await resumeInTx;

        const filterResetSecondPromise = authorizeAuditedFilterReset(c2, {
          stream: sacStream,
          operatorId: 'op-indexer',
          reason: 'Concurrent filter reset right after resume',
          fromLedger: parseLedgerSeq('1010'),
          toLedger: parseLedgerSeq('1012'),
        });
        await waitForBackendLockWait(fx.pool, c2Pid);
        releaseResumeTx();

        const resumedB = await resumeFirstPromise;
        assert.equal(resumedB.newStatus, 'ACTIVE');
        const resetB = await filterResetSecondPromise;
        assert.equal(resetB.status, 'BACKFILLING');

        // Because authorizeAuditedFilterReset locks vaults FOR UPDATE and halts an ACTIVE vault,
        // the final state is HALTED (FILTER_RESET_BACKFILL_REQUIRED) + BACKFILLING — NEVER ACTIVE + BACKFILLING!
        const stateAfterB = await fx.pool.query<{
          v_status: string;
          halt_reason: string | null;
          cp_status: string;
        }>(
          `SELECT v.status AS v_status, v.halt_reason, ic.status AS cp_status
           FROM vaults v
           JOIN indexer_checkpoints ic ON ic.vault_id = v.vault_id AND ic.stream_kind = 'SAC_TOKEN'
           WHERE v.vault_id = $1`,
          [fx.vaultId],
        );
        assert.equal(stateAfterB.rows[0]?.v_status, 'HALTED');
        assert.equal(stateAfterB.rows[0]?.halt_reason, 'FILTER_RESET_BACKFILL_REQUIRED');
        assert.equal(stateAfterB.rows[0]?.cp_status, 'BACKFILLING');

        // --- Part 4 (SEC-L4 Positive): Legitimate recovery succeeds once stream returns to RUNNING ---
        await fx.pool.query(
          `UPDATE indexer_checkpoints
           SET status = 'RUNNING'
           WHERE vault_id = $1 AND stream_kind = 'SAC_TOKEN'`,
          [fx.vaultId],
        );
        const tFinal = await inspectAndReconcileVault({
          pool: fx.pool,
          rpcClient,
          vault: await fx.loadVault(),
          config: fx.config,
        });
        assert.equal(tFinal.reconciliationStatus, 'MATCH');
        const finalRunId = tFinal.tokenReconciliations[0]!.runId!;

        const resumedFinal = await recordControlledOperatorVaultResume(c1, {
          vaultId: fx.vaultId,
          operatorId: 'op-sec-lead',
          reason: 'Backfill complete, fresh post-halt MATCH confirmed',
          reconciliationRunId: finalRunId,
        });
        assert.equal(resumedFinal.newStatus, 'ACTIVE');
      } finally {
        c1.release();
        c2.release();
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('DIFF-01: eliminates deadlock between commitIndexedPage and recordControlledOperatorVaultResume across both orderings, plain transfers, and aborted rollbacks', async () => {
    const fx = await createFixture();
    try {
      const rpcClient = new ConsensusKeeperRpcClient([fx.primaryRpc]);

      // Align checkpoint filter_fingerprint with canonical discoverMonitoredStreams descriptor
      const streams = await discoverMonitoredStreams(fx.pool);
      const sacStream = streams.find(
        (s) => s.vaultId === fx.vaultId && s.streamKind === 'SAC_TOKEN',
      )!;
      assert.ok(sacStream);
      await fx.pool.query(
        `UPDATE indexer_checkpoints
         SET filter_fingerprint = $4
         WHERE vault_id = $1 AND stream_kind = $2 AND target_contract_id = $3`,
        [sacStream.vaultId, sacStream.streamKind, sacStream.targetContractId, sacStream.expectedFilterFingerprint],
      );

      // Helper: put vault into a resumable HALTED state with fresh post-halt MATCH run
      const prepareResumableHaltedVault = async (haltReason: string): Promise<string> => {
        await fx.pool.query(
          `UPDATE vaults
           SET status = 'HALTED',
               halt_reason = $2,
               halted_at = now(),
               halt_seq = nextval('wflow_security_event_seq'),
               updated_at = now()
           WHERE vault_id = $1`,
          [fx.vaultId, haltReason],
        );
        const r = await inspectAndReconcileVault({
          pool: fx.pool,
          rpcClient,
          vault: await fx.loadVault(),
          config: fx.config,
        });
        assert.equal(r.reconciliationStatus, 'MATCH');
        return r.tokenReconciliations[0]!.runId!;
      };

      const makeClawbackEvent = (id: string, ledger: bigint, txHex: string): DecodedChainEvent => ({
        streamKind: 'SAC_TOKEN',
        eventType: 'clawback',
        eventId: validateEventId(id),
        pagingToken: id,
        contractId: SAC_C,
        ledger: parseLedgerSeq(ledger),
        ledgerClosedAt: new Date().toISOString(),
        txHash: parseHexSha256(txHex),
        assetDescriptor: 'native',
        from: VAULT_C,
        amount: parsePositiveI128('1000000'),
      });

      const makeTransferEvent = (id: string, ledger: bigint, txHex: string): DecodedChainEvent => ({
        streamKind: 'SAC_TOKEN',
        eventType: 'transfer',
        eventId: validateEventId(id),
        pagingToken: id,
        contractId: SAC_C,
        ledger: parseLedgerSeq(ledger),
        ledgerClosedAt: new Date().toISOString(),
        txHash: parseHexSha256(txHex),
        assetDescriptor: 'native',
        from: fx.adminG,
        to: VAULT_C,
        amount: parsePositiveI128('2000000'),
        toMuxedId: parseU64('9007199254740999'),
        isMuxed: true,
        isSelfTransfer: false,
      });

      const c1 = await fx.pool.connect();
      const c2 = await fx.pool.connect();
      try {
        const c2Pid = await getBackendPid(c2);

        // --- Ordering 1: commitIndexedPage(clawback) locks FIRST, operator resume runs concurrently ---
        const runId1 = await prepareResumableHaltedVault('TEST_HALT_ORDER_1');
        const cp1 = (await getStreamCheckpoint(fx.pool, sacStream))!;
        const clawback1 = makeClawbackEvent('1011-0', 1011n, 'e1'.repeat(32));

        let signalPage1InTx!: () => void;
        let releasePage1Tx!: () => void;
        const page1InTx = new Promise<void>((r) => {
          signalPage1InTx = r;
        });
        const page1Gate = new Promise<void>((r) => {
          releasePage1Tx = r;
        });

        const page1Promise = commitIndexedPage(c1, {
          stream: sacStream,
          expectedCheckpoint: cp1,
          rpcProviderId: 'primary',
          events: [clawback1],
          rawPayloadsByEventId: new Map([[clawback1.eventId, {}]]),
          nextCursor: 'cursor-1011',
          nextProcessedLedger: parseLedgerSeq('1011'),
          nextEventId: clawback1.eventId,
          observedChainLedger: parseLedgerSeq('1011'),
          beforeCommitHook: async () => {
            signalPage1InTx();
            await page1Gate;
          },
        });
        await page1InTx;

        // c2 attempts resume while c1 holds vaults FOR NO KEY UPDATE + indexer_checkpoints FOR UPDATE.
        // c2 MUST block on vaults (no 40P01 deadlock!), then observe CLAWBACK_HALTED after c1 commits.
        const resume1Promise = recordControlledOperatorVaultResume(c2, {
          vaultId: fx.vaultId,
          operatorId: 'op-diff01',
          reason: 'Concurrent resume while clawback page commits',
          reconciliationRunId: runId1,
        });
        await waitForBackendLockWait(fx.pool, c2Pid);
        releasePage1Tx();

        const page1Res = await page1Promise;
        assert.equal(page1Res.insertedEventCount, 1);
        assert.deepEqual(page1Res.haltedVaultReasons, ['CLAWBACK_HALTED']);

        await assert.rejects(
          () => resume1Promise,
          (err: unknown) =>
            (err instanceof SettlerConflictError || err instanceof InvariantViolationError) &&
            (err as { code?: string }).code !== '40P01',
        );

        const vAfter1 = await fx.pool.query<{ status: string; halt_reason: string | null }>(
          'SELECT status, halt_reason FROM vaults WHERE vault_id = $1',
          [fx.vaultId],
        );
        assert.equal(vAfter1.rows[0]?.status, 'HALTED');
        assert.equal(vAfter1.rows[0]?.halt_reason, 'CLAWBACK_HALTED');

        // --- Ordering 2: operator resume locks FIRST, commitIndexedPage(clawback) runs concurrently ---
        // Adjust on-chain mock balance for clawback1 (20M - 1M = 19M) and advance ledger to 1011
        fx.primaryRpc.balance = 19_000_000n;
        fx.primaryRpc.ledger = 1011n;
        await fx.pool.query(
          `UPDATE indexer_checkpoints SET last_processed_ledger = 1011, last_chain_ledger = 1011
           WHERE vault_id = $1 AND stream_kind = 'VAULT_CONTRACT'`,
          [fx.vaultId],
        );
        const runId2 = await prepareResumableHaltedVault('TEST_HALT_ORDER_2');
        const cp2 = (await getStreamCheckpoint(fx.pool, sacStream))!;
        const clawback2 = makeClawbackEvent('1012-0', 1012n, 'e2'.repeat(32));

        let signalResume2InTx!: () => void;
        let releaseResume2Tx!: () => void;
        const resume2InTx = new Promise<void>((r) => {
          signalResume2InTx = r;
        });
        const resume2Gate = new Promise<void>((r) => {
          releaseResume2Tx = r;
        });

        const resume2Promise = recordControlledOperatorVaultResume(c1, {
          vaultId: fx.vaultId,
          operatorId: 'op-diff01',
          reason: 'Concurrent resume before clawback2 page',
          reconciliationRunId: runId2,
          beforeCommitHook: async () => {
            signalResume2InTx();
            await resume2Gate;
          },
        });
        await resume2InTx;

        // c2 commits clawback2 while c1 holds vaults FOR UPDATE + indexer_checkpoints FOR SHARE.
        // c2 MUST block on vaults FOR NO KEY UPDATE (no 40P01 deadlock!) then commit cleanly after c1.
        const page2Promise = commitIndexedPage(c2, {
          stream: sacStream,
          expectedCheckpoint: cp2,
          rpcProviderId: 'primary',
          events: [clawback2],
          rawPayloadsByEventId: new Map([[clawback2.eventId, {}]]),
          nextCursor: 'cursor-1012',
          nextProcessedLedger: parseLedgerSeq('1012'),
          nextEventId: clawback2.eventId,
          observedChainLedger: parseLedgerSeq('1012'),
        });
        await waitForBackendLockWait(fx.pool, c2Pid);
        releaseResume2Tx();

        const resumed2 = await resume2Promise;
        assert.equal(resumed2.newStatus, 'ACTIVE');
        const page2Res = await page2Promise;
        assert.equal(page2Res.insertedEventCount, 1);
        assert.deepEqual(page2Res.haltedVaultReasons, ['CLAWBACK_HALTED']);

        const vAfter2 = await fx.pool.query<{ status: string; halt_reason: string | null }>(
          'SELECT status, halt_reason FROM vaults WHERE vault_id = $1',
          [fx.vaultId],
        );
        assert.equal(vAfter2.rows[0]?.status, 'HALTED');
        assert.equal(vAfter2.rows[0]?.halt_reason, 'CLAWBACK_HALTED');

        // --- Ordering 3: operator resume locks FIRST, plain transfer page runs concurrently (FK FOR KEY SHARE path) ---
        fx.primaryRpc.balance = 18_000_000n;
        fx.primaryRpc.ledger = 1012n;
        await fx.pool.query(
          `UPDATE indexer_checkpoints SET last_processed_ledger = 1012, last_chain_ledger = 1012
           WHERE vault_id = $1 AND stream_kind = 'VAULT_CONTRACT'`,
          [fx.vaultId],
        );
        const runId3 = await prepareResumableHaltedVault('TEST_HALT_ORDER_3');
        const cp3 = (await getStreamCheckpoint(fx.pool, sacStream))!;
        const transfer3 = makeTransferEvent('1013-0', 1013n, 'e3'.repeat(32));

        let signalResume3InTx!: () => void;
        let releaseResume3Tx!: () => void;
        const resume3InTx = new Promise<void>((r) => {
          signalResume3InTx = r;
        });
        const resume3Gate = new Promise<void>((r) => {
          releaseResume3Tx = r;
        });

        const resume3Promise = recordControlledOperatorVaultResume(c1, {
          vaultId: fx.vaultId,
          operatorId: 'op-diff01',
          reason: 'Concurrent resume before plain transfer page',
          reconciliationRunId: runId3,
          beforeCommitHook: async () => {
            signalResume3InTx();
            await resume3Gate;
          },
        });
        await resume3InTx;

        const page3Promise = commitIndexedPage(c2, {
          stream: sacStream,
          expectedCheckpoint: cp3,
          rpcProviderId: 'primary',
          events: [transfer3],
          rawPayloadsByEventId: new Map([[transfer3.eventId, {}]]),
          nextCursor: 'cursor-1013',
          nextProcessedLedger: parseLedgerSeq('1013'),
          nextEventId: transfer3.eventId,
          observedChainLedger: parseLedgerSeq('1013'),
        });
        await waitForBackendLockWait(fx.pool, c2Pid);
        releaseResume3Tx();

        const resumed3 = await resume3Promise;
        assert.equal(resumed3.newStatus, 'ACTIVE');
        const page3Res = await page3Promise;
        assert.equal(page3Res.insertedDepositCount, 1);

        // --- Rollback verification: aborted clawback page rolls back cleanly while resume succeeds ---
        fx.primaryRpc.balance = 20_000_000n; // 18M + 2M transfer3
        fx.primaryRpc.ledger = 1013n;
        await fx.pool.query(
          `UPDATE indexer_checkpoints SET last_processed_ledger = 1013, last_chain_ledger = 1013
           WHERE vault_id = $1 AND stream_kind = 'VAULT_CONTRACT'`,
          [fx.vaultId],
        );
        const runId4 = await prepareResumableHaltedVault('TEST_HALT_ROLLBACK');
        const cp4 = (await getStreamCheckpoint(fx.pool, sacStream))!;
        const abortedClawback = makeClawbackEvent('1014-0', 1014n, 'e4'.repeat(32));

        let signalAbortInTx!: () => void;
        let releaseAbortTx!: () => void;
        const abortInTx = new Promise<void>((r) => {
          signalAbortInTx = r;
        });
        const abortGate = new Promise<void>((r) => {
          releaseAbortTx = r;
        });

        const abortedPagePromise = commitIndexedPage(c1, {
          stream: sacStream,
          expectedCheckpoint: cp4,
          rpcProviderId: 'primary',
          events: [abortedClawback],
          rawPayloadsByEventId: new Map([[abortedClawback.eventId, {}]]),
          nextCursor: 'cursor-1014',
          nextProcessedLedger: parseLedgerSeq('1014'),
          nextEventId: abortedClawback.eventId,
          observedChainLedger: parseLedgerSeq('1014'),
          beforeCommitHook: async () => {
            signalAbortInTx();
            await abortGate;
            throw new Error('SIMULATED_CRASH_BEFORE_COMMIT');
          },
        });
        await abortInTx;

        const resumeAfterAbortPromise = recordControlledOperatorVaultResume(c2, {
          vaultId: fx.vaultId,
          operatorId: 'op-diff01',
          reason: 'Resume waiting behind aborted clawback page',
          reconciliationRunId: runId4,
        });
        await waitForBackendLockWait(fx.pool, c2Pid);
        releaseAbortTx();

        await assert.rejects(() => abortedPagePromise, /SIMULATED_CRASH_BEFORE_COMMIT/);
        const resumedAfterAbort = await resumeAfterAbortPromise;
        assert.equal(resumedAfterAbort.newStatus, 'ACTIVE');

        // Confirm zero partial state from aborted clawback page
        const abortedEv = await fx.pool.query(
          "SELECT 1 FROM chain_events WHERE event_id = '1014-0'",
        );
        assert.equal(abortedEv.rows.length, 0);
        const cpAfterAbort = (await getStreamCheckpoint(fx.pool, sacStream))!;
        assert.equal(cpAfterAbort.lastProcessedLedger, 1013n);
      } finally {
        c1.release();
        c2.release();
      }
    } finally {
      await fx.cleanup();
    }
  });
});
