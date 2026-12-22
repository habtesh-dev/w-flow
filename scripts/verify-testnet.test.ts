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
  verifyPinnedWasmArtifact,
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('verifyPinnedWasmArtifact passes on matching Wasm digest and fails on missing or mismatched file', async () => {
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

    const ok = await verifyPinnedWasmArtifact({
      repoRoot: tempDir,
      manifestPath: manifestFile,
      expectedWasmSha256: sampleDigest,
    });
    assert.equal(ok.passed, true);

    const missing = await verifyPinnedWasmArtifact({
      repoRoot: tempDir,
      manifestPath: manifestFile,
      wasmPathOverride: path.join(tempDir, 'does-not-exist.wasm'),
      expectedWasmSha256: sampleDigest,
    });
    assert.equal(missing.passed, false);
    assert.match(missing.detail, /missing or unreadable/i);

    await writeFile(wasmFile, Buffer.from('tampered-wasm-bytes-xx!'));
    const mismatch = await verifyPinnedWasmArtifact({
      repoRoot: tempDir,
      manifestPath: manifestFile,
      expectedWasmSha256: sampleDigest,
    });
    assert.equal(mismatch.passed, false);
    assert.match(mismatch.detail, /SHA-256 mismatch/i);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('verifyPrimaryTestnetContract validates live instance XDR and rejects missing, mismatched, malformed, and network failures', async () => {
  const validXdr = makeContractInstanceEntryXdr(
    PRIMARY_TESTNET_CONTRACT_ID,
    EXPECTED_WASM_SHA256,
  );

  const ok = await verifyPrimaryTestnetContract({
    fetchFn: async () =>
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: { latestLedger: 6375000, entries: [{ xdr: validXdr }] },
      }),
  });
  assert.equal(ok.passed, true);
  assert.match(ok.detail, /6375000/);

  const archived = await verifyPrimaryTestnetContract({
    fetchFn: async () =>
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: { latestLedger: 6375000, entries: [] },
      }),
  });
  assert.equal(archived.passed, false);
  assert.match(archived.detail, /not found or archived/i);

  const wrongWasmXdr = makeContractInstanceEntryXdr(
    PRIMARY_TESTNET_CONTRACT_ID,
    'a'.repeat(64),
  );
  const wrongWasm = await verifyPrimaryTestnetContract({
    fetchFn: async () =>
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: { latestLedger: 6375000, entries: [{ xdr: wrongWasmXdr }] },
      }),
  });
  assert.equal(wrongWasm.passed, false);
  assert.match(wrongWasm.detail, /Wasm hash mismatch/i);

  const malformed = await verifyPrimaryTestnetContract({
    fetchFn: async () => new Response('not-json', { status: 200 }),
  });
  assert.equal(malformed.passed, false);
  assert.match(malformed.detail, /Malformed Soroban RPC JSON/i);

  const networkFail = await verifyPrimaryTestnetContract({
    fetchFn: async () => {
      throw new TypeError('fetch failed');
    },
  });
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

test('runVerifyTestnet aggregates all checks and fails closed when any single check fails', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'wflow-verify-full-'));
  try {
    const wasmBytes = Buffer.from('mock-pinned-wasm-binary');
    const wasmDigest = createHash('sha256').update(wasmBytes).digest('hex');
    const manifestFile = path.join(tempDir, 'wasm-manifest.json');
    await writeFile(path.join(tempDir, 'wflow_vault.wasm'), wasmBytes);
    await writeFile(
      manifestFile,
      JSON.stringify({
        wasmPath: 'wflow_vault.wasm',
        expectedWasmSha256: wasmDigest,
        expectedWasmSizeBytes: wasmBytes.length,
      }),
    );

    const validXdr = makeContractInstanceEntryXdr(PRIMARY_TESTNET_CONTRACT_ID, wasmDigest);

    const allOkFetch: FetchLike = async (input) => {
      if (input.includes('soroban-testnet')) {
        return jsonResponse({
          jsonrpc: '2.0',
          id: 1,
          result: { latestLedger: 6375100, entries: [{ xdr: validXdr }] },
        });
      }
      const txHash = input.split('/').pop() ?? '';
      return jsonResponse({ hash: txHash, successful: true, ledger: 6373190 });
    };

    const passReport = await runVerifyTestnet({
      repoRoot: tempDir,
      manifestPath: manifestFile,
      expectedWasmSha256: wasmDigest,
      fetchFn: allOkFetch,
    });
    assert.equal(passReport.allPassed, true);
    assert.equal(passReport.checks.length, 9);
    assert.equal(passReport.passedCount, 9);
    assert.equal(passReport.failedCount, 0);

    const formatted = formatVerifyTestnetReport(passReport);
    assert.match(formatted, /Result: PASS \(9\/9 checks passed, 0 failed\)/);
    assert.match(formatted, /does NOT reproduce the full E2E application demo/);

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
    assert.equal(failReport.passedCount, 8);
    assert.equal(failReport.failedCount, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
