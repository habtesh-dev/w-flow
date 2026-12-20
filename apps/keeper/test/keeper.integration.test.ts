import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import {
  type ContractId,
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
  parseU64,
} from '../../../packages/core/src/index.js';
import {
  SettlerConflictError,
  createDbLogger,
  createDbPool,
  getSettlementVaultById,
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
const NET_ID_HEX = parseHexSha256(crypto.createHash('sha256').update(TESTNET, 'utf8').digest('hex'));

class ControllableKeeperRpcProvider implements KeeperRpcProvider {
  readonly providerId: string;
  ledger = 1010n;
  wasmHash: HexSha256 = KEEPER_PINNED_WASM_SHA256;
  paused = false;
  sweepNonce = 0n;
  balance = 20_000_000n;
  totalSwept = 0n;
  totalRescued = 0n;
  failArchival = false;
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
        tokenCount: 1,
        destinationCount: 1,
        maxAllowedTokens: 16,
        maxAllowedDestinations: 16,
      },
      latestLedger: parseLedgerSeq(this.ledger),
    };
  }

  async readVaultTokenState(params: { sacContractId: ContractId }) {
    this.checkArchival();
    return {
      sacContractId: params.sacContractId,
      balanceStroops: parseI128(this.balance),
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

        // Unpause on-chain -> Keeper syncs paused_on_chain=false -> controlled resume now succeeds!
        fx.primaryRpc.paused = false;
        await inspectAndReconcileVault({
          pool: fx.pool,
          rpcClient,
          vault: await fx.loadVault(),
          config: fx.config,
        });
        const resumed = await recordControlledOperatorVaultResume(client, {
          vaultId: fx.vaultId,
          operatorId: 'op-lead',
          reason: 'Rescue cleared and contract unpaused on-chain',
          reconciliationRunId: reconRunId,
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
});
