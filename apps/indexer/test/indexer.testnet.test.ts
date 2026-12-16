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
  evaluateReconciliation,
  loadWasmManifest,
  parseContractId,
  parseHexSha256,
  parseI128,
  parseLedgerSeq,
  parseNonNegativeI128,
  parsePositiveI128,
} from '../../../packages/core/src/index.js';
import {
  createDbPool,
  discoverMonitoredStreams,
  getTokenAccountingSummary,
  loadDbEnv,
  runMigrations,
} from '../../../packages/db/src/index.js';
import { FailoverRpcManager, JsonRpcStellarProvider } from '../src/rpc-client.js';
import { backfillStreamRange, pollSingleStream } from '../src/stream-poller.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..', '..', '..');
const MIGRATIONS_DIR = path.resolve(ROOT_DIR, 'db', 'migrations');
const MANIFEST_PATH = path.resolve(ROOT_DIR, 'contracts', 'wflow-vault', 'wasm-manifest.json');
const TESTNET_RPC_URL = 'https://soroban-testnet.stellar.org';
const FRIENDBOT_URL = 'https://friendbot.stellar.org';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function fundWithFriendbot(publicKey: string): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const res = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`);
      if (res.ok) return;
      lastErr = new Error(`Friendbot ${res.status}: ${await res.text()}`);
    } catch (err) {
      lastErr = err;
    }
    await sleep(2_000 * attempt);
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
  for (let i = 0; i < 40; i += 1) {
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

describe('apps/indexer opt-in LIVE Stellar Testnet verification (Sub-Milestone 3C.5)', () => {
  it('verifies live RPC filters (4-slot SAC transfer, 1-topic wflow_pause, 3-topic wflow_sweep), DB persistence, chunked backfill, and zero-drift accounting', async () => {
    const manifest = loadWasmManifest(MANIFEST_PATH);
    const wasmBytes = fs.readFileSync(path.resolve(ROOT_DIR, manifest.wasmPath));
    const localSha = crypto.createHash('sha256').update(wasmBytes).digest('hex');
    assert.equal(localSha, manifest.expectedWasmSha256);

    const server = new rpc.Server(TESTNET_RPC_URL);
    const xlmSac = parseContractId(Asset.native().contractId(Networks.TESTNET));

    // Disposable Testnet keypairs strictly in memory (NEVER logged or written to disk)
    const adminKp = Keypair.random();
    const sweeperKp = Keypair.random();
    const pauserKp = Keypair.random();
    const treasuryKp = Keypair.random();
    const depositorKp = Keypair.random();

    for (const kp of [adminKp, sweeperKp, pauserKp, treasuryKp, depositorKp]) {
      await fundWithFriendbot(kp.publicKey());
    }

    // 1. Upload pinned Wasm + deploy WFlowVault
    const uploadAcct = await server.getAccount(adminKp.publicKey());
    const uploadRes = await prepareSignSubmit(
      server,
      adminKp,
      new TransactionBuilder(uploadAcct, { fee: '100000', networkPassphrase: Networks.TESTNET })
        .addMemo(Memo.none())
        .addOperation(Operation.uploadContractWasm({ wasm: wasmBytes }))
        .setTimeout(60)
        .build(),
    );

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
    const sacContract = new Contract(xlmSac);

    // 2. Configure XLM SAC & Treasury allowlists
    const cfg1Acct = await server.getAccount(adminKp.publicKey());
    await prepareSignSubmit(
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
    await prepareSignSubmit(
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

    // 3. Send real CAP-84 muxed W-address deposit (> 2^53) AND bare-i128 unattributed deposit
    const customerMuxedId = 9007199254740999n;
    const customerWAddress = encodeWAddress(vaultContractId, customerMuxedId);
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
            nativeToScVal(30_000_000n, { type: 'i128' }),
          ),
        )
        .setTimeout(60)
        .build(),
    );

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
            Address.fromString(vaultContractId).toScVal(),
            nativeToScVal(5_000_000n, { type: 'i128' }),
          ),
        )
        .setTimeout(60)
        .build(),
    );

    // 4. Exercise real WFlowVault::pause() (1-topic wflow_pause!), unpause(), and sweep() (3-topic wflow_sweep!)
    const pauseAcct = await server.getAccount(pauserKp.publicKey());
    const pauseRes = await prepareSignSubmit(
      server,
      pauserKp,
      new TransactionBuilder(pauseAcct, { fee: '100000', networkPassphrase: Networks.TESTNET })
        .addMemo(Memo.none())
        .addOperation(vaultContract.call('pause', Address.fromString(pauserKp.publicKey()).toScVal()))
        .setTimeout(60)
        .build(),
    );

    const unpauseAcct = await server.getAccount(adminKp.publicKey());
    const unpauseRes = await prepareSignSubmit(
      server,
      adminKp,
      new TransactionBuilder(unpauseAcct, { fee: '100000', networkPassphrase: Networks.TESTNET })
        .addMemo(Memo.none())
        .addOperation(vaultContract.call('unpause'))
        .setTimeout(60)
        .build(),
    );

    const sweepBatchId = crypto.randomUUID();
    const sweepIdHex = deriveSweepId({
      vaultContractId,
      expectedNonce: 0n,
      sweepBatchId,
    });
    const sweepAcct = await server.getAccount(sweeperKp.publicKey());
    const sweepRes = await prepareSignSubmit(
      server,
      sweeperKp,
      new TransactionBuilder(sweepAcct, { fee: '100000', networkPassphrase: Networks.TESTNET })
        .addMemo(Memo.none())
        .addOperation(
          vaultContract.call(
            'sweep',
            nativeToScVal(0n, { type: 'u64' }),
            xdr.ScVal.scvBytes(Buffer.from(sweepIdHex, 'hex')),
            Address.fromString(xlmSac).toScVal(),
            Address.fromString(treasuryKp.publicKey()).toScVal(),
            nativeToScVal(20_000_000n, { type: 'i128' }),
          ),
        )
        .setTimeout(60)
        .build(),
    );

    // 5. Index live Testnet events into an isolated PostgreSQL 16.16 schema
    const dbEnv = loadDbEnv();
    const adminPool = createDbPool(dbEnv.DATABASE_URL);
    const schemaName = `wflow_testnet_${crypto.randomBytes(5).toString('hex')}`;
    await adminPool.query(`CREATE SCHEMA ${schemaName}`);
    const pool = createDbPool(dbEnv.DATABASE_URL, { options: `-c search_path=${schemaName}` });

    try {
      await runMigrations(pool, MIGRATIONS_DIR);
      const vaultId = crypto.randomUUID();
      const customerId = crypto.randomUUID();
      const depAddrId = crypto.randomUUID();

      await pool.query(
        `INSERT INTO vaults (
           vault_id, network_passphrase, contract_id, expected_wasm_hash,
           status, admin_address, sweeper_address, pauser_address, opening_ledger
         ) VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $6, $7, $8)`,
        [
          vaultId,
          Networks.TESTNET,
          vaultContractId,
          manifest.expectedWasmSha256,
          adminKp.publicKey(),
          sweeperKp.publicKey(),
          pauserKp.publicKey(),
          String(deployRes.ledger),
        ],
      );
      await pool.query(
        `INSERT INTO vault_tokens (
           id, vault_id, sac_contract_id, asset_descriptor, onboarding_ledger,
           max_single_sweep, window_ledgers, window_limit
         ) VALUES ($1, $2, $3, 'native', $4, 50000000, 17280, 200000000)`,
        [crypto.randomUUID(), vaultId, xlmSac, String(deployRes.ledger)],
      );
      await pool.query(
        `INSERT INTO customers (customer_id, external_ref, status) VALUES ($1, 'testnet-cust-1', 'ACTIVE')`,
        [customerId],
      );
      await pool.query(
        `INSERT INTO deposit_addresses (id, vault_id, customer_id, muxed_id, w_address, status)
         VALUES ($1, $2, $3, $4::numeric, $5, 'ACTIVE')`,
        [depAddrId, vaultId, customerId, customerMuxedId.toString(10), customerWAddress],
      );

      // Pre-seed SUBMITTED sweep_batch row matching sweepIdHex to verify Stream B confirmation
      await pool.query(
        `INSERT INTO sweep_batches (
           sweep_batch_id, vault_id, sac_contract_id, destination_address,
           expected_nonce, sweep_id, amount_stroops, state, tx_hash
         ) VALUES ($1, $2, $3, $4, 0, $5, 20000000, 'SUBMITTED', $6)`,
        [sweepBatchId, vaultId, xlmSac, treasuryKp.publicKey(), sweepIdHex, sweepRes.txHash],
      );

      const streams = await discoverMonitoredStreams(pool);
      const sacStream = streams.find((s) => s.streamKind === 'SAC_TOKEN')!;
      const vaultStream = streams.find((s) => s.streamKind === 'VAULT_CONTRACT')!;

      const liveRpc = new JsonRpcStellarProvider({
        providerId: 'testnet-primary',
        url: TESTNET_RPC_URL,
        timeoutMs: 20_000,
      });
      const rpcMgr = new FailoverRpcManager([liveRpc]);

      // Poll both streams live from Testnet
      const sacPoll = await pollSingleStream(pool, rpcMgr, sacStream, {
        pageLimit: 50,
        maxPagesPerTick: 10,
        maxScanSpanLedgers: 500n,
      });
      assert.equal(sacPoll.outcome, 'POLLED');
      assert.equal(sacPoll.insertedEvents, 2);
      assert.equal(sacPoll.insertedDeposits, 2);

      // Second poll immediately at tip -> verifies empty-page cursor behavior on live Testnet RPC!
      const sacEmptyPoll = await pollSingleStream(pool, rpcMgr, sacStream, {
        pageLimit: 50,
        maxPagesPerTick: 5,
        maxScanSpanLedgers: 500n,
      });
      assert.equal(sacEmptyPoll.outcome, 'POLLED');
      assert.equal(sacEmptyPoll.insertedEvents, 0);

      const vaultPoll = await pollSingleStream(pool, rpcMgr, vaultStream, {
        pageLimit: 50,
        maxPagesPerTick: 10,
        maxScanSpanLedgers: 500n,
      });
      assert.equal(vaultPoll.outcome, 'POLLED');
      // Expect 3 vault events: pause (1-topic), unpause (1-topic), sweep (3-topic)!
      assert.equal(vaultPoll.insertedEvents, 3);

      // Also verify configurable chunked backfill replay across [deployRes.ledger, sweepRes.ledger] with chunkLedgers=2, pageLimit=1
      const bf = await backfillStreamRange(pool, rpcMgr, {
        stream: sacStream,
        fromLedger: parseLedgerSeq(BigInt(deployRes.ledger)),
        toLedger: parseLedgerSeq(BigInt(sweepRes.ledger)),
        chunkLedgers: 2n,
        pageLimit: 1,
        maxPagesPerChunk: 10,
      });
      assert.equal(bf.insertedEvents, 0); // 100% deduplicated
      assert.ok(bf.chunksProcessed >= 2);

      // Verify exact DB rows & accounting conservation (30M attributed + 5M unattributed - 20M swept = 15M on-chain)
      const summary = await getTokenAccountingSummary(pool, vaultId, xlmSac);
      assert.equal(summary.attributedIn, 30_000_000n);
      assert.equal(summary.unattributedIn, 5_000_000n);
      assert.equal(summary.sweptOut, 20_000_000n);
      assert.equal(summary.clawbackOut, 0n);

      const recon = evaluateReconciliation({
        expectedWasmHash: parseHexSha256(manifest.expectedWasmSha256),
        observedWasmHash: parseHexSha256(manifest.expectedWasmSha256),
        openingBalance: parseI128(0n),
        attributedIn: summary.attributedIn,
        unattributedIn: summary.unattributedIn,
        otherIn: summary.otherIn,
        sweptOut: summary.sweptOut,
        rescuedOut: summary.rescuedOut,
        clawbackOut: summary.clawbackOut,
        onChainBalance: parseI128(15_000_000n),
        onChainTotalSwept: parseNonNegativeI128(20_000_000n),
        onChainTotalRescued: parseNonNegativeI128(0n),
      });
      assert.equal(recon.status, 'MATCH');
      assert.equal(recon.deltaStroops, 0n);

      const vaultState = await pool.query<{ paused_on_chain: boolean }>(
        'SELECT paused_on_chain FROM vaults WHERE vault_id = $1',
        [vaultId],
      );
      assert.equal(vaultState.rows[0]?.paused_on_chain, false);

      const batchState = await pool.query<{ state: string; vault_event_id: string }>(
        'SELECT state, vault_event_id FROM sweep_batches WHERE sweep_batch_id = $1',
        [sweepBatchId],
      );
      assert.equal(batchState.rows[0]?.state, 'CONFIRMED');
      assert.ok(batchState.rows[0]?.vault_event_id);

      const indexedEvents = await pool.query<{ event_id: string; event_type: string; ledger: string; to_muxed_id: string | null }>(
        'SELECT event_id, event_type, ledger, to_muxed_id FROM chain_events ORDER BY ledger ASC, event_id ASC',
      );

      console.log('=== LIVE TESTNET 3C.5 INDEXER VERIFICATION EVIDENCE ===');
      console.log(
        JSON.stringify(
          {
            vaultContractId,
            xlmSac,
            customerWAddress,
            customerMuxedId: customerMuxedId.toString(10),
            uploadTx: uploadRes,
            deployTx: deployRes,
            muxedDepositTx: dep1Res,
            bareDepositTx: dep2Res,
            pauseTx: pauseRes,
            unpauseTx: unpauseRes,
            sweepTx: sweepRes,
            sweepIdHex,
            indexedEvents: indexedEvents.rows,
            reconciliationDelta: recon.deltaStroops.toString(10),
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
      await adminPool.end();
    }
  });
});
