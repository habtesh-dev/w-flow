import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import { z } from 'zod';
import { normalizeIpAddress } from '../../control-plane/src/config.js';
import {
  type AccountAddress,
  type ContractId,
  type HexSha256,
  type PositiveI128,
  type U64,
  parseAccountAddress,
  parseContractId,
  parseHexSha256,
  parsePositiveI128,
  parseU64,
} from '../../../packages/core/src/index.js';

export const APPROVED_TESTNET_PASSPHRASE = Networks.TESTNET;
export const APPROVED_TESTNET_RPC_URL = 'https://soroban-testnet.stellar.org';
export const APPROVED_TESTNET_HORIZON_URL = 'https://horizon-testnet.stellar.org';

/** Dedicated Task 1 Testnet sandbox vault (isolated from all historical deployments). */
export const APPROVED_SANDBOX_VAULT_CONTRACT_ID: ContractId = parseContractId(
  'CB6EUZCDT6W3WUD7ELVFMD2I5NPNKGEWVA7YV7IYGG4V5IFTY66YR3R2',
);

export const APPROVED_TESTNET_XLM_SAC_CONTRACT_ID: ContractId = parseContractId(
  'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
);

export const APPROVED_SANDBOX_TREASURY_ADDRESS: AccountAddress = parseAccountAddress(
  'GDIJG37NRYWETX6VSRGG5GKDCJTPLEBN35I746GLBV4PIS3KTEIJJIZ5',
);

export const APPROVED_PINNED_WASM_SHA256: HexSha256 = parseHexSha256(
  '528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003',
  'approvedPinnedWasmSha256',
);

/** Historical vaults that must never be targeted by live sandbox demo transactions. */
export const HISTORICAL_VAULT_CONTRACT_IDS: ReadonlySet<string> = new Set([
  'CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY',
  'CBY4SRMJIDYBQT52DPHST4IKSJQIUBB2KY4YLHWEGJN4HC2BUOBEEV3W',
  'CC5ZK7DIJZ6GNPKYREFV4PXEU5RONCF54OILOPJARNT33VAHEW6L7ST6',
]);

export const HARD_MAX_SINGLE_DEPOSIT_STROOPS: PositiveI128 = parsePositiveI128('50000000'); // 5 XLM (on-chain vault cap)
export const HARD_MAX_DAILY_VOLUME_STROOPS: PositiveI128 = parsePositiveI128('2000000000'); // 200 XLM (on-chain window cap)
export const HARD_MAX_FEE_STROOPS: U64 = parseU64('30000000'); // 3 XLM (covers initial Soroban 180-day persistent rent)

const FORBIDDEN_PRIVILEGED_ENV_RE =
  /(^|_)(ADMIN|PAUSER|MASTER|ROOT|OWNER|GOVERNANCE|MNEMONIC|SEED_PHRASE|RECOVERY_PHRASE)(_|$)/i;

const STELLAR_SECRET_SEED_GLOBAL_RE = /\bS[A-Z2-7]{55}\b/g;
const POSTGRES_URI_CREDENTIALS_GLOBAL_RE = /\b(postgres(?:ql)?):\/\/([^/\s@]+)@/gi;

export class SandboxConfigError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`[SANDBOX_CONFIG:${code}] ${message}`);
    this.name = 'SandboxConfigError';
    this.code = code;
  }
}

export interface DemoSandboxConfig {
  readonly networkPassphrase: typeof APPROVED_TESTNET_PASSPHRASE;
  readonly rpcUrl: string;
  readonly horizonUrl: string;
  readonly vaultContractId: ContractId;
  readonly xlmSacContractId: ContractId;
  readonly treasuryAddress: AccountAddress;
  readonly pinnedWasmSha256: HexSha256;
  readonly sweeperPublicKey: AccountAddress;
  readonly depositorPublicKey: AccountAddress;
  readonly fixedDepositAmountStroops: PositiveI128;
  readonly maxDailyVolumeStroops: PositiveI128;
  readonly maxFeeStroops: U64;
  readonly txTimeoutLedgers: number;
  readonly rpcTimeoutMs: number;
  readonly maxConfirmationPolls: number;
  readonly confirmationPollIntervalMs: number;
  readonly ipRateLimitMax: number;
  readonly ipRateLimitWindowMs: number;
  readonly globalDailyMaxExecutions: number;
  readonly cooldownMs: number;
  readonly maxConcurrentExecutions: number;
  readonly duplicateRequestTtlMs: number;
  readonly killSwitchEnabled: boolean;
  readonly deploymentTopology: 'single-instance';
}

export interface LoadedSandboxSecrets {
  readonly sweeperSecretKey: string;
  readonly depositorSecretKey: string;
}

export interface LoadedDemoSandboxRuntime {
  readonly config: DemoSandboxConfig;
  readonly secrets: LoadedSandboxSecrets;
}

const positiveIntFromEnv = (fallback: number, min: number, max: number) =>
  z.preprocess(
    (v) => (v === undefined || v === '' ? fallback : Number(v)),
    z.number().int().min(min).max(max),
  );

const booleanFromEnv = (fallback: boolean) =>
  z.preprocess((v) => {
    if (v === undefined || v === '') return fallback;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'string') {
      const lower = v.trim().toLowerCase();
      if (lower === 'true' || lower === '1') return true;
      if (lower === 'false' || lower === '0') return false;
    }
    return v;
  }, z.boolean());

const SandboxEnvSchema = z.object({
  DEMO_NETWORK_PASSPHRASE: z.string().optional(),
  DEMO_RPC_URL: z.string().optional(),
  DEMO_HORIZON_URL: z.string().optional(),
  DEMO_VAULT_CONTRACT_ID: z.string().min(1),
  DEMO_XLM_SAC_CONTRACT_ID: z.string().min(1),
  DEMO_TREASURY_ADDRESS: z.string().min(1),
  DEMO_SWEEPER_PUBLIC_KEY: z.string().optional(),
  DEMO_DEPOSITOR_PUBLIC_KEY: z.string().optional(),
  DEMO_SWEEPER_SECRET_KEY: z.string().min(1),
  DEMO_DEPOSITOR_SECRET_KEY: z.string().min(1),
  DEMO_FIXED_DEPOSIT_STROOPS: z.string().optional(),
  DEMO_MAX_DAILY_VOLUME_STROOPS: z.string().optional(),
  DEMO_MAX_FEE_STROOPS: z.string().optional(),
  DEMO_TX_TIMEOUT_LEDGERS: positiveIntFromEnv(12, 3, 24),
  DEMO_RPC_TIMEOUT_MS: positiveIntFromEnv(15_000, 1_000, 60_000),
  DEMO_MAX_CONFIRMATION_POLLS: positiveIntFromEnv(30, 1, 60),
  DEMO_CONFIRMATION_POLL_INTERVAL_MS: positiveIntFromEnv(2_000, 100, 10_000),
  DEMO_IP_RATE_LIMIT_MAX: positiveIntFromEnv(4, 1, 100),
  DEMO_IP_RATE_LIMIT_WINDOW_MS: positiveIntFromEnv(15 * 60_000, 1_000, 24 * 60 * 60_000),
  DEMO_GLOBAL_DAILY_MAX_EXECUTIONS: positiveIntFromEnv(50, 1, 1_000),
  DEMO_COOLDOWN_MS: positiveIntFromEnv(10_000, 0, 10 * 60_000),
  DEMO_MAX_CONCURRENT_EXECUTIONS: positiveIntFromEnv(1, 1, 1),
  DEMO_DUPLICATE_REQUEST_TTL_MS: positiveIntFromEnv(15 * 60_000, 1_000, 24 * 60 * 60_000),
  DEMO_KILL_SWITCH: booleanFromEnv(false),
  DEMO_MULTI_INSTANCE: booleanFromEnv(false),
});

export function assertNoPrivilegedKeysInSandboxEnv(env: NodeJS.ProcessEnv): void {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value.trim().length === 0) {
      continue;
    }
    if (FORBIDDEN_PRIVILEGED_ENV_RE.test(key)) {
      throw new SandboxConfigError(
        'PRIVILEGED_KEY_FORBIDDEN',
        `Forbidden governance/privileged environment variable "${key}" must not be present in the sandbox service`,
      );
    }
  }
}

export function validateTestnetEndpointUrl(
  rawUrl: string,
  kind: 'rpc' | 'horizon',
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new SandboxConfigError(
      'INVALID_ENDPOINT_URL',
      `Malformed ${kind} URL: "${rawUrl}"`,
    );
  }
  if (parsed.protocol !== 'https:') {
    throw new SandboxConfigError(
      'INSECURE_ENDPOINT_URL',
      `${kind} URL must use HTTPS on Stellar Testnet`,
    );
  }
  const hostLower = parsed.hostname.toLowerCase();
  if (
    hostLower === 'horizon.stellar.org' ||
    hostLower === 'soroban-mainnet.stellar.org' ||
    hostLower.includes('mainnet') ||
    hostLower.includes('pubnet')
  ) {
    throw new SandboxConfigError(
      'MAINNET_FORBIDDEN',
      `Mainnet ${kind} endpoint "${parsed.hostname}" is strictly prohibited`,
    );
  }
  if (!hostLower.includes('testnet')) {
    throw new SandboxConfigError(
      'NON_TESTNET_ENDPOINT',
      `${kind} endpoint "${parsed.hostname}" is not an approved Stellar Testnet endpoint`,
    );
  }
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Redacts all Stellar secret seeds, PostgreSQL connection URI credentials, and any
 * explicitly supplied secret values from strings before logging or returning diagnostics.
 */
export function redactSecretsFromString(
  input: string,
  knownSecrets: readonly string[] = [],
): string {
  let out = input
    .replace(STELLAR_SECRET_SEED_GLOBAL_RE, '[REDACTED_STELLAR_SECRET]')
    .replace(POSTGRES_URI_CREDENTIALS_GLOBAL_RE, '$1://[REDACTED_DB_CREDENTIALS]@');
  for (const secret of knownSecrets) {
    if (secret.length > 0 && out.includes(secret)) {
      out = out.split(secret).join('[REDACTED_SECRET]');
    }
  }
  return out;
}

/**
 * Extract decoded credentials from a PostgreSQL URL so they can be added to
 * `knownSecrets` for defensive redaction without ever logging the URL itself.
 */
export function extractDatabaseUrlSecrets(rawDatabaseUrl: string): readonly string[] {
  const secrets = new Set<string>();
  const trimmed = rawDatabaseUrl.trim();
  if (trimmed.length > 0) {
    secrets.add(trimmed);
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.password) {
      secrets.add(parsed.password);
      try {
        secrets.add(decodeURIComponent(parsed.password));
      } catch {
        // Keep raw password if percent-decoding fails
      }
    }
  } catch {
    // Non-URL string; raw string already added for redaction
  }
  return [...secrets].filter((s) => s.length >= 4);
}

/**
 * Attach `-c search_path=<schema>` to a PostgreSQL connection URL while preserving
 * ALL existing query parameters (such as `sslmode=require`, `sslrootcert`, etc.)
 * and any existing `options` flags.
 */
export function buildSchemaScopedDatabaseUrl(
  rawDatabaseUrl: string,
  schemaName: string,
): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/i.test(schemaName)) {
    throw new SandboxConfigError(
      'INVALID_SCHEMA_NAME',
      `Invalid PostgreSQL schema name "${schemaName}"`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(rawDatabaseUrl.trim());
  } catch {
    throw new SandboxConfigError('INVALID_DATABASE_URL', 'DATABASE_URL is not a valid URL');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new SandboxConfigError(
      'INVALID_DATABASE_URL',
      `DATABASE_URL must use postgres:// or postgresql:// protocol`,
    );
  }
  const searchPathOpt = `-c search_path=${schemaName}`;
  const existingOptions = parsed.searchParams.get('options');
  if (!existingOptions || existingOptions.trim().length === 0) {
    parsed.searchParams.set('options', searchPathOpt);
  } else if (!existingOptions.includes(`search_path=${schemaName}`)) {
    parsed.searchParams.set('options', `${existingOptions.trim()} ${searchPathOpt}`);
  }
  return parsed.toString();
}

export interface DemoWebServerEnvConfig {
  readonly host: string;
  readonly port: number;
  readonly trustProxy: boolean;
  readonly trustedProxyHops: number;
  readonly trustedProxyIps: readonly string[];
  readonly allowedOrigins: readonly string[];
  readonly shutdownTimeoutMs: number;
}

function isLoopbackHost(host: string): boolean {
  const lower = host.trim().toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1';
}

function parseStrictPort(raw: string | undefined, fallback: number): number {
  const text = (raw ?? '').trim();
  if (text.length === 0) return fallback;
  if (!/^\d+$/.test(text)) {
    throw new SandboxConfigError('INVALID_PORT', `Invalid DEMO_WEB_PORT/PORT "${text}"`);
  }
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < 1 || n > 65535) {
    throw new SandboxConfigError('INVALID_PORT', `Port must be an integer in 1..65535 (got ${text})`);
  }
  return n;
}

function parseStrictBooleanFlag(raw: string | undefined, fallback: boolean, name: string): boolean {
  const text = (raw ?? '').trim().toLowerCase();
  if (text.length === 0) return fallback;
  if (text === 'true' || text === '1') return true;
  if (text === 'false' || text === '0') return false;
  throw new SandboxConfigError('INVALID_BOOLEAN', `${name} must be true/false (got "${raw}")`);
}

function parseStrictOrigin(rawOrigin: string): string {
  const trimmed = rawOrigin.trim();
  if (trimmed === '*' || trimmed.length === 0) {
    throw new SandboxConfigError('INVALID_ORIGIN', `Wildcard or empty origin "${rawOrigin}" is forbidden`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SandboxConfigError('INVALID_ORIGIN', `Malformed DEMO_ALLOWED_ORIGINS entry "${rawOrigin}"`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new SandboxConfigError('INVALID_ORIGIN', `Origin "${rawOrigin}" must use https:// or http://`);
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '' || parsed.username !== '' || parsed.password !== '') {
    throw new SandboxConfigError(
      'INVALID_ORIGIN',
      `Origin "${rawOrigin}" must not include path, query, fragment, or credentials`,
    );
  }
  return parsed.origin.toLowerCase();
}

/**
 * Strictly validate web-server host, port, reverse-proxy trust, allowed origins,
 * and shutdown drain timeout at startup (fail closed on misconfiguration).
 */
export function loadDemoWebServerEnvConfig(env: NodeJS.ProcessEnv): DemoWebServerEnvConfig {
  const host = (env['DEMO_WEB_HOST'] ?? '127.0.0.1').trim();
  if (host.length === 0) {
    throw new SandboxConfigError('INVALID_HOST', 'DEMO_WEB_HOST must not be empty');
  }
  const port = parseStrictPort(env['DEMO_WEB_PORT'] ?? env['PORT'], 3010);
  const trustProxy = parseStrictBooleanFlag(env['DEMO_TRUST_PROXY'], false, 'DEMO_TRUST_PROXY');

  const rawProxyIps = (env['DEMO_TRUSTED_PROXY_IPS'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  let trustedProxyIps: string[] = [];
  let trustedProxyHops = 0;

  if (trustProxy) {
    if (rawProxyIps.length === 0) {
      throw new SandboxConfigError(
        'MISSING_TRUSTED_PROXY_IPS',
        'DEMO_TRUSTED_PROXY_IPS must contain at least one exact IPv4/IPv6 address when DEMO_TRUST_PROXY=true',
      );
    }
    const seen = new Set<string>();
    for (const rawIp of rawProxyIps) {
      if (rawIp.includes('/') || rawIp.includes('%')) {
        throw new SandboxConfigError(
          'INVALID_TRUSTED_PROXY_IP',
          `Exact IPv4/IPv6 addresses only (no CIDR or zone ID): "${rawIp}"`,
        );
      }
      const norm = normalizeIpAddress(rawIp);
      if (norm.length === 0 || net.isIP(norm) === 0) {
        throw new SandboxConfigError(
          'INVALID_TRUSTED_PROXY_IP',
          `Invalid IP address in DEMO_TRUSTED_PROXY_IPS: "${rawIp}"`,
        );
      }
      seen.add(norm);
    }
    trustedProxyIps = [...seen];

    const hopsRaw = (env['DEMO_TRUSTED_PROXY_HOPS'] ?? '1').trim();
    if (!/^\d+$/.test(hopsRaw)) {
      throw new SandboxConfigError(
        'INVALID_TRUSTED_PROXY_HOPS',
        `DEMO_TRUSTED_PROXY_HOPS must be a positive integer when DEMO_TRUST_PROXY=true (got "${hopsRaw}")`,
      );
    }
    const hops = Number(hopsRaw);
    if (!Number.isSafeInteger(hops) || hops < 1 || hops > 10) {
      throw new SandboxConfigError(
        'INVALID_TRUSTED_PROXY_HOPS',
        `DEMO_TRUSTED_PROXY_HOPS must be within 1..10 (got "${hopsRaw}")`,
      );
    }
    trustedProxyHops = hops;
  } else {
    if (rawProxyIps.length > 0) {
      throw new SandboxConfigError(
        'UNEXPECTED_TRUSTED_PROXY_IPS',
        'DEMO_TRUSTED_PROXY_IPS must not be set when DEMO_TRUST_PROXY=false',
      );
    }
    const hopsRaw = (env['DEMO_TRUSTED_PROXY_HOPS'] ?? '').trim();
    if (hopsRaw.length > 0 && hopsRaw !== '0') {
      throw new SandboxConfigError(
        'UNEXPECTED_TRUSTED_PROXY_HOPS',
        'DEMO_TRUSTED_PROXY_HOPS must be unset or 0 when DEMO_TRUST_PROXY=false',
      );
    }
  }

  const rawOrigins = (env['DEMO_ALLOWED_ORIGINS'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const allowedOrigins = [...new Set(rawOrigins.map(parseStrictOrigin))];

  if (!isLoopbackHost(host)) {
    if (allowedOrigins.length === 0) {
      throw new SandboxConfigError(
        'MISSING_ALLOWED_ORIGINS',
        `Non-loopback DEMO_WEB_HOST "${host}" requires explicit HTTPS DEMO_ALLOWED_ORIGINS`,
      );
    }
    for (const origin of allowedOrigins) {
      if (!origin.startsWith('https://')) {
        throw new SandboxConfigError(
          'INSECURE_ALLOWED_ORIGIN',
          `Non-loopback DEMO_ALLOWED_ORIGINS must use https:// (got "${origin}")`,
        );
      }
    }
  }

  const shutdownRaw = (env['DEMO_SHUTDOWN_TIMEOUT_MS'] ?? '90000').trim();
  if (!/^\d+$/.test(shutdownRaw)) {
    throw new SandboxConfigError('INVALID_SHUTDOWN_TIMEOUT', `Invalid DEMO_SHUTDOWN_TIMEOUT_MS "${shutdownRaw}"`);
  }
  const shutdownTimeoutMs = Number(shutdownRaw);
  if (!Number.isSafeInteger(shutdownTimeoutMs) || shutdownTimeoutMs < 5_000 || shutdownTimeoutMs > 180_000) {
    throw new SandboxConfigError(
      'INVALID_SHUTDOWN_TIMEOUT',
      `DEMO_SHUTDOWN_TIMEOUT_MS must be in 5000..180000 (got "${shutdownRaw}")`,
    );
  }

  return {
    host,
    port,
    trustProxy,
    trustedProxyHops,
    trustedProxyIps,
    allowedOrigins,
    shutdownTimeoutMs,
  };
}

export function redactSecretsDeep<T>(
  value: T,
  knownSecrets: readonly string[] = [],
): unknown {
  if (typeof value === 'string') {
    return redactSecretsFromString(value, knownSecrets);
  }
  if (typeof value === 'bigint') {
    return value.toString(10);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecretsDeep(item, knownSecrets));
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (/secret|privatekey|mnemonic|seed|password|pepper/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSecretsDeep(v, knownSecrets);
      }
    }
    return out;
  }
  return value;
}

/**
 * Parse a gitignored local sandbox env file (such as `.env.demo-sandbox.local`) into
 * a fresh env dictionary without mutating `process.env`. Refuses governance env files.
 */
export function loadSandboxEnvFromFile(filePath: string): NodeJS.ProcessEnv {
  const baseName = path.basename(filePath).toLowerCase();
  if (baseName.includes('governance') || baseName.includes('admin') || baseName.includes('pauser')) {
    throw new SandboxConfigError(
      'GOVERNANCE_ENV_FILE_FORBIDDEN',
      `Refusing to load governance credential file "${baseName}" into sandbox service`,
    );
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsedEnv: NodeJS.ProcessEnv = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) {
      continue;
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    parsedEnv[key] = val;
  }
  return parsedEnv;
}

export function loadDemoSandboxRuntime(
  env: NodeJS.ProcessEnv,
  options: {
    readonly expectedVaultContractId?: ContractId;
    readonly expectedXlmSacContractId?: ContractId;
    readonly expectedTreasuryAddress?: AccountAddress;
    readonly sharedRateLimiterProvided?: boolean;
  } = {},
): LoadedDemoSandboxRuntime {
  assertNoPrivilegedKeysInSandboxEnv(env);

  const parsed = SandboxEnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new SandboxConfigError('INVALID_ENV', `Missing or invalid sandbox configuration: ${issues}`);
  }
  const data = parsed.data;

  if (data.DEMO_MULTI_INSTANCE && !options.sharedRateLimiterProvided) {
    throw new SandboxConfigError(
      'MULTI_INSTANCE_UNSUPPORTED',
      'DEMO_MULTI_INSTANCE=true requires an injected shared rate-limit/lock store; restrict hosting to a single instance or supply a shared store',
    );
  }

  const networkPassphrase = (data.DEMO_NETWORK_PASSPHRASE ?? APPROVED_TESTNET_PASSPHRASE).trim();
  if (networkPassphrase === Networks.PUBLIC) {
    throw new SandboxConfigError(
      'MAINNET_FORBIDDEN',
      'Stellar Mainnet passphrase is strictly prohibited in demo sandbox',
    );
  }
  if (networkPassphrase !== APPROVED_TESTNET_PASSPHRASE) {
    throw new SandboxConfigError(
      'INVALID_NETWORK_PASSPHRASE',
      `Only Stellar Testnet passphrase is permitted (got "${networkPassphrase}")`,
    );
  }

  const rpcUrl = validateTestnetEndpointUrl(data.DEMO_RPC_URL ?? APPROVED_TESTNET_RPC_URL, 'rpc');
  const horizonUrl = validateTestnetEndpointUrl(
    data.DEMO_HORIZON_URL ?? APPROVED_TESTNET_HORIZON_URL,
    'horizon',
  );

  const vaultContractId = parseContractId(data.DEMO_VAULT_CONTRACT_ID.trim());
  if (HISTORICAL_VAULT_CONTRACT_IDS.has(vaultContractId)) {
    throw new SandboxConfigError(
      'HISTORICAL_VAULT_FORBIDDEN',
      `Sandbox signer must never target historical vault ${vaultContractId}`,
    );
  }
  const approvedVault = options.expectedVaultContractId ?? APPROVED_SANDBOX_VAULT_CONTRACT_ID;
  if (vaultContractId !== approvedVault) {
    throw new SandboxConfigError(
      'UNAPPROVED_VAULT_CONTRACT',
      `Vault contract ${vaultContractId} does not match approved sandbox vault ${approvedVault}`,
    );
  }

  const xlmSacContractId = parseContractId(data.DEMO_XLM_SAC_CONTRACT_ID.trim());
  const approvedSac = options.expectedXlmSacContractId ?? APPROVED_TESTNET_XLM_SAC_CONTRACT_ID;
  if (xlmSacContractId !== approvedSac) {
    throw new SandboxConfigError(
      'UNAPPROVED_ASSET_CONTRACT',
      `Asset contract ${xlmSacContractId} does not match approved Testnet XLM SAC ${approvedSac}`,
    );
  }

  const treasuryAddress = parseAccountAddress(data.DEMO_TREASURY_ADDRESS.trim());
  const approvedTreasury = options.expectedTreasuryAddress ?? APPROVED_SANDBOX_TREASURY_ADDRESS;
  if (treasuryAddress !== approvedTreasury) {
    throw new SandboxConfigError(
      'UNAPPROVED_TREASURY_DESTINATION',
      `Destination ${treasuryAddress} does not match approved sandbox treasury ${approvedTreasury}`,
    );
  }

  const sweeperSecretKey = data.DEMO_SWEEPER_SECRET_KEY.trim();
  const depositorSecretKey = data.DEMO_DEPOSITOR_SECRET_KEY.trim();
  if (!StrKey.isValidEd25519SecretSeed(sweeperSecretKey)) {
    throw new SandboxConfigError('INVALID_SWEEPER_SECRET', 'DEMO_SWEEPER_SECRET_KEY is not a valid Stellar Ed25519 secret seed');
  }
  if (!StrKey.isValidEd25519SecretSeed(depositorSecretKey)) {
    throw new SandboxConfigError('INVALID_DEPOSITOR_SECRET', 'DEMO_DEPOSITOR_SECRET_KEY is not a valid Stellar Ed25519 secret seed');
  }

  const sweeperPublicKey = parseAccountAddress(Keypair.fromSecret(sweeperSecretKey).publicKey());
  const depositorPublicKey = parseAccountAddress(Keypair.fromSecret(depositorSecretKey).publicKey());

  if (sweeperPublicKey === depositorPublicKey) {
    throw new SandboxConfigError(
      'ROLE_SEPARATION_VIOLATION',
      'DEMO_SWEEPER_SECRET_KEY and DEMO_DEPOSITOR_SECRET_KEY must derive distinct Testnet accounts',
    );
  }
  if (sweeperPublicKey === treasuryAddress || depositorPublicKey === treasuryAddress) {
    throw new SandboxConfigError(
      'ROLE_SEPARATION_VIOLATION',
      'Sweeper and Depositor accounts must be distinct from the allowlisted Treasury destination',
    );
  }

  if (data.DEMO_SWEEPER_PUBLIC_KEY && data.DEMO_SWEEPER_PUBLIC_KEY.trim() !== sweeperPublicKey) {
    throw new SandboxConfigError(
      'PUBLIC_KEY_MISMATCH',
      'DEMO_SWEEPER_PUBLIC_KEY does not match DEMO_SWEEPER_SECRET_KEY',
    );
  }
  if (
    data.DEMO_DEPOSITOR_PUBLIC_KEY &&
    data.DEMO_DEPOSITOR_PUBLIC_KEY.trim() !== depositorPublicKey
  ) {
    throw new SandboxConfigError(
      'PUBLIC_KEY_MISMATCH',
      'DEMO_DEPOSITOR_PUBLIC_KEY does not match DEMO_DEPOSITOR_SECRET_KEY',
    );
  }

  const fixedDepositAmountStroops = parsePositiveI128(
    (data.DEMO_FIXED_DEPOSIT_STROOPS ?? '10000000').trim(),
  );
  if (fixedDepositAmountStroops > HARD_MAX_SINGLE_DEPOSIT_STROOPS) {
    throw new SandboxConfigError(
      'AMOUNT_EXCEEDS_HARD_CAP',
      `DEMO_FIXED_DEPOSIT_STROOPS (${fixedDepositAmountStroops}) exceeds hard cap (${HARD_MAX_SINGLE_DEPOSIT_STROOPS})`,
    );
  }

  const maxDailyVolumeStroops = parsePositiveI128(
    (data.DEMO_MAX_DAILY_VOLUME_STROOPS ?? '500000000').trim(),
  );
  if (maxDailyVolumeStroops > HARD_MAX_DAILY_VOLUME_STROOPS) {
    throw new SandboxConfigError(
      'DAILY_CAP_EXCEEDS_HARD_CAP',
      `DEMO_MAX_DAILY_VOLUME_STROOPS (${maxDailyVolumeStroops}) exceeds hard cap (${HARD_MAX_DAILY_VOLUME_STROOPS})`,
    );
  }
  if (maxDailyVolumeStroops < fixedDepositAmountStroops) {
    throw new SandboxConfigError(
      'INCONSISTENT_VOLUME_LIMITS',
      'DEMO_MAX_DAILY_VOLUME_STROOPS must be >= DEMO_FIXED_DEPOSIT_STROOPS',
    );
  }

  const maxFeeStroops = parseU64((data.DEMO_MAX_FEE_STROOPS ?? '30000000').trim());
  if (maxFeeStroops === 0n || maxFeeStroops > HARD_MAX_FEE_STROOPS) {
    throw new SandboxConfigError(
      'INVALID_FEE_CAP',
      `DEMO_MAX_FEE_STROOPS must be within 1..${HARD_MAX_FEE_STROOPS}`,
    );
  }

  return {
    config: {
      networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
      rpcUrl,
      horizonUrl,
      vaultContractId,
      xlmSacContractId,
      treasuryAddress,
      pinnedWasmSha256: APPROVED_PINNED_WASM_SHA256,
      sweeperPublicKey,
      depositorPublicKey,
      fixedDepositAmountStroops,
      maxDailyVolumeStroops,
      maxFeeStroops,
      txTimeoutLedgers: data.DEMO_TX_TIMEOUT_LEDGERS,
      rpcTimeoutMs: data.DEMO_RPC_TIMEOUT_MS,
      maxConfirmationPolls: data.DEMO_MAX_CONFIRMATION_POLLS,
      confirmationPollIntervalMs: data.DEMO_CONFIRMATION_POLL_INTERVAL_MS,
      ipRateLimitMax: data.DEMO_IP_RATE_LIMIT_MAX,
      ipRateLimitWindowMs: data.DEMO_IP_RATE_LIMIT_WINDOW_MS,
      globalDailyMaxExecutions: data.DEMO_GLOBAL_DAILY_MAX_EXECUTIONS,
      cooldownMs: data.DEMO_COOLDOWN_MS,
      maxConcurrentExecutions: data.DEMO_MAX_CONCURRENT_EXECUTIONS,
      duplicateRequestTtlMs: data.DEMO_DUPLICATE_REQUEST_TTL_MS,
      killSwitchEnabled: data.DEMO_KILL_SWITCH,
      deploymentTopology: 'single-instance',
    },
    secrets: {
      sweeperSecretKey,
      depositorSecretKey,
    },
  };
}
