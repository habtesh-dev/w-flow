import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type http from 'node:http';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import pg from 'pg';
import type { Pool } from 'pg';
import {
  type HexSha256,
  parseContractId,
  parseHexSha256,
} from '../../../packages/core/src/index.js';
import { createDbPool, loadDbEnv, runMigrations } from '../../../packages/db/src/index.js';
import {
  APPROVED_PINNED_WASM_SHA256,
  APPROVED_TESTNET_PASSPHRASE,
  type ChainLedgerWindow,
  type ChainTxLookupResult,
  type ChainTxReconciliationClient,
  DemoJobManager,
  type DemoSandboxConfig,
  type PrepareExecutionHook,
  PostgresSandboxIntentStore,
  SANDBOX_MIGRATIONS_DIR,
  SandboxExecutionGuard,
  SandboxIntentError,
  SandboxPreDepositStateError,
  SandboxShutdownAbortError,
  assertSandboxVaultReadyForNewDeposit,
  buildSchemaScopedDatabaseUrl,
  createDemoWebServer,
  deriveSandboxVaultExecutionLockKey,
  executeDurableDepositLifecycle,
  loadDemoSandboxRuntime,
  reconcilePendingSandboxIntents,
  resolveActiveIntentOnShutdownTimeout,
  runSandboxMigrations,
  runStartupRecoveryThenListen,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORE_MIGRATIONS_DIR = path.resolve(__dirname, '..', '..', '..', 'db', 'migrations');
const VAULT_CONTRACT = parseContractId('CB6EUZCDT6W3WUD7ELVFMD2I5NPNKGEWVA7YV7IYGG4V5IFTY66YR3R2');
const SAC_CONTRACT = parseContractId('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');
const TREASURY = 'GDIJG37NRYWETX6VSRGG5GKDCJTPLEBN35I746GLBV4PIS3KTEIJJIZ5';
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function hex(seed: string): HexSha256 {
  return parseHexSha256(crypto.createHash('sha256').update(seed).digest('hex'));
}

function makeConfig(): { config: DemoSandboxConfig; admin: string; pauser: string } {
  const sweeper = Keypair.random();
  const depositor = Keypair.random();
  const loaded = loadDemoSandboxRuntime({
    STELLAR_NETWORK_PASSPHRASE: APPROVED_TESTNET_PASSPHRASE,
    PRIMARY_RPC_URL: 'https://soroban-testnet.stellar.org',
    HORIZON_URL: 'https://horizon-testnet.stellar.org',
    DEMO_VAULT_CONTRACT_ID: VAULT_CONTRACT,
    DEMO_XLM_SAC_CONTRACT_ID: SAC_CONTRACT,
    DEMO_TREASURY_ADDRESS: TREASURY,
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
    DEMO_DUPLICATE_REQUEST_TTL_MS: '1000',
    DEMO_KILL_SWITCH: 'false',
    DEMO_INSTANCE_COUNT: '1',
  });
  return { config: loaded.config, admin: Keypair.random().publicKey(), pauser: Keypair.random().publicKey() };
}

const FULL_WINDOW: ChainLedgerWindow = {
  rpcLatestLedger: 6_400_000,
  rpcOldestLedger: 6_390_000,
  horizonLatestLedger: 6_400_000,
  horizonOldestLedger: 6_390_000,
};

class MockChain implements ChainTxReconciliationClient {
  window: ChainLedgerWindow = { ...FULL_WINDOW };
  rpc = new Map<string, ChainTxLookupResult>();
  horizon = new Map<string, ChainTxLookupResult>();
  delayMs = 0;
  active = 0;
  maxActive = 0;
  async getLatestLedgerWindow(): Promise<ChainLedgerWindow> {
    return this.window;
  }
  async getRpcTransaction(h: HexSha256): Promise<ChainTxLookupResult> {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    if (this.delayMs > 0) await sleep(this.delayMs);
    this.active -= 1;
    return this.rpc.get(h) ?? { status: 'NOT_FOUND' };
  }
  async getHorizonTransaction(h: HexSha256): Promise<ChainTxLookupResult> {
    return this.horizon.get(h) ?? { status: 'NOT_FOUND' };
  }
}

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no addr');
  return `http://127.0.0.1:${a.port}`;
}
const close = (s: http.Server) => new Promise<void>((r) => s.close(() => r()));

describe('Task 5.4 — Per-vault serialization, fail-closed recovery & safe shutdown (PostgreSQL integration)', () => {
  const schema = `sandbox_t54_${crypto.randomBytes(6).toString('hex')}`;
  let adminPool: Pool;
  let pool: Pool;
  let poolB: Pool;
  let schemaUrl: string;
  let store: PostgresSandboxIntentStore;
  let storeB: PostgresSandboxIntentStore;
  let vaultId: string;
  let bundle: ReturnType<typeof makeConfig>;

  before(async () => {
    const dbEnv = loadDbEnv(process.env);
    adminPool = createDbPool(dbEnv.DATABASE_URL);
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    schemaUrl = buildSchemaScopedDatabaseUrl(dbEnv.DATABASE_URL, schema);
    pool = createDbPool(schemaUrl);
    poolB = createDbPool(schemaUrl); // separate DB connections (simulates a second process)
    await runMigrations(pool, CORE_MIGRATIONS_DIR);
    await runSandboxMigrations(pool, SANDBOX_MIGRATIONS_DIR);
    bundle = makeConfig();
    vaultId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO vaults (vault_id, network_passphrase, contract_id, expected_wasm_hash, status,
         admin_address, sweeper_address, pauser_address, opening_ledger)
       VALUES ($1,$2,$3,$4,'ACTIVE',$5,$6,$7,6390000)`,
      [vaultId, Networks.TESTNET, VAULT_CONTRACT, APPROVED_PINNED_WASM_SHA256, bundle.admin,
        bundle.config.sweeperPublicKey, bundle.pauser],
    );
    store = new PostgresSandboxIntentStore(pool);
    storeB = new PostgresSandboxIntentStore(poolB);
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM sandbox_execution_intents');
    await pool.query('DELETE FROM deposits');
    await pool.query('DELETE FROM sweep_batches');
    await pool.query(
      `UPDATE vaults SET status='ACTIVE', halt_reason=NULL, paused_on_chain=FALSE WHERE vault_id=$1`,
      [vaultId],
    );
  });

  after(async () => {
    await poolB?.end();
    await pool?.end();
    if (adminPool) {
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await adminPool.end();
    }
  });

  // ---- helpers ---------------------------------------------------------------------------
  function guard(): SandboxExecutionGuard {
    return new SandboxExecutionGuard({
      ipRateLimitMax: 50, ipRateLimitWindowMs: 60_000, globalDailyMaxExecutions: 100,
      maxSingleAmountStroops: 10_000_000n, maxDailyVolumeStroops: 500_000_000n,
      cooldownMs: 0, maxConcurrentExecutions: 1, duplicateRequestTtlMs: 1_000, killSwitchEnabled: false,
    });
  }

  function prepareHook(s: PostgresSandboxIntentStore, db: Pool, chain: ChainTxReconciliationClient, opts?: { skipRecovery?: boolean }): PrepareExecutionHook {
    return async ({ scenario, jobId, requestId, steps }) => {
      const lock = await s.acquireVaultLock(vaultId, 'try');
      if (!lock) throw new SandboxIntentError('VAULT_LOCK_CONTENDED', 'held');
      try {
        if (scenario === 'CAP84_DEPOSIT_AND_SETTLE' && !opts?.skipRecovery) {
          const r = await reconcilePendingSandboxIntents({ store: s, vaultId, chainClient: chain, alreadyHoldingVaultLock: true });
          if (r.blockedNewDeposits) throw new SandboxPreDepositStateError('PRE_DEPOSIT_STATE_BLOCKED', 'unresolved');
          await assertSandboxVaultReadyForNewDeposit(db, vaultId);
        }
        const intent = await s.createIntent({
          jobId, vaultId, networkPassphrase: APPROVED_TESTNET_PASSPHRASE, scenario, requestId,
          expectedAmountStroops: scenario === 'CAP84_DEPOSIT_AND_SETTLE' ? 10_000_000n : 0n, steps,
        });
        return { intent, release: () => lock.release() };
      } catch (e) {
        await lock.release();
        throw e;
      }
    };
  }

  async function seedPending(requestId: string, txSeed: string, created = 6_399_000, max = 6_399_060) {
    const intent = await store.createIntent({
      jobId: `job_${crypto.randomUUID()}`, vaultId, networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
      scenario: 'CAP84_DEPOSIT_AND_SETTLE', requestId, expectedAmountStroops: 10_000_000n, steps: [],
    });
    const txHash = hex(txSeed);
    await store.markSubmissionPending(intent.executionId, {
      txHash, sourceAccountSeq: '1', createdLedger: created, maxLedger: max,
    });
    await store.markSubmitted(intent.executionId);
    return { executionId: intent.executionId, txHash };
  }

  async function insertDeposit(p: { txHash: HexSha256; status: string; classification?: string; sweepBatchId?: string | null; attributed?: boolean }) {
    const depId = crypto.randomUUID();
    const eventId = `${String(6_399_100).padStart(10, '0')}-${crypto.randomBytes(5).toString('hex')}`;
    const attributed = p.attributed ?? true;
    await pool.query(
      `INSERT INTO chain_events (event_id, vault_id, stream_kind, contract_id, event_type, ledger,
         ledger_closed_at, tx_hash, from_address, to_address, amount_stroops, to_muxed_id, raw_payload)
       VALUES ($1,$2,'SAC_TOKEN',$3,'transfer',6399100,now(),$4,$5,$6,10000000,$7,'{}'::jsonb)`,
      [eventId, vaultId, SAC_CONTRACT, p.txHash, bundle.config.depositorPublicKey, VAULT_CONTRACT, attributed ? '9007199254741007' : null],
    );
    await pool.query(
      `INSERT INTO deposits (deposit_id, event_id, vault_id, sac_contract_id, classification, to_muxed_id,
         amount_stroops, status, sweep_batch_id, ledger, tx_hash)
       VALUES ($1,$2,$3,$4,$5,$6,10000000,$7,$8,6399100,$9)`,
      [depId, eventId, vaultId, SAC_CONTRACT, p.classification ?? 'ATTRIBUTED', attributed ? '9007199254741007' : null,
        p.status, p.sweepBatchId ?? null, p.txHash],
    );
    return depId;
  }

  async function insertBatch(txSeed: string, state: string, nonce: number): Promise<string> {
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO sweep_batches (sweep_batch_id, vault_id, sac_contract_id, destination_address, expected_nonce,
         sweep_id, amount_stroops, state, tx_hash, confirmed_ledger)
       VALUES ($1,$2,$3,$4,$5,$6,10000000,$7,$8,$9)`,
      [id, vaultId, SAC_CONTRACT, TREASURY, nonce, hex(`sweep-${id}`), state,
        state === 'CONFIRMED' ? hex(txSeed) : null, state === 'CONFIRMED' ? 6_399_110 : null],
    );
    return id;
  }

  const stateOf = async (id: string) => (await store.getByExecutionId(id))!.state;

  // ---- 1 & 2: concurrent request vs live intent --------------------------------------------
  for (const phase of ['INTENT_CREATED', 'SUBMISSION_PENDING'] as const) {
    it(`${phase === 'INTENT_CREATED' ? '1' : '2'}. Concurrent request (separate connection/manager) cannot touch a live ${phase} intent`, async () => {
      const chain = new MockChain();
      let release!: () => void;
      const hold = new Promise<void>((r) => { release = r; });
      const txHash = hex(`live-${phase}`);
      const managerA = new DemoJobManager({
        config: bundle.config, guard: guard(), intentStore: store, vaultId,
        prepareExecution: prepareHook(store, pool, chain),
        runners: {
          async runDepositAndSettle({ preparedIntent }) {
            if (phase === 'SUBMISSION_PENDING') {
              await store.markSubmissionPending(preparedIntent!.executionId, {
                txHash, sourceAccountSeq: '5', createdLedger: 6_399_990, maxLedger: 6_400_050,
              });
            }
            await hold;
            throw new Error('test-release');
          },
          async runNegativeAuthTest() { throw new Error('n/a'); },
        },
      });
      const managerB = new DemoJobManager({
        config: bundle.config, guard: guard(), intentStore: storeB, vaultId,
        prepareExecution: prepareHook(storeB, poolB, chain),
        runners: {
          async runDepositAndSettle() { throw new Error('release-B'); },
          async runNegativeAuthTest() { throw new Error('n/a'); },
        },
      });

      const a = await managerA.createJob({ scenario: 'CAP84_DEPOSIT_AND_SETTLE', clientIp: '1.1.1.1', requestId: 'req-A' });
      const execId = (await store.getByJobId(a.job.jobId))!.executionId;
      assert.equal(await stateOf(execId), phase);

      // Request B on a different connection: recovery MUST NOT run against A's live intent.
      await assert.rejects(
        () => managerB.createJob({ scenario: 'CAP84_DEPOSIT_AND_SETTLE', clientIp: '2.2.2.2', requestId: 'req-B' }),
        (e: unknown) => e instanceof SandboxIntentError && e.code === 'VAULT_LOCK_CONTENDED',
      );
      const after = await store.getByExecutionId(execId);
      assert.equal(after?.state, phase);
      if (phase === 'SUBMISSION_PENDING') assert.equal(after?.txHash, txHash);
      // Nothing was created for B
      assert.equal(await store.getByRequestId(vaultId, 'req-B'), null);

      release();
      await managerA.waitForActiveJob(5_000);
      // Lock freed. B's requestId is not poisoned in-memory (never PRIOR_REQUEST_FAILED).
      if (phase === 'INTENT_CREATED') {
        // A's definitely-pre-broadcast orphan is now resolvable by recovery under the lock -> B proceeds
        const retry = await managerB.createJob({ scenario: 'CAP84_DEPOSIT_AND_SETTLE', clientIp: '2.2.2.2', requestId: 'req-B' });
        assert.equal(retry.replayed, false);
        await managerB.waitForActiveJob(5_000);
        assert.equal(await stateOf(execId), 'FAILED');
        assert.equal((await store.getByExecutionId(execId))?.errorCode, 'CRASHED_BEFORE_BROADCAST');
      } else {
        // Ambiguous SUBMISSION_PENDING stays blocked (outcome unknown, still inside maxLedger)
        await assert.rejects(
          () => managerB.createJob({ scenario: 'CAP84_DEPOSIT_AND_SETTLE', clientIp: '2.2.2.2', requestId: 'req-B' }),
          (e: unknown) => e instanceof SandboxPreDepositStateError,
        );
      }
    });
  }

  // ---- 3: two simultaneous recoveries ------------------------------------------------------
  it('3. Two simultaneous recovery invocations are serialized (never overlap)', async () => {
    const { executionId } = await seedPending('rec-1', 'sim-rec');
    const chain = new MockChain();
    chain.delayMs = 150;
    // Keep tx inside its validity window so the outcome stays genuinely ambiguous
    chain.window = { ...FULL_WINDOW, rpcLatestLedger: 6_399_020, horizonLatestLedger: 6_399_020 };
    const [r1, r2] = await Promise.all([
      reconcilePendingSandboxIntents({ store, vaultId, chainClient: chain }),
      reconcilePendingSandboxIntents({ store: storeB, vaultId, chainClient: chain }),
    ]);
    assert.equal(chain.maxActive, 1, 'recoveries overlapped');
    assert.equal(r1.blockedNewDeposits, true);
    assert.equal(r2.blockedNewDeposits, true);
    assert.equal(await stateOf(executionId), 'RECOVERY_REQUIRED');
  });

  // ---- 4: separate connections + lock released on connection death -------------------------
  it('4. Vault lock excludes other connections and is released when the holder connection dies', async () => {
    const lockA = await store.acquireVaultLock(vaultId, 'try');
    assert.ok(lockA);
    assert.equal(await storeB.acquireVaultLock(vaultId, 'try'), null);
    await assert.rejects(
      () => reconcilePendingSandboxIntents({ store: storeB, vaultId, chainClient: new MockChain(), lockMode: 'try' }),
      (e: unknown) => e instanceof SandboxIntentError && e.code === 'VAULT_LOCK_CONTENDED',
    );
    await lockA.release();
    const lockB = await storeB.acquireVaultLock(vaultId, 'try');
    assert.ok(lockB);
    await lockB.release();

    // Simulated process death: standalone session takes the lock, then its socket is dropped.
    const raw = new pg.Client({ connectionString: schemaUrl });
    await raw.connect();
    const key = deriveSandboxVaultExecutionLockKey(vaultId).toString(10);
    const got = await raw.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS ok', [key]);
    assert.equal(got.rows[0]!.ok, true);
    assert.equal(await store.acquireVaultLock(vaultId, 'try'), null);
    await raw.end(); // no explicit unlock
    let freed = null;
    for (let i = 0; i < 20 && !freed; i += 1) {
      freed = await store.acquireVaultLock(vaultId, 'try');
      if (!freed) await sleep(100);
    }
    assert.ok(freed, 'lock must be auto-released after the holder disconnects');
    await freed.release();
  });

  // ---- 5, 6, 7: fail-closed non-inclusion ---------------------------------------------------
  it('5. Missing created_ledger never bypasses archival coverage (RECOVERY_REQUIRED, never FAILED)', async () => {
    const { executionId, txHash } = await seedPending('miss-created', 'miss-created');
    await pool.query('UPDATE sandbox_execution_intents SET created_ledger = NULL WHERE execution_id = $1', [executionId]);
    const chain = new MockChain();
    chain.rpc.set(txHash, { status: 'NOT_FOUND' });
    const r = await reconcilePendingSandboxIntents({ store, vaultId, chainClient: chain });
    assert.equal(r.actions[0]!.newState, 'RECOVERY_REQUIRED');
    assert.equal(await stateOf(executionId), 'RECOVERY_REQUIRED');
  });

  it('6. Horizon lag / pruned / missing history and RPC pruning keep intent RECOVERY_REQUIRED; only full coverage yields FAILED', async () => {
    const { executionId } = await seedPending('horizon-cov', 'horizon-cov'); // created 6_399_000, max 6_399_060
    const run = async (w: ChainLedgerWindow) => {
      const chain = new MockChain();
      chain.window = w;
      await reconcilePendingSandboxIntents({ store, vaultId, chainClient: chain });
      return stateOf(executionId);
    };
    // Horizon history lags behind maxLedger
    assert.equal(await run({ ...FULL_WINDOW, horizonLatestLedger: 6_399_000 }), 'RECOVERY_REQUIRED');
    // Horizon history pruned after createdLedger
    assert.equal(await run({ ...FULL_WINDOW, horizonOldestLedger: 6_399_500 }), 'RECOVERY_REQUIRED');
    // Horizon history window unavailable (404 alone must never prove non-inclusion)
    assert.equal(await run({ ...FULL_WINDOW, horizonLatestLedger: null, horizonOldestLedger: null }), 'RECOVERY_REQUIRED');
    // RPC retention insufficient
    assert.equal(await run({ ...FULL_WINDOW, rpcOldestLedger: 6_399_500 }), 'RECOVERY_REQUIRED');
    // RPC has not passed maxLedger
    assert.equal(await run({ ...FULL_WINDOW, rpcLatestLedger: 6_399_060 }), 'RECOVERY_REQUIRED');
    // Full independent coverage through maxLedger and from createdLedger -> conclusive
    assert.equal(await run({ ...FULL_WINDOW }), 'FAILED');
    assert.equal((await store.getByExecutionId(executionId))?.errorCode, 'TX_EXPIRED_NOT_INCLUDED');
  });

  it('7. RPC/Horizon disagreement (including found-vs-404 inside a covered window) -> RECOVERY_REQUIRED', async () => {
    const { executionId, txHash } = await seedPending('disagree', 'disagree');
    const c1 = new MockChain();
    c1.rpc.set(txHash, { status: 'SUCCESS', ledger: 6_399_010 }); // Horizon says 404 though its history covers 6_399_010
    await reconcilePendingSandboxIntents({ store, vaultId, chainClient: c1 });
    assert.equal(await stateOf(executionId), 'RECOVERY_REQUIRED');
    assert.equal((await store.getByExecutionId(executionId))?.errorCode, 'PROVIDER_DISAGREEMENT');

    const c2 = new MockChain();
    c2.horizon.set(txHash, { status: 'SUCCESS', ledger: 6_399_010 });
    await reconcilePendingSandboxIntents({ store, vaultId, chainClient: c2 });
    assert.equal(await stateOf(executionId), 'RECOVERY_REQUIRED');
    assert.equal((await store.getByExecutionId(executionId))?.errorCode, 'PROVIDER_DISAGREEMENT');
  });

  // ---- 8 & 9: submission semantics ---------------------------------------------------------
  async function runLifecycle(broadcast: () => Promise<
    | { status: 'PENDING' | 'DUPLICATE'; responseHash: HexSha256 }
    | { status: 'TRY_AGAIN_LATER'; detail: string }
    | { status: 'ERROR'; detail: string }
  >, jobSuffix: string) {
    const txHash = hex(`life-${jobSuffix}`);
    let broadcasts = 0;
    const err = await executeDurableDepositLifecycle({
      db: pool, intentStore: store, chainClient: new MockChain(), vaultId,
      networkPassphrase: APPROVED_TESTNET_PASSPHRASE, jobId: `job_${crypto.randomUUID()}`,
      requestId: `life-${jobSuffix}`, expectedAmountStroops: 10_000_000n,
      async buildAndSignDeposit() {
        return { signedTransactionXdr: 'NOT_PERSISTED', txHash, sourceAccountSeq: '9', createdLedger: 6_399_990, maxLedger: 6_400_050 };
      },
      async broadcastSignedDeposit() { broadcasts += 1; return broadcast(); },
      async waitForDepositConfirmation() { throw new Error('unreachable'); },
      async indexAndSettleConfirmedDeposit() { throw new Error('unreachable'); },
    }).then(() => null, (e: unknown) => e as Error & { code?: string });
    return { err, broadcasts, row: (await store.getByRequestId(vaultId, `life-${jobSuffix}`))! };
  }

  it('8. TRY_AGAIN_LATER is an ambiguous submission (RECOVERY_REQUIRED), never SUBMITTED, never retried', async () => {
    const { err, broadcasts, row } = await runLifecycle(async () => ({ status: 'TRY_AGAIN_LATER', detail: 'busy' }), 'tal');
    assert.equal(err?.code, 'BROADCAST_TRY_AGAIN_LATER');
    assert.equal(broadcasts, 1);
    assert.equal(row.state, 'RECOVERY_REQUIRED');
    assert.ok(row.txHash);
    await assert.rejects(
      () => assertSandboxVaultReadyForNewDeposit(pool, vaultId),
      (e: unknown) => e instanceof SandboxPreDepositStateError,
    );
  });

  it('9. Submission response hash mismatch fails closed into RECOVERY_REQUIRED', async () => {
    const { err, row } = await runLifecycle(async () => ({ status: 'PENDING', responseHash: hex('some-other-hash') }), 'mismatch');
    assert.equal(err?.code, 'SUBMISSION_HASH_MISMATCH');
    assert.equal(row.state, 'RECOVERY_REQUIRED');
    assert.equal(row.errorCode, 'SUBMISSION_HASH_MISMATCH');
  });

  // ---- 10: eligibility ---------------------------------------------------------------------
  it('10. Quarantined, queued, orphaned-batch confirmed deposits, and on-chain pause all block new deposits', async () => {
    const blocked = () => assert.rejects(
      () => assertSandboxVaultReadyForNewDeposit(pool, vaultId),
      (e: unknown) => e instanceof SandboxPreDepositStateError && e.code === 'PRE_DEPOSIT_STATE_BLOCKED',
    );
    const clean = async () => {
      await pool.query('DELETE FROM deposits');
      await pool.query('DELETE FROM sweep_batches');
    };

    await insertDeposit({ txHash: hex('q'), status: 'QUARANTINED', classification: 'UNATTRIBUTED_UNKNOWN_ID', attributed: false });
    await blocked();
    await clean();

    const failedBatch = await insertBatch('fb', 'FAILED_TERMINAL', 7);
    await insertDeposit({ txHash: hex('queued'), status: 'SWEEP_QUEUED', sweepBatchId: failedBatch });
    await blocked();
    await clean();

    const orphan = await insertBatch('ob', 'FAILED_RETRYABLE', 8);
    await insertDeposit({ txHash: hex('orphan'), status: 'CONFIRMED', sweepBatchId: orphan });
    await blocked();
    await clean();

    await insertDeposit({ txHash: hex('unsettled'), status: 'CONFIRMED' });
    await blocked();
    await clean();

    await pool.query('UPDATE vaults SET paused_on_chain = TRUE WHERE vault_id = $1', [vaultId]);
    await blocked();
    await pool.query('UPDATE vaults SET paused_on_chain = FALSE WHERE vault_id = $1', [vaultId]);

    // Positive control: nothing unresolved -> permitted
    await assert.doesNotReject(() => assertSandboxVaultReadyForNewDeposit(pool, vaultId));
  });

  // ---- 11: startup ordering ----------------------------------------------------------------
  it('11. Startup recovery (with Indexer catch-up) completes before listening; recovery failure never listens', async () => {
    const order: string[] = [];
    const { executionId, txHash } = await seedPending('startup-order', 'startup-order');
    const chain = new MockChain();
    chain.rpc.set(txHash, { status: 'SUCCESS', ledger: 6_399_010 });
    chain.horizon.set(txHash, { status: 'SUCCESS', ledger: 6_399_010 });
    await runStartupRecoveryThenListen(
      () => reconcilePendingSandboxIntents({
        store, vaultId, chainClient: chain, lockMode: 'try',
        async runIndexerCatchUp() { order.push('indexer-catch-up'); await sleep(20); await insertDeposit({ txHash, status: 'CONFIRMED' }); order.push('indexed'); },
      }),
      async () => { order.push('listen'); },
    );
    assert.deepEqual(order, ['indexer-catch-up', 'indexed', 'listen']);
    assert.equal(await stateOf(executionId), 'CONFIRMED');

    let listened = false;
    const lock = await storeB.acquireVaultLock(vaultId, 'try');
    await assert.rejects(
      () => runStartupRecoveryThenListen(
        () => reconcilePendingSandboxIntents({ store, vaultId, chainClient: chain, lockMode: 'try' }),
        async () => { listened = true; },
      ),
      (e: unknown) => e instanceof SandboxIntentError && e.code === 'VAULT_LOCK_CONTENDED',
    );
    await lock!.release();
    assert.equal(listened, false);
  });

  // ---- 12 & 13: crash windows with Indexer catch-up ------------------------------------------
  it('12. Crash after deposit confirmation but before indexing: catch-up indexes it; stays CONFIRMED and blocked', async () => {
    const { executionId, txHash } = await seedPending('confirm-pre-index', 'confirm-pre-index');
    await store.markConfirmed(executionId, { confirmedLedger: 6_399_010 });
    let calls = 0;
    const r = await reconcilePendingSandboxIntents({
      store, vaultId, chainClient: new MockChain(),
      async runIndexerCatchUp() { calls += 1; await insertDeposit({ txHash, status: 'CONFIRMED' }); },
    });
    assert.equal(calls, 1);
    assert.equal(await stateOf(executionId), 'CONFIRMED');
    assert.equal(r.blockedNewDeposits, true);
  });

  it('13. Crash after settlement confirmation: SETTLED requires wflow_sweep vault_event_id, caught-up checkpoints, and post-settlement MATCH delta=0', async () => {
    const { executionId, txHash } = await seedPending('settle-pre-index', 'settle-pre-index');
    await store.markConfirmed(executionId, { confirmedLedger: 6_399_010 });

    const setCheckpoints = async (ledger: number, status: 'RUNNING' | 'ERROR_HALTED' = 'RUNNING') => {
      const fp = hex('cp-fp');
      await pool.query(
        `INSERT INTO indexer_checkpoints (
           vault_id, stream_kind, target_contract_id, filter_fingerprint,
           rpc_provider_id, last_processed_ledger, status
         ) VALUES
           ($1, 'VAULT_CONTRACT', $2, $4, 'testnet-primary', $5, $6),
           ($1, 'SAC_TOKEN', $3, $4, 'testnet-primary', $5, $6)
         ON CONFLICT (vault_id, stream_kind, target_contract_id)
         DO UPDATE SET last_processed_ledger = EXCLUDED.last_processed_ledger, status = EXCLUDED.status`,
        [vaultId, VAULT_CONTRACT, SAC_CONTRACT, fp, ledger, status],
      );
    };

    const insertReconRun = async (ledger: number, status: 'MATCH' | 'DRIFT_HALTED', delta: string) => {
      await pool.query(
        `INSERT INTO reconciliation_runs (
           run_id, vault_id, sac_contract_id, ledger, wasm_hash_observed, wasm_hash_match,
           opening_balance, attributed_in, unattributed_in, other_in,
           swept_out, rescued_out, clawback_out, expected_balance, on_chain_balance,
           delta_stroops, status
         ) VALUES ($1, $2, $3, $4, $5, TRUE, 0, 10000000, 0, 0, 10000000, 0, 0, 0, $6::numeric, $6::numeric, $7)`,
        [crypto.randomUUID(), vaultId, SAC_CONTRACT, ledger, APPROVED_PINNED_WASM_SHA256, delta, status],
      );
    };

    // 13a. Batch SUBMITTED + deposit SWEEP_QUEUED -> stays CONFIRMED
    let batch = await insertBatch('s1', 'SUBMITTED', 3);
    await insertDeposit({ txHash, status: 'SWEEP_QUEUED', sweepBatchId: batch });
    await reconcilePendingSandboxIntents({ store, vaultId, chainClient: new MockChain(), runIndexerCatchUp: async () => {} });
    assert.equal(await stateOf(executionId), 'CONFIRMED');

    // 13b. Insert a stale pre-batch MATCH reconciliation row BEFORE creating the batch
    //      (run_seq < batch.created_seq) to prove stale pre-settlement MATCH never unlocks SETTLED!
    await insertReconRun(6_399_115, 'MATCH', '0');

    // 13c. Batch CONFIRMED + deposit SWEPT, but missing vault_event_id (wflow_sweep not indexed) -> stays CONFIRMED!
    await pool.query('DELETE FROM deposits');
    await pool.query('DELETE FROM sweep_batches');
    const sweepTxHash = hex('s2-confirmed-sweep');
    const batchId = crypto.randomUUID();
    const sweepId = hex(`sweep-${batchId}`);
    await pool.query(
      `INSERT INTO sweep_batches (
         sweep_batch_id, vault_id, sac_contract_id, destination_address, expected_nonce,
         sweep_id, amount_stroops, state, tx_hash, confirmed_ledger, vault_event_id
       ) VALUES ($1,$2,$3,$4,4,$5,10000000,'CONFIRMED',$6,6399110,NULL)`,
      [batchId, vaultId, SAC_CONTRACT, TREASURY, sweepId, sweepTxHash],
    );
    await insertDeposit({ txHash, status: 'SWEPT', sweepBatchId: batchId });
    await setCheckpoints(6_399_115, 'RUNNING');
    await reconcilePendingSandboxIntents({ store, vaultId, chainClient: new MockChain(), runIndexerCatchUp: async () => {} });
    assert.equal(await stateOf(executionId), 'CONFIRMED');

    // 13d. Add valid indexed wflow_sweep chain_events row & vault_event_id, but lag checkpoints -> stays CONFIRMED!
    const vaultEventId = `${String(6_399_110).padStart(10, '0')}-${crypto.randomBytes(5).toString('hex')}`;
    await pool.query(
      `INSERT INTO chain_events (
         event_id, vault_id, stream_kind, contract_id, event_type, ledger,
         ledger_closed_at, tx_hash, sweep_id, sweep_nonce, amount_stroops, raw_payload
       ) VALUES ($1,$2,'VAULT_CONTRACT',$3,'wflow_sweep',6399110,now(),$4,$5,4,10000000,'{}'::jsonb)`,
      [vaultEventId, vaultId, VAULT_CONTRACT, sweepTxHash, sweepId],
    );
    await pool.query(`UPDATE sweep_batches SET vault_event_id = $1 WHERE sweep_batch_id = $2`, [vaultEventId, batchId]);
    await setCheckpoints(6_399_100, 'RUNNING'); // < confirmed_ledger 6399110
    await reconcilePendingSandboxIntents({ store, vaultId, chainClient: new MockChain(), runIndexerCatchUp: async () => {} });
    assert.equal(await stateOf(executionId), 'CONFIRMED');

    // 13e. Catch up checkpoints to >= 6399110; latest reconciliation is still the stale pre-batch
    //      MATCH (run_seq < batch.created_seq) -> MUST stay CONFIRMED!
    await setCheckpoints(6_399_115, 'RUNNING');
    await reconcilePendingSandboxIntents({ store, vaultId, chainClient: new MockChain(), runIndexerCatchUp: async () => {} });
    assert.equal(await stateOf(executionId), 'CONFIRMED');

    // 13f. Post-batch reconciliation showing DRIFT_HALTED (delta != 0) -> stays CONFIRMED!
    await insertReconRun(6_399_115, 'DRIFT_HALTED', '500');
    await reconcilePendingSandboxIntents({ store, vaultId, chainClient: new MockChain(), runIndexerCatchUp: async () => {} });
    assert.equal(await stateOf(executionId), 'CONFIRMED');

    // 13g. runKeeperReconcile writes fresh post-settlement MATCH delta=0 (run_seq > created_seq) -> promotes CONFIRMED -> SETTLED!
    let keeperCalls = 0;
    const r = await reconcilePendingSandboxIntents({
      store,
      vaultId,
      chainClient: new MockChain(),
      runIndexerCatchUp: async () => {},
      async runKeeperReconcile() {
        keeperCalls += 1;
        await insertReconRun(6_399_120, 'MATCH', '0');
      },
    });
    assert.equal(keeperCalls, 1);
    assert.equal(r.actions[0]!.newState, 'SETTLED');
    assert.equal(await stateOf(executionId), 'SETTLED');
    assert.equal(r.blockedNewDeposits, false);
  });

  // ---- 14 & 15: shutdown -------------------------------------------------------------------
  it('14. Shutdown during pre-broadcast preparation resolves FAILED(SHUTDOWN_BEFORE_BROADCAST) and never broadcasts', async () => {
    let broadcasts = 0;
    const mk = (jobId: string, requestId: string) => store.createIntent({
      jobId, vaultId, networkPassphrase: APPROVED_TESTNET_PASSPHRASE, scenario: 'CAP84_DEPOSIT_AND_SETTLE',
      requestId, expectedAmountStroops: 10_000_000n, steps: [],
    });
    const base = (intent: Awaited<ReturnType<typeof mk>>, signal: AbortSignal, onBuild?: () => void) => ({
      db: pool, intentStore: store, chainClient: new MockChain(), vaultId,
      networkPassphrase: APPROVED_TESTNET_PASSPHRASE, jobId: intent.jobId, requestId: intent.requestId,
      expectedAmountStroops: 10_000_000n, preCreatedIntent: intent, alreadyHoldingVaultLock: true, shutdownSignal: signal,
      async buildAndSignDeposit() {
        onBuild?.();
        return { signedTransactionXdr: 'X', txHash: hex(`sd-${intent.requestId}`), sourceAccountSeq: '1', createdLedger: 6_399_990, maxLedger: 6_400_050 };
      },
      async broadcastSignedDeposit() { broadcasts += 1; return { status: 'PENDING' as const, responseHash: hex(`sd-${intent.requestId}`) }; },
      async waitForDepositConfirmation() { throw new Error('unreachable'); },
      async indexAndSettleConfirmedDeposit() { throw new Error('unreachable'); },
    });

    // (a) aborted before building/signing
    const c1 = new AbortController();
    const i1 = await mk(`job_${crypto.randomUUID()}`, 'sd-1');
    c1.abort();
    await assert.rejects(() => executeDurableDepositLifecycle(base(i1, c1.signal)), (e: unknown) => e instanceof SandboxShutdownAbortError);
    let row = (await store.getByExecutionId(i1.executionId))!;
    assert.equal(row.state, 'FAILED');
    assert.equal(row.errorCode, 'SHUTDOWN_BEFORE_BROADCAST');
    assert.equal(row.txHash, null);

    // (b) aborted after signing, before SUBMISSION_PENDING/broadcast
    const c2 = new AbortController();
    const i2 = await mk(`job_${crypto.randomUUID()}`, 'sd-2');
    await assert.rejects(() => executeDurableDepositLifecycle(base(i2, c2.signal, () => c2.abort())), (e: unknown) => e instanceof SandboxShutdownAbortError);
    row = (await store.getByExecutionId(i2.executionId))!;
    assert.equal(row.state, 'FAILED');
    assert.equal(row.txHash, null);
    assert.equal(broadcasts, 0);

    // (c) drain-timeout resolution of a pre-broadcast intent; coroutine can no longer persist tx_hash
    const i3 = await mk(`job_${crypto.randomUUID()}`, 'sd-3');
    assert.equal(await resolveActiveIntentOnShutdownTimeout(store, i3.jobId, 90_000), 'FAILED');
    await assert.rejects(
      () => store.markSubmissionPending(i3.executionId, { txHash: hex('late'), sourceAccountSeq: '1', createdLedger: 1, maxLedger: 2 }),
      (e: unknown) => e instanceof SandboxIntentError && e.code === 'INVALID_STATE_TRANSITION',
    );
    await assert.doesNotReject(() => assertSandboxVaultReadyForNewDeposit(pool, vaultId));
  });

  it('15. Shutdown during ambiguous submission keeps the intent RECOVERY_REQUIRED (never safely failed) and blocked after restart', async () => {
    const { executionId } = await seedPending('amb-shutdown', 'amb-shutdown');
    const jobId = (await store.getByExecutionId(executionId))!.jobId;
    assert.equal(await resolveActiveIntentOnShutdownTimeout(store, jobId, 90_000), 'RECOVERY_REQUIRED');
    assert.equal(await stateOf(executionId), 'RECOVERY_REQUIRED');
    const chain = new MockChain(); // NOT_FOUND within maxLedger window
    chain.window = { ...FULL_WINDOW, rpcLatestLedger: 6_399_020, horizonLatestLedger: 6_399_020 };
    const r = await reconcilePendingSandboxIntents({ store, vaultId, chainClient: chain });
    assert.equal(await stateOf(executionId), 'RECOVERY_REQUIRED');
    assert.equal(r.blockedNewDeposits, true);
  });

  // ---- 16: durable replay & synchronous conflict handling ---------------------------------
  it('16. Durable request replay after restart; unique-constraint conflicts return controlled HTTP 409 before any work starts', async () => {
    const chain = new MockChain();
    let runnerCalls = 0;
    const runners = {
      async runDepositAndSettle() { runnerCalls += 1; throw new Error('must not run'); },
      async runNegativeAuthTest() { runnerCalls += 1; throw new Error('must not run'); },
    };
    // Unresolved prior deposit + a preparer that skips the recovery gate -> relies on the DB constraint
    const { executionId } = await seedPending('older-unresolved', 'older-unresolved');
    const manager = new DemoJobManager({
      config: bundle.config, guard: guard(), intentStore: store, vaultId, runners,
      prepareExecution: prepareHook(store, pool, chain, { skipRecovery: true }),
    });
    const server = createDemoWebServer({ config: bundle.config, jobManager: manager });
    const base = await listen(server);
    try {
      const post = (requestId: string) => fetch(`${base}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
        body: JSON.stringify({ scenario: 'CAP84_DEPOSIT_AND_SETTLE', requestId }),
      });
      const res = await post('new-while-unresolved');
      assert.equal(res.status, 409);
      assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'UNRESOLVED_DEPOSIT_EXISTS');
      assert.equal(runnerCalls, 0);
      assert.equal(manager.getActiveJobId(), null);
      // lock released after the synchronous failure
      const l = await storeB.acquireVaultLock(vaultId, 'try');
      assert.ok(l);
      await l.release();

      // Replay of a durable unresolved/ambiguous request after "restart" (fresh manager) -> 409, no work
      await store.markRecoveryRequired(executionId, { errorCode: 'OUTCOME_UNCERTAIN', errorDetail: 'x' });
      const restarted = new DemoJobManager({
        config: bundle.config, guard: guard(), intentStore: store, vaultId, runners,
        prepareExecution: prepareHook(store, pool, chain),
      });
      await assert.rejects(
        () => restarted.createJob({ scenario: 'CAP84_DEPOSIT_AND_SETTLE', clientIp: '3.3.3.3', requestId: 'older-unresolved' }),
        (e: unknown) => e instanceof Error && 'code' in e && (e as { code: string }).code === 'PRIOR_REQUEST_FAILED',
      );
      assert.equal(runnerCalls, 0);
    } finally {
      await close(server);
    }
  });
});
