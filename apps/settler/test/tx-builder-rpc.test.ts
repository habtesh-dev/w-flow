import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { describe, it } from 'node:test';
import {
  Address,
  Keypair,
  Networks,
  SorobanDataBuilder,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import {
  VaultErrorCode,
  deriveSweepId,
  parseAccountAddress,
  parseContractId,
  parseHexSha256,
  parseLedgerSeq,
  parsePositiveI128,
  parseStellarAddress,
  parseU64,
} from '../../../packages/core/src/index.js';
import {
  FailoverSettlerRpcManager,
  JsonRpcSettlerProvider,
  type SettlerRpcProvider,
  SettlerRpcArchivalError,
  SettlerRpcProtocolError,
  SettlerRpcTransientError,
  buildAndSimulateSweepTransaction,
  extractVaultErrorCodeFromMessage,
} from '../src/index.js';

const VAULT_C = parseContractId('CABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34HS3K');
const SAC_C = parseContractId('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');
const TESTNET = Networks.TESTNET;
const WASM_HASH = parseHexSha256('528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003');

function makeSuccessSimResponse(
  minResourceFee = '150000',
  latestLedger = 1010,
  retval: xdr.ScVal = nativeToScVal(0n, { type: 'u64' }),
): rpc.Api.SimulateTransactionSuccessResponse {
  const sorobanData = new SorobanDataBuilder()
    .setResources(100_000, 1_000, 1_000)
    .setResourceFee(minResourceFee)
    .build();
  const parsed = rpc.parseRawSimulation({
    id: 'sim-1',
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

function makeRestoreRawSimulation(latestLedger = 1010): rpc.Api.RawSimulateTransactionResponse {
  const sorobanData = new SorobanDataBuilder()
    .setResources(100_000, 1_000, 1_000)
    .setResourceFee('150000')
    .build();
  const restoreData = new SorobanDataBuilder()
    .setReadWrite([
      xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: Address.fromString(VAULT_C).toScAddress(),
          key: xdr.ScVal.scvLedgerKeyContractInstance(),
          durability: xdr.ContractDataDurability.persistent,
        }),
      ),
    ])
    .setResources(50_000, 500, 500)
    .setResourceFee('50000')
    .build();
  return {
    id: 'sim-restore',
    latestLedger,
    minResourceFee: '150000',
    transactionData: sorobanData.toXDR('base64'),
    results: [{ xdr: nativeToScVal(0n, { type: 'u64' }).toXDR('base64'), auth: [] }],
    restorePreamble: {
      minResourceFee: '50000',
      transactionData: restoreData.toXDR('base64'),
    },
  };
}

async function startMockJsonRpcServer(
  handler: (body: { method: string; params?: Record<string, unknown> }, reqIndex: number) => {
    statusCode?: number;
    delayMs?: number;
    payload: unknown;
  },
): Promise<{ url: string; close: () => Promise<void> }> {
  let reqIndex = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const idx = reqIndex;
      reqIndex += 1;
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        method: string;
        params?: Record<string, unknown>;
      };
      const out = handler(parsed, idx);
      const send = () => {
        res.statusCode = out.statusCode ?? 200;
        res.setHeader('content-type', 'application/json');
        res.end(typeof out.payload === 'string' ? out.payload : JSON.stringify(out.payload));
      };
      if (out.delayMs && out.delayMs > 0) {
        setTimeout(send, out.delayMs);
      } else {
        send();
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock HTTP server');
  }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('apps/settler tx-builder & explicit simulation / archival restoration gate', () => {
  it('assembles WFlowVault::sweep preserving CAP-21 LedgerBounds and u64 > MAX_SAFE_INTEGER nonce', async () => {
    const sweeperPub = parseAccountAddress(Keypair.random().publicKey());
    const destPub = parseStellarAddress(Keypair.random().publicKey());
    const batchId = crypto.randomUUID();
    const expectedNonce = parseU64('9007199254740999');
    const sweepId = deriveSweepId({ vaultContractId: VAULT_C, expectedNonce, sweepBatchId: batchId });
    const simSuccess = makeSuccessSimResponse('150000', 1010);

    const mockProvider: SettlerRpcProvider = {
      providerId: 'mock-1',
      getHealth: async () => ({
        providerId: 'mock-1',
        status: 'healthy',
        oldestLedger: parseLedgerSeq('900'),
        latestLedger: parseLedgerSeq('1010'),
        ledgerRetentionWindow: 120_960,
      }),
      getAccount: async (accountId) => ({
        providerId: 'mock-1',
        accountId,
        sequence: '55',
        latestLedger: parseLedgerSeq('1010'),
      }),
      getContractWasmHash: async () => ({
        providerId: 'mock-1',
        wasmHash: WASM_HASH,
        latestLedger: parseLedgerSeq('1010'),
      }),
      simulateTransaction: async () => ({
        kind: 'SUCCESS',
        providerId: 'mock-1',
        rawResponse: simSuccess,
        minResourceFeeStroops: parseU64('150000'),
        latestLedger: parseLedgerSeq('1010'),
        returnValueXdr: nativeToScVal(expectedNonce, { type: 'u64' }).toXDR('base64'),
      }),
      sendTransaction: async () => {
        throw new Error('unused');
      },
      getTransaction: async () => {
        throw new Error('unused');
      },
    };

    const mgr = new FailoverSettlerRpcManager([mockProvider]);
    const res = await buildAndSimulateSweepTransaction(mgr, {
      sourceAccount: sweeperPub,
      sourceAccountSeq: '55',
      networkPassphrase: TESTNET,
      vaultContractId: VAULT_C,
      sweepBatchId: batchId,
      expectedNonce,
      sweepId,
      sacContractId: SAC_C,
      destinationAddress: destPub,
      amountStroops: parsePositiveI128('50000000'),
      timeoutLedger: parseLedgerSeq('1034'),
      maxFeeStroops: parseU64('1000000'),
    });

    assert.equal(res.kind, 'READY_TO_SIGN');
    assert.equal(res.timeoutLedger, 1034n);
    assert.ok(res.feeStroops <= 1_000_000n);
    const parsed = TransactionBuilder.fromXDR(res.preparedTransactionXdr, TESTNET);
    assert.equal('innerTransaction' in parsed, false);
    if (!('innerTransaction' in parsed)) {
      assert.equal(parsed.ledgerBounds?.minLedger, 0);
      assert.equal(parsed.ledgerBounds?.maxLedger, 1034);
      assert.equal(parsed.memo.type, 'none');
    }
  });

  it('rejects Api.isSimulationRestore (restorePreamble) fail-closed BEFORE assembly and aborts on fee cap or VaultError', async () => {
    const sweeperPub = parseAccountAddress(Keypair.random().publicKey());
    const destPub = parseStellarAddress(Keypair.random().publicKey());
    const batchId = crypto.randomUUID();
    const expectedNonce = parseU64('5');
    const sweepId = deriveSweepId({ vaultContractId: VAULT_C, expectedNonce, sweepBatchId: batchId });

    // 1. Live JSON-RPC parseRawSimulation -> RESTORE_REQUIRED (strictly BEFORE isSimulationSuccess!)
    const srv = await startMockJsonRpcServer(() => ({
      payload: { jsonrpc: '2.0', id: 1, result: makeRestoreRawSimulation(1020) },
    }));
    try {
      const provider = new JsonRpcSettlerProvider({
        providerId: 'restore-rpc',
        url: srv.url,
        timeoutMs: 2_000,
      });
      const mgr = new FailoverSettlerRpcManager([provider]);
      const res = await buildAndSimulateSweepTransaction(mgr, {
        sourceAccount: sweeperPub,
        sourceAccountSeq: '10',
        networkPassphrase: TESTNET,
        vaultContractId: VAULT_C,
        sweepBatchId: batchId,
        expectedNonce,
        sweepId,
        sacContractId: SAC_C,
        destinationAddress: destPub,
        amountStroops: parsePositiveI128('1000000'),
        timeoutLedger: parseLedgerSeq('1044'),
        maxFeeStroops: parseU64('1000000'),
      });
      assert.equal(res.kind, 'RESTORE_REQUIRED');
      assert.ok(res.restoreLedgerKeys.length >= 1);

      // Read-only sweep_record() on RESTORE_REQUIRED MUST throw SettlerRpcArchivalError (NEVER CLEAN_NONE!)
      await assert.rejects(
        () =>
          mgr.readSweepRecord({
            sourceAccount: sweeperPub,
            networkPassphrase: TESTNET,
            vaultContractId: VAULT_C,
            sweepId,
          }),
        SettlerRpcArchivalError,
      );
    } finally {
      await srv.close();
    }

    // 2. Fee exceeding cap rejected before signing
    const highFeeSim = makeSuccessSimResponse('2000000', 1020);
    const highFeeProvider: SettlerRpcProvider = {
      providerId: 'high-fee',
      getHealth: async () => {
        throw new Error('unused');
      },
      getAccount: async () => {
        throw new Error('unused');
      },
      getContractWasmHash: async () => {
        throw new Error('unused');
      },
      simulateTransaction: async () => ({
        kind: 'SUCCESS',
        providerId: 'high-fee',
        rawResponse: highFeeSim,
        minResourceFeeStroops: parseU64('2000000'),
        latestLedger: parseLedgerSeq('1020'),
        returnValueXdr: null,
      }),
      sendTransaction: async () => {
        throw new Error('unused');
      },
      getTransaction: async () => {
        throw new Error('unused');
      },
    };
    const feeRes = await buildAndSimulateSweepTransaction(
      new FailoverSettlerRpcManager([highFeeProvider]),
      {
        sourceAccount: sweeperPub,
        sourceAccountSeq: '10',
        networkPassphrase: TESTNET,
        vaultContractId: VAULT_C,
        sweepBatchId: batchId,
        expectedNonce,
        sweepId,
        sacContractId: SAC_C,
        destinationAddress: destPub,
        amountStroops: parsePositiveI128('1000000'),
        timeoutLedger: parseLedgerSeq('1044'),
        maxFeeStroops: parseU64('500000'),
      },
    );
    assert.equal(feeRes.kind, 'FEE_EXCEEDS_CAP');

    // 3. VaultError code extraction from simulation errors
    assert.equal(
      extractVaultErrorCodeFromMessage('HostError: Error(Contract, #4) VaultPaused'),
      VaultErrorCode.VaultPaused,
    );
    assert.equal(
      extractVaultErrorCodeFromMessage('HostError: Error(Contract, #13)'),
      VaultErrorCode.ExceedsWindowLimit,
    );
    assert.equal(
      extractVaultErrorCodeFromMessage('HostError: Error(Contract, #14)'),
      VaultErrorCode.InvalidNonce,
    );
    assert.equal(extractVaultErrorCodeFromMessage('HostError: Error(Contract, #999)'), null);
  });
});

describe('apps/settler JsonRpcSettlerProvider & FailoverSettlerRpcManager error/disagreement handling', () => {
  it('retries HTTP 503, fails over to Secondary, aborts on timeout, and rejects malformed JSON-RPC without coercion', async () => {
    const primarySrv = await startMockJsonRpcServer((_body, idx) => {
      if (idx === 0) {
        return { statusCode: 503, payload: { error: 'overloaded' } };
      }
      return { statusCode: 400, payload: { error: 'bad request' } };
    });
    const secondarySrv = await startMockJsonRpcServer(() => ({
      payload: {
        jsonrpc: '2.0',
        id: 1,
        result: { status: 'healthy', oldestLedger: 900, latestLedger: 1050, ledgerRetentionWindow: 120960 },
      },
    }));
    const slowSrv = await startMockJsonRpcServer(() => ({
      delayMs: 300,
      payload: { jsonrpc: '2.0', id: 1, result: { status: 'healthy', oldestLedger: 900, latestLedger: 1050 } },
    }));
    const malformedSrv = await startMockJsonRpcServer(() => ({
      payload: { jsonrpc: '2.0', id: 1, result: { status: 'NOT_FOUND' } }, // missing latestLedger!
    }));

    try {
      const p1 = new JsonRpcSettlerProvider({ providerId: 'primary', url: primarySrv.url, timeoutMs: 1_000 });
      const p2 = new JsonRpcSettlerProvider({ providerId: 'secondary', url: secondarySrv.url, timeoutMs: 1_000 });
      const mgr = new FailoverSettlerRpcManager([p1, p2], { maxTransientRetries: 1, retryBaseMs: 10 });
      const h = await mgr.getHealth();
      assert.equal(h.providerId, 'secondary');
      assert.equal(h.latestLedger, 1050n);

      const slowProvider = new JsonRpcSettlerProvider({ providerId: 'slow', url: slowSrv.url, timeoutMs: 60 });
      await assert.rejects(() => slowProvider.getHealth(), SettlerRpcTransientError);

      const badProvider = new JsonRpcSettlerProvider({
        providerId: 'malformed',
        url: malformedSrv.url,
        timeoutMs: 1_000,
      });
      await assert.rejects(
        () => badProvider.getTransaction(parseHexSha256('aa'.repeat(32))),
        SettlerRpcProtocolError,
      );
    } finally {
      await Promise.all([primarySrv.close(), secondarySrv.close(), slowSrv.close(), malformedSrv.close()]);
    }
  });

  it('detects Primary vs Secondary disagreement past timeoutLedger+2 in queryConsensusRecoveryState', async () => {
    const sweeperPub = parseAccountAddress(Keypair.random().publicKey());
    const txHash = parseHexSha256('ab'.repeat(32));
    const sweepId = parseHexSha256('cd'.repeat(32));

    const makeRecoveryProvider = (
      providerId: string,
      txStatus: 'NOT_FOUND' | 'FAILED',
      nonce: bigint,
      latestLedger: bigint,
    ): SettlerRpcProvider => ({
      providerId,
      getHealth: async () => ({
        providerId,
        status: 'healthy',
        oldestLedger: parseLedgerSeq('900'),
        latestLedger: parseLedgerSeq(latestLedger),
        ledgerRetentionWindow: 120_960,
      }),
      getAccount: async (accountId) => ({
        providerId,
        accountId,
        sequence: '10',
        latestLedger: parseLedgerSeq(latestLedger),
      }),
      getContractWasmHash: async () => ({
        providerId,
        wasmHash: WASM_HASH,
        latestLedger: parseLedgerSeq(latestLedger),
      }),
      simulateTransaction: async (txXdr) => {
        const parsed = TransactionBuilder.fromXDR(txXdr, TESTNET);
        const op = !('innerTransaction' in parsed) ? parsed.operations[0] : undefined;
        const fn =
          op && op.type === 'invokeHostFunction' && op.func.type === 'hostFunctionTypeInvokeContract'
            ? String(op.func.invokeContract.functionName)
            : '';
        const retval =
          fn === 'sweep_nonce' ? nativeToScVal(nonce, { type: 'u64' }) : xdr.ScVal.scvVoid();
        return {
          kind: 'SUCCESS',
          providerId,
          rawResponse: makeSuccessSimResponse('100000', Number(latestLedger), retval),
          minResourceFeeStroops: parseU64('100000'),
          latestLedger: parseLedgerSeq(latestLedger),
          returnValueXdr: retval.toXDR('base64'),
        };
      },
      sendTransaction: async () => {
        throw new Error('unused');
      },
      getTransaction: async () =>
        txStatus === 'FAILED'
          ? {
              status: 'FAILED',
              providerId,
              ledger: parseLedgerSeq('1020'),
              latestLedger: parseLedgerSeq(latestLedger),
              oldestLedger: parseLedgerSeq('900'),
              resultXdr: null,
              vaultErrorCode: null,
            }
          : {
              status: 'NOT_FOUND',
              providerId,
              latestLedger: parseLedgerSeq(latestLedger),
              oldestLedger: parseLedgerSeq('900'),
            },
    });

    const mgr = new FailoverSettlerRpcManager([
      makeRecoveryProvider('primary', 'NOT_FOUND', 0n, 1050n),
      makeRecoveryProvider('secondary', 'NOT_FOUND', 1n, 1050n), // disagrees on nonce!
    ]);

    const probe = await mgr.queryConsensusRecoveryState({
      sourceAccount: sweeperPub,
      networkPassphrase: TESTNET,
      vaultContractId: VAULT_C,
      txHash,
      sweepId,
      timeoutLedger: parseLedgerSeq('1040'),
    });
    assert.equal(probe.kind, 'PROVIDER_DISAGREEMENT');
  });

  it('R-01 & R-02 regression: rejects pre-expiry/straddling FOUND vs CLEAN_NONE conflicts, uses min ledger across sub-queries & providers, tracks degraded consensus, and executes zero hidden sendTransaction retries', async () => {
    const sweeperPub = parseAccountAddress(Keypair.random().publicKey());
    const destPub = parseStellarAddress(Keypair.random().publicKey());
    const txHash = parseHexSha256('ab'.repeat(32));
    const sweepId = parseHexSha256('cd'.repeat(32));

    const makeFoundRecordScVal = (ledger: number) =>
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('amount'), val: nativeToScVal(10_000_000n, { type: 'i128' }) }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('destination'), val: Address.fromString(destPub).toScVal() }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('is_rescue'), val: xdr.ScVal.scvBool(false) }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('ledger'), val: nativeToScVal(ledger, { type: 'u32' }) }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('nonce'), val: nativeToScVal(0n, { type: 'u64' }) }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('token'), val: Address.fromString(SAC_C).toScVal() }),
      ]);

    const makeCustomProvider = (opts: {
      providerId: string;
      txStatus: 'NOT_FOUND' | 'FAILED';
      txLedger: bigint;
      nonce: bigint;
      nonceLedger?: bigint;
      foundAtLedger?: number;
      recordLedger?: bigint;
      failAll?: boolean;
      onSend?: () => Promise<never>;
    }): SettlerRpcProvider => ({
      providerId: opts.providerId,
      getHealth: async () => {
        if (opts.failAll) throw new SettlerRpcTransientError(opts.providerId, 'down');
        return {
          providerId: opts.providerId,
          status: 'healthy',
          oldestLedger: parseLedgerSeq('900'),
          latestLedger: parseLedgerSeq(opts.txLedger),
          ledgerRetentionWindow: 120_960,
        };
      },
      getAccount: async (accountId) => ({
        providerId: opts.providerId,
        accountId,
        sequence: '10',
        latestLedger: parseLedgerSeq(opts.txLedger),
      }),
      getContractWasmHash: async () => ({
        providerId: opts.providerId,
        wasmHash: WASM_HASH,
        latestLedger: parseLedgerSeq(opts.txLedger),
      }),
      simulateTransaction: async (txXdr) => {
        if (opts.failAll) throw new SettlerRpcTransientError(opts.providerId, 'down');
        const parsed = TransactionBuilder.fromXDR(txXdr, TESTNET);
        const op = !('innerTransaction' in parsed) ? parsed.operations[0] : undefined;
        const fn =
          op && op.type === 'invokeHostFunction' && op.func.type === 'hostFunctionTypeInvokeContract'
            ? String(op.func.invokeContract.functionName)
            : '';
        const isNonce = fn === 'sweep_nonce';
        const simLedger = isNonce
          ? (opts.nonceLedger ?? opts.txLedger)
          : (opts.recordLedger ?? opts.txLedger);
        const retval = isNonce
          ? nativeToScVal(opts.nonce, { type: 'u64' })
          : opts.foundAtLedger !== undefined
            ? makeFoundRecordScVal(opts.foundAtLedger)
            : xdr.ScVal.scvVoid();
        return {
          kind: 'SUCCESS',
          providerId: opts.providerId,
          rawResponse: makeSuccessSimResponse('100000', Number(simLedger), retval),
          minResourceFeeStroops: parseU64('100000'),
          latestLedger: parseLedgerSeq(simLedger),
          returnValueXdr: retval.toXDR('base64'),
        };
      },
      sendTransaction: async () => {
        if (opts.onSend) return opts.onSend();
        throw new Error('unused');
      },
      getTransaction: async () => {
        if (opts.failAll) throw new SettlerRpcTransientError(opts.providerId, 'down');
        return opts.txStatus === 'FAILED'
          ? {
              status: 'FAILED',
              providerId: opts.providerId,
              ledger: parseLedgerSeq('1012'),
              latestLedger: parseLedgerSeq(opts.txLedger),
              oldestLedger: parseLedgerSeq('900'),
              resultXdr: null,
              vaultErrorCode: null,
            }
          : {
              status: 'NOT_FOUND',
              providerId: opts.providerId,
              latestLedger: parseLedgerSeq(opts.txLedger),
              oldestLedger: parseLedgerSeq('900'),
            };
      },
    });

    // R-01 Scenario A (Pre-expiry FAILED vs FOUND): Primary claims FAILED/nonce=0/CLEAN_NONE at 1015,
    // Secondary sees NOT_FOUND/nonce=1/FOUND at 1015 -> MUST return PROVIDER_DISAGREEMENT!
    const probeA = await new FailoverSettlerRpcManager([
      makeCustomProvider({ providerId: 'p1', txStatus: 'FAILED', txLedger: 1015n, nonce: 0n }),
      makeCustomProvider({ providerId: 'p2', txStatus: 'NOT_FOUND', txLedger: 1015n, nonce: 1n, foundAtLedger: 1014 }),
    ]).queryConsensusRecoveryState({
      sourceAccount: sweeperPub,
      networkPassphrase: TESTNET,
      vaultContractId: VAULT_C,
      txHash,
      sweepId,
      timeoutLedger: parseLedgerSeq('1040'),
    });
    assert.equal(probeA.kind, 'PROVIDER_DISAGREEMENT');

    // R-01 Scenario B (Straddling expiry): Primary at 1045 (>1042) claims NOT_FOUND/nonce=0/CLEAN_NONE,
    // Secondary at 1041 (<=1042) sees FOUND/nonce=1 -> MUST return PROVIDER_DISAGREEMENT!
    const probeB = await new FailoverSettlerRpcManager([
      makeCustomProvider({ providerId: 'p1', txStatus: 'NOT_FOUND', txLedger: 1045n, nonce: 0n }),
      makeCustomProvider({ providerId: 'p2', txStatus: 'NOT_FOUND', txLedger: 1041n, nonce: 1n, foundAtLedger: 1039 }),
    ]).queryConsensusRecoveryState({
      sourceAccount: sweeperPub,
      networkPassphrase: TESTNET,
      vaultContractId: VAULT_C,
      txHash,
      sweepId,
      timeoutLedger: parseLedgerSeq('1040'),
    });
    assert.equal(probeB.kind, 'PROVIDER_DISAGREEMENT');

    // R-01 Scenario C: Per-provider min ledger across (txLedger=1045, nonceLedger=1041, recordLedger=1044) => 1041,
    // and lagging Secondary at 1038 caps minObservedLedger = 1038 (not 1045!)
    const probeC = await new FailoverSettlerRpcManager([
      makeCustomProvider({ providerId: 'p1', txStatus: 'NOT_FOUND', txLedger: 1045n, nonce: 0n, nonceLedger: 1041n, recordLedger: 1044n }),
      makeCustomProvider({ providerId: 'p2', txStatus: 'NOT_FOUND', txLedger: 1038n, nonce: 0n }),
    ]).queryConsensusRecoveryState({
      sourceAccount: sweeperPub,
      networkPassphrase: TESTNET,
      vaultContractId: VAULT_C,
      txHash,
      sweepId,
      timeoutLedger: parseLedgerSeq('1040'),
    });
    assert.equal(probeC.kind, 'AGREED');
    assert.equal(probeC.allProvidersResponded, true);
    assert.equal(probeC.primary.latestLedger, 1041n); // strict min of (1045, 1041, 1044)
    assert.equal(probeC.minObservedLedger, 1038n); // strict min across p1 (1041) and p2 (1038)

    // R-01 Scenario D: Secondary unreachable -> allProvidersResponded === false (prevents unilateral release)
    const probeD = await new FailoverSettlerRpcManager([
      makeCustomProvider({ providerId: 'p1', txStatus: 'NOT_FOUND', txLedger: 1050n, nonce: 0n }),
      makeCustomProvider({ providerId: 'p2', txStatus: 'NOT_FOUND', txLedger: 1050n, nonce: 0n, failAll: true }),
    ]).queryConsensusRecoveryState({
      sourceAccount: sweeperPub,
      networkPassphrase: TESTNET,
      vaultContractId: VAULT_C,
      txHash,
      sweepId,
      timeoutLedger: parseLedgerSeq('1040'),
    });
    assert.equal(probeD.kind, 'AGREED');
    assert.equal(probeD.allProvidersResponded, false);

    // R-02: sendTransactionOnProvider MUST execute strictly 1 call (zero hidden inner retries!)
    let sendCalls = 0;
    const pSend = makeCustomProvider({
      providerId: 'p-send',
      txStatus: 'NOT_FOUND',
      txLedger: 1010n,
      nonce: 0n,
      onSend: async () => {
        sendCalls += 1;
        throw new SettlerRpcTransientError('p-send', 'transient timeout');
      },
    });
    const sendMgr = new FailoverSettlerRpcManager([pSend], { maxTransientRetries: 3, retryBaseMs: 5 });
    await assert.rejects(() => sendMgr.sendTransactionOnProvider(0, 'dummy'), SettlerRpcTransientError);
    assert.equal(sendCalls, 1);
  });
});
