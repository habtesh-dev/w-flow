import { z } from 'zod';
import { loadLocalEnvFile } from '../../../packages/db/src/env.js';

export class ForbiddenIndexerEnvError extends Error {
  readonly forbiddenKeys: readonly string[];

  constructor(forbiddenKeys: readonly string[]) {
    super(
      `SECURITY BOUNDARY VIOLATION: apps/indexer refuses to start with signing-key environment variables present: ${forbiddenKeys.join(', ')}`,
    );
    this.name = 'ForbiddenIndexerEnvError';
    this.forbiddenKeys = forbiddenKeys;
  }
}

const FORBIDDEN_KEY_PATTERNS: readonly RegExp[] = [
  /^SWEEPER_SECRET_KEY$/i,
  /^ADMIN_SECRET_KEY$/i,
  /^PAUSER_SECRET_KEY$/i,
  /^KMS_SWEEPER_KEY_ID$/i,
  /^SIGNER_/i,
  /_SECRET_KEY$/i,
  /_PRIVATE_KEY$/i,
  /MNEMONIC/i,
  /SEED_PHRASE/i,
];

const STELLAR_SECRET_SEED_VALUE_RE = /^S[A-Z2-7]{55}$/;

/**
 * Fail-closed boot guard ensuring zero Stellar signing keys or KMS credentials
 * are ever exposed to the read-only apps/indexer process.
 */
export function assertNoSigningKeysInEnv(env: NodeJS.ProcessEnv): void {
  const violations: string[] = [];
  for (const [key, val] of Object.entries(env)) {
    if (val === undefined || val.trim().length === 0) {
      continue;
    }
    if (FORBIDDEN_KEY_PATTERNS.some((re) => re.test(key))) {
      violations.push(key);
      continue;
    }
    if (STELLAR_SECRET_SEED_VALUE_RE.test(val.trim())) {
      violations.push(`${key} (Stellar secret seed value)`);
    }
  }
  if (violations.length > 0) {
    throw new ForbiddenIndexerEnvError(violations);
  }
}

const IndexerEnvSchema = z.object({
  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL is required')
    .refine(
      (u) => u.startsWith('postgres://') || u.startsWith('postgresql://'),
      'DATABASE_URL must start with postgres:// or postgresql://',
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
  INDEXER_POLL_INTERVAL_MS: z.coerce.number().int().min(500).max(300_000).default(5_000),
  INDEXER_PAGE_LIMIT: z.coerce.number().int().min(1).max(1_000).default(200),
  INDEXER_MAX_PAGES_PER_TICK: z.coerce.number().int().min(1).max(500).default(25),
  INDEXER_MAX_SCAN_SPAN_LEDGERS: z.coerce.number().int().min(1).max(10_000).default(5_000),
  INDEXER_MAX_CONCURRENT_STREAMS: z.coerce.number().int().min(1).max(16).default(4),
  INDEXER_RPC_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(15_000),
  INDEXER_CATCHUP_MAX_LAG_LEDGERS: z.coerce.number().int().min(0).max(1_000).default(2),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
});

export interface IndexerConfig {
  readonly databaseUrl: string;
  readonly primaryRpcUrl: string;
  readonly primaryRpcProviderId: string;
  readonly secondaryRpcUrl: string | undefined;
  readonly secondaryRpcProviderId: string;
  readonly pollIntervalMs: number;
  readonly pageLimit: number;
  readonly maxPagesPerTick: number;
  readonly maxScanSpanLedgers: bigint;
  readonly maxConcurrentStreams: number;
  readonly rpcTimeoutMs: number;
  readonly catchupMaxLagLedgers: bigint;
  readonly logLevel: z.infer<typeof IndexerEnvSchema>['LOG_LEVEL'];
}

export function loadIndexerConfig(
  env: NodeJS.ProcessEnv = process.env,
  { loadDotEnv = true }: { loadDotEnv?: boolean } = {},
): IndexerConfig {
  if (loadDotEnv) {
    loadLocalEnvFile();
  }
  assertNoSigningKeysInEnv(env);

  const secondaryRaw = env['SECONDARY_RPC_URL']?.trim();
  const parsed = IndexerEnvSchema.parse({
    DATABASE_URL: env['DATABASE_URL'],
    PRIMARY_RPC_URL: env['PRIMARY_RPC_URL'] ?? 'https://soroban-testnet.stellar.org',
    PRIMARY_RPC_PROVIDER_ID: env['PRIMARY_RPC_PROVIDER_ID'] ?? 'primary',
    SECONDARY_RPC_URL: secondaryRaw && secondaryRaw.length > 0 ? secondaryRaw : undefined,
    SECONDARY_RPC_PROVIDER_ID: env['SECONDARY_RPC_PROVIDER_ID'] ?? 'secondary',
    INDEXER_POLL_INTERVAL_MS: env['INDEXER_POLL_INTERVAL_MS'] ?? 5_000,
    INDEXER_PAGE_LIMIT: env['INDEXER_PAGE_LIMIT'] ?? 200,
    INDEXER_MAX_PAGES_PER_TICK: env['INDEXER_MAX_PAGES_PER_TICK'] ?? 25,
    INDEXER_MAX_SCAN_SPAN_LEDGERS: env['INDEXER_MAX_SCAN_SPAN_LEDGERS'] ?? 5_000,
    INDEXER_MAX_CONCURRENT_STREAMS: env['INDEXER_MAX_CONCURRENT_STREAMS'] ?? 4,
    INDEXER_RPC_TIMEOUT_MS: env['INDEXER_RPC_TIMEOUT_MS'] ?? 15_000,
    INDEXER_CATCHUP_MAX_LAG_LEDGERS: env['INDEXER_CATCHUP_MAX_LAG_LEDGERS'] ?? 2,
    LOG_LEVEL: env['LOG_LEVEL'] ?? 'info',
  });

  if (
    parsed.SECONDARY_RPC_URL &&
    parsed.SECONDARY_RPC_PROVIDER_ID === parsed.PRIMARY_RPC_PROVIDER_ID
  ) {
    throw new Error(
      'SECONDARY_RPC_PROVIDER_ID must differ from PRIMARY_RPC_PROVIDER_ID so provider cursors are never confused',
    );
  }

  return {
    databaseUrl: parsed.DATABASE_URL,
    primaryRpcUrl: parsed.PRIMARY_RPC_URL,
    primaryRpcProviderId: parsed.PRIMARY_RPC_PROVIDER_ID,
    secondaryRpcUrl: parsed.SECONDARY_RPC_URL,
    secondaryRpcProviderId: parsed.SECONDARY_RPC_PROVIDER_ID,
    pollIntervalMs: parsed.INDEXER_POLL_INTERVAL_MS,
    pageLimit: parsed.INDEXER_PAGE_LIMIT,
    maxPagesPerTick: parsed.INDEXER_MAX_PAGES_PER_TICK,
    maxScanSpanLedgers: BigInt(parsed.INDEXER_MAX_SCAN_SPAN_LEDGERS),
    maxConcurrentStreams: parsed.INDEXER_MAX_CONCURRENT_STREAMS,
    rpcTimeoutMs: parsed.INDEXER_RPC_TIMEOUT_MS,
    catchupMaxLagLedgers: BigInt(parsed.INDEXER_CATCHUP_MAX_LAG_LEDGERS),
    logLevel: parsed.LOG_LEVEL,
  };
}
