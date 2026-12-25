import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Contract, xdr } from '@stellar/stellar-sdk';
import {
  DOCUMENTED_DEMO_EVIDENCE,
  EXPECTED_WASM_SHA256,
  HISTORICAL_TESTNET_TRANSACTIONS,
  PRIMARY_TESTNET_CONTRACT_ID,
  STROOPS_PER_XLM,
  formatVerifyTestnetReport,
  runVerifyTestnet,
  verifyDocumentedEvidenceConsistency,
  verifyHorizonTransaction,
  verifyLocalWasmBinary,
  verifyPinnedWasmArtifact,
  verifyPinnedWasmManifest,
  verifyPrimaryTestnetContract,
  type FetchLike,
} from './verify-testnet-lib.js';

function makeContractInstanceEntryXdr(contractId: string, wasmSha256Hex: string): string {
  const contractAddr = new Contract(contractId).address().toScAddress();
  const instance = new xdr.ScContractInstance({
    executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(wasmSha256Hex, 'hex')),
    storage: [],
  });
  const entryData = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: contractAddr,
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(instance),
    }),
  );
  return entryData.toXDR('base64');
}

function makeContractCodeEntryXdr(wasmBytes: Buffer, hashOverrideHex?: string): string {
  const hashHex = hashOverrideHex ?? createHash('sha256').update(wasmBytes).digest('hex');
  const entryData = xdr.LedgerEntryData.contractCode(
    new xdr.ContractCodeEntry({
      ext: xdr.ContractCodeEntryExt.v0(),
      hash: Buffer.from(hashHex, 'hex'),
      code: wasmBytes,
    }),
  );
  return entryData.toXDR('base64');
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('verifyPinnedWasmArtifact passes on matching local Wasm, reports SKIPPED when absent, and fails on tampered local Wasm or bad manifest', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'wflow-verify-wasm-'));
  try {
    const sampleBytes = Buffer.from('wflow-sample-wasm-bytes');
    const sampleDigest = createHash('sha256').update(sampleBytes).digest('hex');
    const wasmFile = path.join(tempDir, 'wflow_vault.wasm');
    const manifestFile = path.join(tempDir, 'wasm-manifest.json');

    await writeFile(wasmFile, sampleBytes);
    await writeFile(
      manifestFile,
      JSON.stringify({
        wasmPath: 'wflow_vault.wasm',
        expectedWasmSha256: sampleDigest,
        expectedWasmSizeBytes: sampleBytes.length,
      }),
    );

    const manifestOk = await verifyPinnedWasmManifest({
      repoRoot: tempDir,
      manifestPath: manifestFile,
      expectedWasmSha256: sampleDigest,
    });
    assert.equal(manifestOk.check.status, 'PASS');
    assert.equal(manifestOk.check.passed, true);
    assert.ok(manifestOk.manifest);

    const manifestBad = await verifyPinnedWasmManifest({
      repoRoot: tempDir,
      manifestPath: manifestFile,
      expectedWasmSha256: 'b'.repeat(64),
    });
    assert.equal(manifestBad.check.status, 'FAIL');
    assert.equal(manifestBad.check.passed, false);
    assert.equal(manifestBad.manifest, null);

    const ok = await verifyPinnedWasmArtifact({
      repoRoot: tempDir,
      manifestPath: manifestFile,
      expectedWasmSha256: sampleDigest,
    });
    assert.equal(ok.status, 'PASS');
    assert.equal(ok.passed, true);

    const absent = await verifyLocalWasmBinary({
      repoRoot: tempDir,
      manifest: manifestOk.manifest,
      wasmPathOverride: path.join(tempDir, 'does-not-exist.wasm'),
    });
    assert.equal(absent.status, 'SKIPPED');
    assert.equal(absent.passed, false);
    assert.match(absent.detail, /not present/i);
    assert.match(absent.detail, /NOT verified/);

    await writeFile(wasmFile, Buffer.from('tampered-wasm-bytes-xx!'));
    const mismatch = await verifyPinnedWasmArtifact({
      repoRoot: tempDir,
      manifestPath: manifestFile,
      expectedWasmSha256: sampleDigest,
    });
    assert.equal(mismatch.status, 'FAIL');
    assert.equal(mismatch.passed, false);
    assert.match(mismatch.detail, /SHA-256 mismatch/i);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('verifyPrimaryTestnetContract validates live instance and ContractCode XDR and fails closed on missing, mismatched, malformed, or network failures', async () => {
  const sampleWasmBytes = Buffer.from('on-chain-wflow-vault-wasm-bytes');
  const sampleWasmDigest = createHash('sha256').update(sampleWasmBytes).digest('hex');
  const validInstanceXdr = makeContractInstanceEntryXdr(
    PRIMARY_TESTNET_CONTRACT_ID,
    sampleWasmDigest,
  );
  const validCodeXdr = makeContractCodeEntryXdr(sampleWasmBytes);

  const ok = await verifyPrimaryTestnetContract({
    expectedWasmSha256: sampleWasmDigest,
    fetchFn: async () =>
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: {
          latestLedger: 6375000,
          entries: [{ xdr: validInstanceXdr }, { xdr: validCodeXdr }],
        },
      }),
  });
  assert.equal(ok.status, 'PASS');
  assert.equal(ok.passed, true);
  assert.match(ok.detail, /6375000/);
  assert.match(ok.detail, /ContractCode Wasm entry/);

  const missingCodeEntry = await verifyPrimaryTestnetContract({
    expectedWasmSha256: sampleWasmDigest,
    fetchFn: async () =>
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: { latestLedger: 6375000, entries: [{ xdr: validInstanceXdr }] },
      }),
  });
  assert.equal(missingCodeEntry.status, 'FAIL');
  assert.equal(missingCodeEntry.passed, false);
  assert.match(missingCodeEntry.detail, /ContractCode Wasm entry.*not found or archived/i);

  const archived = await verifyPrimaryTestnetContract({
    expectedWasmSha256: sampleWasmDigest,
    fetchFn: async () =>
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: { latestLedger: 6375000, entries: [] },
      }),
  });
  assert.equal(archived.status, 'FAIL');
  assert.equal(archived.passed, false);
  assert.match(archived.detail, /not found or archived/i);

  const wrongWasmXdr = makeContractInstanceEntryXdr(
    PRIMARY_TESTNET_CONTRACT_ID,
    'a'.repeat(64),
  );
  const wrongWasm = await verifyPrimaryTestnetContract({
    expectedWasmSha256: sampleWasmDigest,
    fetchFn: async () =>
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: {
          latestLedger: 6375000,
          entries: [{ xdr: wrongWasmXdr }, { xdr: validCodeXdr }],
        },
      }),
  });
  assert.equal(wrongWasm.status, 'FAIL');
  assert.equal(wrongWasm.passed, false);
  assert.match(wrongWasm.detail, /Wasm hash mismatch/i);

  const tamperedCodeXdr = makeContractCodeEntryXdr(
    Buffer.from('corrupted-on-chain-bytes'),
    sampleWasmDigest,
  );
  const tamperedCode = await verifyPrimaryTestnetContract({
    expectedWasmSha256: sampleWasmDigest,
    fetchFn: async () =>
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: {
          latestLedger: 6375000,
          entries: [{ xdr: validInstanceXdr }, { xdr: tamperedCodeXdr }],
        },
      }),
  });
  assert.equal(tamperedCode.status, 'FAIL');
  assert.equal(tamperedCode.passed, false);
  assert.match(tamperedCode.detail, /ContractCode Wasm hash mismatch/i);

  const malformed = await verifyPrimaryTestnetContract({
    expectedWasmSha256: EXPECTED_WASM_SHA256,
    fetchFn: async () => new Response('not-json', { status: 200 }),
  });
  assert.equal(malformed.status, 'FAIL');
  assert.equal(malformed.passed, false);
  assert.match(malformed.detail, /Malformed Soroban RPC JSON/i);

  const networkFail = await verifyPrimaryTestnetContract({
    expectedWasmSha256: EXPECTED_WASM_SHA256,
    fetchFn: async () => {
      throw new TypeError('fetch failed');
    },
  });
  assert.equal(networkFail.status, 'FAIL');
  assert.equal(networkFail.passed, false);
  assert.match(networkFail.detail, /fetch failed/);
});

test('verifyHorizonTransaction handles successful, missing, unsuccessful, malformed, timeout, and network failures', async () => {
  const sampleTx = HISTORICAL_TESTNET_TRANSACTIONS[0];
  assert.ok(sampleTx);

  const ok = await verifyHorizonTransaction(sampleTx, {
    fetchFn: async () =>
      jsonResponse({
        hash: sampleTx.hash,
        successful: true,
        ledger: 6373186,
      }),
  });
  assert.equal(ok.passed, true);
  assert.match(ok.detail, /successful=true, ledger=6373186/);

  const missing = await verifyHorizonTransaction(sampleTx, {
    fetchFn: async () => jsonResponse({ status: 404, title: 'Resource Missing' }, 404),
  });
  assert.equal(missing.passed, false);
  assert.match(missing.detail, /HTTP 404/);

  const unsuccessful = await verifyHorizonTransaction(sampleTx, {
    fetchFn: async () =>
      jsonResponse({
        hash: sampleTx.hash,
        successful: false,
        ledger: 6373186,
      }),
  });
  assert.equal(unsuccessful.passed, false);
  assert.match(unsuccessful.detail, /successful=false/);

  const malformedJson = await verifyHorizonTransaction(sampleTx, {
    fetchFn: async () => new Response('<html>bad gateway</html>', { status: 200 }),
  });
  assert.equal(malformedJson.passed, false);
  assert.match(malformedJson.detail, /Malformed Horizon JSON/);

  const malformedShape = await verifyHorizonTransaction(sampleTx, {
    fetchFn: async () => jsonResponse({ hash: sampleTx.hash, successful: 'true' }),
  });
  assert.equal(malformedShape.passed, false);
  assert.match(malformedShape.detail, /missing boolean successful/i);

  const wrongHash = await verifyHorizonTransaction(sampleTx, {
    fetchFn: async () => jsonResponse({ hash: '0'.repeat(64), successful: true }),
  });
  assert.equal(wrongHash.passed, false);
  assert.match(wrongHash.detail, /hash mismatch/i);

  const networkFail = await verifyHorizonTransaction(sampleTx, {
    fetchFn: async () => {
      throw new Error('ECONNRESET');
    },
  });
  assert.equal(networkFail.passed, false);
  assert.match(networkFail.detail, /ECONNRESET/);

  const timeoutFail = await verifyHorizonTransaction(sampleTx, {
    fetchFn: async () => {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    },
  });
  assert.equal(timeoutFail.passed, false);
  assert.match(timeoutFail.detail, /timed out/i);
});

test('verifyDocumentedEvidenceConsistency validates 25 + 15 = 40 XLM and quarantined 5 XLM bare deposit', () => {
  const ok = verifyDocumentedEvidenceConsistency(DOCUMENTED_DEMO_EVIDENCE);
  assert.equal(ok.passed, true);
  assert.match(ok.detail, /25 XLM \+ 15 XLM = 40 XLM/);
  assert.match(ok.detail, /bare deposit \(5 XLM\) is classified as quarantined/i);
  assert.match(ok.detail, /NOT inferred solely from Horizon/i);

  const bad = verifyDocumentedEvidenceConsistency({
    ...DOCUMENTED_DEMO_EVIDENCE,
    cap84DepositsStroops: [25n * STROOPS_PER_XLM, 10n * STROOPS_PER_XLM],
  });
  assert.equal(bad.passed, false);
  assert.match(bad.detail, /mismatch/i);
});

test('runVerifyTestnet passes on clean clone (local Wasm SKIPPED), passes when local Wasm matches, and fails closed on any mismatch or missing on-chain check', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'wflow-verify-full-'));
  try {
    const wasmBytes = Buffer.from('mock-pinned-wasm-binary');
    const wasmDigest = createHash('sha256').update(wasmBytes).digest('hex');
    const manifestFile = path.join(tempDir, 'wasm-manifest.json');
    const localWasmFile = path.join(tempDir, 'wflow_vault.wasm');
    await writeFile(
      manifestFile,
      JSON.stringify({
        wasmPath: 'wflow_vault.wasm',
        expectedWasmSha256: wasmDigest,
        expectedWasmSizeBytes: wasmBytes.length,
      }),
    );

    const validInstanceXdr = makeContractInstanceEntryXdr(PRIMARY_TESTNET_CONTRACT_ID, wasmDigest);
    const validCodeXdr = makeContractCodeEntryXdr(wasmBytes);

    const allOkFetch: FetchLike = async (input) => {
      if (input.includes('soroban-testnet')) {
        return jsonResponse({
          jsonrpc: '2.0',
          id: 1,
          result: {
            latestLedger: 6375100,
            entries: [{ xdr: validInstanceXdr }, { xdr: validCodeXdr }],
          },
        });
      }
      const txHash = input.split('/').pop() ?? '';
      return jsonResponse({ hash: txHash, successful: true, ledger: 6373190 });
    };

    // 1. Fresh clean clone: local Wasm binary absent -> SKIPPED (not verified), on-chain PASS -> overall PASS
    const cleanCloneReport = await runVerifyTestnet({
      repoRoot: tempDir,
      manifestPath: manifestFile,
      expectedWasmSha256: wasmDigest,
      fetchFn: allOkFetch,
    });
    assert.equal(cleanCloneReport.allPassed, true);
    assert.equal(cleanCloneReport.checks.length, 10);
    assert.equal(cleanCloneReport.passedCount, 9);
    assert.equal(cleanCloneReport.skippedCount, 1);
    assert.equal(cleanCloneReport.failedCount, 0);
    const skippedCheck = cleanCloneReport.checks.find((c) => c.id === 'local_wasm_integrity');
    assert.equal(skippedCheck?.status, 'SKIPPED');
    assert.equal(skippedCheck?.passed, false);

    const cleanFormatted = formatVerifyTestnetReport(cleanCloneReport);
    assert.match(cleanFormatted, /\[SKIPPED\] Local WFlowVault v1 Wasm binary integrity/);
    assert.match(cleanFormatted, /Local binary was NOT verified/);
    assert.match(cleanFormatted, /Result: PASS \(9\/10 checks passed, 1 skipped, 0 failed\)/);

    // 2. Local Wasm binary present and matching -> 10/10 PASS, 0 skipped
    await writeFile(localWasmFile, wasmBytes);
    const passReport = await runVerifyTestnet({
      repoRoot: tempDir,
      manifestPath: manifestFile,
      expectedWasmSha256: wasmDigest,
      fetchFn: allOkFetch,
    });
    assert.equal(passReport.allPassed, true);
    assert.equal(passReport.checks.length, 10);
    assert.equal(passReport.passedCount, 10);
    assert.equal(passReport.skippedCount, 0);
    assert.equal(passReport.failedCount, 0);

    const formatted = formatVerifyTestnetReport(passReport);
    assert.match(formatted, /Result: PASS \(10\/10 checks passed, 0 skipped, 0 failed\)/);
    assert.match(formatted, /does NOT reproduce the full E2E application demo/);

    // 3. Local Wasm binary present but tampered -> FAIL closed
    await writeFile(localWasmFile, Buffer.from('tampered-local-wasm-xxx'));
    const tamperedLocalReport = await runVerifyTestnet({
      repoRoot: tempDir,
      manifestPath: manifestFile,
      expectedWasmSha256: wasmDigest,
      fetchFn: allOkFetch,
    });
    assert.equal(tamperedLocalReport.allPassed, false);
    assert.equal(tamperedLocalReport.passedCount, 9);
    assert.equal(tamperedLocalReport.skippedCount, 0);
    assert.equal(tamperedLocalReport.failedCount, 1);

    // Restore valid local Wasm and verify Horizon tx failure still fails closed
    await writeFile(localWasmFile, wasmBytes);
    const failingTxHash = HISTORICAL_TESTNET_TRANSACTIONS[5]?.hash ?? '';
    const oneFailFetch: FetchLike = async (input, init) => {
      if (input.endsWith(failingTxHash)) {
        return jsonResponse({ hash: failingTxHash, successful: false, ledger: 6373197 });
      }
      return allOkFetch(input, init);
    };

    const failReport = await runVerifyTestnet({
      repoRoot: tempDir,
      manifestPath: manifestFile,
      expectedWasmSha256: wasmDigest,
      fetchFn: oneFailFetch,
    });
    assert.equal(failReport.allPassed, false);
    assert.equal(failReport.passedCount, 9);
    assert.equal(failReport.skippedCount, 0);
    assert.equal(failReport.failedCount, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
