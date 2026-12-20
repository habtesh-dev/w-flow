import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Networks } from '@stellar/stellar-sdk';
import { z } from 'zod';
import { type HexSha256, loadWasmManifest } from '../../../packages/core/src/index.js';
import { loadLocalEnvFile } from '../../../packages/db/src/env.js';

export class ForbiddenControlPlaneEnvError extends Error {
  readonly forbiddenKeys: readonly string[];

  constructor(forbiddenKeys: readonly string[]) {
    super(
      `SECURITY BOUNDARY VIOLATION: apps/control-plane must NEVER hold Stellar signing keys or secret seeds: ${forbiddenKeys.join(', ')}`,
    );
    this.name = 'ForbiddenControlPlaneEnvError';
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

const FORBIDDEN_PEPPER_PLACEHOLDERS: readonly RegExp[] = [
  /replace_with/i,
  /changeme/i,
  /placeholder/i,
  /example/i,
  /your_?pepper/i,
  /^test$/i,
  /^default/i,
];

/**
 * Fail-closed zero-signing-key boot guard for apps/control-plane.
 * The Control-Plane HTTP API NEVER holds Sweeper, Admin, Pauser, or any Stellar signing keys.
 */
export function assertNoSigningKeysInControlPlaneEnv(env: NodeJS.ProcessEnv): void {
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
      violations.push(`${key} (Stellar secret seed value forbidden in Control-Plane)`);
    }
  }
  if (violations.length > 0) {
    throw new ForbiddenControlPlaneEnvError(violations);
  }
}

const STRICT_NON_NEGATIVE_INT_RE = /^(?:0|[1-9][0-9]*)$/;

export function parseControlPlaneSafeInt(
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

function strictSafeIntSchema(label: string, min: number, max: number) {
  return z.unknown().transform((val, ctx): number => {
    try {
      return parseControlPlaneSafeInt(val, label, min, max);
    } catch (err) {
      ctx.addIssue({
        code: 'custom',
        message: err instanceof Error ? err.message : String(err),
      });
      return z.NEVER;
    }
  });
}

function parseBooleanEnv(raw: unknown, defaultValue: boolean): boolean {
  if (raw === undefined || raw === null || raw === '') {
    return defaultValue;
  }
  if (typeof raw === 'boolean') {
    return raw;
  }
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  throw new RangeError(`Expected boolean string ("true" | "false"), got "${String(raw)}"`);
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

const ControlPlaneEnvSchema = z.object({
  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL is required')
    .refine(
      (u) => u.startsWith('postgres://') || u.startsWith('postgresql://'),
      'DATABASE_URL must start with postgres:// or postgresql://',
    ),
  CONTROL_PLANE_DEPLOYMENT_MODE: z.enum(['self_hosted', 'hosted']).default('self_hosted'),
  CONTROL_PLANE_HOST: z.string().trim().min(1).default('127.0.0.1'),
  CONTROL_PLANE_PORT: strictSafeIntSchema('CONTROL_PLANE_PORT', 0, 65_535),
  CONTROL_PLANE_TRUST_TLS_PROXY: z.boolean(),
  CONTROL_PLANE_NETWORK_PASSPHRASE: z
    .string()
    .trim()
    .min(1, 'CONTROL_PLANE_NETWORK_PASSPHRASE is required')
    .refine(
      (p) => p !== Networks.PUBLIC,
      'Mainnet passphrase (Networks.PUBLIC) is strictly forbidden in Phase 3F',
    ),
  CONTROL_PLANE_API_KEY_PEPPER: z
    .string()
    .refine(
      (p) => p.trim() === p && p.length >= 32,
      'CONTROL_PLANE_API_KEY_PEPPER must be a trimmed secret of at least 32 characters',
    )
    .refine(
      (p) => !FORBIDDEN_PEPPER_PLACEHOLDERS.some((re) => re.test(p)),
      'CONTROL_PLANE_API_KEY_PEPPER must not use a placeholder or default value',
    ),
  CONTROL_PLANE_MAX_BODY_BYTES: strictSafeIntSchema(
    'CONTROL_PLANE_MAX_BODY_BYTES',
    1_024,
    1_048_576,
  ),
  CONTROL_PLANE_RATE_LIMIT_MAX: strictSafeIntSchema('CONTROL_PLANE_RATE_LIMIT_MAX', 1, 10_000),
  CONTROL_PLANE_RATE_LIMIT_WINDOW_MS: strictSafeIntSchema(
    'CONTROL_PLANE_RATE_LIMIT_WINDOW_MS',
    1_000,
    3_600_000,
  ),
  CONTROL_PLANE_SHUTDOWN_TIMEOUT_MS: strictSafeIntSchema(
    'CONTROL_PLANE_SHUTDOWN_TIMEOUT_MS',
    1_000,
    120_000,
  ),
  CONTROL_PLANE_MAX_HEALTH_AGE_SECONDS: strictSafeIntSchema(
    'CONTROL_PLANE_MAX_HEALTH_AGE_SECONDS',
    5,
    3_600,
  ),
  CONTROL_PLANE_MAX_RECON_AGE_SECONDS: strictSafeIntSchema(
    'CONTROL_PLANE_MAX_RECON_AGE_SECONDS',
    5,
    3_600,
  ),
  CONTROL_PLANE_MAX_INDEXER_LAG_LEDGERS: strictSafeIntSchema(
    'CONTROL_PLANE_MAX_INDEXER_LAG_LEDGERS',
    0,
    1_000,
  ),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
});

export interface ControlPlaneConfig {
  readonly databaseUrl: string;
  readonly deploymentMode: 'self_hosted' | 'hosted';
  readonly host: string;
  readonly port: number;
  readonly trustTlsProxy: boolean;
  readonly networkPassphrase: string;
  readonly apiKeyPepper: string;
  readonly maxBodyBytes: number;
  readonly rateLimitMax: number;
  readonly rateLimitWindowMs: number;
  readonly shutdownTimeoutMs: number;
  readonly maxHealthAgeSeconds: number;
  readonly maxReconAgeSeconds: number;
  readonly maxIndexerLagLedgers: bigint;
  readonly logLevel: z.infer<typeof ControlPlaneEnvSchema>['LOG_LEVEL'];
}

export function loadControlPlaneConfig(
  env: NodeJS.ProcessEnv = process.env,
  { loadDotEnv = true }: { loadDotEnv?: boolean } = {},
): ControlPlaneConfig {
  if (loadDotEnv) {
    loadLocalEnvFile();
  }
  assertNoSigningKeysInControlPlaneEnv(env);

  const trustTlsProxy = parseBooleanEnv(env['CONTROL_PLANE_TRUST_TLS_PROXY'], false);

  const parsed = ControlPlaneEnvSchema.parse({
    DATABASE_URL: env['DATABASE_URL'],
    CONTROL_PLANE_DEPLOYMENT_MODE: env['CONTROL_PLANE_DEPLOYMENT_MODE'] ?? 'self_hosted',
    CONTROL_PLANE_HOST: env['CONTROL_PLANE_HOST'] ?? '127.0.0.1',
    CONTROL_PLANE_PORT: env['CONTROL_PLANE_PORT'] ?? 3000,
    CONTROL_PLANE_TRUST_TLS_PROXY: trustTlsProxy,
    CONTROL_PLANE_NETWORK_PASSPHRASE:
      env['CONTROL_PLANE_NETWORK_PASSPHRASE'] ?? Networks.TESTNET,
    CONTROL_PLANE_API_KEY_PEPPER: env['CONTROL_PLANE_API_KEY_PEPPER'] ?? '',
    CONTROL_PLANE_MAX_BODY_BYTES: env['CONTROL_PLANE_MAX_BODY_BYTES'] ?? 65_536,
    CONTROL_PLANE_RATE_LIMIT_MAX: env['CONTROL_PLANE_RATE_LIMIT_MAX'] ?? 120,
    CONTROL_PLANE_RATE_LIMIT_WINDOW_MS: env['CONTROL_PLANE_RATE_LIMIT_WINDOW_MS'] ?? 60_000,
    CONTROL_PLANE_SHUTDOWN_TIMEOUT_MS: env['CONTROL_PLANE_SHUTDOWN_TIMEOUT_MS'] ?? 15_000,
    CONTROL_PLANE_MAX_HEALTH_AGE_SECONDS: env['CONTROL_PLANE_MAX_HEALTH_AGE_SECONDS'] ?? 120,
    CONTROL_PLANE_MAX_RECON_AGE_SECONDS: env['CONTROL_PLANE_MAX_RECON_AGE_SECONDS'] ?? 300,
    CONTROL_PLANE_MAX_INDEXER_LAG_LEDGERS: env['CONTROL_PLANE_MAX_INDEXER_LAG_LEDGERS'] ?? 10,
    LOG_LEVEL: env['LOG_LEVEL'] ?? 'info',
  });

  if (
    parsed.CONTROL_PLANE_DEPLOYMENT_MODE === 'hosted' &&
    !isLoopbackHost(parsed.CONTROL_PLANE_HOST) &&
    !parsed.CONTROL_PLANE_TRUST_TLS_PROXY
  ) {
    throw new Error(
      'In hosted mode, binding to a non-loopback interface requires CONTROL_PLANE_TRUST_TLS_PROXY=true behind a TLS-terminating reverse proxy',
    );
  }

  return {
    databaseUrl: parsed.DATABASE_URL,
    deploymentMode: parsed.CONTROL_PLANE_DEPLOYMENT_MODE,
    host: parsed.CONTROL_PLANE_HOST,
    port: parsed.CONTROL_PLANE_PORT,
    trustTlsProxy: parsed.CONTROL_PLANE_TRUST_TLS_PROXY,
    networkPassphrase: parsed.CONTROL_PLANE_NETWORK_PASSPHRASE,
    apiKeyPepper: parsed.CONTROL_PLANE_API_KEY_PEPPER,
    maxBodyBytes: parsed.CONTROL_PLANE_MAX_BODY_BYTES,
    rateLimitMax: parsed.CONTROL_PLANE_RATE_LIMIT_MAX,
    rateLimitWindowMs: parsed.CONTROL_PLANE_RATE_LIMIT_WINDOW_MS,
    shutdownTimeoutMs: parsed.CONTROL_PLANE_SHUTDOWN_TIMEOUT_MS,
    maxHealthAgeSeconds: parsed.CONTROL_PLANE_MAX_HEALTH_AGE_SECONDS,
    maxReconAgeSeconds: parsed.CONTROL_PLANE_MAX_RECON_AGE_SECONDS,
    maxIndexerLagLedgers: BigInt(parsed.CONTROL_PLANE_MAX_INDEXER_LAG_LEDGERS),
    logLevel: parsed.LOG_LEVEL,
  };
}

/**
 * Load the pinned WFlowVault v1 Wasm SHA-256 directly from contracts/wflow-vault/wasm-manifest.json.
 */
export function loadDefaultPinnedWasmHash(): HexSha256 {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, '..', '..', '..');
  const manifestPath = path.join(repoRoot, 'contracts', 'wflow-vault', 'wasm-manifest.json');
  return loadWasmManifest(manifestPath).expectedWasmSha256;
}
