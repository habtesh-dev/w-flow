import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_I128,
  MAX_U32,
  MAX_U64,
  MIN_I128,
  NumericPrecisionError,
  checkedAddI128,
  checkedSubI128,
  formatI128,
  formatLedgerSeq,
  formatU64,
  parseI128,
  parseLedgerSeq,
  parseNonNegativeI128,
  parseNonZeroU64,
  parsePositiveI128,
  parseRpcLedgerSeq,
  parseU64,
  sumI128,
  zDecimalI128,
  zDecimalNonNegativeI128,
  zDecimalNonZeroU64,
  zDecimalPositiveI128,
  zDecimalU64,
} from '../src/index.js';

describe('packages/core numeric exact bigint & Zod string-only boundaries', () => {
  it('handles full u64 boundary spectrum without precision loss', () => {
    const boundaries = [
      0n,
      1n,
      (1n << 32n) - 1n,
      1n << 32n,
      (1n << 53n) - 1n,
      1n << 53n,
      9007199254740993n,
      9007199254740999n,
      (1n << 63n) - 1n,
      1n << 63n,
      MAX_U64,
    ];
    for (const value of boundaries) {
      const str = formatU64(value);
      assert.equal(parseU64(str), value);
      assert.equal(parseU64(value), value);
      assert.equal(zDecimalU64.parse(str), value);
    }

    assert.equal(parseNonZeroU64('1'), 1n);
    assert.equal(zDecimalNonZeroU64.parse(MAX_U64.toString()), MAX_U64);
    assert.throws(() => parseNonZeroU64('0'), RangeError);
    assert.equal(zDecimalNonZeroU64.safeParse('0').success, false);
  });

  it('unconditionally rejects JS Number and malformed strings for u64, i128, and ledger_seq', () => {
    assert.throws(() => parseU64(0 as unknown as string), TypeError);
    assert.throws(() => parseU64(9007199254740991 as unknown as string), TypeError);
    assert.throws(() => parseI128(100 as unknown as string), TypeError);
    assert.throws(() => parsePositiveI128(100 as unknown as string), TypeError);
    assert.throws(() => parseLedgerSeq(100 as unknown as string), TypeError);

    for (const bad of ['', ' ', '01', '-0', '1.0', '1e7', ' 1', '1 ', '-1', '18446744073709551616']) {
      assert.throws(() => parseU64(bad), RangeError, `Expected parseU64("${bad}") to fail`);
      assert.equal(zDecimalU64.safeParse(bad).success, false);
    }

    assert.equal(zDecimalU64.safeParse(42).success, false);
    assert.equal(zDecimalI128.safeParse(42).success, false);
    assert.equal(zDecimalPositiveI128.safeParse(42).success, false);
    assert.equal(zDecimalNonNegativeI128.safeParse(-1).success, false);
  });

  it('handles full i128 boundaries and checked overflow/underflow arithmetic', () => {
    assert.equal(parseI128(MIN_I128.toString()), MIN_I128);
    assert.equal(parseI128(MAX_I128.toString()), MAX_I128);
    assert.equal(formatI128(MIN_I128), MIN_I128.toString());
    assert.equal(parseNonNegativeI128('0'), 0n);
    assert.equal(parsePositiveI128('1'), 1n);
    assert.throws(() => parseNonNegativeI128('-1'), RangeError);
    assert.throws(() => parsePositiveI128('0'), RangeError);
    assert.throws(() => parseI128((MAX_I128 + 1n).toString()), RangeError);
    assert.throws(() => parseI128((MIN_I128 - 1n).toString()), RangeError);

    assert.equal(checkedAddI128(MAX_I128 - 5n, 5n), MAX_I128);
    assert.equal(checkedSubI128(MIN_I128 + 5n, 5n), MIN_I128);
    assert.equal(sumI128([10n, 20n, -5n]), 25n);

    assert.throws(() => checkedAddI128(MAX_I128, 1n), NumericPrecisionError);
    assert.throws(() => checkedSubI128(MIN_I128, 1n), NumericPrecisionError);
  });

  it('validates Soroban u32 ledger sequences via bigint and explicit RPC adapter', () => {
    assert.equal(parseLedgerSeq('0'), 0n);
    assert.equal(parseLedgerSeq(MAX_U32), MAX_U32);
    assert.equal(formatLedgerSeq(parseLedgerSeq('6259803')), '6259803');
    assert.throws(() => parseLedgerSeq(MAX_U32 + 1n), RangeError);

    assert.equal(parseRpcLedgerSeq(0), 0n);
    assert.equal(parseRpcLedgerSeq(0xffff_ffff), MAX_U32);
    assert.throws(() => parseRpcLedgerSeq(-1), RangeError);
    assert.throws(() => parseRpcLedgerSeq(1.5), RangeError);
    assert.throws(() => parseRpcLedgerSeq(0x1_0000_0000), RangeError);
  });
});
