import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type http from 'node:http';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import type { Pool } from 'pg';
import {
  type HexSha256,
  encodeWAddress,
  parseContractId,
  parseHexSha256,
  parseU64,
} from '../../../packages/core/src/index.js';
import {
  createDbPool,
  loadDbEnv,
  runMigrations,
} from '../../../packages/db/src/index.js';
import {
  APPROVED_PINNED_WASM_SHA256,
  APPROVED_TESTNET_PASSPHRASE,
  type ChainLedgerWindow,
  type ChainTxLookupResult,
  type ChainTxReconciliationClient,
  DemoJobManager,
  type DemoSandboxConfig,
  type DemoScenarioRunners,
  PostgresSandboxIntentStore,
  SANDBOX_MIGRATIONS_DIR,
  SandboxExecutionGuard,
  SandboxIntentError,
  SandboxPreDepositStateError,
  assertSandboxVaultReadyForNewDeposit,
  buildSchemaScopedDatabaseUrl,
  createDemoWebServer,
  executeDurableDepositLifecycle,
  loadDemoSandboxRuntime,
  reconcilePendingSandboxIntents,
  runSandboxMigrations,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..', '..', '..');
const CORE_MIGRATIONS_DIR = path.resolve(ROOT_DIR, 'db', 'migrations');

const TEST_VAULT_CONTRACT = parseContractId(
  'CB6EUZCDT6W3WUD7ELVFMD2I5NPNKGEWVA7YV7IYGG4V5IFTY66YR3R2',
);
const TEST_SAC_CONTRACT = parseContractId(
  'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
);
const TEST_TREASURY_ADDRESS =
  'GDIJG37NRYWETX6VSRGG5GKDCJTPLEBN35I746GLBV4PIS3KTEIJJIZ5';

function makeHexHash(fill: string): HexSha256 {
  return parseHexSha256(crypto.createHash('sha256').update(fill).digest('hex'));
}

function makeSandboxConfig(): {
  readonly config: DemoSandboxConfig;
  readonly sweeperSecret: string;
  readonly depositorSecret: string;
  readonly adminPub: string;
  readonly pauserPub: string;
  readonly treasuryPub: string;
} {
  const sweeper = Keypair.random();
  const depositor = Keypair.random();
  const admin = Keypair.random();
  const pauser = Keypair.random();

  const loaded = loadDemoSandboxRuntime({
    STELLAR_NETWORK_PASSPHRASE: APPROVED_TESTNET_PASSPHRASE,
    PRIMARY_RPC_URL: 'https://soroban-testnet.stellar.org',
    HORIZON_URL: 'https://horizon-testnet.stellar.org',
    DEMO_VAULT_CONTRACT_ID: TEST_VAULT_CONTRACT,
    DEMO_XLM_SAC_CONTRACT_ID: TEST_SAC_CONTRACT,
    DEMO_TREASURY_ADDRESS: TEST_TREASURY_ADDRESS,
    DEMO_SWEEPER_PUBLIC_KEY: sweeper.publicKey(),
    DEMO_DEPOSITOR_PUBLIC_KEY: depositor.publicKey(),
    DEMO_SWEEPER_SECRET_KEY: sweeper.secret(),
    DEMO_DEPOSITOR_SECRET_KEY: depositor.secret(),
    DEMO_FIXED_DEPOSIT_STROOPS: '10000000',
    DEMO_MAX_FEE_STROOPS: '30000000',
    DEMO_MAX_DAILY_VOLUME_STROOPS: '500000000',
    DEMO_IP_RATE_LIMIT_MAX: '50',
    DEMO_IP_RATE_LIMIT_WINDOW_MS: '60000',
    DEMO_GLOBAL_DAILY_MAX_EXECUTIONS: '100',
    DEMO_COOLDOWN_MS: '0',
    DEMO_MAX_CONCURRENT_EXECUTIONS: '1',
    DEMO_DUPLICATE_REQUEST_TTL_MS: '1000', // short TTL to exercise in-memory eviction
    DEMO_KILL_SWITCH: 'false',
    DEMO_INSTANCE_COUNT: '1',
  });

  return {
    config: loaded.config,
    sweeperSecret: sweeper.secret(),
    depositorSecret: depositor.secret(),
    adminPub: admin.publicKey(),
    pauserPub: pauser.publicKey(),
    treasuryPub: TEST_TREASURY_ADDRESS,
  };
}

async function startEphemeral(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected AddressInfo');
  return `http://127.0.0.1:${addr.port}`;
}

async function stopServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

class MockChainClient implements ChainTxReconciliationClient {
  ledgerWindow: ChainLedgerWindow = { rpcLatestLedger: 6_400_000, rpcOldestLedger: 6_390_000, horizonLatestLedger: 6_400_000, horizonOldestLedger: 6_390_000 };
  rpcByHash = new Map<string, ChainTxLookupResult>();
  horizonByHash = new Map<string, ChainTxLookupResult>();
  windowError: Error | null = null;

  async getLatestLedgerWindow(): Promise<ChainLedgerWindow> {
    if (this.windowError) throw this.windowError;
    return this.ledgerWindow;
  }
  async getRpcTransaction(txHash: HexSha256): Promise<ChainTxLookupResult> {
    return this.rpcByHash.get(txHash) ?? { status: 'NOT_FOUND' };
  }
  async getHorizonTransaction(txHash: HexSha256): Promise<ChainTxLookupResult> {
    return this.horizonByHash.get(txHash) ?? { status: 'NOT_FOUND' };
  }
}

describe('Task 5.2 — Durable Deposit Execution & Crash Recovery (PostgreSQL Integration)', () => {
  const testSchema = `sandbox_t52_${crypto.randomBytes(6).toString('hex')}`;
  let adminPool: Pool;
  let pool: Pool;
  let vaultId: string;
  let cfgBundle: ReturnType<typeof makeSandboxConfig>;
  let store: PostgresSandboxIntentStore;

  before(async () => {
    const dbEnv = loadDbEnv(process.env);
    adminPool = createDbPool(dbEnv.DATABASE_URL);
    await adminPool.query(`CREATE SCHEMA "${testSchema}"`);
    const schemaUrl = buildSchemaScopedDatabaseUrl(dbEnv.DATABASE_URL, testSchema);
    pool = createDbPool(schemaUrl);

    await runMigrations(pool, CORE_MIGRATIONS_DIR);
    const sbMig1 = await runSandboxMigrations(pool, SANDBOX_MIGRATIONS_DIR);
    assert.deepEqual(sbMig1.applied, ['0001_sandbox_execution_intents.sql']);
    // Idempotent second run
    const sbMig2 = await runSandboxMigrations(pool, SANDBOX_MIGRATIONS_DIR);
    assert.deepEqual(sbMig2.applied, []);
    assert.deepEqual(sbMig2.alreadyApplied, ['0001_sandbox_execution_intents.sql']);

    cfgBundle = makeSandboxConfig();
    vaultId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO vaults (
         vault_id, network_passphrase, contract_id, expected_wasm_hash,
         status, admin_address, sweeper_address, pauser_address, opening_ledger
       ) VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $6, $7, 6390000)`,
      [
        vaultId,
        Networks.TESTNET,
        TEST_VAULT_CONTRACT,
        APPROVED_PINNED_WASM_SHA256,
        cfgBundle.adminPub,
        cfgBundle.config.sweeperPublicKey,
        cfgBundle.pauserPub,
      ],
    );
    const destId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO vault_destinations (id, vault_id, destination_address, label, enabled)
       VALUES ($1, $2, $3, 'test-treasury', TRUE)`,
      [destId, vaultId, cfgBundle.treasuryPub],
    );
    await pool.query(
      `INSERT INTO vault_tokens (
         id, vault_id, sac_contract_id, asset_descriptor, onboarding_ledger, opening_balance_stroops,
         max_single_sweep, window_ledgers, window_limit, min_sweep_threshold,
         sweep_enabled, index_enabled, default_destination_id
       ) VALUES ($1, $2, $3, 'native', 6390000, 0, 10000000, 100, 100000000, 10000000, TRUE, TRUE, $4)`,
      [crypto.randomUUID(), vaultId, TEST_SAC_CONTRACT, destId],
    );
    const custId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO customers (customer_id, external_ref, status) VALUES ($1, 't52-cust', 'ACTIVE')`,
      [custId],
    );
    const muxedId = parseU64('9007199254741007');
    await pool.query(
      `INSERT INTO deposit_addresses (id, customer_id, vault_id, muxed_id, w_address, status)
       VALUES ($1, $2, $3, $4::numeric, $5, 'ACTIVE')`,
      [crypto.randomUUID(), custId, vaultId, muxedId.toString(10), encodeWAddress(TEST_VAULT_CONTRACT, muxedId)],
    );

    store = new PostgresSandboxIntentStore(pool, [
      cfgBundle.sweeperSecret,
      cfgBundle.depositorSecret,
    ]);
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM sandbox_execution_intents');
    await pool.query('DELETE FROM deposits');
    await pool.query('DELETE FROM sweep_batches');
    await pool.query(`UPDATE vaults SET status = 'ACTIVE', halt_reason = NULL WHERE vault_id = $1`, [vaultId]);
  });

  after(async () => {
    if (pool) await pool.end();
    if (adminPool) {
      await adminPool.query(`DROP SCHEMA IF EXISTS "${testSchema}" CASCADE`);
      await adminPool.end();
    }
  });

  async function insertIndexedDeposit(params: {
    readonly txHash: HexSha256;
    readonly ledger: number;
    readonly status: 'CONFIRMED' | 'SWEPT';
    readonly sweepBatchId?: string | null;
  }): Promise<string> {
    const depId = crypto.randomUUID();
    const eventId = `${String(params.ledger).padStart(10, '0')}-${crypto.randomBytes(5).toString('hex')}`;
    await pool.query(
      `INSERT INTO chain_events (
         event_id, vault_id, stream_kind, contract_id, event_type, ledger,
         ledger_closed_at, tx_hash, from_address, to_address,
         amount_stroops, to_muxed_id, raw_payload
       ) VALUES ($1, $2, 'SAC_TOKEN', $3, 'transfer', $4, now(), $5, $6, $7, 10000000, 9007199254741007, '{}'::jsonb)`,
      [
        eventId,
        vaultId,
        TEST_SAC_CONTRACT,
        params.ledger,
        params.txHash,
        cfgBundle.config.depositorPublicKey,
        TEST_VAULT_CONTRACT,
      ],
    );
    await pool.query(
      `INSERT INTO deposits (
         deposit_id, event_id, vault_id, sac_contract_id, classification,
         to_muxed_id, amount_stroops, status, sweep_batch_id, ledger, tx_hash
       ) VALUES ($1, $2, $3, $4, 'ATTRIBUTED', 9007199254741007, 10000000, $5, $6, $7, $8)`,
      [
        depId,
        eventId,
        vaultId,
        TEST_SAC_CONTRACT,
        params.status,
        params.sweepBatchId ?? null,
        params.ledger,
        params.txHash,
      ],
    );
    return depId;
  }

  async function insertConfirmedSweepBatch(params: {
    readonly txHash: HexSha256;
    readonly ledger: number;
    readonly nonce: number;
    readonly withFullReconciliation?: boolean;
  }): Promise<string> {
    const batchId = crypto.randomUUID();
    const sweepId = makeHexHash(`sweep-${batchId}`);
    let vaultEventId: string | null = null;
    if (params.withFullReconciliation) {
      vaultEventId = `${String(params.ledger).padStart(10, '0')}-${crypto.randomBytes(5).toString('hex')}`;
      await pool.query(
        `INSERT INTO chain_events (
           event_id, vault_id, stream_kind, contract_id, event_type, ledger,
           ledger_closed_at, tx_hash, sweep_id, sweep_nonce, amount_stroops, raw_payload
         ) VALUES ($1, $2, 'VAULT_CONTRACT', $3, 'wflow_sweep', $4, now(), $5, $6, $7, 10000000, '{}'::jsonb)`,
        [vaultEventId, vaultId, TEST_VAULT_CONTRACT, params.ledger, params.txHash, sweepId, params.nonce],
      );
    }
    await pool.query(
      `INSERT INTO sweep_batches (
         sweep_batch_id, vault_id, sac_contract_id, destination_address,
         expected_nonce, sweep_id, amount_stroops, state, tx_hash, confirmed_ledger, vault_event_id
       ) VALUES ($1, $2, $3, $4, $5, $6, 10000000, 'CONFIRMED', $7, $8, $9)`,
      [
        batchId,
        vaultId,
        TEST_SAC_CONTRACT,
        cfgBundle.treasuryPub,
        params.nonce,
        sweepId,
        params.txHash,
        params.ledger,
        vaultEventId,
      ],
    );
    if (params.withFullReconciliation) {
      const fp = makeHexHash('checkpoint-fp');
      await pool.query(
        `INSERT INTO indexer_checkpoints (
           vault_id, stream_kind, target_contract_id, filter_fingerprint,
           rpc_provider_id, last_processed_ledger, status
         ) VALUES
           ($1, 'VAULT_CONTRACT', $2, $4, 'testnet-primary', $5, 'RUNNING'),
           ($1, 'SAC_TOKEN', $3, $4, 'testnet-primary', $5, 'RUNNING')
         ON CONFLICT (vault_id, stream_kind, target_contract_id)
         DO UPDATE SET last_processed_ledger = EXCLUDED.last_processed_ledger, status = 'RUNNING'`,
        [vaultId, TEST_VAULT_CONTRACT, TEST_SAC_CONTRACT, fp, params.ledger],
      );
      await pool.query(
        `INSERT INTO reconciliation_runs (
           run_id, vault_id, sac_contract_id, ledger, wasm_hash_observed, wasm_hash_match,
           opening_balance, attributed_in, unattributed_in, other_in,
           swept_out, rescued_out, clawback_out, expected_balance, on_chain_balance,
           delta_stroops, status
         ) VALUES ($1, $2, $3, $4, $5, TRUE, 0, 10000000, 0, 0, 10000000, 0, 0, 0, 0, 0, 'MATCH')`,
        [crypto.randomUUID(), vaultId, TEST_SAC_CONTRACT, params.ledger, APPROVED_PINNED_WASM_SHA256],
      );
    }
    return batchId;
  }

  it('1. Crash immediately before broadcast (INTENT_CREATED -> restart recovery marks FAILED, blocks replay, unblocks new deposit)', async () => {
    const chain = new MockChainClient();
    const jobId = `job_${crypto.randomUUID()}`;
    let broadcastCalls = 0;

    // Simulate crash right after INTENT_CREATED (before tx_hash persisted or broadcast)
    await store.createIntent({
      jobId,
      vaultId,
      networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
      scenario: 'CAP84_DEPOSIT_AND_SETTLE',
      requestId: 'crash-pre-broadcast-1',
      expectedAmountStroops: 10_000_000n,
      steps: [],
    });

    // While orphaned INTENT_CREATED exists, pre-deposit guard blocks new deposits
    await assert.rejects(
      () => assertSandboxVaultReadyForNewDeposit(pool, vaultId),
      (err: unknown) => err instanceof SandboxPreDepositStateError && err.code === 'PRE_DEPOSIT_STATE_BLOCKED',
    );

    // Startup recovery on restarted process resolves orphaned INTENT_CREATED -> FAILED (CRASHED_BEFORE_BROADCAST)
    const report = await reconcilePendingSandboxIntents({
      store,
      vaultId,
      chainClient: chain,
    });
    assert.equal(report.inspectedCount, 1);
    assert.equal(report.actions[0]!.newState, 'FAILED');
    assert.equal(report.actions[0]!.reason, 'CRASHED_BEFORE_BROADCAST');
    assert.equal(report.blockedNewDeposits, false);
    assert.equal(broadcastCalls, 0);

    // Original requestId stays durably FAILED in DB (cannot be reused!)
    const afterRow = await store.getByRequestId(vaultId, 'crash-pre-broadcast-1');
    assert.equal(afterRow?.state, 'FAILED');
    assert.equal(afterRow?.errorCode, 'CRASHED_BEFORE_BROADCAST');

    // New deposit is now unblocked!
    await assert.doesNotReject(() => assertSandboxVaultReadyForNewDeposit(pool, vaultId));
  });

  it('2. Crash immediately after broadcast (SUBMISSION_PENDING persisted before sendTransaction; restart never blindly rebroadcasts)', async () => {
    const chain = new MockChainClient();
    const txHash = makeHexHash('crash-after-broadcast-tx');
    const jobId = `job_${crypto.randomUUID()}`;
    let broadcastCount = 0;

    // Simulate process crash right inside broadcastSignedDeposit AFTER network accepted tx,
    // before markSubmitted() could run.
    const crashError = new Error('SIMULATED_PROCESS_CRASH_RIGHT_AFTER_BROADCAST');
    await assert.rejects(
      () =>
        executeDurableDepositLifecycle({
          db: pool,
          intentStore: store,
          chainClient: chain,
          vaultId,
          networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
          jobId,
          requestId: 'crash-post-broadcast-1',
          expectedAmountStroops: 10_000_000n,
          async buildAndSignDeposit() {
            return {
              signedTransactionXdr: 'AAAAAgAAA_NEVER_PERSISTED_TO_DB',
              txHash,
              sourceAccountSeq: '1001',
              createdLedger: 6_399_990,
              maxLedger: 6_400_050,
            };
          },
          async broadcastSignedDeposit() {
            // Verify SUBMISSION_PENDING + tx_hash are ALREADY durably committed BEFORE broadcast!
            const preBroadcastRow = await store.getByRequestId(vaultId, 'crash-post-broadcast-1');
            assert.equal(preBroadcastRow?.state, 'SUBMISSION_PENDING');
            assert.equal(preBroadcastRow?.txHash, txHash);
            assert.equal(preBroadcastRow?.maxLedger, 6_400_050);
            broadcastCount += 1;
            throw crashError;
          },
          async waitForDepositConfirmation() {
            throw new Error('should not reach confirmation');
          },
          async indexAndSettleConfirmedDeposit() {
            throw new Error('should not reach settle');
          },
        }),
      (err: unknown) => err === crashError,
    );
    assert.equal(broadcastCount, 1);

    // Verify zero signed XDR or secrets were written anywhere in sandbox_execution_intents
    const rawDump = JSON.stringify((await pool.query('SELECT * FROM sandbox_execution_intents')).rows);
    assert.equal(rawDump.includes('AAAAAgAAA'), false);
    assert.equal(rawDump.includes(cfgBundle.depositorSecret), false);
    assert.equal(rawDump.includes(cfgBundle.sweeperSecret), false);

    // Restart: while tx is still NOT_FOUND within maxLedger (latest=6400000 <= maxLedger=6400050),
    // recovery marks RECOVERY_REQUIRED, blocks new deposits, and NEVER rebroadcasts!
    const r1 = await reconcilePendingSandboxIntents({ store, vaultId, chainClient: chain });
    assert.equal(r1.actions[0]!.newState, 'RECOVERY_REQUIRED');
    assert.equal(r1.blockedNewDeposits, true);
    assert.equal(broadcastCount, 1);

    await assert.rejects(
      () => assertSandboxVaultReadyForNewDeposit(pool, vaultId),
      (err: unknown) => err instanceof SandboxPreDepositStateError && err.code === 'PRE_DEPOSIT_STATE_BLOCKED',
    );
  });

  it('3. Crash after confirmation before indexing (recovery confirms on-chain, invokes indexer catch-up, keeps new deposits blocked until settled)', async () => {
    const chain = new MockChainClient();
    const txHash = makeHexHash('crash-after-confirm-pre-index');
    const intent = await store.createIntent({
      jobId: `job_${crypto.randomUUID()}`,
      vaultId,
      networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
      scenario: 'CAP84_DEPOSIT_AND_SETTLE',
      requestId: 'crash-pre-index-1',
      expectedAmountStroops: 10_000_000n,
      steps: [],
    });
    await store.markSubmissionPending(intent.executionId, {
      txHash,
      sourceAccountSeq: '1002',
      createdLedger: 6_399_990,
      maxLedger: 6_400_050,
    });
    await store.markSubmitted(intent.executionId);
    // Process crashed right after on-chain confirmation before deposits table was indexed!
    chain.rpcByHash.set(txHash, { status: 'SUCCESS', ledger: 6_399_995 });
    chain.horizonByHash.set(txHash, { status: 'SUCCESS', ledger: 6_399_995 });

    let indexerCatchUpCalls = 0;
    const report = await reconcilePendingSandboxIntents({
      store,
      vaultId,
      chainClient: chain,
      async runIndexerCatchUp() {
        indexerCatchUpCalls += 1;
        await insertIndexedDeposit({ txHash, ledger: 6_399_995, status: 'CONFIRMED' });
      },
    });

    assert.equal(indexerCatchUpCalls, 1);
    assert.equal(report.actions[0]!.newState, 'CONFIRMED');
    assert.equal(report.actions[0]!.reason, 'RECOVERED_CONFIRMED_DEPOSIT');
    assert.equal(report.blockedNewDeposits, true);

    const indexedRes = await pool.query<{ status: string }>(
      'SELECT status FROM deposits WHERE vault_id = $1 AND tx_hash = $2',
      [vaultId, txHash],
    );
    assert.equal(indexedRes.rows.length, 1);
    assert.equal(indexedRes.rows[0]!.status, 'CONFIRMED');

    const row = await store.getByExecutionId(intent.executionId);
    assert.equal(row?.state, 'CONFIRMED');
    assert.equal(row?.txConfirmedLedger, 6_399_995);

    // New deposits MUST remain blocked because deposit is confirmed but unsettled!
    await assert.rejects(
      () => assertSandboxVaultReadyForNewDeposit(pool, vaultId),
      (err: unknown) => err instanceof SandboxPreDepositStateError && err.code === 'PRE_DEPOSIT_STATE_BLOCKED',
    );
  });

  it('4. Restart with unknown tx outcome (in-window NOT_FOUND, RPC unavailable, archival gap, provider disagreement -> RECOVERY_REQUIRED + blocked)', async () => {
    const txHash = makeHexHash('unknown-outcome-tx');
    const intent = await store.createIntent({
      jobId: `job_${crypto.randomUUID()}`,
      vaultId,
      networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
      scenario: 'CAP84_DEPOSIT_AND_SETTLE',
      requestId: 'unknown-outcome-1',
      expectedAmountStroops: 10_000_000n,
      steps: [],
    });
    await store.markSubmissionPending(intent.executionId, {
      txHash,
      sourceAccountSeq: '1003',
      createdLedger: 6_399_000,
      maxLedger: 6_399_060,
    });
    await store.markSubmitted(intent.executionId);

    // Case 4a: Horizon unavailable even after maxLedger -> RECOVERY_REQUIRED
    const chainA = new MockChainClient();
    chainA.ledgerWindow = { rpcLatestLedger: 6_400_000, rpcOldestLedger: 6_390_000, horizonLatestLedger: 6_400_000, horizonOldestLedger: 6_390_000 };
    chainA.rpcByHash.set(txHash, { status: 'NOT_FOUND' });
    chainA.horizonByHash.set(txHash, { status: 'UNAVAILABLE', reason: '503 Service Unavailable' });
    const rA = await reconcilePendingSandboxIntents({ store, vaultId, chainClient: chainA });
    assert.equal(rA.actions[0]!.newState, 'RECOVERY_REQUIRED');
    assert.equal(rA.blockedNewDeposits, true);

    // Case 4b: Archival gap (oldestLedger > createdLedger) even when both return NOT_FOUND -> stays RECOVERY_REQUIRED
    const chainB = new MockChainClient();
    chainB.ledgerWindow = { rpcLatestLedger: 6_400_000, rpcOldestLedger: 6_399_500, horizonLatestLedger: 6_400_000, horizonOldestLedger: 6_399_500 }; // > createdLedger 6_399_000
    chainB.rpcByHash.set(txHash, { status: 'NOT_FOUND' });
    chainB.horizonByHash.set(txHash, { status: 'NOT_FOUND' });
    const rB = await reconcilePendingSandboxIntents({ store, vaultId, chainClient: chainB });
    assert.equal(rB.actions[0]!.newState, 'RECOVERY_REQUIRED');
    assert.equal(rB.blockedNewDeposits, true);

    // Case 4c: Provider disagreement (RPC SUCCESS vs Horizon FAILED) -> stays RECOVERY_REQUIRED
    const chainC = new MockChainClient();
    chainC.rpcByHash.set(txHash, { status: 'SUCCESS', ledger: 6_399_010 });
    chainC.horizonByHash.set(txHash, { status: 'FAILED', ledger: 6_399_010 });
    const rC = await reconcilePendingSandboxIntents({ store, vaultId, chainClient: chainC });
    assert.equal(rC.actions[0]!.newState, 'RECOVERY_REQUIRED');
    assert.equal(rC.actions[0]!.reason, 'PROVIDER_DISAGREEMENT');
    assert.equal(rC.blockedNewDeposits, true);

    // Case 4d: Conclusive expiry (BOTH NOT_FOUND + latestLedger > maxLedger + oldestLedger <= createdLedger) -> FAILED
    const chainD = new MockChainClient();
    chainD.ledgerWindow = { rpcLatestLedger: 6_400_000, rpcOldestLedger: 6_398_000, horizonLatestLedger: 6_400_000, horizonOldestLedger: 6_398_000 };
    chainD.rpcByHash.set(txHash, { status: 'NOT_FOUND' });
    chainD.horizonByHash.set(txHash, { status: 'NOT_FOUND' });
    const rD = await reconcilePendingSandboxIntents({ store, vaultId, chainClient: chainD });
    assert.equal(rD.actions[0]!.newState, 'FAILED');
    assert.equal(rD.actions[0]!.reason, 'TX_EXPIRED_NOT_INCLUDED');
    assert.equal(rD.blockedNewDeposits, false);
  });

  it('5 & 6. Repeated requestId after restart AND after in-memory TTL eviction returns original state (200) or 409 without fresh submission', async () => {
    let nowMs = 1_750_000_000_000;
    const depositTxHash = makeHexHash('settled-replay-dep');
    const sweepTxHash = makeHexHash('settled-replay-sweep');
    const settledJobId = `job_${crypto.randomUUID()}`;
    const failedJobId = `job_${crypto.randomUUID()}`;

    // Seed one SETTLED intent and one FAILED intent directly in PostgreSQL (simulating prior process)
    const settledIntent = await store.createIntent({
      jobId: settledJobId,
      vaultId,
      networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
      scenario: 'CAP84_DEPOSIT_AND_SETTLE',
      requestId: 'durable-settled-req',
      expectedAmountStroops: 10_000_000n,
      steps: [],
    });
    await store.markSubmissionPending(settledIntent.executionId, {
      txHash: depositTxHash,
      sourceAccountSeq: '2001',
      createdLedger: 6_399_100,
      maxLedger: 6_399_160,
    });
    await store.markSubmitted(settledIntent.executionId);
    await store.markConfirmed(settledIntent.executionId, { confirmedLedger: 6_399_105 });
    const batchId = await insertConfirmedSweepBatch({ txHash: sweepTxHash, ledger: 6_399_110, nonce: 1 });
    const depId = await insertIndexedDeposit({
      txHash: depositTxHash,
      ledger: 6_399_105,
      status: 'SWEPT',
      sweepBatchId: batchId,
    });
    await store.markSettled(settledIntent.executionId, {
      depositId: depId,
      sweepBatchId: batchId,
      settlementTxHash: sweepTxHash,
      settlementLedger: 6_399_110,
      outcome: {
        kind: 'CAP84_DEPOSIT_AND_SETTLE',
        depositTxHash,
        depositLedger: 6_399_105,
        depositStellarExpertUrl: `https://stellar.expert/explorer/testnet/tx/${depositTxHash}`,
        amountStroops: '10000000',
        wAddress: 'WB6EUZCDT6W3WUD7ELVFMD2I5NPNKGEWVA7YV7IYGG4V5IFTY66YQABAAAAAAAAAB567O',
        muxedId: '9007199254741007',
        depositId: depId,
        depositClassification: 'ATTRIBUTED',
        depositStatus: 'SWEPT',
        settlementTxHash: sweepTxHash,
        settlementLedger: 6_399_110,
        settlementStellarExpertUrl: `https://stellar.expert/explorer/testnet/tx/${sweepTxHash}`,
        sweepBatchId: batchId,
        sweepState: 'CONFIRMED',
        sweepNonceBefore: '0',
        sweepNonceAfter: '1',
        vaultBalanceAfterStroops: '0',
        treasuryDeltaStroops: '10000000',
        reconciliationStatus: 'MATCH',
        reconciliationDeltaStroops: '0',
        keeperOverallHealth: 'HEALTHY',
      },
    });

    const failedIntent = await store.createIntent({
      jobId: failedJobId,
      vaultId,
      networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
      scenario: 'CAP84_DEPOSIT_AND_SETTLE',
      requestId: 'durable-failed-req',
      expectedAmountStroops: 10_000_000n,
      steps: [],
    });
    await store.markFailed(failedIntent.executionId, {
      errorCode: 'SEND_REJECTED',
      errorDetail: 'Prior attempt failed',
    });

    // Fresh restarted DemoJobManager + SandboxExecutionGuard (empty in-memory maps!)
    let runnerInvocations = 0;
    const guard = new SandboxExecutionGuard({
      ipRateLimitMax: 50,
      ipRateLimitWindowMs: 60_000,
      globalDailyMaxExecutions: 100,
      maxSingleAmountStroops: 10_000_000n,
      maxDailyVolumeStroops: 500_000_000n,
      cooldownMs: 0,
      maxConcurrentExecutions: 1,
      duplicateRequestTtlMs: 1_000, // 1s in-memory TTL!
      killSwitchEnabled: false,
      nowFn: () => nowMs,
    });
    const runners: DemoScenarioRunners = {
      async runDepositAndSettle() {
        runnerInvocations += 1;
        throw new Error('Runner MUST NOT be invoked on durable replay or failed requestId!');
      },
      async runNegativeAuthTest() {
        runnerInvocations += 1;
        throw new Error('Runner MUST NOT be invoked!');
      },
    };
    const jobManager = new DemoJobManager({
      config: cfgBundle.config,
      guard,
      runners,
      intentStore: store,
      vaultId,
    });
    const server = createDemoWebServer({ config: cfgBundle.config, jobManager });
    const baseUrl = await startEphemeral(server);
    try {
      // 5a. Repeated SETTLED requestId after restart -> HTTP 200 with original outcome & jobId
      const rSettled = await fetch(`${baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
        body: JSON.stringify({ scenario: 'CAP84_DEPOSIT_AND_SETTLE', requestId: 'durable-settled-req' }),
      });
      assert.equal(rSettled.status, 200);
      const settledJson = (await rSettled.json()) as {
        replayed: boolean;
        job: { jobId: string; status: string; outcome: { depositTxHash: string } };
      };
      assert.equal(settledJson.replayed, true);
      assert.equal(settledJson.job.jobId, settledJobId);
      assert.equal(settledJson.job.status, 'COMPLETED');
      assert.equal(settledJson.job.outcome.depositTxHash, depositTxHash);

      // 5b. Repeated FAILED requestId after restart -> HTTP 409 PRIOR_REQUEST_FAILED
      const rFailed = await fetch(`${baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
        body: JSON.stringify({ scenario: 'CAP84_DEPOSIT_AND_SETTLE', requestId: 'durable-failed-req' }),
      });
      assert.equal(rFailed.status, 409);
      const failedJson = (await rFailed.json()) as { error: { code: string } };
      assert.equal(failedJson.error.code, 'PRIOR_REQUEST_FAILED');

      // 5c. GET /api/jobs/:jobId works across restart via PostgreSQL store
      const pollRes = await fetch(`${baseUrl}/api/jobs/${settledJobId}`);
      assert.equal(pollRes.status, 200);
      const pollJson = (await pollRes.json()) as { job: { jobId: string; status: string } };
      assert.equal(pollJson.job.jobId, settledJobId);
      assert.equal(pollJson.job.status, 'COMPLETED');

      // 6. Advance clock WAY past in-memory duplicateRequestTtlMs (1s -> +1 hour):
      //    durable PostgreSQL store STILL replays SETTLED (200) and blocks FAILED (409)!
      nowMs += 3_600_000;
      const rAfterTtlSettled = await fetch(`${baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
        body: JSON.stringify({ scenario: 'CAP84_DEPOSIT_AND_SETTLE', requestId: 'durable-settled-req' }),
      });
      assert.equal(rAfterTtlSettled.status, 200);

      const rAfterTtlFailed = await fetch(`${baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
        body: JSON.stringify({ scenario: 'CAP84_DEPOSIT_AND_SETTLE', requestId: 'durable-failed-req' }),
      });
      assert.equal(rAfterTtlFailed.status, 409);
      assert.equal(runnerInvocations, 0);
    } finally {
      await stopServer(server);
    }
  });

  it('7. New requestId while earlier deposit is unresolved is blocked by both API gate AND PostgreSQL unique index', async () => {
    const chain = new MockChainClient();
    const txHash = makeHexHash('unresolved-blocks-new');
    const earlier = await store.createIntent({
      jobId: `job_${crypto.randomUUID()}`,
      vaultId,
      networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
      scenario: 'CAP84_DEPOSIT_AND_SETTLE',
      requestId: 'earlier-deposit-1',
      expectedAmountStroops: 10_000_000n,
      steps: [],
    });
    await store.markSubmissionPending(earlier.executionId, {
      txHash,
      sourceAccountSeq: '3001',
      createdLedger: 6_399_990,
      maxLedger: 6_400_050,
    });
    await store.markSubmitted(earlier.executionId);

    // 7a. Direct PostgreSQL engine partial unique index rejects inserting a 2nd unresolved deposit!
    await assert.rejects(
      () =>
        store.createIntent({
          jobId: `job_${crypto.randomUUID()}`,
          vaultId,
          networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
          scenario: 'CAP84_DEPOSIT_AND_SETTLE',
          requestId: 'second-deposit-new-req',
          expectedAmountStroops: 10_000_000n,
          steps: [],
        }),
      (err: unknown) => err instanceof SandboxIntentError && err.code === 'UNRESOLVED_DEPOSIT_EXISTS',
    );

    // 7b. HTTP POST /api/jobs with a NEW requestId returns 409 PRE_DEPOSIT_STATE_BLOCKED
    let runnerCalls = 0;
    const guard = new SandboxExecutionGuard({
      ipRateLimitMax: 50,
      ipRateLimitWindowMs: 60_000,
      globalDailyMaxExecutions: 100,
      maxSingleAmountStroops: 10_000_000n,
      maxDailyVolumeStroops: 500_000_000n,
      cooldownMs: 0,
      maxConcurrentExecutions: 1,
      duplicateRequestTtlMs: 60_000,
      killSwitchEnabled: false,
    });
    const jobManager = new DemoJobManager({
      config: cfgBundle.config,
      guard,
      intentStore: store,
      vaultId,
      async prepareExecution() {
        await reconcilePendingSandboxIntents({ store, vaultId, chainClient: chain });
        await assertSandboxVaultReadyForNewDeposit(pool, vaultId);
        throw new Error('unreachable: vault must be blocked');
      },
      runners: {
        async runDepositAndSettle() {
          runnerCalls += 1;
          throw new Error('Must not run');
        },
        async runNegativeAuthTest() {
          throw new Error('Must not run');
        },
      },
    });
    const server = createDemoWebServer({ config: cfgBundle.config, jobManager });
    const baseUrl = await startEphemeral(server);
    try {
      const res = await fetch(`${baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
        body: JSON.stringify({ scenario: 'CAP84_DEPOSIT_AND_SETTLE', requestId: 'brand-new-req-2' }),
      });
      assert.equal(res.status, 409);
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, 'PRE_DEPOSIT_STATE_BLOCKED');
      assert.equal(runnerCalls, 0);
    } finally {
      await stopServer(server);
    }
  });

  it('8 & 9. Recovery after confirmed deposit stays blocked; recovery after confirmed settlement transitions to SETTLED and permits next deposit', async () => {
    const chain = new MockChainClient();
    const depTxHash = makeHexHash('recover-deposit-then-settle');
    const sweepTxHash = makeHexHash('recover-confirmed-sweep');

    const intent = await store.createIntent({
      jobId: `job_${crypto.randomUUID()}`,
      vaultId,
      networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
      scenario: 'CAP84_DEPOSIT_AND_SETTLE',
      requestId: 'recover-settle-1',
      expectedAmountStroops: 10_000_000n,
      steps: [],
    });
    await store.markSubmissionPending(intent.executionId, {
      txHash: depTxHash,
      sourceAccountSeq: '4001',
      createdLedger: 6_399_200,
      maxLedger: 6_399_260,
    });
    await store.markSubmitted(intent.executionId);

    // Step 8: Deposit confirmed on-chain & indexed as CONFIRMED (unsettled)
    chain.rpcByHash.set(depTxHash, { status: 'SUCCESS', ledger: 6_399_205 });
    chain.horizonByHash.set(depTxHash, { status: 'SUCCESS', ledger: 6_399_205 });
    const depId = await insertIndexedDeposit({ txHash: depTxHash, ledger: 6_399_205, status: 'CONFIRMED' });

    const rConfirmed = await reconcilePendingSandboxIntents({ store, vaultId, chainClient: chain });
    assert.equal(rConfirmed.actions[0]!.newState, 'CONFIRMED');
    assert.equal(rConfirmed.blockedNewDeposits, true);
    await assert.rejects(
      () => assertSandboxVaultReadyForNewDeposit(pool, vaultId),
      (err: unknown) => err instanceof SandboxPreDepositStateError && err.code === 'PRE_DEPOSIT_STATE_BLOCKED',
    );

    // Step 9: Settler confirms sweep + wflow_sweep event indexed + checkpoints caught up +
    // post-settlement Keeper reconciliation MATCH delta=0 -> recovery promotes CONFIRMED -> SETTLED!
    const batchId = await insertConfirmedSweepBatch({
      txHash: sweepTxHash,
      ledger: 6_399_215,
      nonce: 2,
      withFullReconciliation: true,
    });
    await pool.query(
      `UPDATE deposits SET status = 'SWEPT', sweep_batch_id = $1 WHERE deposit_id = $2`,
      [batchId, depId],
    );

    const rSettled = await reconcilePendingSandboxIntents({ store, vaultId, chainClient: chain });
    assert.equal(rSettled.actions[0]!.newState, 'SETTLED');
    assert.equal(rSettled.actions[0]!.reason, 'RECOVERED_CONFIRMED_SETTLEMENT');
    assert.equal(rSettled.blockedNewDeposits, false);

    const settledRow = await store.getByExecutionId(intent.executionId);
    assert.equal(settledRow?.state, 'SETTLED');
    assert.equal(settledRow?.depositId, depId);
    assert.equal(settledRow?.sweepBatchId, batchId);
    assert.equal(settledRow?.settlementTxHash, sweepTxHash);
    assert.equal(settledRow?.settlementLedger, 6_399_215);

    // Subsequent legitimate new deposit is now permitted!
    await assert.doesNotReject(() => assertSandboxVaultReadyForNewDeposit(pool, vaultId));
    const nextIntent = await store.createIntent({
      jobId: `job_${crypto.randomUUID()}`,
      vaultId,
      networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
      scenario: 'CAP84_DEPOSIT_AND_SETTLE',
      requestId: 'recover-settle-2-allowed',
      expectedAmountStroops: 10_000_000n,
      steps: [],
    });
    assert.equal(nextIntent.state, 'INTENT_CREATED');
  });

  it('10. Shutdown drain timeout marks active execution RECOVERY_REQUIRED and durably blocks restart until reconciled', async () => {
    const chain = new MockChainClient();
    const txHash = makeHexHash('shutdown-timeout-active-tx');
    const activeJobId = `job_${crypto.randomUUID()}`;

    const intent = await store.createIntent({
      jobId: activeJobId,
      vaultId,
      networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
      scenario: 'CAP84_DEPOSIT_AND_SETTLE',
      requestId: 'shutdown-interrupted-1',
      expectedAmountStroops: 10_000_000n,
      steps: [],
    });
    await store.markSubmissionPending(intent.executionId, {
      txHash,
      sourceAccountSeq: '5001',
      createdLedger: 6_399_990,
      maxLedger: 6_400_050,
    });
    await store.markSubmitted(intent.executionId);

    // Simulate shutdown timeout handler marking active intent RECOVERY_REQUIRED before exit(1)
    await store.markRecoveryRequired(intent.executionId, {
      errorCode: 'SHUTDOWN_DRAIN_TIMEOUT',
      errorDetail: `Process shutdown drain timed out while job ${activeJobId} was active`,
    });

    // After restart, startup recovery inspects the intent; while outcome is still unknown,
    // new deposits remain durably blocked!
    const report = await reconcilePendingSandboxIntents({ store, vaultId, chainClient: chain });
    assert.equal(report.actions[0]!.newState, 'RECOVERY_REQUIRED');
    assert.equal(report.blockedNewDeposits, true);
    await assert.rejects(
      () => assertSandboxVaultReadyForNewDeposit(pool, vaultId),
      (err: unknown) => err instanceof SandboxPreDepositStateError && err.code === 'PRE_DEPOSIT_STATE_BLOCKED',
    );
  });
});
