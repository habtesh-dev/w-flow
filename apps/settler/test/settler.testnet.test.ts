import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  Address,
  Asset,
  Contract,
  Keypair,
  Memo,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  hash,
  nativeToScVal,
  rpc,
  scValToBigInt,
  xdr,
} from '@stellar/stellar-sdk';
import {
  encodeTokenConfigScVal,
  encodeWAddress,
  loadWasmManifest,
  parseAccountAddress,
  parseContractId,
  parsePositiveI128,
} from '../../../packages/core/src/index.js';
import {
  createDbLogger,
  createDbPool,
  getSweepAttempts,
  getSweepBatchById,
  loadDbEnv,
  runMigrations,
} from '../../../packages/db/src/index.js';
import { loadIndexerConfig } from '../../indexer/src/config.js';
import { FailoverRpcManager, JsonRpcStellarProvider } from '../../indexer/src/rpc-client.js';
import { StreamScheduler } from '../../indexer/src/scheduler.js';
import {
  FailoverSettlerRpcManager,
  JsonRpcSettlerProvider,
  PINNED_WFLOW_VAULT_WASM_SHA256,
  startSettlerService,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..', '..', '..');
const MIGRATIONS_DIR = path.resolve(ROOT_DIR, 'db', 'migrations');
const MANIFEST_PATH = path.resolve(ROOT_DIR, 'contracts', 'wflow-vault', 'wasm-manifest.json');
const TESTNET_RPC_URL = 'https://soroban-testnet.stellar.org';
const FRIENDBOT_URL = 'https://friendbot.stellar.org';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const formatJson = (val: unknown): string =>
  JSON.stringify(val, (_k, v) => (typeof v === 'bigint' ? v.toString(10) : v));

async function fundWithFriendbot(server: rpc.Server, publicKey: string): Promise<void> {
  let lastErr: unknown;
  let funded = false;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const res = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`);
      if (res.ok) {
        funded = true;
        break;
      }
      lastErr = new Error(`Friendbot ${res.status}: ${await res.text()}`);
    } catch (err) {
      lastErr = err;
    }
    await sleep(2_000 * attempt);
  }
  if (!funded) {
    throw lastErr;
  }
  // Wait for Soroban RPC node to observe the newly funded Friendbot account
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    try {
      await server.getAccount(publicKey);
      return;
    } catch (err) {
      lastErr = err;
      await sleep(2_000);
    }
  }
  throw lastErr;
}

async function prepareSignSubmit(
  server: rpc.Server,
  signer: Keypair,
  tx: ReturnType<TransactionBuilder['build']>,
): Promise<{ txHash: string; ledger: number }> {
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(signer);
  const sendResp = await server.sendTransaction(prepared);
  if (sendResp.status === 'ERROR') {
    throw new Error(`sendTransaction ERROR: ${JSON.stringify(sendResp.errorResult ?? sendResp)}`);
  }
  const txHash = sendResp.hash;
  for (let i = 0; i < 45; i += 1) {
    const status = await server.getTransaction(txHash);
    if (status.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return { txHash, ledger: status.ledger };
    }
    if (status.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction FAILED on Testnet (${txHash})`);
    }
    await sleep(2_000);
  }
  throw new Error(`Timed out confirming Testnet tx ${txHash}`);
}

function deriveContractId(deployerPub: string, salt: Uint8Array): string {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: new xdr.Hash(hash(Buffer.from(Networks.TESTNET))),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: Address.fromString(deployerPub).toScAddress(),
          salt: Uint8Array.from(salt),
        }),
      ),
    }),
  );
  return StrKey.encodeContract(hash(preimage.toXDR()));
}

async function readSacBalance(
  server: rpc.Server,
  sourcePublicKey: string,
  sacContract: Contract,
  holderAddress: string,
): Promise<bigint> {
  const acct = await server.getAccount(sourcePublicKey);
  const tx = new TransactionBuilder(acct, { fee: '100', networkPassphrase: Networks.TESTNET })
    .addMemo(Memo.none())
    .addOperation(sacContract.call('balance', Address.fromString(holderAddress).toScVal()))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
    throw new Error(`SAC balance simulation failed: ${JSON.stringify(sim)}`);
  }
  return scValToBigInt(sim.result.retval);
}

describe('apps/settler opt-in LIVE Stellar Testnet E2E verification (Phase 3D.3)', () => {
  it('executes real CAP-84 W-address deposit -> persistent indexer -> SettlementScheduler sweep -> confirmation -> restart recovery on Stellar Testnet', async () => {
    const manifest = loadWasmManifest(MANIFEST_PATH);
    assert.equal(manifest.expectedWasmSha256, PINNED_WFLOW_VAULT_WASM_SHA256);
    const localWasmPath = path.resolve(ROOT_DIR, manifest.wasmPath);
    const localWasmExists = fs.existsSync(localWasmPath);
    let wasmBytes: Buffer | null = null;
    if (localWasmExists) {
      wasmBytes = fs.readFileSync(localWasmPath);
      const localSha = crypto.createHash('sha256').update(wasmBytes).digest('hex');
      assert.equal(localSha, manifest.expectedWasmSha256);
      assert.equal(wasmBytes.length, manifest.expectedWasmSizeBytes);
    }

    const server = new rpc.Server(TESTNET_RPC_URL);
    const xlmSac = parseContractId(Asset.native().contractId(Networks.TESTNET));
    const sacContract = new Contract(xlmSac);

    // Disposable in-memory Testnet accounts only (zero secrets printed or saved)
    const adminKp = Keypair.random();
    const sweeperKp = Keypair.random();
    const pauserKp = Keypair.random();
    const treasuryKp = Keypair.random();
    const depositorKp = Keypair.random();

    for (const kp of [adminKp, sweeperKp, pauserKp, treasuryKp, depositorKp]) {
      await fundWithFriendbot(server, kp.publicKey());
    }

    // 1. Reuse already-uploaded pinned WFlowVault v1 Wasm on Testnet (so clean clones need ZERO Rust),
    //    or upload local compiled Wasm if the on-chain ContractCode entry is absent.
    const wasmCodeKey = xdr.LedgerKey.contractCode(
      new xdr.LedgerKeyContractCode({
        hash: Buffer.from(manifest.expectedWasmSha256, 'hex'),
      }),
    );
    const codeEntries = await server.getLedgerEntries(wasmCodeKey);
    let uploadRes: { txHash: string; ledger: number } | { reusedOnChainWasm: true; wasmSha256: string };
    if (codeEntries.entries.length > 0) {
      uploadRes = { reusedOnChainWasm: true, wasmSha256: manifest.expectedWasmSha256 };
    } else {
      if (!wasmBytes) {
        throw new Error(
          `Pinned Wasm ${manifest.expectedWasmSha256} is not currently live on Testnet and ${localWasmPath} is missing; run 'stellar contract build' first.`,
        );
      }
      const uploadAcct = await server.getAccount(adminKp.publicKey());
      uploadRes = await prepareSignSubmit(
        server,
        adminKp,
        new TransactionBuilder(uploadAcct, { fee: '100000', networkPassphrase: Networks.TESTNET })
          .addMemo(Memo.none())
          .addOperation(Operation.uploadContractWasm({ wasm: wasmBytes }))
          .setTimeout(60)
          .build(),
      );
    }

    const salt = crypto.randomBytes(32);
    const vaultContractId = parseContractId(deriveContractId(adminKp.publicKey(), salt));
    const deployAcct = await server.getAccount(adminKp.publicKey());
    const deployRes = await prepareSignSubmit(
      server,
      adminKp,
      new TransactionBuilder(deployAcct, { fee: '100000', networkPassphrase: Networks.TESTNET })
        .addMemo(Memo.none())
        .addOperation(
          Operation.createCustomContract({
            address: Address.fromString(adminKp.publicKey()),
            wasmHash: Buffer.from(manifest.expectedWasmSha256, 'hex'),
            salt,
            constructorArgs: [
              Address.fromString(adminKp.publicKey()).toScVal(),
              Address.fromString(sweeperKp.publicKey()).toScVal(),
              Address.fromString(pauserKp.publicKey()).toScVal(),
            ],
          }),
        )
        .setTimeout(60)
        .build(),
    );

    const vaultContract = new Contract(vaultContractId);

    // Configure XLM SAC & Treasury allowlist on-chain
    const cfg1Acct = await server.getAccount(adminKp.publicKey());
    const cfgTokenRes = await prepareSignSubmit(
      server,
      adminKp,
      new TransactionBuilder(cfg1Acct, { fee: '100000', networkPassphrase: Networks.TESTNET })
        .addMemo(Memo.none())
        .addOperation(
          vaultContract.call(
            'set_token_config',
            Address.fromString(xlmSac).toScVal(),
            encodeTokenConfigScVal({
              enabled: true,
              maxSingleSweep: parsePositiveI128('50000000'),
              windowLedgers: 17_280,
              windowLimit: parsePositiveI128('200000000'),
            }),
          ),
        )
        .setTimeout(60)
        .build(),
    );

    const cfg2Acct = await server.getAccount(adminKp.publicKey());
    const cfgDestRes = await prepareSignSubmit(
      server,
      adminKp,
      new TransactionBuilder(cfg2Acct, { fee: '100000', networkPassphrase: Networks.TESTNET })
        .addMemo(Memo.none())
        .addOperation(
          vaultContract.call(
            'set_destination',
            Address.fromString(treasuryKp.publicKey()).toScVal(),
            xdr.ScVal.scvBool(true),
          ),
        )
        .setTimeout(60)
        .build(),
    );

    // Independently verify live on-chain Wasm hash via real JsonRpcSettlerProvider
    const liveSettlerProvider = new JsonRpcSettlerProvider({
      providerId: 'testnet-primary',
      url: TESTNET_RPC_URL,
      timeoutMs: 20_000,
    });
    const liveSettlerRpc = new FailoverSettlerRpcManager([liveSettlerProvider]);
    const wasmSnap = await liveSettlerRpc.getContractWasmHash(vaultContractId);
    assert.equal(wasmSnap.wasmHash, PINNED_WFLOW_VAULT_WASM_SHA256);

    const treasuryBalanceBefore = await readSacBalance(
      server,
      adminKp.publicKey(),
      sacContract,
      treasuryKp.publicKey(),
    );

    // 2. Provision isolated PostgreSQL 16.16 schema & register vault, token, destination, and CAP-84 W-address
    const dbEnv = loadDbEnv();
    const adminPool = createDbPool(dbEnv.DATABASE_URL);
    const schemaName = `testnet_3d3_${crypto.randomBytes(6).toString('hex')}`;
    await adminPool.query(`CREATE SCHEMA ${schemaName}`);
    const sep = dbEnv.DATABASE_URL.includes('?') ? '&' : '?';
    const schemaUrl = `${dbEnv.DATABASE_URL}${sep}options=${encodeURIComponent(`-c search_path=${schemaName}`)}`;
    const pool = createDbPool(schemaUrl);
    const logger = createDbLogger('silent');

    const indexerProvider = new JsonRpcStellarProvider({
      providerId: 'testnet-primary',
      url: TESTNET_RPC_URL,
      timeoutMs: 20_000,
    });
    const indexerRpc = new FailoverRpcManager([indexerProvider], { logger });
    const indexerConfig = loadIndexerConfig(
      {
        DATABASE_URL: schemaUrl,
        PRIMARY_RPC_URL: TESTNET_RPC_URL,
        PRIMARY_RPC_PROVIDER_ID: 'testnet-primary',
        INDEXER_POLL_INTERVAL_MS: '2000',
        INDEXER_CATCHUP_MAX_LAG_LEDGERS: '10',
        LOG_LEVEL: 'silent',
      },
      { loadDotEnv: false },
    );
    const indexerScheduler = new StreamScheduler({
      pool,
      rpcManager: indexerRpc,
      config: indexerConfig,
      logger,
    });

    try {
      await runMigrations(pool, MIGRATIONS_DIR, logger);

      const vaultId = crypto.randomUUID();
      const destId = crypto.randomUUID();
      const customerId = crypto.randomUUID();
      const depAddrId = crypto.randomUUID();
      const customerMuxedId = 9007199254741007n; // > Number.MAX_SAFE_INTEGER
      const customerWAddress = encodeWAddress(vaultContractId, customerMuxedId);

      await pool.query(
        `INSERT INTO vaults (
           vault_id, network_passphrase, contract_id, expected_wasm_hash,
           status, admin_address, sweeper_address, pauser_address, opening_ledger
         ) VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $6, $7, $8)`,
        [
          vaultId,
          Networks.TESTNET,
          vaultContractId,
          PINNED_WFLOW_VAULT_WASM_SHA256,
          adminKp.publicKey(),
          sweeperKp.publicKey(),
          pauserKp.publicKey(),
          deployRes.ledger,
        ],
      );
      await pool.query(
        `INSERT INTO vault_destinations (id, vault_id, destination_address, label, enabled)
         VALUES ($1, $2, $3, 'testnet-treasury', TRUE)`,
        [destId, vaultId, treasuryKp.publicKey()],
      );
      await pool.query(
        `INSERT INTO vault_tokens (
           id, vault_id, sac_contract_id, asset_descriptor, onboarding_ledger, opening_balance_stroops,
           max_single_sweep, window_ledgers, window_limit, min_sweep_threshold,
           sweep_enabled, index_enabled, default_destination_id
         ) VALUES ($1, $2, $3, 'native', $4, 0, 50000000, 17280, 200000000, 10000000, TRUE, TRUE, $5)`,
        [crypto.randomUUID(), vaultId, xlmSac, deployRes.ledger, destId],
      );
      await pool.query(
        `INSERT INTO customers (customer_id, external_ref, status) VALUES ($1, 'testnet-cust-3d3', 'ACTIVE')`,
        [customerId],
      );
      await pool.query(
        `INSERT INTO deposit_addresses (id, customer_id, vault_id, muxed_id, w_address, status)
         VALUES ($1, $2, $3, $4::numeric, $5, 'ACTIVE')`,
        [depAddrId, customerId, vaultId, customerMuxedId.toString(10), customerWAddress],
      );

      // 3. Send real CAP-84 W-address deposit #1 (2.5 XLM, Memo.none()) AND bare unattributed deposit (0.5 XLM)
      const dep1Acct = await server.getAccount(depositorKp.publicKey());
      const dep1Res = await prepareSignSubmit(
        server,
        depositorKp,
        new TransactionBuilder(dep1Acct, { fee: '100000', networkPassphrase: Networks.TESTNET })
          .addMemo(Memo.none())
          .addOperation(
            sacContract.call(
              'transfer',
              Address.fromString(depositorKp.publicKey()).toScVal(),
              Address.fromString(customerWAddress).toScVal(),
              nativeToScVal(25_000_000n, { type: 'i128' }),
            ),
          )
          .setTimeout(60)
          .build(),
      );

      const depBareAcct = await server.getAccount(depositorKp.publicKey());
      const depBareRes = await prepareSignSubmit(
        server,
        depositorKp,
        new TransactionBuilder(depBareAcct, { fee: '100000', networkPassphrase: Networks.TESTNET })
          .addMemo(Memo.none())
          .addOperation(
            sacContract.call(
              'transfer',
              Address.fromString(depositorKp.publicKey()).toScVal(),
              Address.fromString(vaultContractId).toScVal(),
              nativeToScVal(5_000_000n, { type: 'i128' }),
            ),
          )
          .setTimeout(60)
          .build(),
      );

      // 4. Index live events via real Phase 3C StreamScheduler
      for (let i = 0; i < 6; i += 1) {
        await indexerScheduler.runTick();
        const cnt = await pool.query<{ c: string }>(
          'SELECT COUNT(*)::text AS c FROM deposits WHERE vault_id = $1',
          [vaultId],
        );
        if (cnt.rows[0]?.c === '2') break;
        await sleep(2_000);
      }

      const indexedDeposits = await pool.query<{
        deposit_id: string;
        event_id: string;
        to_muxed_id: string | null;
        amount_stroops: string;
        classification: string;
        status: string;
      }>(
        `SELECT deposit_id, event_id, to_muxed_id::text, amount_stroops::text, classification, status
         FROM deposits WHERE vault_id = $1 ORDER BY ledger ASC, event_id ASC`,
        [vaultId],
      );
      assert.equal(indexedDeposits.rows.length, 2);
      const dep1Row = indexedDeposits.rows.find((r) => r.amount_stroops === '25000000')!;
      const depBareRow = indexedDeposits.rows.find((r) => r.amount_stroops === '5000000')!;
      assert.equal(dep1Row.to_muxed_id, customerMuxedId.toString(10));
      assert.equal(dep1Row.classification, 'ATTRIBUTED');
      assert.equal(dep1Row.status, 'CONFIRMED');
      assert.equal(depBareRow.to_muxed_id, null);
      assert.equal(depBareRow.classification, 'UNATTRIBUTED_NO_MUXED_ID');
      assert.equal(depBareRow.status, 'QUARANTINED');

      // 5. CYCLE 1: Boot real Phase 3D.3 settler service & run live indexer + SettlementScheduler end-to-end!
      const settlerEnv: NodeJS.ProcessEnv = {
        DATABASE_URL: schemaUrl,
        PRIMARY_RPC_URL: TESTNET_RPC_URL,
        PRIMARY_RPC_PROVIDER_ID: 'testnet-primary',
        SWEEPER_SECRET_KEY: sweeperKp.secret(),
        SETTLER_POLL_INTERVAL_MS: '2500',
        SETTLER_MAX_CONCURRENT_VAULTS: '2',
        SETTLER_SHUTDOWN_TIMEOUT_MS: '15000',
        SETTLER_TX_TIMEOUT_LEDGERS: '35',
        SETTLER_TX_POLL_INTERVAL_MS: '2000',
        SETTLER_TX_MAX_INLINE_POLLS: '15',
        SETTLER_MAX_INDEXER_LAG_LEDGERS: '20',
        SETTLER_MAX_FEE_STROOPS: '30000000',
        LOG_LEVEL: 'silent',
      };

      const settler1 = await startSettlerService({
        env: settlerEnv,
        loadDotEnv: false,
        autoStart: false,
        registerSignalHandlers: false,
      });

      // Run live indexer scheduler concurrently while settler executes Cycle 1 so wflow_sweep is indexed live
      indexerScheduler.start();
      let batch1Id: string;
      try {
        const tick1 = await settler1.scheduler.runTick();
        assert.equal(tick1.errors.length, 0);
        assert.equal(tick1.results.length, 1);
        const c1 = tick1.results[0]!;
        assert.equal(c1.outcome, 'SUBMITTED_AND_POLLED', `Unexpected Cycle 1 outcome: ${formatJson(c1)}`);
        batch1Id = c1.sweepBatchId;

        // If inline poll ended right before indexer caught up, run recovery tick(s) until CONFIRMED
        for (let i = 0; i < 8; i += 1) {
          const b = await getSweepBatchById(pool, batch1Id);
          if (b?.state === 'CONFIRMED') break;
          await sleep(2_500);
          await settler1.scheduler.runTick();
        }
      } finally {
        await indexerScheduler.stop();
        const shut1 = await settler1.shutdown('SIGTERM');
        assert.equal(shut1.exitCode, 0);
        assert.equal(shut1.drain.drainedCleanly, true);
      }

      const batch1 = await getSweepBatchById(pool, batch1Id);
      assert.ok(batch1);
      assert.equal(batch1.state, 'CONFIRMED');
      assert.equal(batch1.amountStroops, 25_000_000n);
      assert.ok(batch1.txHash);
      assert.ok(batch1.vaultEventId);

      // Verify on-chain Cycle 1 balances, sweep_nonce, total_swept, and sweep_record
      const sweeperAddr = parseAccountAddress(sweeperKp.publicKey());
      const balAfter1 = await liveSettlerRpc.readVaultBalance({
        sourceAccount: sweeperAddr,
        networkPassphrase: Networks.TESTNET,
        vaultContractId,
        sacContractId: xlmSac,
      });
      assert.equal(balAfter1.balanceStroops, 5_000_000n, 'Only quarantined bare 0.5 XLM must remain in vault');
      const nonceAfter1 = await liveSettlerRpc.readSweepNonce({
        sourceAccount: sweeperAddr,
        networkPassphrase: Networks.TESTNET,
        vaultContractId,
      });
      assert.equal(nonceAfter1.sweepNonce, 1n);
      const sweptAfter1 = await liveSettlerRpc.readTotalSwept({
        sourceAccount: sweeperAddr,
        networkPassphrase: Networks.TESTNET,
        vaultContractId,
        sacContractId: xlmSac,
      });
      assert.equal(sweptAfter1.totalSwept, 25_000_000n);
      const rec1 = await liveSettlerRpc.readSweepRecord({
        sourceAccount: sweeperAddr,
        networkPassphrase: Networks.TESTNET,
        vaultContractId,
        sweepId: batch1.sweepId,
      });
      assert.equal(rec1.state, 'FOUND');
      assert.equal(rec1.record.nonce, 0n);
      assert.equal(rec1.record.amount, 25_000_000n);
      assert.equal(rec1.record.destination, treasuryKp.publicKey());
      assert.equal(rec1.record.isRescue, false);

      const treasuryBalanceAfter1 = await readSacBalance(
        server,
        adminKp.publicKey(),
        sacContract,
        treasuryKp.publicKey(),
      );
      assert.equal(treasuryBalanceAfter1 - treasuryBalanceBefore, 25_000_000n);

      // Verify ZERO signed XDR or secret keys persisted anywhere in sweep_batches / sweep_attempts
      const attempts1 = await getSweepAttempts(pool, batch1Id);
      const dump1 = JSON.stringify({ batch1, attempts1 }, (_k, v) =>
        typeof v === 'bigint' ? v.toString(10) : v,
      );
      assert.equal(dump1.includes(sweeperKp.secret()), false);
      assert.equal(dump1.includes('AAAAAgAAA'), false);

      // 6. CYCLE 2 (Live Restart & Recovery Test — Nonce 1):
      // Send second CAP-84 W-address deposit (1.5 XLM), index it, PAUSE indexer so Settler #2 submits
      // and stops while batch is SUBMITTED, then index wflow_sweep and boot Settler #3 to prove recovery-first!
      const dep2Acct = await server.getAccount(depositorKp.publicKey());
      const dep2Res = await prepareSignSubmit(
        server,
        depositorKp,
        new TransactionBuilder(dep2Acct, { fee: '100000', networkPassphrase: Networks.TESTNET })
          .addMemo(Memo.none())
          .addOperation(
            sacContract.call(
              'transfer',
              Address.fromString(depositorKp.publicKey()).toScVal(),
              Address.fromString(customerWAddress).toScVal(),
              nativeToScVal(15_000_000n, { type: 'i128' }),
            ),
          )
          .setTimeout(60)
          .build(),
      );

      for (let i = 0; i < 6; i += 1) {
        await indexerScheduler.runTick();
        const cnt = await pool.query<{ c: string }>(
          'SELECT COUNT(*)::text AS c FROM deposits WHERE vault_id = $1',
          [vaultId],
        );
        if (cnt.rows[0]?.c === '3') break;
        await sleep(2_000);
      }

      // Settler Instance #2 submits nonce=1 while indexer is intentionally paused -> batch stays SUBMITTED
      const settler2 = await startSettlerService({
        env: {
          ...settlerEnv,
          SETTLER_TX_MAX_INLINE_POLLS: '3',
          SETTLER_TX_POLL_INTERVAL_MS: '1000',
        },
        loadDotEnv: false,
        autoStart: false,
        registerSignalHandlers: false,
      });
      let batch2Id: string;
      try {
        const tick2 = await settler2.scheduler.runTick();
        assert.equal(tick2.errors.length, 0);
        const c2 = tick2.results[0]!;
        assert.equal(c2.outcome, 'SUBMITTED_AND_POLLED', `Unexpected Cycle 2 outcome: ${formatJson(c2)}`);
        batch2Id = c2.sweepBatchId;
      } finally {
        const shut2 = await settler2.shutdown('SIGTERM');
        assert.equal(shut2.exitCode, 0);
        assert.equal(shut2.drain.drainedCleanly, true);
      }

      const batch2PreRestart = await getSweepBatchById(pool, batch2Id);
      assert.ok(batch2PreRestart);
      assert.equal(batch2PreRestart.state, 'SUBMITTED');

      // Now let the real Phase 3C indexer catch up and ingest live wflow_sweep (nonce 1)
      for (let i = 0; i < 12; i += 1) {
        await indexerScheduler.runTick();
        const ev = await pool.query<{ event_id: string }>(
          `SELECT event_id FROM chain_events
           WHERE vault_id = $1 AND event_type = 'wflow_sweep' AND sweep_nonce = 1`,
          [vaultId],
        );
        if (ev.rows.length === 1) break;
        await sleep(2_000);
      }

      // Settler Instance #3 (fresh process restart!) verifies clean restart convergence:
      // either Stream B already transitioned SUBMITTED -> CONFIRMED during downtime (so settler3
      // reconciles cleanly and emits DEFERRED_NO_SWEEPABLE_TOKEN with zero duplicate sweep),
      // or settler3 recovers SUBMITTED -> CONFIRMED directly via recovery-first!
      const settler3 = await startSettlerService({
        env: settlerEnv,
        loadDotEnv: false,
        autoStart: false,
        registerSignalHandlers: false,
      });
      try {
        const tick3 = await settler3.scheduler.runTick();
        assert.equal(tick3.errors.length, 0);
        const c3 = tick3.results[0]!;
        if (c3.outcome === 'RECOVERED') {
          assert.equal(c3.recovery.outcome, 'CONFIRMED');
        } else {
          assert.equal(
            c3.outcome,
            'DEFERRED_NO_SWEEPABLE_TOKEN',
            `Expected RECOVERED or DEFERRED_NO_SWEEPABLE_TOKEN after restart, got ${formatJson(c3)}`,
          );
        }
      } finally {
        const shut3 = await settler3.shutdown('SIGTERM');
        assert.equal(shut3.exitCode, 0);
        assert.equal(shut3.drain.drainedCleanly, true);
      }

      const batch2 = await getSweepBatchById(pool, batch2Id);
      assert.ok(batch2);
      assert.equal(batch2.state, 'CONFIRMED');
      assert.equal(batch2.expectedNonce, 1n);
      assert.equal(batch2.amountStroops, 15_000_000n);

      // Final on-chain & PostgreSQL invariants
      const totalBatches = await pool.query<{ c: string }>(
        'SELECT COUNT(*)::text AS c FROM sweep_batches WHERE vault_id = $1',
        [vaultId],
      );
      assert.equal(totalBatches.rows[0]?.c, '2', 'Restart recovery MUST NOT create a duplicate batch');

      const finalDeposits = await pool.query<{ amount_stroops: string; status: string }>(
        'SELECT amount_stroops::text, status FROM deposits WHERE vault_id = $1 ORDER BY ledger ASC, event_id ASC',
        [vaultId],
      );
      assert.equal(finalDeposits.rows.filter((r) => r.status === 'SWEPT').length, 2);
      assert.equal(finalDeposits.rows.filter((r) => r.status === 'QUARANTINED').length, 1);

      const finalRecon = await pool.query<{ status: string; delta_stroops: string }>(
        'SELECT status, delta_stroops::text FROM reconciliation_runs WHERE vault_id = $1 ORDER BY checked_at DESC LIMIT 1',
        [vaultId],
      );
      assert.equal(finalRecon.rows[0]?.status, 'MATCH');
      assert.equal(finalRecon.rows[0]?.delta_stroops, '0');

      const checkpoints = await pool.query<{ stream_kind: string; status: string; last_processed_ledger: string }>(
        'SELECT stream_kind, status, last_processed_ledger::text FROM indexer_checkpoints WHERE vault_id = $1 ORDER BY stream_kind',
        [vaultId],
      );
      assert.equal(checkpoints.rows.length, 2);
      assert.ok(checkpoints.rows.every((c) => c.status === 'RUNNING'));

      const treasuryBalanceAfter2 = await readSacBalance(
        server,
        adminKp.publicKey(),
        sacContract,
        treasuryKp.publicKey(),
      );
      assert.equal(treasuryBalanceAfter2 - treasuryBalanceBefore, 40_000_000n);
      const finalVaultBal = await liveSettlerRpc.readVaultBalance({
        sourceAccount: sweeperAddr,
        networkPassphrase: Networks.TESTNET,
        vaultContractId,
        sacContractId: xlmSac,
      });
      assert.equal(finalVaultBal.balanceStroops, 5_000_000n);
      const finalNonce = await liveSettlerRpc.readSweepNonce({
        sourceAccount: sweeperAddr,
        networkPassphrase: Networks.TESTNET,
        vaultContractId,
      });
      assert.equal(finalNonce.sweepNonce, 2n);
      const finalTotalSwept = await liveSettlerRpc.readTotalSwept({
        sourceAccount: sweeperAddr,
        networkPassphrase: Networks.TESTNET,
        vaultContractId,
        sacContractId: xlmSac,
      });
      assert.equal(finalTotalSwept.totalSwept, 40_000_000n);

      console.log(
        'TESTNET_E2E_EVIDENCE_JSON:',
        JSON.stringify({
          network: Networks.TESTNET,
          rpcUrl: TESTNET_RPC_URL,
          wasmSha256: wasmSnap.wasmHash,
          wasmSizeBytes: wasmBytes?.length ?? manifest.expectedWasmSizeBytes,
          vaultContractId,
          xlmSacContractId: xlmSac,
          treasuryAddress: treasuryKp.publicKey(),
          sweeperAddress: sweeperKp.publicKey(),
          customerMuxedId: customerMuxedId.toString(10),
          customerWAddress,
          transactions: {
            uploadWasm: uploadRes,
            deployVault: deployRes,
            configToken: cfgTokenRes,
            configDestination: cfgDestRes,
            deposit1Muxed25Xlm: dep1Res,
            depositBare5XlmQuarantined: depBareRes,
            sweep1Nonce0: {
              txHash: batch1.txHash,
              confirmedLedger: batch1.confirmedLedger?.toString(10) ?? null,
              vaultEventId: batch1.vaultEventId,
              sweepId: batch1.sweepId,
              amountStroops: batch1.amountStroops.toString(10),
            },
            deposit2Muxed15Xlm: dep2Res,
            sweep2Nonce1RestartRecovered: {
              txHash: batch2.txHash,
              confirmedLedger: batch2.confirmedLedger?.toString(10) ?? null,
              vaultEventId: batch2.vaultEventId,
              sweepId: batch2.sweepId,
              amountStroops: batch2.amountStroops.toString(10),
            },
          },
          balances: {
            treasuryBeforeStroops: treasuryBalanceBefore.toString(10),
            treasuryAfterSweep1Stroops: treasuryBalanceAfter1.toString(10),
            treasuryAfterSweep2Stroops: treasuryBalanceAfter2.toString(10),
            treasuryDeltaStroops: (treasuryBalanceAfter2 - treasuryBalanceBefore).toString(10),
            vaultFinalBalanceStroops: finalVaultBal.balanceStroops.toString(10),
            vaultTotalSweptStroops: finalTotalSwept.totalSwept.toString(10),
            vaultFinalSweepNonce: finalNonce.sweepNonce.toString(10),
          },
          checkpoints: checkpoints.rows,
        }),
      );
    } finally {
      await indexerScheduler.stop();
      await pool.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
      await adminPool.end();
    }
  });
});
