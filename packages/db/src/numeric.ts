import { z } from 'zod';

declare const u64Brand: unique symbol;
declare const i128Brand: unique symbol;
declare const positiveI128Brand: unique symbol;
declare const decimalU64Brand: unique symbol;
declare const decimalI128Brand: unique symbol;

export type U64 = bigint & { readonly [u64Brand]: 'U64' };
export type I128 = bigint & { readonly [i128Brand]: 'I128' };
export type PositiveI128 = I128 & { readonly [positiveI128Brand]: 'PositiveI128' };
export type DecimalU64String = string & { readonly [decimalU64Brand]: 'DecimalU64String' };
export type DecimalI128String = string & { readonly [decimalI128Brand]: 'DecimalI128String' };

export const MIN_U64 = 0n;
export const MAX_U64 = (1n << 64n) - 1n; // 18446744073709551615n
export const MIN_I128 = -(1n << 127n); // -170141183460469231731687303715884105728n
export const MAX_I128 = (1n << 127n) - 1n; // 170141183460469231731687303715884105727n

const CANONICAL_UNSIGNED_DECIMAL_RE = /^(?:0|[1-9][0-9]*)$/;
const CANONICAL_SIGNED_DECIMAL_RE = /^(?:0|-?[1-9][0-9]*)$/;

function rejectJsNumber(value: unknown, label: string): void {
  if (typeof value === 'number') {
    throw new TypeError(
      `${label} must NEVER be a JavaScript Number; provide a bigint or canonical base-10 decimal string`,
    );
  }
}

/**
 * Parse and validate an unsigned 64-bit integer strictly as bigint.
 * Rejects JavaScript numbers unconditionally to prevent silent precision loss.
 */
export function parseU64(value: string | bigint): U64 {
  rejectJsNumber(value, 'u64');

  let parsed: bigint;
  if (typeof value === 'bigint') {
    parsed = value;
  } else if (typeof value === 'string') {
    if (!CANONICAL_UNSIGNED_DECIMAL_RE.test(value)) {
      throw new RangeError(`Invalid canonical unsigned decimal u64 string: "${value}"`);
    }
    parsed = BigInt(value);
  } else {
    throw new TypeError(`Unsupported u64 value type: ${typeof value}`);
  }

  if (parsed < MIN_U64 || parsed > MAX_U64) {
    throw new RangeError(`u64 value out of range [0, ${MAX_U64.toString()}]: ${parsed.toString()}`);
  }
  return parsed as U64;
}

/**
 * Parse and validate a non-zero unsigned 64-bit integer (e.g. CAP-84 customer muxed_id).
 */
export function parseNonZeroU64(value: string | bigint): U64 {
  const parsed = parseU64(value);
  if (parsed === 0n) {
    throw new RangeError('u64 value must be >= 1');
  }
  return parsed;
}

/**
 * Parse and validate a signed 128-bit integer strictly as bigint.
 * Rejects JavaScript numbers unconditionally.
 */
export function parseI128(value: string | bigint): I128 {
  rejectJsNumber(value, 'i128');

  let parsed: bigint;
  if (typeof value === 'bigint') {
    parsed = value;
  } else if (typeof value === 'string') {
    if (!CANONICAL_SIGNED_DECIMAL_RE.test(value)) {
      throw new RangeError(`Invalid canonical signed decimal i128 string: "${value}"`);
    }
    parsed = BigInt(value);
  } else {
    throw new TypeError(`Unsupported i128 value type: ${typeof value}`);
  }

  if (parsed < MIN_I128 || parsed > MAX_I128) {
    throw new RangeError(
      `i128 value out of range [${MIN_I128.toString()}, ${MAX_I128.toString()}]: ${parsed.toString()}`,
    );
  }
  return parsed as I128;
}

/**
 * Parse and validate a strictly positive i128 token amount (> 0).
 */
export function parsePositiveI128(value: string | bigint): PositiveI128 {
  const parsed = parseI128(value);
  if (parsed <= 0n) {
    throw new RangeError(`i128 amount must be strictly positive (> 0), got: ${parsed.toString()}`);
  }
  return parsed as PositiveI128;
}

export function formatU64(value: U64 | bigint): DecimalU64String {
  return parseU64(value).toString(10) as DecimalU64String;
}

export function formatI128(value: I128 | bigint): DecimalI128String {
  return parseI128(value).toString(10) as DecimalI128String;
}

/**
 * Zod schema accepting ONLY a canonical base-10 decimal string representing a u64,
 * transforming it to a branded bigint U64. Rejects JS numbers explicitly.
 */
export const zDecimalU64 = z
  .string({ error: 'u64 must be a canonical decimal string (JS numbers are forbidden)' })
  .refine((val) => CANONICAL_UNSIGNED_DECIMAL_RE.test(val), {
    message: 'Invalid canonical unsigned decimal u64 string',
  })
  .transform((val, ctx): U64 => {
    try {
      return parseU64(val);
    } catch (err) {
      ctx.addIssue({
        code: 'custom',
        message: err instanceof Error ? err.message : 'Invalid u64',
      });
      return z.NEVER;
    }
  });

/**
 * Zod schema accepting ONLY a canonical base-10 decimal string representing an i128,
 * transforming it to a branded bigint I128. Rejects JS numbers explicitly.
 */
export const zDecimalI128 = z
  .string({ error: 'i128 must be a canonical decimal string (JS numbers are forbidden)' })
  .refine((val) => CANONICAL_SIGNED_DECIMAL_RE.test(val), {
    message: 'Invalid canonical signed decimal i128 string',
  })
  .transform((val, ctx): I128 => {
    try {
      return parseI128(val);
    } catch (err) {
      ctx.addIssue({
        code: 'custom',
        message: err instanceof Error ? err.message : 'Invalid i128',
      });
      return z.NEVER;
    }
  });

/**
 * Zod schema accepting ONLY a canonical base-10 decimal string representing a positive i128 (> 0).
 */
export const zDecimalPositiveI128 = zDecimalI128.transform((val, ctx): PositiveI128 => {
  if (val <= 0n) {
    ctx.addIssue({
      code: 'custom',
      message: `i128 amount must be strictly positive (> 0), got ${val.toString()}`,
    });
    return z.NEVER;
  }
  return val as PositiveI128;
});
