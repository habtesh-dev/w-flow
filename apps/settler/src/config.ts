import { Networks } from '@stellar/stellar-sdk';
import { z } from 'zod';
import { type U64, parseU64 } from '../../../packages/core/src/index.js';
import { loadLocalEnvFile } from '../../../packages/db/src/env.js';

export class ForbiddenSettlerEnvError extends Error {
  readonly forbiddenKeys: readonly string[];

  constructor(forbiddenKeys: readonly string[]) {
    super(
      `SECURITY BOUNDARY VIOLATION: apps/settler refuses to start with privileged or unauthorized secret environment variables present: ${forbiddenKeys.join(', ')}`,
    );
    this.name = 'ForbiddenSettlerEnvError';
    this.forbiddenKeys = forbiddenKeys;
  }
}

const PRIVILEGED_OR_FORBIDDEN_KEY_PATTERNS: readonly RegExp[] = [
  /^ADMIN_SECRET_KEY$/i,
  /^PAUSER_SECRET_KEY$/i,
  /ADMIN.*(?:SECRET|PRIVATE|KEY|SEED)/i,
  /PAUSER.*(?:SECRET|PRIVATE|KEY|SEED)/i,
  /_PRIVATE_KEY$/i,
  /MNEMONIC/i,
  /SEED_PHRASE/i,
];

const STELLAR_SECRET_SEED_VALUE_RE = /^S[A-Z2-7]{55}$/;
const PERMITTED_SIGNER_ENV_KEYS = new Set<string>(['SWEEPER_SECRET_KEY']);

/**
 * Fail-closed boot guard ensuring apps/settler NEVER sees Admin keys, Pauser keys,
 * mnemonics, seed phrases, or stray Stellar secret seeds outside SWEEPER_SECRET_KEY.
 */
export function assertNoPrivilegedKeysInSettlerEnv(env: NodeJS.ProcessEnv): void {
  const violations: string[] = [];
  for (const [key, val] of Object.entries(env)) {
    if (val === undefined || val.trim().length === 0) {
      continue;
    }
    if (PRIVILEGED_OR_FORBIDDEN_KEY_PATTERNS.some((re) => re.test(key))) {
      violations.push(key);
      continue;
    }
    if (/_SECRET_KEY$/i.test(key) && !PERMITTED_SIGNER_ENV_KEYS.has(key)) {
      violations.push(key);
      continue;
    }
    if (!PERMITTED_SIGNER_ENV_KEYS.has(key) && STELLAR_SECRET_SEED_VALUE_RE.test(val.trim())) {
      violations.push(`${key} (unexpected Stellar secret seed value)`);
    }
  }
  if (violations.length > 0) {
    throw new ForbiddenSettlerEnvError(violations);
  }
}

const STRICT_NON_NEGATIVE_INT_RE = /^(?:0|[1-9][0-9]*)$/;

export function parseStrictSafeInt(
  raw: unknown,
  label: string,
  min: number,
  max: number,
): number {
  let num: number;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) {
      throw new RangeError(`${label} must be a safe integer (got ${String(raw)})`);
    }
    num = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!STRICT_NON_NEGATIVE_INT_RE.test(trimmed)) {
      throw new RangeError(`${label} must be a base-10 integer string (got "${raw}")`);
    }
    num = Number(trimmed);
    if (!Number.isSafeInteger(num)) {
      throw new RangeError(`${label} exceeds Number.MAX_SAFE_INTEGER (got "${raw}")`);
    }
  } else {
    throw new TypeError(`${label} must be a safe integer or integer string (got ${typeof raw})`);
  }

  if (num < min || num > max) {
    throw new RangeError(`${label} must be within [${min}, ${max}] (got ${num})`);
  }
  return num;
}

/**
 * Redact an RPC URL down to `protocol//host` before logging so embedded credentials,
 * path tokens, query keys, and fragments can never leak into logs.
 */
export function redactRpcUrlForLogging(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '[REDACTED_NON_HTTP_URL]';
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '[REDACTED_INVALID_URL]';
  }
}

function strictSafeIntSchema(label: string, min: number, max: number) {
  return z.unknown().transform((val, ctx): number => {
    try {
      return parseStrictSafeInt(val, label, min, max);
    } catch (err) {
      ctx.addIssue({
        code: 'custom',
        message: err instanceof Error ? err.message : String(err),
      });
      return z.NEVER;
    }
  });
}

function positiveU64DecimalSchema(label: string) {
  return z.unknown().transform((val, ctx): U64 => {
    if (typeof val !== 'string') {
      ctx.addIssue({
        code: 'custom',
        message: `${label} must be a canonical base-10 integer string (JS Number forbidden)`,
      });
      return z.NEVER;
    }
    try {
      const parsed = parseU64(val.trim());
      if (parsed === 0n) {
        ctx.addIssue({
          code: 'custom',
          message: `${label} must be > 0`,
        });
        return z.NEVER;
      }
      return parsed;
    } catch (err) {
      ctx.addIssue({
        code: 'custom',
        message: err instanceof Error ? err.message : String(err),
      });
      return z.NEVER;
    }
  });
}

const SettlerEnvSchema = z.object({
  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL is required')
    .refine(
      (u) => u.startsWith('postgres://') || u.startsWith('postgresql://'),
      'DATABASE_URL must start with postgres:// or postgresql://',
    ),
  SETTLER_NETWORK_PASSPHRASE: z
    .string()
    .trim()
    .min(1, 'SETTLER_NETWORK_PASSPHRASE is required')
    .refine(
      (p) => p !== Networks.PUBLIC,
      'Mainnet passphrase (Networks.PUBLIC) is strictly forbidden in Milestone 3D',
    ),
  PRIMARY_RPC_URL: z
    .string()
    .url('PRIMARY_RPC_URL must be a valid http(s) URL')
    .refine((u) => u.startsWith('http://') || u.startsWith('https://'), 'Must be http(s) URL'),
  PRIMARY_RPC_PROVIDER_ID: z.string().trim().min(1).default('primary'),
  SECONDARY_RPC_URL: z
    .string()
    .url('SECONDARY_RPC_URL must be a valid http(s) URL')
    .refine((u) => u.startsWith('http://') || u.startsWith('https://'), 'Must be http(s) URL')
    .optional(),
  SECONDARY_RPC_PROVIDER_ID: z.string().trim().min(1).default('secondary'),
  SETTLER_RPC_TIMEOUT_MS: strictSafeIntSchema('SETTLER_RPC_TIMEOUT_MS', 1_000, 120_000),
  SETTLER_TX_TIMEOUT_LEDGERS: strictSafeIntSchema('SETTLER_TX_TIMEOUT_LEDGERS', 6, 120),
  SETTLER_TX_POLL_INTERVAL_MS: strictSafeIntSchema('SETTLER_TX_POLL_INTERVAL_MS', 200, 15_000),
  SETTLER_TX_MAX_INLINE_POLLS: strictSafeIntSchema('SETTLER_TX_MAX_INLINE_POLLS', 1, 60),
  SETTLER_MAX_SEND_RETRIES: strictSafeIntSchema('SETTLER_MAX_SEND_RETRIES', 0, 5),
  SETTLER_MAX_FEE_STROOPS: positiveU64DecimalSchema('SETTLER_MAX_FEE_STROOPS'),
  SETTLER_MAX_DEPOSITS_PER_BATCH: strictSafeIntSchema('SETTLER_MAX_DEPOSITS_PER_BATCH', 1, 5_000),
  SETTLER_MAX_INDEXER_LAG_LEDGERS: strictSafeIntSchema('SETTLER_MAX_INDEXER_LAG_LEDGERS', 0, 1_000),
  SETTLER_MAX_HEALTH_AGE_SECONDS: strictSafeIntSchema('SETTLER_MAX_HEALTH_AGE_SECONDS', 5, 3_600),
  SETTLER_MAX_RECON_AGE_SECONDS: strictSafeIntSchema('SETTLER_MAX_RECON_AGE_SECONDS', 5, 3_600),
  SETTLER_POLL_INTERVAL_MS: strictSafeIntSchema('SETTLER_POLL_INTERVAL_MS', 200, 300_000),
  SETTLER_MAX_CONCURRENT_VAULTS: strictSafeIntSchema('SETTLER_MAX_CONCURRENT_VAULTS', 1, 32),
  SETTLER_SHUTDOWN_TIMEOUT_MS: strictSafeIntSchema('SETTLER_SHUTDOWN_TIMEOUT_MS', 1_000, 120_000),
  SETTLER_SIGNER_LOCK_MAX_ATTEMPTS: strictSafeIntSchema('SETTLER_SIGNER_LOCK_MAX_ATTEMPTS', 1, 200),
  SETTLER_SIGNER_LOCK_RETRY_MS: strictSafeIntSchema('SETTLER_SIGNER_LOCK_RETRY_MS', 10, 5_000),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
});

/**
 * Operational settler configuration. Intentionally NEVER stores SWEEPER_SECRET_KEY
 * or any private key material so config snapshots can never leak secrets.
 */
export interface SettlerConfig {
  readonly databaseUrl: string;
  readonly networkPassphrase: string;
  readonly primaryRpcUrl: string;
  readonly primaryRpcProviderId: string;
  readonly secondaryRpcUrl: string | undefined;
  readonly secondaryRpcProviderId: string;
  readonly rpcTimeoutMs: number;
  readonly txTimeoutLedgers: bigint;
  readonly txPollIntervalMs: number;
  readonly txMaxInlinePolls: number;
  readonly maxSendRetries: number;
  readonly maxFeeStroops: U64;
  readonly maxDepositsPerBatch: number;
  readonly maxIndexerLagLedgers: bigint;
  readonly maxHealthAgeSeconds: number;
  readonly maxReconAgeSeconds: number;
  readonly pollIntervalMs: number;
  readonly maxConcurrentVaults: number;
  readonly shutdownTimeoutMs: number;
  readonly signerLockMaxAttempts: number;
  readonly signerLockRetryDelayMs: number;
  readonly logLevel: z.infer<typeof SettlerEnvSchema>['LOG_LEVEL'];
}

export function loadSettlerConfig(
  env: NodeJS.ProcessEnv = process.env,
  { loadDotEnv = true }: { loadDotEnv?: boolean } = {},
): SettlerConfig {
  if (loadDotEnv) {
    loadLocalEnvFile();
  }
  assertNoPrivilegedKeysInSettlerEnv(env);

  const secondaryRaw = env['SECONDARY_RPC_URL']?.trim();
  const parsed = SettlerEnvSchema.parse({
    DATABASE_URL: env['DATABASE_URL'],
    SETTLER_NETWORK_PASSPHRASE:
      env['SETTLER_NETWORK_PASSPHRASE'] ?? Networks.TESTNET,
    PRIMARY_RPC_URL: env['PRIMARY_RPC_URL'] ?? 'https://soroban-testnet.stellar.org',
    PRIMARY_RPC_PROVIDER_ID: env['PRIMARY_RPC_PROVIDER_ID'] ?? 'primary',
    SECONDARY_RPC_URL: secondaryRaw && secondaryRaw.length > 0 ? secondaryRaw : undefined,
    SECONDARY_RPC_PROVIDER_ID: env['SECONDARY_RPC_PROVIDER_ID'] ?? 'secondary',
    SETTLER_RPC_TIMEOUT_MS: env['SETTLER_RPC_TIMEOUT_MS'] ?? 15_000,
    SETTLER_TX_TIMEOUT_LEDGERS: env['SETTLER_TX_TIMEOUT_LEDGERS'] ?? 24,
    SETTLER_TX_POLL_INTERVAL_MS: env['SETTLER_TX_POLL_INTERVAL_MS'] ?? 2_000,
    SETTLER_TX_MAX_INLINE_POLLS: env['SETTLER_TX_MAX_INLINE_POLLS'] ?? 20,
    SETTLER_MAX_SEND_RETRIES: env['SETTLER_MAX_SEND_RETRIES'] ?? 2,
    SETTLER_MAX_FEE_STROOPS: env['SETTLER_MAX_FEE_STROOPS'] ?? '1000000',
    SETTLER_MAX_DEPOSITS_PER_BATCH: env['SETTLER_MAX_DEPOSITS_PER_BATCH'] ?? 500,
    SETTLER_MAX_INDEXER_LAG_LEDGERS: env['SETTLER_MAX_INDEXER_LAG_LEDGERS'] ?? 2,
    SETTLER_MAX_HEALTH_AGE_SECONDS: env['SETTLER_MAX_HEALTH_AGE_SECONDS'] ?? 120,
    SETTLER_MAX_RECON_AGE_SECONDS: env['SETTLER_MAX_RECON_AGE_SECONDS'] ?? 300,
    SETTLER_POLL_INTERVAL_MS: env['SETTLER_POLL_INTERVAL_MS'] ?? 5_000,
    SETTLER_MAX_CONCURRENT_VAULTS: env['SETTLER_MAX_CONCURRENT_VAULTS'] ?? 2,
    SETTLER_SHUTDOWN_TIMEOUT_MS: env['SETTLER_SHUTDOWN_TIMEOUT_MS'] ?? 30_000,
    SETTLER_SIGNER_LOCK_MAX_ATTEMPTS: env['SETTLER_SIGNER_LOCK_MAX_ATTEMPTS'] ?? 25,
    SETTLER_SIGNER_LOCK_RETRY_MS: env['SETTLER_SIGNER_LOCK_RETRY_MS'] ?? 40,
    LOG_LEVEL: env['LOG_LEVEL'] ?? 'info',
  });

  if (
    parsed.SECONDARY_RPC_URL &&
    parsed.SECONDARY_RPC_PROVIDER_ID === parsed.PRIMARY_RPC_PROVIDER_ID
  ) {
    throw new Error(
      'SECONDARY_RPC_PROVIDER_ID must differ from PRIMARY_RPC_PROVIDER_ID so provider results are never confused',
    );
  }

  return {
    databaseUrl: parsed.DATABASE_URL,
    networkPassphrase: parsed.SETTLER_NETWORK_PASSPHRASE,
    primaryRpcUrl: parsed.PRIMARY_RPC_URL,
    primaryRpcProviderId: parsed.PRIMARY_RPC_PROVIDER_ID,
    secondaryRpcUrl: parsed.SECONDARY_RPC_URL,
    secondaryRpcProviderId: parsed.SECONDARY_RPC_PROVIDER_ID,
    rpcTimeoutMs: parsed.SETTLER_RPC_TIMEOUT_MS,
    txTimeoutLedgers: BigInt(parsed.SETTLER_TX_TIMEOUT_LEDGERS),
    txPollIntervalMs: parsed.SETTLER_TX_POLL_INTERVAL_MS,
    txMaxInlinePolls: parsed.SETTLER_TX_MAX_INLINE_POLLS,
    maxSendRetries: parsed.SETTLER_MAX_SEND_RETRIES,
    maxFeeStroops: parsed.SETTLER_MAX_FEE_STROOPS,
    maxDepositsPerBatch: parsed.SETTLER_MAX_DEPOSITS_PER_BATCH,
    maxIndexerLagLedgers: BigInt(parsed.SETTLER_MAX_INDEXER_LAG_LEDGERS),
    maxHealthAgeSeconds: parsed.SETTLER_MAX_HEALTH_AGE_SECONDS,
    maxReconAgeSeconds: parsed.SETTLER_MAX_RECON_AGE_SECONDS,
    pollIntervalMs: parsed.SETTLER_POLL_INTERVAL_MS,
    maxConcurrentVaults: parsed.SETTLER_MAX_CONCURRENT_VAULTS,
    shutdownTimeoutMs: parsed.SETTLER_SHUTDOWN_TIMEOUT_MS,
    signerLockMaxAttempts: parsed.SETTLER_SIGNER_LOCK_MAX_ATTEMPTS,
    signerLockRetryDelayMs: parsed.SETTLER_SIGNER_LOCK_RETRY_MS,
    logLevel: parsed.LOG_LEVEL,
  };
}
