import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  Address,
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
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import {
  DepositIngestionState,
  TESTNET_FRIENDBOT_URL,
  TESTNET_RPC_URL,
  buildSacTransferFilter,
  decodeWAddress,
  encodeWAddress,
  getOfficialTestnetSacIds,
  pollSacDeposits,
} from './lib/wflow-poc.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MANIFEST_PATH = path.resolve('contracts/wflow-vault/wasm-manifest.json');

function parseCliExpectedHash(argv) {
  const idx = argv.indexOf('--expected-wasm-hash');
  if (idx !== -1 && argv[idx + 1]) {
    return argv[idx + 1].trim().toLowerCase();
  }
  return null;
}

async function fundWithFriendbot(publicKey, maxAttempts = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await fetch(`${TESTNET_FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`);
      if (res.ok) {
        return res.json();
      }
      lastErr = new Error(`Friendbot funding failed for ${publicKey} (${res.status}): ${await res.text()}`);
    } catch (err) {
      lastErr = err;
    }
    if (attempt < maxAttempts) {
      await sleep(2000 * attempt);
    }
  }
  throw lastErr;
}

async function submitAndConfirm(server, tx) {
  const sendResp = await server.sendTransaction(tx);
  if (sendResp.status === 'ERROR') {
    throw new Error(`sendTransaction ERROR: ${JSON.stringify(sendResp.errorResult ?? sendResp)}`);
  }
  const txHash = sendResp.hash;
  for (let i = 0; i < 40; i += 1) {
    const status = await server.getTransaction(txHash);
    if (status.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return {
        txHash,
        ledger: status.ledger,
        createdAt: status.createdAt,
        returnValue: status.returnValue ?? null,
      };
    }
    if (status.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction FAILED (${txHash})`);
    }
    await sleep(2000);
  }
  throw new Error(`Timed out confirming tx ${txHash}`);
}

async function submitExpectRejection(server, tx) {
  const sendResp = await server.sendTransaction(tx);
  if (sendResp.status === 'ERROR') {
    return {
      stage: 'sendTransaction',
      status: sendResp.status,
      txHash: sendResp.hash ?? null,
      errorResult: String(sendResp.errorResult?.result?.()?.switch?.()?.name ?? sendResp.errorResultXdr ?? 'ERROR'),
    };
  }
  const txHash = sendResp.hash;
  for (let i = 0; i < 40; i += 1) {
    const status = await server.getTransaction(txHash);
    if (status.status === rpc.Api.GetTransactionStatus.FAILED) {
      return {
        stage: 'getTransaction',
        status: status.status,
        txHash,
        ledger: status.ledger,
        errorResult: 'FAILED_ON_CHAIN',
      };
    }
    if (status.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new Error(`SECURITY FAILURE: unauthorized transaction unexpectedly SUCCEEDED (${txHash})`);
    }
    await sleep(2000);
  }
  throw new Error(`Timed out waiting for rejected tx ${txHash}`);
}

async function prepareSignAndSubmit(server, signerKeypair, tx) {
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(signerKeypair);
  return submitAndConfirm(server, prepared);
}

async function simulateCall(server, sourcePub, contractId, method, args = []) {
  const acct = await server.getAccount(sourcePub);
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(acct, {
    fee: '100000',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
    throw new Error(`Simulation of ${method} failed: ${JSON.stringify(sim.error ?? sim)}`);
  }
  return scValToNative(sim.result.retval);
}

function deriveContractIdFromAddress(deployerPub, saltBytes, networkPassphrase) {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: new xdr.Hash(hash(Buffer.from(networkPassphrase))),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: Address.fromString(deployerPub).toScAddress(),
          salt: Uint8Array.from(saltBytes),
        }),
      ),
    }),
  );
  return StrKey.encodeContract(hash(preimage.toXDR()));
}

function extractExecutableWasmHashHex(contractInstance) {
  const exec = contractInstance?.executable;
  if (!exec) {
    throw new Error('Missing ContractInstance executable');
  }
  const execType = exec.type?.name ?? exec.type;
  if (execType !== 'contractExecutableWasm') {
    throw new Error(`Expected contractExecutableWasm, got ${String(execType)}`);
  }
  const raw = exec.wasmHash;
  const bytes = raw instanceof Uint8Array ? raw : raw.toXDR();
  return Buffer.from(bytes).toString('hex');
}

function buildTokenConfigScVal({ enabled, maxSingleSweep, windowLedgers, windowLimit }) {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('enabled'),
      val: xdr.ScVal.scvBool(enabled),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('max_single_sweep'),
      val: nativeToScVal(maxSingleSweep, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('window_ledgers'),
      val: nativeToScVal(windowLedgers, { type: 'u32' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('window_limit'),
      val: nativeToScVal(windowLimit, { type: 'i128' }),
    }),
  ]);
}

function toScVal(item) {
  return typeof item === 'string' ? xdr.ScVal.fromXDR(item, 'base64') : item;
}

function decodeSweepEvent(event) {
  const topics = (event.topic ?? []).map((t) => scValToNative(toScVal(t)));
  const val = scValToNative(toScVal(event.value));
  return {
    eventId: event.id,
    ledger: event.ledger,
    txHash: event.txHash,
    eventName: topics[0],
    token: topics[1],
    destination: topics[2],
    sweepIdHex: Buffer.from(val.sweep_id).toString('hex'),
    amount: val.amount,
    nonce: val.nonce,
    eventLedgerField: val.ledger,
  };
}

async function main() {
  // F-1 FIX: Load independent pinned release manifest (NOT dynamically hashed from local build)
  assert.ok(fs.existsSync(MANIFEST_PATH), `Missing pinned manifest at ${MANIFEST_PATH}`);
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const pinnedWasmHashHex = (parseCliExpectedHash(process.argv.slice(2)) ?? manifest.expectedWasmSha256).toLowerCase();
  assert.match(pinnedWasmHashHex, /^[0-9a-f]{64}$/, 'Pinned expectedWasmSha256 must be a 64-char hex SHA-256');

  const wasmPath = path.resolve(manifest.wasmPath);
  assert.ok(fs.existsSync(wasmPath), `Missing compiled Wasm at ${wasmPath}; run stellar contract build first`);
  const wasmBytes = fs.readFileSync(wasmPath);
  const localWasmHashHex = crypto.createHash('sha256').update(wasmBytes).digest('hex');

  assert.equal(
    wasmBytes.length,
    manifest.expectedWasmSizeBytes,
    `Local Wasm size (${wasmBytes.length}) does not match pinned manifest (${manifest.expectedWasmSizeBytes})`,
  );
  assert.equal(
    localWasmHashHex,
    pinnedWasmHashHex,
    `PRE-UPLOAD GATE FAILURE: local Wasm SHA-256 (${localWasmHashHex}) != pinned manifest (${pinnedWasmHashHex})`,
  );

  const pinnedWasmHashBuf = Buffer.from(pinnedWasmHashHex, 'hex');
  const server = new rpc.Server(TESTNET_RPC_URL);
  const { xlmSac } = getOfficialTestnetSacIds();

  console.log('=== W-Flow Phase 2 Hardened WFlowVault Real Testnet Verification ===');
  console.log('Node runtime:', process.version);
  console.log('Pinned manifest:', MANIFEST_PATH);
  console.log('Pinned WFlowVault Wasm SHA-256:', pinnedWasmHashHex, `(${wasmBytes.length} bytes)`);
  console.log('Official Testnet XLM SAC:', xlmSac);

  const health = await server.getHealth();
  assert.equal(health.status, 'healthy', 'Testnet RPC must be healthy');
  console.log('RPC Health:', JSON.stringify(health));

  // 1. Disposable Friendbot-funded Testnet accounts strictly in memory
  const adminKp = Keypair.random();
  const sweeperKp = Keypair.random();
  const pauserKp = Keypair.random();
  const treasuryKp = Keypair.random();
  const depositorKp = Keypair.random();

  const roles = {
    admin: adminKp.publicKey(),
    sweeper: sweeperKp.publicKey(),
    pauser: pauserKp.publicKey(),
    treasury: treasuryKp.publicKey(),
    depositor: depositorKp.publicKey(),
  };
  console.log('Disposable Testnet public keys:', roles);

  for (const pub of Object.values(roles)) {
    await fundWithFriendbot(pub);
  }
  console.log('All 5 disposable Testnet accounts funded via Friendbot.');

  // 2. Upload pinned WFlowVault Wasm
  const adminAcctUpload = await server.getAccount(roles.admin);
  const uploadTx = new TransactionBuilder(adminAcctUpload, {
    fee: '100000',
    networkPassphrase: Networks.TESTNET,
  })
    .addMemo(Memo.none())
    .addOperation(Operation.uploadContractWasm({ wasm: wasmBytes }))
    .setTimeout(60)
    .build();
  const uploadReceipt = await prepareSignAndSubmit(server, adminKp, uploadTx);

  // 3. Deploy WFlowVault with atomic __constructor(admin, sweeper, pauser)
  const salt = crypto.randomBytes(32);
  const vaultContractId = deriveContractIdFromAddress(roles.admin, salt, Networks.TESTNET);

  const adminAcctDeploy = await server.getAccount(roles.admin);
  const deployTx = new TransactionBuilder(adminAcctDeploy, {
    fee: '100000',
    networkPassphrase: Networks.TESTNET,
  })
    .addMemo(Memo.none())
    .addOperation(
      Operation.createCustomContract({
        address: Address.fromString(roles.admin),
        wasmHash: pinnedWasmHashBuf,
        salt,
        constructorArgs: [
          Address.fromString(roles.admin).toScVal(),
          Address.fromString(roles.sweeper).toScVal(),
          Address.fromString(roles.pauser).toScVal(),
        ],
      }),
    )
    .setTimeout(60)
    .build();
  const deployReceipt = await prepareSignAndSubmit(server, adminKp, deployTx);

  // 4. Configure allowlisted XLM SAC and allowlisted treasury (admin-signed)
  const vaultContract = new Contract(vaultContractId);
  const adminAcctCfg1 = await server.getAccount(roles.admin);
  const cfgTokenTx = new TransactionBuilder(adminAcctCfg1, {
    fee: '100000',
    networkPassphrase: Networks.TESTNET,
  })
    .addMemo(Memo.none())
    .addOperation(
      vaultContract.call(
        'set_token_config',
        Address.fromString(xlmSac).toScVal(),
        buildTokenConfigScVal({
          enabled: true,
          maxSingleSweep: 50_000_000n,
          windowLedgers: 17_280,
          windowLimit: 100_000_000n,
        }),
      ),
    )
    .setTimeout(60)
    .build();
  const cfgTokenReceipt = await prepareSignAndSubmit(server, adminKp, cfgTokenTx);

  const adminAcctCfg2 = await server.getAccount(roles.admin);
  const cfgDestTx = new TransactionBuilder(adminAcctCfg2, {
    fee: '100000',
    networkPassphrase: Networks.TESTNET,
  })
    .addMemo(Memo.none())
    .addOperation(
      vaultContract.call(
        'set_destination',
        Address.fromString(roles.treasury).toScVal(),
        xdr.ScVal.scvBool(true),
      ),
    )
    .setTimeout(60)
    .build();
  const cfgDestReceipt = await prepareSignAndSubmit(server, adminKp, cfgDestTx);

  // 5. TIER 1 DEPLOYMENT ACTIVATION GATE
  // 5a. PRIMARY IDENTITY PROOF: Exact Wasm hash against independent pinned manifest
  const instanceKey = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(vaultContractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
  const ledgerEntries = await server.getLedgerEntries(instanceKey);
  assert.ok(ledgerEntries.entries && ledgerEntries.entries.length === 1, 'Vault ContractInstance must exist on-chain');
  const onChainWasmHashHex = extractExecutableWasmHashHex(ledgerEntries.entries[0].val.contractData.val.instance);
  assert.equal(
    onChainWasmHashHex,
    pinnedWasmHashHex,
    'PRIMARY GATE FAILURE: on-chain Wasm hash does not match independent pinned manifest',
  );
  console.log('PRIMARY GATE PASSED: local === pinned manifest === on-chain Wasm SHA-256:', onChainWasmHashHex);

  // 5b. SUPPLEMENTARY CHECK: vault_info()
  const vaultInfo = await simulateCall(server, roles.admin, vaultContractId, 'vault_info');
  const expectedNetworkIdHex = Buffer.from(hash(Buffer.from(Networks.TESTNET))).toString('hex');
  assert.equal(vaultInfo.protocol_tag, 'WFLOWVLT');
  assert.equal(vaultInfo.version, 1);
  assert.equal(Buffer.from(vaultInfo.network_id).toString('hex'), expectedNetworkIdHex);
  assert.equal(vaultInfo.admin, roles.admin);
  assert.equal(vaultInfo.sweeper, roles.sweeper);
  assert.equal(vaultInfo.pauser, roles.pauser);
  assert.equal(vaultInfo.paused, false);
  assert.equal(vaultInfo.sweep_nonce, 0n);
  assert.equal(vaultInfo.token_count, 1);
  assert.equal(vaultInfo.destination_count, 1);
  assert.equal(vaultInfo.max_allowed_tokens, 16);
  assert.equal(vaultInfo.max_allowed_destinations, 16);
  console.log('SUPPLEMENTARY CHECK PASSED: vault_info() verified.');

  // 5c. ONE-TIME ACTIVATION CANARY: Real W-address deposit -> attribution
  const customerId = 9007199254740999n; // > Number.MAX_SAFE_INTEGER
  const wAddress = encodeWAddress(vaultContractId, customerId);
  assert.deepEqual(decodeWAddress(wAddress), { baseContractId: vaultContractId, customerId });

  const depositAmount = 25_000_000n; // 2.5 XLM
  const vaultBalBeforeDeposit = await simulateCall(server, roles.admin, vaultContractId, 'vault_balance', [
    Address.fromString(xlmSac).toScVal(),
  ]);
  assert.equal(vaultBalBeforeDeposit, 0n);

  const depositorAcct = await server.getAccount(roles.depositor);
  const xlmSacContract = new Contract(xlmSac);
  const depositTx = new TransactionBuilder(depositorAcct, {
    fee: '100000',
    networkPassphrase: Networks.TESTNET,
  })
    .addMemo(Memo.none())
    .addOperation(
      xlmSacContract.call(
        'transfer',
        Address.fromString(roles.depositor).toScVal(),
        Address.fromString(wAddress).toScVal(),
        nativeToScVal(depositAmount, { type: 'i128' }),
      ),
    )
    .setTimeout(60)
    .build();
  const depositReceipt = await prepareSignAndSubmit(server, depositorKp, depositTx);

  const filter = buildSacTransferFilter({ sacContractId: xlmSac, targetBaseContractId: vaultContractId });
  const ingestionState = new DepositIngestionState({
    allowedSacContractIds: [xlmSac],
    expectedBaseContractId: vaultContractId,
  });
  await pollSacDeposits(server, {
    filter,
    state: ingestionState,
    startLedger: depositReceipt.ledger,
    endLedger: depositReceipt.ledger + 1,
    limit: 10,
    maxPages: 5,
    useSavedCursor: false,
  });
  assert.equal(ingestionState.deposits.length, 1);
  const depositEvent = ingestionState.deposits[0];
  assert.equal(depositEvent.txHash, depositReceipt.txHash);
  assert.equal(depositEvent.to, vaultContractId);
  assert.equal(depositEvent.isMuxed, true);
  assert.equal(depositEvent.toMuxedId, customerId);
  assert.equal(depositEvent.amount, depositAmount);

  // F-3 FIX (Live Testnet Unauthorized-Signer Rejection):
  // Build a sweep with valid nonce=0, valid allowlisted treasury, valid balance,
  // prepare it (so simulation succeeds and populates sweeper auth requirement),
  // then sign ONLY with depositorKp (NOT sweeperKp) and submit LIVE to Testnet!
  const unauthSweepId = crypto.createHash('sha256').update('wflow:phase2:testnet:unauth-signer').digest();
  const depositorAcctUnauth = await server.getAccount(roles.depositor);
  const unauthSweepRaw = new TransactionBuilder(depositorAcctUnauth, {
    fee: '100000',
    networkPassphrase: Networks.TESTNET,
  })
    .addMemo(Memo.none())
    .addOperation(
      vaultContract.call(
        'sweep',
        nativeToScVal(0n, { type: 'u64' }),
        xdr.ScVal.scvBytes(unauthSweepId),
        Address.fromString(xlmSac).toScVal(),
        Address.fromString(roles.treasury).toScVal(),
        nativeToScVal(1_000_000n, { type: 'i128' }),
      ),
    )
    .setTimeout(60)
    .build();
  const unauthSweepPrepared = await server.prepareTransaction(unauthSweepRaw);
  unauthSweepPrepared.sign(depositorKp); // Deliberately missing sweeperKp signature!
  const unauthSubmissionResult = await submitExpectRejection(server, unauthSweepPrepared);
  console.log('LIVE UNAUTHORIZED-SIGNER SWEEP REJECTED BY TESTNET:', unauthSubmissionResult);

  // Confirm unauthorized submission did NOT mutate nonce or vault balance
  assert.equal(await simulateCall(server, roles.admin, vaultContractId, 'sweep_nonce'), 0n);
  const vaultBalAfterDeposit = await simulateCall(server, roles.admin, vaultContractId, 'vault_balance', [
    Address.fromString(xlmSac).toScVal(),
  ]);
  assert.equal(vaultBalAfterDeposit, depositAmount);

  // Execute real authorized sweep signed by SWEEPER
  const treasuryBalBefore = await simulateCall(server, roles.admin, xlmSac, 'balance', [
    Address.fromString(roles.treasury).toScVal(),
  ]);

  const sweepIdBuf = crypto.createHash('sha256').update('wflow:phase2:testnet:canary-sweep:0').digest();
  const sweepIdHex = sweepIdBuf.toString('hex');

  const sweeperAcct = await server.getAccount(roles.sweeper);
  const sweepTx = new TransactionBuilder(sweeperAcct, {
    fee: '100000',
    networkPassphrase: Networks.TESTNET,
  })
    .addMemo(Memo.none())
    .addOperation(
      vaultContract.call(
        'sweep',
        nativeToScVal(0n, { type: 'u64' }),
        xdr.ScVal.scvBytes(sweepIdBuf),
        Address.fromString(xlmSac).toScVal(),
        Address.fromString(roles.treasury).toScVal(),
        nativeToScVal(depositAmount, { type: 'i128' }),
      ),
    )
    .setTimeout(60)
    .build();
  const sweepReceipt = await prepareSignAndSubmit(server, sweeperKp, sweepTx);

  // Verify treasury delta, vault balance == 0, accounting counters, and TTL bump helpers
  const treasuryBalAfter = await simulateCall(server, roles.admin, xlmSac, 'balance', [
    Address.fromString(roles.treasury).toScVal(),
  ]);
  const vaultBalAfterSweep = await simulateCall(server, roles.admin, vaultContractId, 'vault_balance', [
    Address.fromString(xlmSac).toScVal(),
  ]);
  const totalSweptAfter = await simulateCall(server, roles.admin, vaultContractId, 'total_swept', [
    Address.fromString(xlmSac).toScVal(),
  ]);
  const totalRescuedAfter = await simulateCall(server, roles.admin, vaultContractId, 'total_rescued', [
    Address.fromString(xlmSac).toScVal(),
  ]);
  const nonceAfterSweep = await simulateCall(server, roles.admin, vaultContractId, 'sweep_nonce');
  const bumpRecordExists = await simulateCall(server, roles.admin, vaultContractId, 'bump_sweep_record', [
    xdr.ScVal.scvBytes(sweepIdBuf),
  ]);
  assert.equal(bumpRecordExists, true, 'bump_sweep_record must confirm used sweep record exists');

  assert.equal(treasuryBalAfter - treasuryBalBefore, depositAmount);
  assert.equal(vaultBalAfterSweep, 0n);
  assert.equal(totalSweptAfter, depositAmount);
  assert.equal(totalRescuedAfter, 0n);
  assert.equal(nonceAfterSweep, 1n);

  // F-3 FIX: Fully decode and assert EVERY field of the on-chain wflow_sweep event
  const sweepEventsResp = await server.getEvents({
    startLedger: sweepReceipt.ledger,
    endLedger: sweepReceipt.ledger + 1,
    filters: [
      {
        type: 'contract',
        contractIds: [vaultContractId],
        topics: [[xdr.ScVal.scvSymbol('wflow_sweep').toXDR('base64'), '**']],
      },
    ],
    limit: 10,
  });
  assert.equal(sweepEventsResp.events?.length, 1, 'Expected exactly 1 wflow_sweep event');
  const decodedSweepEvent = decodeSweepEvent(sweepEventsResp.events[0]);
  assert.equal(decodedSweepEvent.eventName, 'wflow_sweep');
  assert.equal(decodedSweepEvent.token, xlmSac);
  assert.equal(decodedSweepEvent.destination, roles.treasury);
  assert.equal(decodedSweepEvent.sweepIdHex, sweepIdHex);
  assert.equal(decodedSweepEvent.amount, depositAmount);
  assert.equal(decodedSweepEvent.nonce, 0n);
  assert.equal(decodedSweepEvent.eventLedgerField, sweepReceipt.ledger);
  assert.equal(decodedSweepEvent.txHash, sweepReceipt.txHash);
  console.log('DECODED wflow_sweep EVENT VERIFIED:', {
    ...decodedSweepEvent,
    amount: decodedSweepEvent.amount.toString(),
    nonce: decodedSweepEvent.nonce.toString(),
  });

  // 6. Contract-level Replay & Destination Negative Checks
  async function simulateSweepExpectFail(sourcePub, expectedNonce, idBytes, destPub, amount) {
    const acct = await server.getAccount(sourcePub);
    const tx = new TransactionBuilder(acct, {
      fee: '100000',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        vaultContract.call(
          'sweep',
          nativeToScVal(expectedNonce, { type: 'u64' }),
          xdr.ScVal.scvBytes(idBytes),
          Address.fromString(xlmSac).toScVal(),
          Address.fromString(destPub).toScVal(),
          nativeToScVal(amount, { type: 'i128' }),
        ),
      )
      .setTimeout(30)
      .build();
    const sim = await server.simulateTransaction(tx);
    assert.equal(rpc.Api.isSimulationSuccess(sim), false, 'Negative sweep check MUST fail simulation');
    return String(sim.error);
  }

  const staleNonceErr = await simulateSweepExpectFail(roles.sweeper, 0n, sweepIdBuf, roles.treasury, 1_000_000n);
  assert.match(staleNonceErr, /Error\(Contract, #14\)/);

  const reusedIdErr = await simulateSweepExpectFail(roles.sweeper, 1n, sweepIdBuf, roles.treasury, 1_000_000n);
  assert.match(reusedIdErr, /Error\(Contract, #15\)/);

  const freshSweepId = crypto.createHash('sha256').update('wflow:phase2:testnet:neg-dest').digest();
  const badDestErr = await simulateSweepExpectFail(roles.sweeper, 1n, freshSweepId, roles.depositor, 1_000_000n);
  assert.match(badDestErr, /Error\(Contract, #8\)/);

  const summary = {
    executedAt: new Date().toISOString(),
    nodeVersion: process.version,
    rpcUrl: TESTNET_RPC_URL,
    manifestPath: 'contracts/wflow-vault/wasm-manifest.json',
    wasmSizeBytes: wasmBytes.length,
    pinnedManifestHashHex: pinnedWasmHashHex,
    localWasmHashHex,
    onChainWasmHashHex,
    primaryGateAllThreeMatch:
      localWasmHashHex === pinnedWasmHashHex && onChainWasmHashHex === pinnedWasmHashHex,
    vaultContractId,
    officialTestnetXlmSac: xlmSac,
    disposableRoles: roles,
    transactions: {
      uploadWasm: {
        txHash: uploadReceipt.txHash,
        ledger: uploadReceipt.ledger,
        explorerUrl: `https://stellar.expert/explorer/testnet/tx/${uploadReceipt.txHash}`,
      },
      deployVault: {
        txHash: deployReceipt.txHash,
        ledger: deployReceipt.ledger,
        explorerUrl: `https://stellar.expert/explorer/testnet/tx/${deployReceipt.txHash}`,
      },
      setTokenConfig: {
        txHash: cfgTokenReceipt.txHash,
        ledger: cfgTokenReceipt.ledger,
        explorerUrl: `https://stellar.expert/explorer/testnet/tx/${cfgTokenReceipt.txHash}`,
      },
      setDestination: {
        txHash: cfgDestReceipt.txHash,
        ledger: cfgDestReceipt.ledger,
        explorerUrl: `https://stellar.expert/explorer/testnet/tx/${cfgDestReceipt.txHash}`,
      },
      wAddressDeposit: {
        customerId: customerId.toString(),
        wAddress,
        amountStroops: depositAmount.toString(),
        memoType: 'none',
        txHash: depositReceipt.txHash,
        ledger: depositReceipt.ledger,
        eventId: depositEvent.eventId,
        decodedToMuxedId: depositEvent.toMuxedId.toString(),
        explorerUrl: `https://stellar.expert/explorer/testnet/tx/${depositReceipt.txHash}`,
      },
      authorizedSweep: {
        expectedNonce: '0',
        sweepIdHex,
        destination: roles.treasury,
        amountStroops: depositAmount.toString(),
        txHash: sweepReceipt.txHash,
        ledger: sweepReceipt.ledger,
        decodedSweepEvent: {
          ...decodedSweepEvent,
          amount: decodedSweepEvent.amount.toString(),
          nonce: decodedSweepEvent.nonce.toString(),
        },
        explorerUrl: `https://stellar.expert/explorer/testnet/tx/${sweepReceipt.txHash}`,
      },
    },
    accountingVerification: {
      vaultBalanceBeforeDeposit: vaultBalBeforeDeposit.toString(),
      vaultBalanceAfterDeposit: vaultBalAfterDeposit.toString(),
      vaultBalanceAfterSweep: vaultBalAfterSweep.toString(),
      treasuryBalanceBefore: treasuryBalBefore.toString(),
      treasuryBalanceAfter: treasuryBalAfter.toString(),
      treasuryDelta: (treasuryBalAfter - treasuryBalBefore).toString(),
      totalSwept: totalSweptAfter.toString(),
      totalRescued: totalRescuedAfter.toString(),
      sweepNonceAfter: nonceAfterSweep.toString(),
      bumpSweepRecordConfirmed: bumpRecordExists,
    },
    onChainNegativeChecks: {
      liveUnauthorizedSignerRejection: unauthSubmissionResult,
      staleNonceReplayError: staleNonceErr,
      reusedSweepIdReplayError: reusedIdErr,
      unallowlistedDestinationError: badDestErr,
    },
  };

  console.log('\n=== HARDENED PHASE 2 TESTNET VERIFICATION SUMMARY JSON ===');
  console.log(JSON.stringify(summary, null, 2));
  console.log('=== ALL HARDENED PHASE 2 TESTNET ASSERTIONS PASSED ===');
}

main().catch((err) => {
  console.error('HARDENED PHASE 2 TESTNET VERIFICATION FAILED:', err);
  process.exitCode = 1;
});
