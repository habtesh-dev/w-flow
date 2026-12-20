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
  xdr,
} from '@stellar/stellar-sdk';
import {
  deriveSweepId,
  encodeTokenConfigScVal,
  encodeWAddress,
  loadWasmManifest,
  parseContractId,
  parsePositiveI128,
} from '../../../packages/core/src/index.js';
import {
  SettlerConflictError,
  createDbLogger,
  createDbPool,
  findUnreconciledRescueForVault,
  getSettlementVaultById,
  loadDbEnv,
  recordAuditedRescueReconciliation,
  recordControlledOperatorVaultResume,
  runMigrations,
} from '../../../packages/db/src/index.js';
import { loadIndexerConfig } from '../../indexer/src/config.js';
import { FailoverRpcManager, JsonRpcStellarProvider } from '../../indexer/src/rpc-client.js';
import { StreamScheduler } from '../../indexer/src/scheduler.js';
import { KEEPER_PINNED_WASM_SHA256, startKeeperService } from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..', '..', '..');
const MIGRATIONS_DIR = path.resolve(ROOT_DIR, 'db', 'migrations');
const MANIFEST_PATH = path.resolve(ROOT_DIR, 'contracts', 'wflow-vault', 'wasm-manifest.json');
const TESTNET_RPC_URL = 'https://soroban-testnet.stellar.org';
const FRIENDBOT_URL = 'https://friendbot.stellar.org';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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
  if (!funded) throw lastErr;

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

describe('apps/keeper opt-in LIVE Stellar Testnet verification (Phase 3E)', () => {
  it('verifies live on-chain Wasm/accounting reconciliation, out-of-band rescue halt detection, no auto-resume, and controlled audited operator recovery', async () => {
    const manifest = loadWasmManifest(MANIFEST_PATH);
    const wasmBytes = fs.readFileSync(path.resolve(ROOT_DIR, manifest.wasmPath));
    const localSha = crypto.createHash('sha256').update(wasmBytes).digest('hex');
    assert.equal(localSha, manifest.expectedWasmSha256);
    assert.equal(localSha, KEEPER_PINNED_WASM_SHA256);

    const server = new rpc.Server(TESTNET_RPC_URL);
    const xlmSac = parseContractId(Asset.native().contractId(Networks.TESTNET));
    const sacContract = new Contract(xlmSac);

    // Disposable in-memory Testnet accounts only (zero secrets saved or passed to Keeper!)
    const adminKp = Keypair.random();
    const sweeperKp = Keypair.random();
    const pauserKp = Keypair.random();
    const treasuryKp = Keypair.random();
    const depositorKp = Keypair.random();
    for (const kp of [adminKp, sweeperKp, pauserKp, treasuryKp, depositorKp]) {
      await fundWithFriendbot(server, kp.publicKey());
    }

    // 1. Upload & instantiate pinned WFlowVault v1 on Testnet
    const uploadRes = await prepareSignSubmit(
      server,
      adminKp,
      new TransactionBuilder(await server.getAccount(adminKp.publicKey()), {
        fee: '100000',
        networkPassphrase: Networks.TESTNET,
      })
        .addMemo(Memo.none())
        .addOperation(Operation.uploadContractWasm({ wasm: wasmBytes }))
        .setTimeout(60)
        .build(),
    );

    const salt = crypto.randomBytes(32);
    const vaultContractId = parseContractId(deriveContractId(adminKp.publicKey(), salt));
    const deployRes = await prepareSignSubmit(
      server,
      adminKp,
      new TransactionBuilder(await server.getAccount(adminKp.publicKey()), {
        fee: '100000',
        networkPassphrase: Networks.TESTNET,
      })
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
    await prepareSignSubmit(
      server,
      adminKp,
      new TransactionBuilder(await server.getAccount(adminKp.publicKey()), {
        fee: '100000',
        networkPassphrase: Networks.TESTNET,
      })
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
    await prepareSignSubmit(
      server,
      adminKp,
      new TransactionBuilder(await server.getAccount(adminKp.publicKey()), {
        fee: '100000',
        networkPassphrase: Networks.TESTNET,
      })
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

    // 2. Provision isolated PostgreSQL 16.16 schema & run Phase 3C indexer + Phase 3E read-only Keeper
    const dbEnv = loadDbEnv();
    const adminPool = createDbPool(dbEnv.DATABASE_URL);
    const schemaName = `testnet_3e_${crypto.randomBytes(6).toString('hex')}`;
    await adminPool.query(`CREATE SCHEMA ${schemaName}`);
    const sep = dbEnv.DATABASE_URL.includes('?') ? '&' : '?';
    const schemaUrl = `${dbEnv.DATABASE_URL}${sep}options=${encodeURIComponent(`-c search_path=${schemaName}`)}`;
    const pool = createDbPool(schemaUrl);
    const logger = createDbLogger('silent');

    const indexerRpc = new FailoverRpcManager(
      [
        new JsonRpcStellarProvider({
          providerId: 'testnet-primary',
          url: TESTNET_RPC_URL,
          timeoutMs: 20_000,
        }),
      ],
      { logger },
    );
    const indexerScheduler = new StreamScheduler({
      pool,
      rpcManager: indexerRpc,
      config: loadIndexerConfig(
        {
          DATABASE_URL: schemaUrl,
          PRIMARY_RPC_URL: TESTNET_RPC_URL,
          PRIMARY_RPC_PROVIDER_ID: 'testnet-primary',
          LOG_LEVEL: 'silent',
        },
        { loadDotEnv: false },
      ),
      logger,
    });

    const keeperHandle = await startKeeperService({
      env: {
        DATABASE_URL: schemaUrl,
        PRIMARY_RPC_URL: TESTNET_RPC_URL,
        PRIMARY_RPC_PROVIDER_ID: 'testnet-primary',
        KEEPER_MAX_INDEXER_LAG_LEDGERS: '20',
        LOG_LEVEL: 'silent',
      },
      loadDotEnv: false,
      skipMigrationCheck: true, // We run migrations immediately below before starting ticks
      autoStart: false,
      registerSignalHandlers: false,
    });

    try {
      await runMigrations(pool, MIGRATIONS_DIR, logger);

      const vaultId = crypto.randomUUID();
      const destId = crypto.randomUUID();
      const customerId = crypto.randomUUID();
      const depAddrId = crypto.randomUUID();
      const muxedId = 9007199254741019n;
      const wAddress = encodeWAddress(vaultContractId, muxedId);

      await pool.query(
        `INSERT INTO vaults (
           vault_id, network_passphrase, contract_id, expected_wasm_hash,
           status, admin_address, sweeper_address, pauser_address, opening_ledger
         ) VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $6, $7, $8)`,
        [
          vaultId,
          Networks.TESTNET,
          vaultContractId,
          KEEPER_PINNED_WASM_SHA256,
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
        `INSERT INTO customers (customer_id, external_ref, status) VALUES ($1, 'testnet-cust-3e', 'ACTIVE')`,
        [customerId],
      );
      await pool.query(
        `INSERT INTO deposit_addresses (id, customer_id, vault_id, muxed_id, w_address, status)
         VALUES ($1, $2, $3, $4::numeric, $5, 'ACTIVE')`,
        [depAddrId, customerId, vaultId, muxedId.toString(10), wAddress],
      );

      // 3. Real CAP-84 W-address deposit (2.0 XLM) -> Indexer -> Keeper verifies HEALTHY + MATCH (delta=0)!
      const depRes = await prepareSignSubmit(
        server,
        depositorKp,
        new TransactionBuilder(await server.getAccount(depositorKp.publicKey()), {
          fee: '100000',
          networkPassphrase: Networks.TESTNET,
        })
          .addMemo(Memo.none())
          .addOperation(
            sacContract.call(
              'transfer',
              Address.fromString(depositorKp.publicKey()).toScVal(),
              Address.fromString(wAddress).toScVal(),
              nativeToScVal(20_000_000n, { type: 'i128' }),
            ),
          )
          .setTimeout(60)
          .build(),
      );

      for (let i = 0; i < 6; i += 1) {
        await indexerScheduler.runTick();
        const c = (
          await pool.query<{ c: string }>('SELECT COUNT(*)::text AS c FROM deposits WHERE vault_id = $1', [
            vaultId,
          ])
        ).rows[0]?.c;
        if (c === '1') break;
        await sleep(2_000);
      }

      const tickHealthy = await keeperHandle.scheduler.runTick();
      assert.equal(tickHealthy.errors.length, 0);
      const repHealthy = tickHealthy.reports[0]!;
      assert.equal(repHealthy.overallHealth, 'HEALTHY');
      assert.equal(repHealthy.observedWasmHash, KEEPER_PINNED_WASM_SHA256);
      assert.equal(repHealthy.reconciliationStatus, 'MATCH');
      assert.equal(repHealthy.tokenReconciliations[0]?.deltaStroops, '0');
      assert.equal(repHealthy.eligibility?.canIssueWAddress, true);
      assert.equal(repHealthy.eligibility?.canCreateNewSweep, true);

      // 4. Out-of-band Admin rescue_token (0.5 XLM) on live Testnet!
      const rescueSweepId = deriveSweepId({
        vaultContractId,
        expectedNonce: 0n,
        sweepBatchId: `testnet-rescue-${crypto.randomUUID()}`,
      });
      const rescueRes = await prepareSignSubmit(
        server,
        adminKp,
        new TransactionBuilder(await server.getAccount(adminKp.publicKey()), {
          fee: '100000',
          networkPassphrase: Networks.TESTNET,
        })
          .addMemo(Memo.none())
          .addOperation(
            vaultContract.call(
              'rescue_token',
              nativeToScVal(0n, { type: 'u64' }),
              xdr.ScVal.scvBytes(Buffer.from(rescueSweepId, 'hex')),
              Address.fromString(xlmSac).toScVal(),
              Address.fromString(treasuryKp.publicKey()).toScVal(),
              nativeToScVal(5_000_000n, { type: 'i128' }),
            ),
          )
          .setTimeout(60)
          .build(),
      );

      // 5. Keeper tick BEFORE indexer catches up detects live on-chain rescue & halts fail-closed!
      const tickRescuePreIdx = await keeperHandle.scheduler.runTick();
      const repRescuePreIdx = tickRescuePreIdx.reports[0]!;
      assert.equal(repRescuePreIdx.vaultStatus, 'HALTED');
      assert.equal(repRescuePreIdx.haltReason, 'OUT_OF_BAND_RESCUE_RECONCILIATION_REQUIRED');
      assert.ok(repRescuePreIdx.alerts.some((a) => a.code === 'ONCHAIN_RESCUE_EXCEEDS_DB'));

      // 6. Indexer catches up and ingests real wflow_rescue event -> Keeper reconciles MATCH yet NEVER auto-resumes!
      for (let i = 0; i < 8; i += 1) {
        await indexerScheduler.runTick();
        const found = await findUnreconciledRescueForVault(pool, vaultId);
        if (found?.sweepBatchId) break;
        await sleep(2_000);
      }
      const unreconciled = await findUnreconciledRescueForVault(pool, vaultId);
      assert.ok(unreconciled?.sweepBatchId);

      const tickRescuePostIdx = await keeperHandle.scheduler.runTick();
      const repRescuePostIdx = tickRescuePostIdx.reports[0]!;
      assert.equal(repRescuePostIdx.reconciliationStatus, 'MATCH');
      assert.equal(repRescuePostIdx.vaultStatus, 'HALTED'); // NEVER auto-resumes!
      const matchRunId = repRescuePostIdx.tokenReconciliations[0]!.runId!;

      // 7. Controlled operator resume rejects before rescue clearance, then succeeds after audited clearance!
      const client = await pool.connect();
      try {
        await assert.rejects(
          () =>
            recordControlledOperatorVaultResume(client, {
              vaultId,
              operatorId: 'op-testnet-3e',
              reason: 'Should fail before rescue clearance',
              reconciliationRunId: matchRunId,
            }),
          SettlerConflictError,
        );
        await recordAuditedRescueReconciliation(client, {
          vaultId,
          sweepBatchId: unreconciled.sweepBatchId,
          operatorId: 'op-testnet-3e',
          note: 'Audited live Testnet rescue of 5,000,000 stroops',
          reconciliationRunId: matchRunId,
          evidence: { rescueTxHash: rescueRes.txHash },
        });
        const resumed = await recordControlledOperatorVaultResume(client, {
          vaultId,
          operatorId: 'op-testnet-3e',
          reason: 'Rescue audited and zero-delta reconciliation verified',
          reconciliationRunId: matchRunId,
        });
        assert.equal(resumed.newStatus, 'ACTIVE');
      } finally {
        client.release();
      }

      // 8. Final Keeper tick confirms vault is back to HEALTHY + MATCH (15M vault balance, 5M rescued)
      const tickFinal = await keeperHandle.scheduler.runTick();
      const repFinal = tickFinal.reports[0]!;
      assert.equal(repFinal.overallHealth, 'HEALTHY');
      assert.equal(repFinal.reconciliationStatus, 'MATCH');
      assert.equal(repFinal.tokenReconciliations[0]?.onChainBalanceStroops, '15000000');
      assert.equal(repFinal.tokenReconciliations[0]?.onChainTotalRescuedStroops, '5000000');
      assert.equal((await getSettlementVaultById(pool, vaultId))?.status, 'ACTIVE');

      console.log(
        'KEEPER_TESTNET_EVIDENCE_JSON:',
        JSON.stringify({
          network: Networks.TESTNET,
          rpcUrl: TESTNET_RPC_URL,
          wasmSha256: repFinal.observedWasmHash,
          vaultContractId,
          xlmSacContractId: xlmSac,
          customerMuxedId: muxedId.toString(10),
          customerWAddress: wAddress,
          transactions: {
            uploadWasm: uploadRes,
            deployVault: deployRes,
            deposit20Xlm: depRes,
            adminRescue5Xlm: rescueRes,
          },
          finalReconciliation: repFinal.tokenReconciliations[0],
        }),
      );
    } finally {
      await keeperHandle.shutdown('SIGTERM');
      await indexerScheduler.stop();
      await pool.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
      await adminPool.end();
    }
  });
});
