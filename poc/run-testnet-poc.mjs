import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
  nativeToScVal,
  rpc,
  scValToNative,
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

async function fundWithFriendbot(publicKey) {
  const url = `${TESTNET_FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`;
  const res = await fetch(url);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Friendbot funding failed (${res.status}): ${body}`);
  }
  return res.json();
}

async function submitAndConfirm(server, tx) {
  const sendResp = await server.sendTransaction(tx);
  if (sendResp.status === 'ERROR') {
    throw new Error(`sendTransaction ERROR: ${JSON.stringify(sendResp.errorResult ?? sendResp)}`);
  }
  const txHash = sendResp.hash;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const statusResp = await server.getTransaction(txHash);
    if (statusResp.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return {
        txHash,
        ledger: statusResp.ledger,
        createdAt: statusResp.createdAt,
        resultMetaXdr: statusResp.resultMetaXdr,
      };
    }
    if (statusResp.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction FAILED (${txHash}): ${JSON.stringify(statusResp.resultXdr ?? statusResp)}`);
    }
    await sleep(2000);
  }
  throw new Error(`Timed out waiting for transaction confirmation: ${txHash}`);
}

async function querySacBalance(server, xlmSacId, sourcePublicKey, targetAddress) {
  const account = await server.getAccount(sourcePublicKey);
  const sac = new Contract(xlmSacId);
  const tx = new TransactionBuilder(account, {
    fee: '100000',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(sac.call('balance', Address.fromString(targetAddress).toScVal()))
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
    throw new Error(`balance simulation failed: ${JSON.stringify(sim)}`);
  }
  return scValToNative(sim.result.retval);
}

async function buildSacTransferTx(server, { xlmSacId, senderPublicKey, destinationAddress, amountStroops }) {
  const account = await server.getAccount(senderPublicKey);
  const sac = new Contract(xlmSacId);
  return new TransactionBuilder(account, {
    fee: '100000',
    networkPassphrase: Networks.TESTNET,
  })
    .addMemo(Memo.none()) // Explicit requirement: no memo
    .addOperation(
      sac.call(
        'transfer',
        Address.fromString(senderPublicKey).toScVal(),
        Address.fromString(destinationAddress).toScVal(),
        nativeToScVal(amountStroops, { type: 'i128' }),
      ),
    )
    .setTimeout(60)
    .build();
}

async function main() {
  const server = new rpc.Server(TESTNET_RPC_URL);
  const { xlmSac, usdcSac } = getOfficialTestnetSacIds();

  console.log('=== W-Flow CAP-84 Real Stellar Testnet PoC ===');
  console.log('Node.js runtime:', process.version);
  console.log('Stellar RPC URL:', TESTNET_RPC_URL);
  console.log('Official Testnet XLM SAC:', xlmSac);
  console.log('Official Testnet USDC SAC:', usdcSac);

  // 1. Check RPC Health
  const health = await server.getHealth();
  console.log('RPC Health:', JSON.stringify(health));
  assert.equal(health.status, 'healthy', 'Testnet RPC must be healthy');

  // 2. Create and fund disposable Friendbot sender (secret kept strictly in memory)
  const senderKeypair = Keypair.random();
  const senderPublicKey = senderKeypair.publicKey();
  console.log('Disposable Testnet sender public key:', senderPublicKey);
  await fundWithFriendbot(senderPublicKey);
  console.log('Friendbot funding complete.');

  // 3. Empirical check: does a base C-address contract need to be deployed to receive SAC transfers?
  const undeployedRawHash = crypto
    .createHash('sha256')
    .update('w-flow:poc:undeployed-contract-check:v1')
    .digest();
  const undeployedContractId = StrKey.encodeContract(undeployedRawHash);
  const undeployedWAddress = encodeWAddress(undeployedContractId, 1n);

  const undeployedSimTx = await buildSacTransferTx(server, {
    xlmSacId: xlmSac,
    senderPublicKey,
    destinationAddress: undeployedWAddress,
    amountStroops: 10_000_000n,
  });
  const undeployedSim = await server.simulateTransaction(undeployedSimTx);
  const undeployedSimulationSucceeded = rpc.Api.isSimulationSuccess(undeployedSim);
  console.log('Empirical check (SAC transfer simulation to UNDEPLOYED C-address via W-address):', {
    undeployedContractId,
    undeployedWAddress,
    simulationSucceeded: undeployedSimulationSucceeded,
    error: undeployedSimulationSucceeded ? null : undeployedSim.error,
  });

  // 4. Deploy a genuine, reproducible Soroban contract on Testnet (zero Rust!) via createStellarAssetContract
  //    Using a fresh disposable Testnet asset issued by the disposable sender creates a real on-chain C... contract.
  const pocBaseAsset = new Asset('WFLOWPOC', senderPublicKey);
  const baseContractId = pocBaseAsset.contractId(Networks.TESTNET);
  console.log('Deploying real base C-address contract via Operation.createStellarAssetContract:', baseContractId);

  const deployAccount = await server.getAccount(senderPublicKey);
  const deployTxRaw = new TransactionBuilder(deployAccount, {
    fee: '100000',
    networkPassphrase: Networks.TESTNET,
  })
    .addMemo(Memo.none())
    .addOperation(Operation.createStellarAssetContract({ asset: pocBaseAsset }))
    .setTimeout(60)
    .build();

  const deployPrepared = await server.prepareTransaction(deployTxRaw);
  deployPrepared.sign(senderKeypair);
  const deployReceipt = await submitAndConfirm(server, deployPrepared);
  console.log('Base C-address deployed on Testnet:', {
    baseContractId,
    txHash: deployReceipt.txHash,
    ledger: deployReceipt.ledger,
  });

  // 5. Derive reproducible W-addresses from the deployed base C-address and unique u64 customer IDs (> 2^53)
  const customer1Id = 9007199254740993n; // Number.MAX_SAFE_INTEGER + 2
  const customer2Id = 9007199254740994n; // Number.MAX_SAFE_INTEGER + 3
  const wAddress1 = encodeWAddress(baseContractId, customer1Id);
  const wAddress2 = encodeWAddress(baseContractId, customer2Id);

  assert.deepEqual(decodeWAddress(wAddress1), { baseContractId, customerId: customer1Id });
  assert.deepEqual(decodeWAddress(wAddress2), { baseContractId, customerId: customer2Id });
  console.log('Derived W-addresses:', {
    customer1Id: customer1Id.toString(),
    wAddress1,
    customer2Id: customer2Id.toString(),
    wAddress2,
  });

  // 6. Query SAC balance before transfers
  const balanceBefore = await querySacBalance(server, xlmSac, senderPublicKey, baseContractId);
  console.log('XLM SAC balance(baseContractId) before:', balanceBefore.toString());

  // 7. Send Tx 1: genuine native XLM SAC transfer (1 XLM = 10,000,000 stroops) to wAddress1 with NO memo
  const amount1 = 10_000_000n;
  const tx1Raw = await buildSacTransferTx(server, {
    xlmSacId: xlmSac,
    senderPublicKey,
    destinationAddress: wAddress1,
    amountStroops: amount1,
  });
  assert.equal(tx1Raw.memo.type, 'none', 'Tx 1 must have Memo.none()');
  const tx1Prepared = await server.prepareTransaction(tx1Raw);
  tx1Prepared.sign(senderKeypair);
  const tx1Receipt = await submitAndConfirm(server, tx1Prepared);
  console.log('Tx 1 (W-address Customer 1) confirmed:', {
    txHash: tx1Receipt.txHash,
    ledger: tx1Receipt.ledger,
    amountStroops: amount1.toString(),
  });

  // 8. Send Tx 2: second genuine native XLM SAC transfer (0.5 XLM = 5,000,000 stroops) to wAddress2 with NO memo
  const amount2 = 5_000_000n;
  const tx2Raw = await buildSacTransferTx(server, {
    xlmSacId: xlmSac,
    senderPublicKey,
    destinationAddress: wAddress2,
    amountStroops: amount2,
  });
  assert.equal(tx2Raw.memo.type, 'none', 'Tx 2 must have Memo.none()');
  const tx2Prepared = await server.prepareTransaction(tx2Raw);
  tx2Prepared.sign(senderKeypair);
  const tx2Receipt = await submitAndConfirm(server, tx2Prepared);
  console.log('Tx 2 (W-address Customer 2) confirmed:', {
    txHash: tx2Receipt.txHash,
    ledger: tx2Receipt.ledger,
    amountStroops: amount2.toString(),
  });

  // 9. Send Tx 3 (Control): plain non-muxed transfer (0.2 XLM = 2,000,000 stroops) to base C-address with NO memo
  const amount3 = 2_000_000n;
  const tx3Raw = await buildSacTransferTx(server, {
    xlmSacId: xlmSac,
    senderPublicKey,
    destinationAddress: baseContractId,
    amountStroops: amount3,
  });
  assert.equal(tx3Raw.memo.type, 'none', 'Tx 3 must have Memo.none()');
  const tx3Prepared = await server.prepareTransaction(tx3Raw);
  tx3Prepared.sign(senderKeypair);
  const tx3Receipt = await submitAndConfirm(server, tx3Prepared);
  console.log('Tx 3 (Control plain C-address) confirmed:', {
    txHash: tx3Receipt.txHash,
    ledger: tx3Receipt.ledger,
    amountStroops: amount3.toString(),
  });

  // 10. Verify SAC balance delta on-chain
  const balanceAfter = await querySacBalance(server, xlmSac, senderPublicKey, baseContractId);
  const expectedDelta = amount1 + amount2 + amount3;
  assert.equal(balanceAfter - balanceBefore, expectedDelta, 'On-chain SAC balance delta must match total deposits');
  console.log('XLM SAC balance(baseContractId) after:', balanceAfter.toString(), 'delta:', (balanceAfter - balanceBefore).toString());

  // 11. Query Stellar RPC getEvents, decode to_muxed_id, verify customer ID match,
  //     and test duplicate event suppression + RPC cursor recovery
  const filter = buildSacTransferFilter({
    sacContractId: xlmSac,
    targetBaseContractId: baseContractId,
  });
  const state = new DepositIngestionState({
    allowedSacContractIds: [xlmSac],
    expectedBaseContractId: baseContractId,
  });

  // Pass A: Initial poll from tx1Receipt.ledger with limit=1, maxPages=1 (captures Event 1 and saves RPC cursor)
  const passA = await pollSacDeposits(server, {
    filter,
    state,
    startLedger: tx1Receipt.ledger,
    endLedger: tx3Receipt.ledger + 1,
    limit: 1,
    maxPages: 1,
    useSavedCursor: false,
  });
  assert.equal(state.deposits.length, 1, 'Pass A should ingest exactly 1 event');
  const ev1 = state.deposits[0];
  assert.equal(ev1.txHash, tx1Receipt.txHash);
  assert.equal(ev1.to, baseContractId);
  assert.equal(ev1.asset, 'native');
  assert.equal(ev1.isMuxed, true);
  assert.equal(ev1.amount, amount1);
  assert.equal(ev1.toMuxedId, customer1Id, 'Decoded to_muxed_id must match Customer 1 u64 ID');
  const savedCursorAfterEvent1 = state.lastCursor;
  assert.ok(savedCursorAfterEvent1, 'Saved RPC cursor after Event 1 must be non-empty');

  // Pass B: Duplicate event test — re-query startLedger=tx1Receipt.ledger with limit=1
  const passB = await pollSacDeposits(server, {
    filter,
    state,
    startLedger: tx1Receipt.ledger,
    endLedger: tx3Receipt.ledger + 1,
    limit: 1,
    maxPages: 1,
    useSavedCursor: false,
  });
  assert.equal(state.deposits.length, 1, 'Duplicate delivery must not double-credit');
  assert.equal(state.duplicateEventIds.length, 1, 'Exactly 1 duplicate event must be recorded');
  assert.equal(state.duplicateEventIds[0], ev1.eventId);

  // Pass C: Cursor recovery — resume purely from savedCursorAfterEvent1 (omitting startLedger/endLedger) with limit=1
  state.lastCursor = savedCursorAfterEvent1;
  const passC = await pollSacDeposits(server, {
    filter,
    state,
    endLedger: tx3Receipt.ledger + 1,
    limit: 1,
    maxPages: 10,
    useSavedCursor: true,
  });
  assert.equal(state.deposits.length, 3, 'Cursor recovery must ingest Event 2 and Event 3 with zero gaps');

  const ev2 = state.deposits[1];
  assert.equal(ev2.txHash, tx2Receipt.txHash);
  assert.equal(ev2.to, baseContractId);
  assert.equal(ev2.isMuxed, true);
  assert.equal(ev2.amount, amount2);
  assert.equal(ev2.toMuxedId, customer2Id, 'Decoded to_muxed_id must match Customer 2 u64 ID');

  const ev3 = state.deposits[2];
  assert.equal(ev3.txHash, tx3Receipt.txHash);
  assert.equal(ev3.to, baseContractId);
  assert.equal(ev3.isMuxed, false, 'Plain C-address transfer must decode as non-muxed bare i128');
  assert.equal(ev3.toMuxedId, null);
  assert.equal(ev3.amount, amount3);

  // Pass D: Full overlapping replay check — re-poll from tx1Receipt.ledger with limit=10
  const passD = await pollSacDeposits(server, {
    filter,
    state,
    startLedger: tx1Receipt.ledger,
    endLedger: tx3Receipt.ledger + 1,
    limit: 10,
    maxPages: 5,
    useSavedCursor: false,
  });
  assert.equal(state.deposits.length, 3, 'Full overlapping replay must keep exactly 3 unique deposits');
  assert.equal(state.duplicateEventIds.length, 4, 'Total duplicates across Pass B (1) + Pass D (3) must be 4');

  const summary = {
    executedAt: new Date().toISOString(),
    nodeVersion: process.version,
    rpcUrl: TESTNET_RPC_URL,
    rpcHealth: health,
    officialTestnetSacIds: { xlmSac, usdcSac },
    disposableSenderPublicKey: senderPublicKey,
    undeployedContractCheck: {
      undeployedContractId,
      undeployedWAddress,
      simulationSucceeded: undeployedSimulationSucceeded,
      error: undeployedSimulationSucceeded ? null : undeployedSim.error,
    },
    baseContractDeployment: {
      assetCode: 'WFLOWPOC',
      baseContractId,
      txHash: deployReceipt.txHash,
      ledger: deployReceipt.ledger,
      explorerUrl: `https://stellar.expert/explorer/testnet/tx/${deployReceipt.txHash}`,
    },
    balanceReconciliation: {
      beforeStroops: balanceBefore.toString(),
      afterStroops: balanceAfter.toString(),
      deltaStroops: (balanceAfter - balanceBefore).toString(),
    },
    transfers: [
      {
        label: 'Tx 1 (Muxed W-address — Customer 1)',
        customerId: customer1Id.toString(),
        wAddress: wAddress1,
        memoType: 'none',
        txHash: tx1Receipt.txHash,
        ledger: tx1Receipt.ledger,
        explorerUrl: `https://stellar.expert/explorer/testnet/tx/${tx1Receipt.txHash}`,
        decodedEvent: {
          ...ev1,
          amount: ev1.amount.toString(),
          toMuxedId: ev1.toMuxedId.toString(),
        },
      },
      {
        label: 'Tx 2 (Muxed W-address — Customer 2)',
        customerId: customer2Id.toString(),
        wAddress: wAddress2,
        memoType: 'none',
        txHash: tx2Receipt.txHash,
        ledger: tx2Receipt.ledger,
        explorerUrl: `https://stellar.expert/explorer/testnet/tx/${tx2Receipt.txHash}`,
        decodedEvent: {
          ...ev2,
          amount: ev2.amount.toString(),
          toMuxedId: ev2.toMuxedId.toString(),
        },
      },
      {
        label: 'Tx 3 (Control Plain C-address — Unmuxed)',
        customerId: null,
        wAddress: null,
        destinationAddress: baseContractId,
        memoType: 'none',
        txHash: tx3Receipt.txHash,
        ledger: tx3Receipt.ledger,
        explorerUrl: `https://stellar.expert/explorer/testnet/tx/${tx3Receipt.txHash}`,
        decodedEvent: {
          ...ev3,
          amount: ev3.amount.toString(),
          toMuxedId: null,
        },
      },
    ],
    rpcRecoveryVerification: {
      savedCursorAfterEvent1,
      passA_initialLimit1: passA.pageSummaries,
      passB_duplicateReplayLimit1: passB.pageSummaries,
      passC_cursorRecoveryLimit1: passC.pageSummaries,
      passD_fullOverlapReplay: passD.pageSummaries,
      uniqueDepositsAccepted: state.deposits.length,
      totalDuplicatesSuppressed: state.duplicateEventIds.length,
    },
  };

  console.log('\n=== POC SUMMARY JSON ===');
  console.log(JSON.stringify(summary, null, 2));
  console.log('=== ALL TESTNET POC ASSERTIONS PASSED ===');
}

main().catch((err) => {
  console.error('POC FAILED:', err);
  process.exitCode = 1;
});
