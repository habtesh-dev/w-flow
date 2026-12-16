import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import {
  InvariantViolationError,
  MAX_ALLOWED_DESTINATIONS,
  MAX_ALLOWED_TOKENS,
  VAULT_PROTOCOL_TAG,
  VAULT_VERSION,
  VaultErrorCode,
  WasmManifestError,
  assertExpectedVaultInfoMetadata,
  assertObservedWasmHashMatches,
  assertWithinAllowlistCap,
  decodeSweepRecordScVal,
  decodeTokenConfigScVal,
  decodeVaultInfoScVal,
  encodeTokenConfigScVal,
  extractExecutableWasmHashHex,
  getVaultErrorName,
  loadWasmManifest,
  parseContractId,
  parsePositiveI128,
  parseVaultErrorCode,
  parseWasmManifest,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = path.resolve(
  __dirname,
  '..',
  '..',
  '..',
  'contracts',
  'wflow-vault',
  'wasm-manifest.json',
);
const CORE_SRC_DIR = path.resolve(__dirname, '..', 'src');
const EXPECTED_PINNED_HASH =
  '528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003';
const SAC_C = parseContractId('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');
const ADMIN_G = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';

describe('packages/core WFlowVault codecs, pinned wasm-manifest & zero-I/O security boundary', () => {
  it('loads and validates the actual pinned contracts/wflow-vault/wasm-manifest.json', () => {
    const manifest = loadWasmManifest(MANIFEST_PATH);
    assert.equal(manifest.contract, 'wflow-vault');
    assert.equal(manifest.expectedWasmSizeBytes, 16_524);
    assert.equal(manifest.expectedWasmSha256, EXPECTED_PINNED_HASH);

    assert.doesNotThrow(() =>
      assertObservedWasmHashMatches(EXPECTED_PINNED_HASH, manifest.expectedWasmSha256),
    );
    assert.throws(
      () => assertObservedWasmHashMatches('00'.repeat(32), manifest.expectedWasmSha256),
      WasmManifestError,
    );
    assert.throws(() => parseWasmManifest('{invalid json'), WasmManifestError);
  });

  it('round-trips TokenConfig, decodes VaultInfo & SweepRecord (Some/None), and extracts Wasm hash', () => {
    const cfgScVal = encodeTokenConfigScVal({
      enabled: true,
      maxSingleSweep: parsePositiveI128('50000000'),
      windowLedgers: 17_280,
      windowLimit: parsePositiveI128('200000000'),
    });
    const decodedCfg = decodeTokenConfigScVal(cfgScVal);
    assert.deepEqual(decodedCfg, {
      enabled: true,
      maxSingleSweep: 50_000_000n,
      windowLedgers: 17_280,
      windowLimit: 200_000_000n,
    });
    assert.equal(decodeTokenConfigScVal(xdr.ScVal.scvVoid()), null);

    // Invalid TokenConfig (windowLimit < maxSingleSweep) rejected
    assert.throws(
      () =>
        encodeTokenConfigScVal({
          enabled: true,
          maxSingleSweep: parsePositiveI128('50000000'),
          windowLedgers: 17_280,
          windowLimit: parsePositiveI128('10000000'),
        }),
      InvariantViolationError,
    );

    // VaultInfo decode & metadata check
    const vaultInfoScVal = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('admin'), val: Address.fromString(ADMIN_G).toScVal() }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('destination_count'), val: nativeToScVal(1, { type: 'u32' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('max_allowed_destinations'), val: nativeToScVal(MAX_ALLOWED_DESTINATIONS, { type: 'u32' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('max_allowed_tokens'), val: nativeToScVal(MAX_ALLOWED_TOKENS, { type: 'u32' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('network_id'), val: xdr.ScVal.scvBytes(Buffer.from('ab'.repeat(32), 'hex')) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('paused'), val: xdr.ScVal.scvBool(false) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('pauser'), val: Address.fromString(ADMIN_G).toScVal() }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('pending_admin'), val: xdr.ScVal.scvVoid() }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('protocol_tag'), val: xdr.ScVal.scvSymbol(VAULT_PROTOCOL_TAG) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('sweep_nonce'), val: nativeToScVal(9007199254740999n, { type: 'u64' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('sweeper'), val: Address.fromString(ADMIN_G).toScVal() }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('token_count'), val: nativeToScVal(2, { type: 'u32' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('version'), val: nativeToScVal(VAULT_VERSION, { type: 'u32' }) }),
    ]);
    const info = decodeVaultInfoScVal(vaultInfoScVal);
    assert.equal(info.sweepNonce, 9007199254740999n);
    assert.equal(info.pendingAdmin, null);
    assert.doesNotThrow(() => assertExpectedVaultInfoMetadata(info));

    // SweepRecord Some and None
    assert.equal(decodeSweepRecordScVal(xdr.ScVal.scvVoid()), null);
    const recScVal = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('amount'), val: nativeToScVal(25_000_000n, { type: 'i128' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('destination'), val: Address.fromString(ADMIN_G).toScVal() }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('is_rescue'), val: xdr.ScVal.scvBool(false) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('ledger'), val: nativeToScVal(6259810, { type: 'u32' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('nonce'), val: nativeToScVal(7n, { type: 'u64' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('token'), val: Address.fromString(SAC_C).toScVal() }),
    ]);
    const rec = decodeSweepRecordScVal(recScVal);
    assert.equal(rec?.nonce, 7n);
    assert.equal(rec?.amount, 25_000_000n);
    assert.equal(rec?.isRescue, false);

    // ContractInstance executable Wasm hash extraction & non-Wasm rejection
    const wasmExec = xdr.ScContractInstance.prototype
      ? new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableWasm(
            Buffer.from(EXPECTED_PINNED_HASH, 'hex'),
          ),
          storage: [],
        })
      : null;
    assert.equal(extractExecutableWasmHashHex(wasmExec), EXPECTED_PINNED_HASH);

    const sacExec = new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
      storage: [],
    });
    assert.throws(() => extractExecutableWasmHashHex(sacExec), WasmManifestError);

    // Allowlist bounds & VaultError 1..19 coverage
    assert.doesNotThrow(() => assertWithinAllowlistCap(16, 'tokens'));
    assert.throws(() => assertWithinAllowlistCap(17, 'tokens'), InvariantViolationError);
    assert.throws(() => assertWithinAllowlistCap(17, 'destinations'), InvariantViolationError);

    for (let code = 1; code <= 19; code += 1) {
      assert.equal(parseVaultErrorCode(code), code);
      assert.ok(!getVaultErrorName(code).startsWith('UnknownVaultError'));
    }
    assert.equal(parseVaultErrorCode(VaultErrorCode.SelfRoleNotAllowed), 19);
    assert.equal(parseVaultErrorCode(99), null);
  });

  it('security boundary: packages/core/src contains zero DB, RPC, HTTP, process.env, or signing-key usage', () => {
    const forbiddenPatterns: { label: string; regex: RegExp }[] = [
      { label: 'pg import', regex: /from\s+['"]pg['"]/ },
      { label: 'rpc.Server usage', regex: /\brpc\.Server\b/ },
      { label: 'fetch network call', regex: /\bfetch\s*\(/ },
      { label: 'node:http(s) import', regex: /from\s+['"]node:https?['"]/ },
      { label: 'process.env access', regex: /\bprocess\.env\b/ },
      { label: 'Keypair secret signing', regex: /\bKeypair\b|fromSecret/ },
    ];

    const files = fs.readdirSync(CORE_SRC_DIR).filter((f) => f.endsWith('.ts'));
    assert.ok(files.length >= 14);
    for (const file of files) {
      const content = fs.readFileSync(path.join(CORE_SRC_DIR, file), 'utf8');
      for (const { label, regex } of forbiddenPatterns) {
        assert.equal(
          regex.test(content),
          false,
          `Security boundary violation in packages/core/src/${file}: found forbidden ${label}`,
        );
      }
    }
  });
});
