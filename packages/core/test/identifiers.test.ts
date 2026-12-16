import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  InvariantViolationError,
  MAX_U64,
  buildSacTokenEventFilter,
  canonicalizeJson,
  computeBatchMembershipHash,
  computeFilterFingerprint,
  computeRequestHash,
  deriveDepositId,
  deriveSignerAccountLockKey,
  deriveStreamLockKey,
  deriveSweepId,
  deriveVaultSettlerLockKey,
  validateEventId,
} from '../src/index.js';

const VAULT_C = 'CABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34HS3K';
const SAC_C = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const TESTNET = 'Test SDF Network ; September 2015';
const MIGRATION_LOCK_KEY = 6_492_031_847_291_001n;
const MIN_INT64 = -(1n << 63n);
const MAX_INT64 = (1n << 63n) - 1n;

describe('packages/core deterministic identifiers & advisory lock keys', () => {
  it('derives deterministic RFC 4122 deposit UUIDs keyed on network + eventId', () => {
    const ev = validateEventId('0026885649164509184-0000000000');
    const idA = deriveDepositId(TESTNET, ev);
    const idB = deriveDepositId(TESTNET, ev);
    const idOtherEvent = deriveDepositId(TESTNET, '0026885649164509184-0000000001');
    const idOtherNet = deriveDepositId('Public Global Stellar Network ; September 2015', ev);

    assert.equal(idA, idB);
    assert.match(idA, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.notEqual(idA, idOtherEvent);
    assert.notEqual(idA, idOtherNet);

    assert.throws(() => validateEventId(''), InvariantViolationError);
    assert.throws(() => validateEventId(' 001 '), InvariantViolationError);
  });

  it('derives deterministic nonce-bound 32-byte sweep_id across full u64 range', () => {
    const batchId = '11111111-2222-4333-8444-555555555555';
    const s0a = deriveSweepId({ vaultContractId: VAULT_C, expectedNonce: 0n, sweepBatchId: batchId });
    const s0b = deriveSweepId({ vaultContractId: VAULT_C, expectedNonce: '0', sweepBatchId: batchId });
    const s1 = deriveSweepId({ vaultContractId: VAULT_C, expectedNonce: 1n, sweepBatchId: batchId });
    const sMax = deriveSweepId({ vaultContractId: VAULT_C, expectedNonce: MAX_U64, sweepBatchId: batchId });

    assert.equal(s0a, s0b);
    assert.match(s0a, /^[0-9a-f]{64}$/);
    assert.notEqual(s0a, s1);
    assert.notEqual(s0a, sMax);

    assert.throws(
      () => deriveSweepId({ vaultContractId: VAULT_C, expectedNonce: -1n, sweepBatchId: batchId }),
      RangeError,
    );
    assert.throws(
      () => deriveSweepId({ vaultContractId: VAULT_C, expectedNonce: 0n, sweepBatchId: '   ' }),
      InvariantViolationError,
    );

    // Property: 500 distinct nonces yield 500 unique sweep_ids
    const seen = new Set<string>();
    for (let n = 0n; n < 500n; n += 1n) {
      seen.add(deriveSweepId({ vaultContractId: VAULT_C, expectedNonce: n, sweepBatchId: batchId }));
    }
    assert.equal(seen.size, 500);
  });

  it('canonicalizes JSON deterministically and detects filter/request payload differences', () => {
    assert.equal(canonicalizeJson({ b: 2, a: { d: true, c: null } }), '{"a":{"c":null,"d":true},"b":2}');
    assert.throws(() => canonicalizeJson({ amount: 10n }), InvariantViolationError);

    const req1 = computeRequestHash('post', '/v1/customers', { externalRef: 'u1', meta: { b: '2', a: '1' } });
    const req2 = computeRequestHash('POST', '/v1/customers', { meta: { a: '1', b: '2' }, externalRef: 'u1' });
    const req3 = computeRequestHash('POST', '/v1/customers', { externalRef: 'u2', meta: { a: '1', b: '2' } });
    assert.equal(req1, req2);
    assert.notEqual(req1, req3);

    const filterA = buildSacTokenEventFilter({ sacContractId: SAC_C, vaultContractId: VAULT_C });
    const filterB = buildSacTokenEventFilter({ sacContractId: SAC_C, vaultContractId: VAULT_C });
    assert.equal(computeFilterFingerprint(filterA), computeFilterFingerprint(filterB));
  });

  it('derives signed int64 PostgreSQL advisory lock keys distinct from migration lock key', () => {
    const settlerLock = deriveVaultSettlerLockKey('vault-1');
    const sacLock = deriveStreamLockKey('vault-1', 'SAC_TOKEN', SAC_C);
    const vaultLock = deriveStreamLockKey('vault-1', 'VAULT_CONTRACT', VAULT_C);
    const signerLock = deriveSignerAccountLockKey(
      'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7',
    );

    for (const key of [settlerLock, sacLock, vaultLock, signerLock]) {
      assert.ok(key >= MIN_INT64 && key <= MAX_INT64);
      assert.notEqual(key, MIGRATION_LOCK_KEY);
    }
    assert.notEqual(settlerLock, sacLock);
    assert.notEqual(sacLock, vaultLock);
    assert.notEqual(signerLock, settlerLock);
    assert.notEqual(signerLock, vaultLock);
  });

  it('computes order-independent deterministic batch membership hashes and rejects invalid inputs (S-2)', () => {
    const h1 = computeBatchMembershipHash([
      { depositId: 'dep-2', amountStroops: 200n },
      { depositId: 'dep-1', amountStroops: 100n },
    ]);
    const h2 = computeBatchMembershipHash([
      { depositId: 'dep-1', amountStroops: 100n },
      { depositId: 'dep-2', amountStroops: 200n },
    ]);
    const hChanged = computeBatchMembershipHash([
      { depositId: 'dep-1', amountStroops: 101n },
      { depositId: 'dep-2', amountStroops: 200n },
    ]);

    assert.equal(h1, h2);
    assert.match(h1, /^[0-9a-f]{64}$/);
    assert.notEqual(h1, hChanged);

    assert.throws(() => computeBatchMembershipHash([]), InvariantViolationError);
    assert.throws(
      () =>
        computeBatchMembershipHash([
          { depositId: 'dep-1', amountStroops: 100n },
          { depositId: 'dep-1', amountStroops: 100n },
        ]),
      InvariantViolationError,
    );
    assert.throws(
      () => computeBatchMembershipHash([{ depositId: 'dep-1', amountStroops: 0n }]),
      RangeError,
    );
  });
});
