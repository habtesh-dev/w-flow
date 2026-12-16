import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ForbiddenIndexerEnvError,
  assertNoSigningKeysInEnv,
  loadIndexerConfig,
  parseStrictSafeInt,
  redactRpcUrlForLogging,
} from '../src/config.js';
import { parseBackfillCliArgs } from '../../../scripts/backfill-events.js';

describe('apps/indexer config validation, URL redaction, backfill CLI & security guard', () => {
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

  it('rejects duplicate provider IDs and invalid/zero/NaN/float/out-of-range numeric env values (F-01)', () => {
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

    for (const bad of ['0', '-1', '1.5', 'NaN', 'abc', '', '100px', '50000']) {
      assert.throws(
        () => loadIndexerConfig({ ...baseEnv, INDEXER_MAX_SCAN_SPAN_LEDGERS: bad }, { loadDotEnv: false }),
        `Expected INDEXER_MAX_SCAN_SPAN_LEDGERS="${bad}" to fail`,
      );
      assert.throws(
        () => loadIndexerConfig({ ...baseEnv, INDEXER_PAGE_LIMIT: bad }, { loadDotEnv: false }),
        `Expected INDEXER_PAGE_LIMIT="${bad}" to fail`,
      );
      assert.throws(
        () => loadIndexerConfig({ ...baseEnv, INDEXER_MAX_PAGES_PER_TICK: bad }, { loadDotEnv: false }),
        `Expected INDEXER_MAX_PAGES_PER_TICK="${bad}" to fail`,
      );
    }

    assert.throws(() => parseStrictSafeInt(Number.NaN, 'test', 1, 100));
    assert.throws(() => parseStrictSafeInt(Number.POSITIVE_INFINITY, 'test', 1, 100));
    assert.throws(() => parseStrictSafeInt(1.25, 'test', 1, 100));
  });

  it('validates backfill CLI numeric inputs & RPC URL strictly (F-01)', () => {
    const defaults = { maxScanSpanLedgers: 5_000n, pageLimit: 200, maxPagesPerTick: 25 };
    const baseArgs = [
      '--vault',
      'CABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34HS3K',
      '--stream',
      'SAC_TOKEN:CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
      '--from-ledger',
      '1000',
      '--to-ledger',
      '2000',
    ];

    const ok = parseBackfillCliArgs(
      [...baseArgs, '--chunk-ledgers', '100', '--page-limit', '50', '--max-pages', '10'],
      defaults,
    );
    assert.equal(ok.chunkLedgers, 100n);
    assert.equal(ok.pageLimit, 50);
    assert.equal(ok.maxPagesPerChunk, 10);

    for (const bad of ['0', '-5', 'NaN', 'abc', '2.5', '99999']) {
      assert.throws(() => parseBackfillCliArgs([...baseArgs, '--page-limit', bad], defaults));
      assert.throws(() => parseBackfillCliArgs([...baseArgs, '--max-pages', bad], defaults));
      assert.throws(() => parseBackfillCliArgs([...baseArgs, '--chunk-ledgers', bad], defaults));
    }

    assert.throws(() => parseBackfillCliArgs([...baseArgs, '--rpc-url', 'ftp://bad.example'], defaults));
    assert.throws(() => parseBackfillCliArgs([...baseArgs, '--rpc-url', 'not-a-url'], defaults));
    assert.throws(() =>
      parseBackfillCliArgs([...baseArgs, '--allow-filter-reset', '--operator-id', 'op1'], defaults),
    );
  });

  it('redacts RPC URLs to protocol//host so credentials, path tokens, and query keys never leak (F-07)', () => {
    assert.equal(
      redactRpcUrlForLogging('https://user:supersecret@rpc.example.com:8443/v2/token-abc?api_key=xyz#frag'),
      'https://rpc.example.com:8443',
    );
    assert.equal(
      redactRpcUrlForLogging('https://rpc.provider.io/apikey/secret-key-999'),
      'https://rpc.provider.io',
    );
    assert.equal(
      redactRpcUrlForLogging('http://127.0.0.1:8000/soroban/rpc?token=secret'),
      'http://127.0.0.1:8000',
    );
    assert.equal(redactRpcUrlForLogging('ftp://user:pass@host'), '[REDACTED_NON_HTTP_URL]');
    assert.equal(redactRpcUrlForLogging('not a valid url'), '[REDACTED_INVALID_URL]');
  });
});
