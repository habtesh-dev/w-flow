import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_I128,
  MAX_U64,
  MIN_I128,
  computeMigrationChecksum,
  formatI128,
  formatU64,
  parseI128,
  parseNonZeroU64,
  parsePositiveI128,
  parseU64,
  zDecimalI128,
  zDecimalPositiveI128,
  zDecimalU64,
} from '../src/index.js';

describe('packages/db strict bigint numeric & Zod boundaries', () => {
  it('parses and formats exact u64 boundaries including > MAX_SAFE_INTEGER and u64::MAX', () => {
    assert.equal(parseU64('0'), 0n);
    assert.equal(parseU64('9007199254740999'), 9007199254740999n);
    assert.equal(parseU64('18446744073709551615'), MAX_U64);
    assert.equal(formatU64(MAX_U64), '18446744073709551615');
    assert.equal(parseNonZeroU64('1'), 1n);

    assert.throws(() => parseNonZeroU64('0'), RangeError);
    assert.throws(() => parseU64('-1'), RangeError);
    assert.throws(() => parseU64('18446744073709551616'), RangeError);
    assert.throws(() => parseU64('01'), RangeError);
    assert.throws(() => parseU64('1.0'), RangeError);
  });

  it('unconditionally rejects JavaScript Number for u64 and i128', () => {
    assert.throws(() => parseU64(42 as unknown as string), TypeError);
    assert.throws(() => parseI128(42 as unknown as string), TypeError);
    assert.throws(() => parsePositiveI128(100 as unknown as string), TypeError);

    assert.equal(zDecimalU64.safeParse(42).success, false);
    assert.equal(zDecimalI128.safeParse(100).success, false);
    assert.equal(zDecimalPositiveI128.safeParse(100).success, false);
  });

  it('parses and formats exact i128 boundaries', () => {
    assert.equal(parseI128(MIN_I128.toString()), MIN_I128);
    assert.equal(parseI128(MAX_I128.toString()), MAX_I128);
    assert.equal(parsePositiveI128('1000000000000000000000000000000'), 10n ** 30n);
    assert.equal(formatI128(MAX_I128), MAX_I128.toString());

    assert.throws(() => parsePositiveI128('0'), RangeError);
    assert.throws(() => parsePositiveI128('-5'), RangeError);
    assert.throws(() => parseI128((MAX_I128 + 1n).toString()), RangeError);
    assert.throws(() => parseI128((MIN_I128 - 1n).toString()), RangeError);
  });

  it('validates canonical decimal strings via Zod schemas', () => {
    const parsedU64 = zDecimalU64.parse('9007199254740999');
    assert.equal(parsedU64, 9007199254740999n);

    const parsedI128 = zDecimalPositiveI128.parse('25000000');
    assert.equal(parsedI128, 25000000n);

    assert.equal(zDecimalU64.safeParse('18446744073709551616').success, false);
    assert.equal(zDecimalPositiveI128.safeParse('0').success, false);
    assert.equal(zDecimalI128.safeParse('1e10').success, false);
  });

  it('computes identical migration checksums across LF and CRLF line endings', () => {
    const lf = 'CREATE TABLE t (id INT);\nSELECT 1;\n';
    const crlf = 'CREATE TABLE t (id INT);\r\nSELECT 1;\r\n';
    assert.equal(computeMigrationChecksum(lf), computeMigrationChecksum(crlf));
    assert.notEqual(
      computeMigrationChecksum(lf),
      computeMigrationChecksum('CREATE TABLE t (id BIGINT);\nSELECT 1;\n'),
    );
  });
});
