import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ForbiddenIndexerEnvError, assertNoSigningKeysInEnv, loadIndexerConfig } from '../src/config.js';

describe('apps/indexer config validation & zero-signing-key security guard', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    DATABASE_URL: 'postgres://wflow:local@127.0.0.1:5432/wflow_dev',
    PRIMARY_RPC_URL: 'https://soroban-testnet.stellar.org',
  };

  it('loads defaults and custom configurable chunk/page limits cleanly', () => {
    const defaults = loadIndexerConfig(baseEnv, { loadDotEnv: false });
    assert.equal(defaults.primaryRpcProviderId, 'primary');
    assert.equal(defaults.pageLimit, 200);
    assert.equal(defaults.maxPagesPerTick, 25);
    assert.equal(defaults.maxScanSpanLedgers, 5_000n);
    assert.equal(defaults.maxConcurrentStreams, 4);
    assert.equal(defaults.catchupMaxLagLedgers, 2n);

    const custom = loadIndexerConfig(
      {
        ...baseEnv,
        SECONDARY_RPC_URL: 'https://secondary-rpc.example.org',
        INDEXER_PAGE_LIMIT: '50',
        INDEXER_MAX_SCAN_SPAN_LEDGERS: '1000',
        INDEXER_MAX_PAGES_PER_TICK: '10',
      },
      { loadDotEnv: false },
    );
    assert.equal(custom.secondaryRpcUrl, 'https://secondary-rpc.example.org');
    assert.equal(custom.pageLimit, 50);
    assert.equal(custom.maxScanSpanLedgers, 1_000n);
    assert.equal(custom.maxPagesPerTick, 10);
  });

  it('refuses to start if ANY signing key variable or Stellar secret seed value is present', () => {
    for (const forbiddenKey of [
      'SWEEPER_SECRET_KEY',
      'ADMIN_SECRET_KEY',
      'PAUSER_SECRET_KEY',
      'KMS_SWEEPER_KEY_ID',
      'SIGNER_KEY_ARN',
      'CUSTOM_PRIVATE_KEY',
      'WALLET_MNEMONIC',
    ]) {
      assert.throws(
        () => loadIndexerConfig({ ...baseEnv, [forbiddenKey]: 'some-value' }, { loadDotEnv: false }),
        ForbiddenIndexerEnvError,
        `Expected ${forbiddenKey} to be rejected`,
      );
    }

    // Even an innocently named variable holding a Stellar S... seed value is rejected
    const syntheticSeed = 'S'.padEnd(56, 'A');
    assert.throws(
      () => assertNoSigningKeysInEnv({ ...baseEnv, RANDOM_VAR: syntheticSeed }),
      ForbiddenIndexerEnvError,
    );
  });

  it('rejects duplicate provider IDs and out-of-range chunk/page limits', () => {
    assert.throws(
      () =>
        loadIndexerConfig(
          {
            ...baseEnv,
            SECONDARY_RPC_URL: 'https://secondary.example.org',
            PRIMARY_RPC_PROVIDER_ID: 'same',
            SECONDARY_RPC_PROVIDER_ID: 'same',
          },
          { loadDotEnv: false },
        ),
      /must differ/,
    );

    assert.throws(
      () => loadIndexerConfig({ ...baseEnv, INDEXER_MAX_SCAN_SPAN_LEDGERS: '50000' }, { loadDotEnv: false }),
    );
    assert.throws(
      () => loadIndexerConfig({ ...baseEnv, INDEXER_PAGE_LIMIT: '0' }, { loadDotEnv: false }),
    );
  });
});
