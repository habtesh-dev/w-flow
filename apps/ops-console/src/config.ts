import { z } from 'zod';

export type OpsConsoleMode = 'proof' | 'live';

export class ForbiddenOpsConsoleEnvError extends Error {
  readonly forbiddenKeys: readonly string[];

  constructor(forbiddenKeys: readonly string[]) {
    super(
      `SECURITY BOUNDARY VIOLATION: apps/ops-console is strictly read-only and refuses to start with signing keys or secret seeds present: ${forbiddenKeys.join(', ')}`,
    );
    this.name = 'ForbiddenOpsConsoleEnvError';
    this.forbiddenKeys = forbiddenKeys;
  }
}

const FORBIDDEN_KEY_NAME_PATTERNS: readonly RegExp[] = [
  /^SWEEPER_SECRET_KEY$/i,
  /^ADMIN_SECRET_KEY$/i,
  /^PAUSER_SECRET_KEY$/i,
  /^DEMO_SWEEPER_SECRET_KEY$/i,
  /^DEMO_DEPOSITOR_SECRET_KEY$/i,
  /^CONTROL_PLANE_API_KEY_PEPPER$/i,
  /^DATABASE_URL$/i,
  /_SECRET_KEY$/i,
  /_PRIVATE_KEY$/i,
  /MNEMONIC/i,
  /SEED_PHRASE/i,
];

const STELLAR_SECRET_SEED_VALUE_RE = /^S[A-Z2-7]{55}$/;
const API_KEY_FORMAT_RE = /^wflow_k_[0-9a-f]{12}_[A-Za-z0-9_-]{32,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Fail-closed boot guard ensuring apps/ops-console NEVER holds Stellar signing keys,
 * Control-Plane API-key peppers, or direct PostgreSQL credentials.
 */
export function assertNoSigningKeysInOpsConsoleEnv(env: NodeJS.ProcessEnv): void {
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
      violations.push(`${key} (Stellar secret seed value forbidden)`);
    }
  }
  if (violations.length > 0) {
    throw new ForbiddenOpsConsoleEnvError(violations);
  }
}

export function redactSecretsFromString(
  input: string,
  extraSecrets: readonly string[] = [],
): string {
  let out = input
    .replace(/\bS[A-Z2-7]{55}\b/g, '[REDACTED_SECRET_SEED]')
    .replace(/\bwflow_k_[0-9a-f]{12}_[A-Za-z0-9_-]{32,128}\b/g, '[REDACTED_API_KEY]')
    .replace(/\b(postgres(?:ql)?):\/\/([^/\s@]+)@/gi, '$1://[REDACTED_DB_CREDENTIALS]@');
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 8) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

function parseBooleanFlag(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  const lower = raw.trim().toLowerCase();
  if (lower === 'true' || lower === '1') return true;
  if (lower === 'false' || lower === '0') return false;
  throw new RangeError(`Expected boolean string ("true" | "false"), got "${raw}"`);
}

function parseBoundedInt(
  raw: string | undefined,
  label: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const trimmed = raw.trim();
  if (!/^(?:0|[1-9][0-9]*)$/.test(trimmed)) {
    throw new RangeError(`${label} must be a base-10 integer string (got "${raw}")`);
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    throw new RangeError(`${label} must be within [${min}, ${max}] (got ${num})`);
  }
  return num;
}

function validateHttpUrl(raw: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new RangeError(`${label} must be a valid http(s) URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new RangeError(`${label} must use http: or https:`);
  }
  if (parsed.username || parsed.password) {
    throw new RangeError(`${label} must not embed credentials in URL`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

const ModeSchema = z.enum(['proof', 'live']);

export interface OpsConsoleConfig {
  readonly mode: OpsConsoleMode;
  readonly host: string;
  readonly port: number;
  readonly requestTimeoutMs: number;
  readonly verifyCacheTtlMs: number;
  readonly staleThresholdSeconds: number;
  readonly maxPageLimit: number;
  readonly enableLiveChainVerify: boolean;
  readonly sorobanRpcUrl: string;
  readonly horizonUrl: string;
  readonly controlPlaneUrl: string | null;
  readonly controlPlaneVaultId: string | null;
}

export interface LoadedOpsConsoleRuntime {
  readonly config: OpsConsoleConfig;
  /** Server-side reader-scoped Bearer API key (null in proof mode; never exposed to browser). */
  readonly serverApiKey: string | null;
}

export function loadOpsConsoleConfig(
  env: NodeJS.ProcessEnv = process.env,
): LoadedOpsConsoleRuntime {
  assertNoSigningKeysInOpsConsoleEnv(env);

  const mode = ModeSchema.parse((env['OPS_CONSOLE_MODE'] ?? 'proof').trim().toLowerCase());
  const host = (env['OPS_CONSOLE_HOST'] ?? '127.0.0.1').trim();
  if (host.length === 0) {
    throw new RangeError('OPS_CONSOLE_HOST must be non-empty');
  }
  const port = parseBoundedInt(env['OPS_CONSOLE_PORT'], 'OPS_CONSOLE_PORT', 3100, 0, 65_535);
  const requestTimeoutMs = parseBoundedInt(
    env['OPS_CONSOLE_REQUEST_TIMEOUT_MS'],
    'OPS_CONSOLE_REQUEST_TIMEOUT_MS',
    8_000,
    1_000,
    30_000,
  );
  const verifyCacheTtlMs = parseBoundedInt(
    env['OPS_CONSOLE_VERIFY_CACHE_TTL_MS'],
    'OPS_CONSOLE_VERIFY_CACHE_TTL_MS',
    60_000,
    5_000,
    600_000,
  );
  const staleThresholdSeconds = parseBoundedInt(
    env['OPS_CONSOLE_STALE_THRESHOLD_SECONDS'],
    'OPS_CONSOLE_STALE_THRESHOLD_SECONDS',
    300,
    30,
    86_400,
  );
  const maxPageLimit = parseBoundedInt(
    env['OPS_CONSOLE_MAX_PAGE_LIMIT'],
    'OPS_CONSOLE_MAX_PAGE_LIMIT',
    50,
    5,
    100,
  );
  const enableLiveChainVerify = parseBooleanFlag(env['OPS_CONSOLE_ENABLE_LIVE_CHAIN_VERIFY'], true);

  const sorobanRpcUrl = validateHttpUrl(
    (env['OPS_CONSOLE_SOROBAN_RPC_URL'] ?? 'https://soroban-testnet.stellar.org').trim(),
    'OPS_CONSOLE_SOROBAN_RPC_URL',
  );
  const horizonUrl = validateHttpUrl(
    (env['OPS_CONSOLE_HORIZON_URL'] ?? 'https://horizon-testnet.stellar.org').trim(),
    'OPS_CONSOLE_HORIZON_URL',
  );

  // Reject Mainnet endpoints fail-closed
  if (/mainnet|horizon\.stellar\.org|soroban-mainnet/i.test(sorobanRpcUrl)) {
    throw new RangeError('Mainnet Soroban RPC endpoints are forbidden in apps/ops-console');
  }
  if (/horizon\.stellar\.org/i.test(horizonUrl) && !/horizon-testnet/i.test(horizonUrl)) {
    throw new RangeError('Mainnet Horizon endpoints are forbidden in apps/ops-console');
  }

  let controlPlaneUrl: string | null = null;
  let controlPlaneVaultId: string | null = null;
  let serverApiKey: string | null = null;

  if (mode === 'live') {
    const rawUrl = env['OPS_CONSOLE_CONTROL_PLANE_URL']?.trim() ?? '';
    if (rawUrl.length === 0) {
      throw new RangeError('OPS_CONSOLE_CONTROL_PLANE_URL is required when OPS_CONSOLE_MODE=live');
    }
    controlPlaneUrl = validateHttpUrl(rawUrl, 'OPS_CONSOLE_CONTROL_PLANE_URL');

    const rawKey = env['OPS_CONSOLE_API_KEY']?.trim() ?? '';
    if (!API_KEY_FORMAT_RE.test(rawKey)) {
      throw new RangeError(
        'OPS_CONSOLE_API_KEY must be a valid reader-scoped wflow_k_... key when OPS_CONSOLE_MODE=live',
      );
    }
    serverApiKey = rawKey;

    const rawVaultId = env['OPS_CONSOLE_VAULT_ID']?.trim() ?? '';
    if (rawVaultId.length > 0) {
      if (!UUID_RE.test(rawVaultId)) {
        throw new RangeError('OPS_CONSOLE_VAULT_ID must be a valid UUID');
      }
      controlPlaneVaultId = rawVaultId;
    }
  } else {
    // In proof mode, ignore any accidental live credentials and never expose them
    controlPlaneUrl = null;
    controlPlaneVaultId = null;
    serverApiKey = null;
  }

  return {
    config: {
      mode,
      host,
      port,
      requestTimeoutMs,
      verifyCacheTtlMs,
      staleThresholdSeconds,
      maxPageLimit,
      enableLiveChainVerify,
      sorobanRpcUrl,
      horizonUrl,
      controlPlaneUrl,
      controlPlaneVaultId,
    },
    serverApiKey,
  };
}
