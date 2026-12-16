import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { StrKey } from '@stellar/stellar-sdk';
import {
  InvalidAddressError,
  InvariantViolationError,
  MAX_U64,
  assertNotSelfAddress,
  decodeWAddress,
  encodeWAddress,
  generateRandomMuxedId,
  parseAccountAddress,
  parseContractId,
  parseStellarAddress,
  parseWAddress,
  provisionWAddress,
} from '../src/index.js';

const XLM_TESTNET_SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const PHASE2_VAULT_C = 'CABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34HS3K';
const SAMPLE_G = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';

/** Deterministic splitmix64 PRNG for reproducible property-based tests (zero external deps). */
function createSeededPrng(seed: bigint): () => bigint {
  let state = seed & MAX_U64;
  return () => {
    state = (state + 0x9e3779b97f4a7c15n) & MAX_U64;
    let z = state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MAX_U64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MAX_U64;
    return (z ^ (z >> 31n)) & MAX_U64;
  };
}

describe('packages/core CAP-84 W-address codec, validation & seeded property tests', () => {
  it('reproduces verified Phase 1 Testnet W-address vectors byte-for-byte', () => {
    const vec0 = encodeWAddress(XLM_TESTNET_SAC, 0n);
    assert.equal(vec0, 'WDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCAAAAAAAAAAAAAQD6');
    assert.deepEqual(decodeWAddress(vec0), {
      baseContractId: XLM_TESTNET_SAC,
      customerId: 0n,
      customerIdDecimal: '0',
    });

    const vecHigh = encodeWAddress(XLM_TESTNET_SAC, 9007199254740993n);
    assert.equal(vecHigh, 'WDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCABAAAAAAAAAAH3UC');
    assert.equal(decodeWAddress(vecHigh).customerId, 9007199254740993n);

    const vecMax = encodeWAddress(XLM_TESTNET_SAC, MAX_U64);
    assert.equal(vecMax, 'WDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGD7777777777777AZS');
    assert.equal(decodeWAddress(vecMax).customerId, MAX_U64);
  });

  it('provisions non-zero u64 W-addresses with round-trip verification and retries CSPRNG zero', () => {
    const provisioned = provisionWAddress(PHASE2_VAULT_C, '9007199254740999');
    assert.equal(provisioned.baseContractId, PHASE2_VAULT_C);
    assert.equal(provisioned.muxedId, 9007199254740999n);
    assert.equal(provisioned.muxedIdDecimal, '9007199254740999');
    assert.equal(provisioned.wAddress.length, 69);
    assert.equal(decodeWAddress(provisioned.wAddress).customerId, 9007199254740999n);

    // Explicit 0n rejected for provisioning (DB requires muxed_id >= 1)
    assert.throws(() => provisionWAddress(PHASE2_VAULT_C, 0n), RangeError);

    // Mocked CSPRNG returning all-zero first, then non-zero value
    let calls = 0;
    const id = generateRandomMuxedId(() => {
      calls += 1;
      return calls === 1
        ? new Uint8Array(8)
        : Uint8Array.from([0x00, 0x20, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07]);
    });
    assert.equal(calls, 2);
    assert.equal(id, 9007199254740999n);

    // Always-zero CSPRNG fails closed after maxAttempts
    assert.throws(() => generateRandomMuxedId(() => new Uint8Array(8), 3), InvariantViolationError);
  });

  it('rejects malformed addresses, wrong address types, JS numbers, and self-address roles', () => {
    assert.equal(parseAccountAddress(SAMPLE_G), SAMPLE_G);
    assert.equal(parseStellarAddress(SAMPLE_G), SAMPLE_G);
    assert.equal(parseStellarAddress(PHASE2_VAULT_C), PHASE2_VAULT_C);

    assert.throws(() => parseContractId(SAMPLE_G), InvalidAddressError);
    assert.throws(() => parseAccountAddress(PHASE2_VAULT_C), InvalidAddressError);
    assert.throws(() => encodeWAddress(SAMPLE_G, 1n), InvalidAddressError);
    assert.throws(() => encodeWAddress(PHASE2_VAULT_C, 42 as unknown as bigint), TypeError);

    const validW = encodeWAddress(PHASE2_VAULT_C, 42n);
    assert.equal(parseWAddress(validW), validW);
    assert.throws(() => parseStellarAddress(validW), InvalidAddressError);
    assert.throws(() => decodeWAddress(validW.toLowerCase()), InvalidAddressError);
    assert.throws(() => decodeWAddress(validW.slice(0, -1)), InvalidAddressError);
    assert.throws(() => decodeWAddress(` ${validW}`), InvalidAddressError);

    assert.throws(
      () => assertNotSelfAddress(parseContractId(PHASE2_VAULT_C), parseContractId(PHASE2_VAULT_C), 'sweeper'),
      InvariantViolationError,
    );
  });

  it('property (seed=0x57464c4f57334201): 1,000 random (contract, u64) round-trips preserve exact bit fidelity', () => {
    const nextU64 = createSeededPrng(0x57464c4f57334201n);
    const rawContract = new Uint8Array(32);
    const view = new DataView(rawContract.buffer);

    for (let i = 0; i < 1_000; i += 1) {
      view.setBigUint64(0, nextU64(), false);
      view.setBigUint64(8, nextU64(), false);
      view.setBigUint64(16, nextU64(), false);
      view.setBigUint64(24, nextU64(), false);
      const contractId = StrKey.encodeContract(rawContract);
      const customerId = nextU64();

      const wAddr = encodeWAddress(contractId, customerId);
      assert.equal(wAddr.length, 69);
      const decoded = decodeWAddress(wAddr);
      assert.equal(decoded.baseContractId, contractId);
      assert.equal(decoded.customerId, customerId);
    }
  });

  it('property: corrupting any single character position of a 69-char W-address fails CRC16 validation', () => {
    const validW = encodeWAddress(PHASE2_VAULT_C, 9007199254740999n);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

    for (let idx = 0; idx < validW.length; idx += 1) {
      const orig = validW[idx]!;
      const replacement = alphabet[(alphabet.indexOf(orig) + 1) % alphabet.length]!;
      const corrupted = `${validW.slice(0, idx)}${replacement}${validW.slice(idx + 1)}`;
      assert.throws(
        () => decodeWAddress(corrupted),
        InvalidAddressError,
        `Corrupted char at position ${idx} (${orig} -> ${replacement}) should be rejected`,
      );
    }
  });
});
