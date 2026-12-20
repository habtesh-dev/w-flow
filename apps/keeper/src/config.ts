import { Networks } from '@stellar/stellar-sdk';
import { z } from 'zod';
import { loadLocalEnvFile } from '../../../packages/db/src/env.js';

export class ForbiddenKeeperEnvError extends Error {
  readonly forbiddenKeys: readonly string[];

  constructor(forbiddenKeys: readonly string[]) {
    super(
      `SECURITY BOUNDARY VIOLATION: apps/keeper is strictly read-only and refuses to start with any signing keys or secret seeds present: ${forbiddenKeys.join(', ')}`,
    );
    this.name = 'ForbiddenKeeperEnvError';
    this.forbiddenKeys = forbiddenKeys;
  }
}

const FORBIDDEN_KEY_NAME_PATTERNS: readonly RegExp[] = [
  /_SECRET_KEY$/i,
  /_PRIVATE_KEY$/i,
  /ADMIN.*(?:SECRET|PRIVATE|KEY|SEED)/i,
  /PAUSER.*(?:SECRET|PRIVATE|KEY|SEED)/i,
  /SWEEPER.*(?:SECRET|PRIVATE|KEY|SEED)/i,
  /MNEMONIC/i,
  /SEED_PHRASE/i,
];

const STELLAR_SECRET_SEED_VALUE_RE = /^S[A-Z2-7]{55}$/;

/**
 * Fail-closed zero-signing-key boot guard for apps/keeper.
 * Keeper NEVER holds Admin, Pauser, Sweeper, or any other Stellar signing key.
 */
export function assertNoSigningKeysInKeeperEnv(env: NodeJS.ProcessEnv): void {
  const violations: string[] = [];
  for (const [key, val] of Object.entries(env)) {
    if (val === undefined || val.trim().length === 0) {
      continue;
    }
    if (FORBIDDEN_KEY_NAME_PATTERNS.some((re) => re.test(key))) {
      violations.push(key);
      continue;
    }
    if (STELLAR_SECRET_SEED_VALUE_RE.test(val.trim())) {
      violations.push(`${key} (Stellar secret seed value forbidden in Keeper)`);
    }
  }
  if (violations.length > 0) {
    throw new ForbiddenKeeperEnvError(violations);
  }
}

const STRICT_NON_NEGATIVE_INT_RE = /^(?:0|[1-9][0-9]*)$/;

export function parseKeeperSafeInt(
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
 * Redact RPC URL to `protocol//host` before logging so embedded credentials,
 * path tokens, query keys, and fragments never leak into structured logs.
 */
export function redactKeeperRpcUrl(rawUrl: string): string {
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
      return parseKeeperSafeInt(val, label, min, max);
    } catch (err) {
      ctx.addIssue({
        code: 'custom',
        message: err instanceof Error ? err.message : String(err),
      });
      return z.NEVER;
    }
  });
}

const KeeperEnvSchema = z.object({
  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL is required')
    .refine(
      (u) => u.startsWith('postgres://') || u.startsWith('postgresql://'),
      'DATABASE_URL must start with postgres:// or postgresql://',
    ),
  KEEPER_NETWORK_PASSPHRASE: z
    .string()
    .trim()
    .min(1, 'KEEPER_NETWORK_PASSPHRASE is required')
    .refine(
      (p) => p !== Networks.PUBLIC,
      'Mainnet passphrase (Networks.PUBLIC) is strictly forbidden in Phase 3E',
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
  KEEPER_RPC_TIMEOUT_MS: strictSafeIntSchema('KEEPER_RPC_TIMEOUT_MS', 1_000, 120_000),
  KEEPER_POLL_INTERVAL_MS: strictSafeIntSchema('KEEPER_POLL_INTERVAL_MS', 200, 300_000),
  KEEPER_MAX_CONCURRENT_VAULTS: strictSafeIntSchema('KEEPER_MAX_CONCURRENT_VAULTS', 1, 32),
  KEEPER_SHUTDOWN_TIMEOUT_MS: strictSafeIntSchema('KEEPER_SHUTDOWN_TIMEOUT_MS', 1_000, 120_000),
  KEEPER_MAX_INDEXER_LAG_LEDGERS: strictSafeIntSchema('KEEPER_MAX_INDEXER_LAG_LEDGERS', 0, 1_000),
  KEEPER_MAX_INDEXER_STALE_SECONDS: strictSafeIntSchema('KEEPER_MAX_INDEXER_STALE_SECONDS', 5, 3_600),
  KEEPER_MAX_IN_FLIGHT_BATCH_AGE_SECONDS: strictSafeIntSchema(
    'KEEPER_MAX_IN_FLIGHT_BATCH_AGE_SECONDS',
    5,
    86_400,
  ),
  KEEPER_MAX_SWEEP_BACKLOG_AGE_SECONDS: strictSafeIntSchema(
    'KEEPER_MAX_SWEEP_BACKLOG_AGE_SECONDS',
    10,
    86_400,
  ),
  KEEPER_MAX_HEALTH_AGE_SECONDS: strictSafeIntSchema('KEEPER_MAX_HEALTH_AGE_SECONDS', 5, 3_600),
  KEEPER_MAX_RECON_AGE_SECONDS: strictSafeIntSchema('KEEPER_MAX_RECON_AGE_SECONDS', 5, 3_600),
  KEEPER_MAX_PROVIDER_LEDGER_SKEW: strictSafeIntSchema('KEEPER_MAX_PROVIDER_LEDGER_SKEW', 0, 100),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
});

export interface KeeperConfig {
  readonly databaseUrl: string;
  readonly networkPassphrase: string;
  readonly primaryRpcUrl: string;
  readonly primaryRpcProviderId: string;
  readonly secondaryRpcUrl: string | undefined;
  readonly secondaryRpcProviderId: string;
  readonly rpcTimeoutMs: number;
  readonly pollIntervalMs: number;
  readonly maxConcurrentVaults: number;
  readonly shutdownTimeoutMs: number;
  readonly maxIndexerLagLedgers: bigint;
  readonly maxIndexerStaleSeconds: number;
  readonly maxInFlightBatchAgeSeconds: number;
  readonly maxSweepBacklogAgeSeconds: number;
  readonly maxHealthAgeSeconds: number;
  readonly maxReconAgeSeconds: number;
  readonly maxProviderLedgerSkew: bigint;
  readonly logLevel: z.infer<typeof KeeperEnvSchema>['LOG_LEVEL'];
}

export function loadKeeperConfig(
  env: NodeJS.ProcessEnv = process.env,
  { loadDotEnv = true }: { loadDotEnv?: boolean } = {},
): KeeperConfig {
  if (loadDotEnv) {
    loadLocalEnvFile();
  }
  assertNoSigningKeysInKeeperEnv(env);

  const secondaryRaw = env['SECONDARY_RPC_URL']?.trim();
  const parsed = KeeperEnvSchema.parse({
    DATABASE_URL: env['DATABASE_URL'],
    KEEPER_NETWORK_PASSPHRASE: env['KEEPER_NETWORK_PASSPHRASE'] ?? Networks.TESTNET,
    PRIMARY_RPC_URL: env['PRIMARY_RPC_URL'] ?? 'https://soroban-testnet.stellar.org',
    PRIMARY_RPC_PROVIDER_ID: env['PRIMARY_RPC_PROVIDER_ID'] ?? 'primary',
    SECONDARY_RPC_URL: secondaryRaw && secondaryRaw.length > 0 ? secondaryRaw : undefined,
    SECONDARY_RPC_PROVIDER_ID: env['SECONDARY_RPC_PROVIDER_ID'] ?? 'secondary',
    KEEPER_RPC_TIMEOUT_MS: env['KEEPER_RPC_TIMEOUT_MS'] ?? 15_000,
    KEEPER_POLL_INTERVAL_MS: env['KEEPER_POLL_INTERVAL_MS'] ?? 15_000,
    KEEPER_MAX_CONCURRENT_VAULTS: env['KEEPER_MAX_CONCURRENT_VAULTS'] ?? 2,
    KEEPER_SHUTDOWN_TIMEOUT_MS: env['KEEPER_SHUTDOWN_TIMEOUT_MS'] ?? 30_000,
    KEEPER_MAX_INDEXER_LAG_LEDGERS: env['KEEPER_MAX_INDEXER_LAG_LEDGERS'] ?? 10,
    KEEPER_MAX_INDEXER_STALE_SECONDS: env['KEEPER_MAX_INDEXER_STALE_SECONDS'] ?? 120,
    KEEPER_MAX_IN_FLIGHT_BATCH_AGE_SECONDS:
      env['KEEPER_MAX_IN_FLIGHT_BATCH_AGE_SECONDS'] ?? 300,
    KEEPER_MAX_SWEEP_BACKLOG_AGE_SECONDS:
      env['KEEPER_MAX_SWEEP_BACKLOG_AGE_SECONDS'] ?? 600,
    KEEPER_MAX_HEALTH_AGE_SECONDS: env['KEEPER_MAX_HEALTH_AGE_SECONDS'] ?? 120,
    KEEPER_MAX_RECON_AGE_SECONDS: env['KEEPER_MAX_RECON_AGE_SECONDS'] ?? 300,
    KEEPER_MAX_PROVIDER_LEDGER_SKEW: env['KEEPER_MAX_PROVIDER_LEDGER_SKEW'] ?? 10,
    LOG_LEVEL: env['LOG_LEVEL'] ?? 'info',
  });

  if (
    parsed.SECONDARY_RPC_URL &&
    parsed.SECONDARY_RPC_PROVIDER_ID === parsed.PRIMARY_RPC_PROVIDER_ID
  ) {
    throw new Error(
      'SECONDARY_RPC_PROVIDER_ID must differ from PRIMARY_RPC_PROVIDER_ID so provider observations are never confused',
    );
  }

  return {
    databaseUrl: parsed.DATABASE_URL,
    networkPassphrase: parsed.KEEPER_NETWORK_PASSPHRASE,
    primaryRpcUrl: parsed.PRIMARY_RPC_URL,
    primaryRpcProviderId: parsed.PRIMARY_RPC_PROVIDER_ID,
    secondaryRpcUrl: parsed.SECONDARY_RPC_URL,
    secondaryRpcProviderId: parsed.SECONDARY_RPC_PROVIDER_ID,
    rpcTimeoutMs: parsed.KEEPER_RPC_TIMEOUT_MS,
    pollIntervalMs: parsed.KEEPER_POLL_INTERVAL_MS,
    maxConcurrentVaults: parsed.KEEPER_MAX_CONCURRENT_VAULTS,
    shutdownTimeoutMs: parsed.KEEPER_SHUTDOWN_TIMEOUT_MS,
    maxIndexerLagLedgers: BigInt(parsed.KEEPER_MAX_INDEXER_LAG_LEDGERS),
    maxIndexerStaleSeconds: parsed.KEEPER_MAX_INDEXER_STALE_SECONDS,
    maxInFlightBatchAgeSeconds: parsed.KEEPER_MAX_IN_FLIGHT_BATCH_AGE_SECONDS,
    maxSweepBacklogAgeSeconds: parsed.KEEPER_MAX_SWEEP_BACKLOG_AGE_SECONDS,
    maxHealthAgeSeconds: parsed.KEEPER_MAX_HEALTH_AGE_SECONDS,
    maxReconAgeSeconds: parsed.KEEPER_MAX_RECON_AGE_SECONDS,
    maxProviderLedgerSkew: BigInt(parsed.KEEPER_MAX_PROVIDER_LEDGER_SKEW),
    logLevel: parsed.LOG_LEVEL,
  };
}
