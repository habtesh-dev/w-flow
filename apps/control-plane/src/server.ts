import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import type { Pool } from 'pg';
import type { Logger } from 'pino';
import { z } from 'zod';
import {
  CUSTOMER_STATUSES,
  type ContractId,
  DEPOSIT_CLASSIFICATIONS,
  DEPOSIT_STATUSES,
  type HexSha256,
  IdempotencyConflictError,
  InvariantViolationError,
  SWEEP_BATCH_STATES,
  computeRequestHash,
  parseContractId,
} from '../../../packages/core/src/index.js';
import {
  ControlPlaneNotFoundError,
  SettlerConflictError,
  TenantPolicyError,
  VaultNotEligibleForIssuanceError,
  getTenantCustomerById,
  getTenantCustomerDepositAddress,
  getTenantDepositById,
  getTenantOperationalSummary,
  getTenantSettlementById,
  getTenantVaultHealthSnapshot,
  listTenantCustomers,
  listTenantDeposits,
  listTenantSettlements,
  provisionTenantCustomerAndWAddress,
  revokeTenantApiKey,
  rotateTenantApiKey,
} from '../../../packages/db/src/index.js';
import {
  ApiAuthError,
  ApiForbiddenError,
  type AuthenticatedPrincipal,
  authenticateBearerRequest,
  generateApiKey,
  parseBearerApiKey,
  requireScope,
} from './auth.js';
import {
  type ControlPlaneConfig,
  loadDefaultPinnedWasmHash,
  normalizeIpAddress,
} from './config.js';
import {
  ControlPlaneRateLimiter,
  DEFAULT_MAX_CONCURRENT_AUTH_PER_IP,
  InFlightAuthLimiter,
  type RateLimitResult,
} from './rate-limit.js';

export const REQUIRED_CONTROL_PLANE_MIGRATIONS = [
  '0001_init.sql',
  '0002_indexer_metadata.sql',
  '0003_settler_audit.sql',
  '0004_control_plane_tenants.sql',
  '0005_security_reconciliation_hardening.sql',
  '0006_vault_resume_backfill_guard.sql',
] as const;

export const REQUIRED_CONTROL_PLANE_MIGRATION =
  REQUIRED_CONTROL_PLANE_MIGRATIONS[REQUIRED_CONTROL_PLANE_MIGRATIONS.length - 1];

export interface ControlPlaneMigrationCheckResult {
  readonly ready: boolean;
  readonly missing: readonly string[];
}

/**
 * Verify that every required schema and security-hardening migration (0001-0006)
 * is recorded in `schema_migrations`. Fails closed if any required migration is absent.
 */
export async function checkRequiredControlPlaneMigrations(
  pool: Pool,
): Promise<ControlPlaneMigrationCheckResult> {
  const res = await pool.query<{ version: string }>(
    'SELECT version FROM schema_migrations WHERE version = ANY($1::text[])',
    [REQUIRED_CONTROL_PLANE_MIGRATIONS],
  );
  const applied = new Set(res.rows.map((r) => r.version));
  const missing = REQUIRED_CONTROL_PLANE_MIGRATIONS.filter((v) => !applied.has(v));
  return {
    ready: missing.length === 0,
    missing,
  };
}

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDEMPOTENCY_KEY_RE = /^[!-~]{1,128}$/;

class HttpRequestError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'HttpRequestError';
    this.statusCode = statusCode;
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

const CreateCustomerBodySchema = z
  .object({
    externalRef: z.string().trim().min(1, 'externalRef must be non-empty').max(256),
    vaultId: z.string().uuid('vaultId must be a valid UUID').optional(),
  })
  .strict();

const RotateApiKeyBodySchema = z
  .object({
    keyId: z.string().uuid('keyId must be a valid UUID').optional(),
    revokePrevious: z.boolean().default(true),
    label: z.string().trim().min(1).max(128).nullable().optional(),
    expiresInSeconds: z.number().int().min(60).max(31_536_000).optional(),
  })
  .strict();

const RevokeApiKeyBodySchema = z
  .object({
    reason: z.string().trim().min(1).max(256).optional(),
  })
  .strict();

function parseLimitParam(raw: string | null): number {
  if (raw === null || raw === '') return 20;
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new HttpRequestError(400, 'INVALID_QUERY', 'limit must be a positive integer between 1 and 100');
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > 100) {
    throw new HttpRequestError(400, 'INVALID_QUERY', 'limit must be between 1 and 100');
  }
  return n;
}

function parseUuidParam(raw: string, label: string): string {
  if (!UUID_RE.test(raw)) {
    throw new HttpRequestError(400, 'INVALID_PARAMETER', `${label} must be a valid UUID`);
  }
  return raw.toLowerCase();
}

function parseOptionalEnum<T extends string>(
  raw: string | null,
  allowed: readonly T[],
  label: string,
): T | null {
  if (raw === null || raw === '') return null;
  if (!allowed.includes(raw as T)) {
    throw new HttpRequestError(
      400,
      'INVALID_QUERY',
      `${label} must be one of: ${allowed.join(', ')}`,
    );
  }
  return raw as T;
}

function parseOptionalContractId(raw: string | null, label: string): ContractId | null {
  if (raw === null || raw === '') return null;
  try {
    return parseContractId(raw);
  } catch {
    throw new HttpRequestError(
      400,
      'INVALID_QUERY',
      `${label} must be a valid Stellar contract ID (C...)`,
    );
  }
}

function parseOptionalBoolean(raw: string | null, label: string): boolean | null {
  if (raw === null || raw === '') return null;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new HttpRequestError(400, 'INVALID_QUERY', `${label} must be "true" or "false"`);
}

function getHeaderSingle(req: IncomingMessage, name: string): string | undefined {
  const val = req.headers[name.toLowerCase()];
  if (Array.isArray(val)) return val[0];
  return val;
}

function resolveRequestId(req: IncomingMessage): string {
  const incoming = getHeaderSingle(req, 'x-request-id')?.trim();
  if (incoming && SAFE_REQUEST_ID_RE.test(incoming)) {
    return incoming;
  }
  return crypto.randomUUID();
}

export interface ClientIpTrustOptions {
  readonly trustTlsProxy: boolean;
  readonly trustedProxyHops: number;
  readonly trustedProxyIps: readonly string[];
}

/**
 * Derive the client IP safely using a fail-closed, right-indexed trusted-hop policy (B-01):
 * - When `trustTlsProxy` is false or `trustedProxyHops < 1`, ALWAYS ignores `X-Forwarded-For`
 *   and returns the normalized direct TCP peer IP.
 * - When `trustedProxyIps` is empty OR does not contain the normalized direct TCP peer IP,
 *   ALWAYS fails closed and returns the normalized direct TCP peer IP (never trusts arbitrary peers).
 * - Joins duplicate `X-Forwarded-For` headers, splits on commas, and selects
 *   `entries[entries.length - trustedProxyHops]` (ignoring client-spoofed leftmost entries appended
 *   before the trusted reverse proxy).
 * - Validates the selected candidate via `net.isIP()`; malformed, missing, or short chains fail
 *   closed back to the normalized direct TCP peer IP.
 */
export function resolveClientIp(
  req: Pick<IncomingMessage, 'headers' | 'socket'>,
  options: ClientIpTrustOptions,
): string {
  const rawPeer = req.socket?.remoteAddress?.trim() ?? '';
  const normalizedPeer = normalizeIpAddress(rawPeer);
  const peerIp = normalizedPeer || (rawPeer.length > 0 ? rawPeer.toLowerCase() : 'unknown');
  if (!options.trustTlsProxy || options.trustedProxyHops < 1) {
    return peerIp;
  }

  if (normalizedPeer.length === 0 || options.trustedProxyIps.length === 0) {
    return peerIp;
  }

  const peerIsTrustedProxy = options.trustedProxyIps.some((allowed) => {
    const normalizedAllowed = normalizeIpAddress(allowed);
    return (
      normalizedAllowed.length > 0 &&
      net.isIP(normalizedAllowed) !== 0 &&
      normalizedAllowed === normalizedPeer
    );
  });
  if (!peerIsTrustedProxy) {
    return peerIp;
  }

  const rawXff = req.headers['x-forwarded-for'];
  const combinedXff = Array.isArray(rawXff) ? rawXff.join(',') : rawXff;
  if (!combinedXff) {
    return peerIp;
  }

  // REV-05: Preserve empty comma-separated segments rather than filtering them out;
  // an empty slot at the target hop fails net.isIP() and falls back fail-closed to peerIp.
  const entries = combinedXff
    .split(',')
    .map((part) => normalizeIpAddress(part));

  const targetIdx = entries.length - options.trustedProxyHops;
  if (targetIdx < 0) {
    return peerIp;
  }

  const candidate = entries[targetIdx];
  if (!candidate || candidate.length > 64 || net.isIP(candidate) === 0) {
    return peerIp;
  }

  return candidate;
}

function applySecurityHeaders(res: ServerResponse, requestId: string): void {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-request-id', requestId);
}

function applyRateLimitHeaders(res: ServerResponse, rl: RateLimitResult): void {
  res.setHeader('x-ratelimit-limit', String(rl.limit));
  res.setHeader('x-ratelimit-remaining', String(rl.remaining));
  res.setHeader('x-ratelimit-reset', String(rl.resetAtEpochSeconds));
  if (!rl.allowed) {
    res.setHeader('retry-after', String(rl.retryAfterSeconds));
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  requestId: string,
  payload: unknown,
): void {
  applySecurityHeaders(res, requestId);
  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('content-length', Buffer.byteLength(body, 'utf8'));
  res.end(body);
}

function sendError(
  res: ServerResponse,
  statusCode: number,
  requestId: string,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): void {
  sendJson(res, statusCode, requestId, {
    error: {
      code,
      message,
      requestId,
      ...(details ? { details } : {}),
    },
  });
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
  { allowEmpty = false }: { allowEmpty?: boolean } = {},
): Promise<unknown> {
  const contentLengthRaw = getHeaderSingle(req, 'content-length');
  if (contentLengthRaw !== undefined) {
    const declared = Number(contentLengthRaw);
    if (!Number.isFinite(declared) || declared < 0) {
      throw new HttpRequestError(400, 'INVALID_CONTENT_LENGTH', 'Invalid Content-Length header');
    }
    if (declared > maxBytes) {
      req.resume();
      throw new HttpRequestError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Request body exceeds maximum allowed size of ${maxBytes} bytes`,
      );
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new HttpRequestError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Request body exceeds maximum allowed size of ${maxBytes} bytes`,
      );
    }
    chunks.push(buf);
  }

  if (totalBytes === 0) {
    if (allowEmpty) return {};
    throw new HttpRequestError(400, 'EMPTY_BODY', 'JSON request body is required');
  }

  const contentType = getHeaderSingle(req, 'content-type')?.toLowerCase() ?? '';
  if (!contentType.includes('application/json')) {
    throw new HttpRequestError(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      'Content-Type must be application/json',
    );
  }

  const rawText = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    throw new HttpRequestError(400, 'INVALID_JSON', 'Request body is not valid JSON');
  }
}

export interface ControlPlaneServerDeps {
  readonly pool: Pool;
  readonly config: ControlPlaneConfig;
  readonly logger: Logger;
  readonly pinnedWasmHash?: HexSha256;
  /** Dedicated authenticated API-key rate limiter (backward-compatible alias for apiKeyRateLimiter). */
  readonly rateLimiter?: ControlPlaneRateLimiter;
  /** Dedicated authenticated API-key rate limiter (never shares buckets with IP limiters). */
  readonly apiKeyRateLimiter?: ControlPlaneRateLimiter;
  /** Dedicated unauthenticated & failed-auth IP rate limiter (isolated from apiKeyRateLimiter). */
  readonly unauthRateLimiter?: ControlPlaneRateLimiter;
  /** Dedicated shared-NAT aggregate authenticated IP ceiling limiter (isolated from apiKeyRateLimiter). */
  readonly ipRateLimiter?: ControlPlaneRateLimiter;
  /** Bounded synchronous per-IP in-flight authentication concurrency guard (REV-02). */
  readonly inFlightAuthLimiter?: InFlightAuthLimiter;
  /** Optional override for max concurrent in-flight DB auth lookups per client IP (default 8). */
  readonly maxConcurrentAuthPerIp?: number;
  readonly nowFn?: () => number;
}

export function createControlPlaneServer(deps: ControlPlaneServerDeps): http.Server {
  const { pool, config, logger } = deps;
  const pinnedWasmHash = deps.pinnedWasmHash ?? loadDefaultPinnedWasmHash();
  // B-02: Strictly separate limiter maps so unauthenticated IP spraying can NEVER evict
  // authenticated API-key buckets (and vice versa).
  const apiKeyRateLimiter =
    deps.apiKeyRateLimiter ??
    deps.rateLimiter ??
    new ControlPlaneRateLimiter({
      maxRequests: config.rateLimitMax,
      windowMs: config.rateLimitWindowMs,
    });
  const unauthRateLimiter =
    deps.unauthRateLimiter ??
    new ControlPlaneRateLimiter({
      maxRequests: config.unauthRateLimitMax,
      windowMs: config.rateLimitWindowMs,
    });
  const ipRateLimiter =
    deps.ipRateLimiter ??
    new ControlPlaneRateLimiter({
      maxRequests: config.ipRateLimitMax,
      windowMs: config.rateLimitWindowMs,
    });
  // REV-02: Bounded synchronous per-IP in-flight DB auth concurrency guard.
  const inFlightAuthLimiter =
    deps.inFlightAuthLimiter ??
    new InFlightAuthLimiter({
      maxConcurrentPerIp: deps.maxConcurrentAuthPerIp ?? DEFAULT_MAX_CONCURRENT_AUTH_PER_IP,
    });
  const nowFn = deps.nowFn ?? (() => Date.now());

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const startedAt = nowFn();
    const requestId = resolveRequestId(req);
    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    let pathname = '/';
    let searchParams = new URLSearchParams();
    let principal: AuthenticatedPrincipal | null = null;

    try {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl, 'http://localhost');
      } catch {
        throw new HttpRequestError(400, 'INVALID_URL', 'Malformed request URL');
      }
      pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';
      searchParams = parsedUrl.searchParams;

      // 1. Operational health probes (unauthenticated, no sensitive DB details)
      if (pathname === '/health/live') {
        if (method !== 'GET') {
          res.setHeader('allow', 'GET');
          throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', 'Only GET is allowed on /health/live');
        }
        sendJson(res, 200, requestId, {
          status: 'ok',
          service: 'w-flow-control-plane',
          deploymentMode: config.deploymentMode,
          timestamp: new Date(nowFn()).toISOString(),
        });
        return;
      }

      if (pathname === '/health/ready') {
        if (method !== 'GET') {
          res.setHeader('allow', 'GET');
          throw new HttpRequestError(
            405,
            'METHOD_NOT_ALLOWED',
            'Only GET is allowed on /health/ready',
          );
        }
        try {
          await pool.query('SELECT 1');
          const mig = await checkRequiredControlPlaneMigrations(pool);
          if (!mig.ready) {
            sendJson(res, 503, requestId, {
              status: 'not_ready',
              reason: 'REQUIRED_MIGRATION_MISSING',
              timestamp: new Date(nowFn()).toISOString(),
            });
            return;
          }
          sendJson(res, 200, requestId, {
            status: 'ready',
            service: 'w-flow-control-plane',
            deploymentMode: config.deploymentMode,
            timestamp: new Date(nowFn()).toISOString(),
          });
          return;
        } catch {
          sendJson(res, 503, requestId, {
            status: 'not_ready',
            reason: 'DATABASE_UNAVAILABLE',
            timestamp: new Date(nowFn()).toISOString(),
          });
          return;
        }
      }

      // 2. Versioned /v1/* route guard & isolated pre-auth abuse protection (B-01, B-02, B-03)
      if (!pathname.startsWith('/v1/')) {
        throw new HttpRequestError(404, 'NOT_FOUND', 'Route not found');
      }

      const clientIp = resolveClientIp(req, {
        trustTlsProxy: config.trustTlsProxy,
        trustedProxyHops: config.trustedProxyHops,
        trustedProxyIps: config.trustedProxyIps,
      });
      const authHeader = getHeaderSingle(req, 'authorization');
      const parsedBearer = parseBearerApiKey(authHeader);

      if (parsedBearer === null) {
        // Unauthenticated / malformed Authorization header: enforce isolated unauthenticated IP limit
        // BEFORE touching PostgreSQL, without charging or starving authenticated tenants on shared NAT.
        const unauthRate = unauthRateLimiter.check(`noauth:${clientIp}`, nowFn());
        applyRateLimitHeaders(res, unauthRate);
        if (!unauthRate.allowed) {
          throw new HttpRequestError(429, 'RATE_LIMIT_EXCEEDED', 'Rate limit exceeded');
        }
      } else {
        // Syntactically valid Bearer format: check failed-auth brute-force cooldown (read-only peek)
        // before querying PostgreSQL so credential-stuffing IPs cannot amplify DB load.
        const authFailPeek = unauthRateLimiter.peek(`authfail:${clientIp}`, nowFn());
        if (!authFailPeek.allowed) {
          applyRateLimitHeaders(res, authFailPeek);
          throw new HttpRequestError(429, 'RATE_LIMIT_EXCEEDED', 'Rate limit exceeded');
        }
      }

      // 3. Bearer API key authentication (constant-time HMAC-SHA256) with bounded synchronous
      //    per-IP in-flight concurrency guard (REV-02) before awaiting PostgreSQL.
      let acquiredInFlightAuth = false;
      if (parsedBearer !== null) {
        acquiredInFlightAuth = inFlightAuthLimiter.tryAcquire(clientIp);
        if (!acquiredInFlightAuth) {
          res.setHeader('retry-after', '1');
          throw new HttpRequestError(
            429,
            'RATE_LIMIT_EXCEEDED',
            'Too many concurrent authentication requests',
          );
        }
      }

      try {
        principal = await authenticateBearerRequest(
          pool,
          authHeader,
          config.apiKeyPepper,
          nowFn(),
        );
      } catch (err) {
        if (err instanceof ApiAuthError && parsedBearer !== null) {
          const failRate = unauthRateLimiter.check(`authfail:${clientIp}`, nowFn());
          applyRateLimitHeaders(res, failRate);
        }
        throw err;
      } finally {
        if (acquiredInFlightAuth) {
          inFlightAuthLimiter.release(clientIp);
        }
      }

      // 4. Isolated per-API-key rate limiting (checked BEFORE shared-NAT IP ceiling so an abusive
      //    rate-limited tenant can NEVER burn shared-NAT IP capacity and starve unrelated tenants).
      const keyRate = apiKeyRateLimiter.check(`key:${principal.keyId}`, nowFn());
      applyRateLimitHeaders(res, keyRate);
      if (!keyRate.allowed) {
        throw new HttpRequestError(429, 'RATE_LIMIT_EXCEEDED', 'API key rate limit exceeded');
      }

      // 5. Bounded shared-NAT aggregate IP ceiling (default 5x rateLimitMax, isolated map)
      const sharedIpRate = ipRateLimiter.check(`ip:${clientIp}`, nowFn());
      if (!sharedIpRate.allowed) {
        applyRateLimitHeaders(res, sharedIpRate);
        throw new HttpRequestError(429, 'RATE_LIMIT_EXCEEDED', 'Shared IP rate limit exceeded');
      }

      // 5. Versioned REST route dispatch
      // --- Customers ---
      if (pathname === '/v1/customers') {
        if (method === 'POST') {
          requireScope(principal, 'customers:write');
          const rawIdemKey = getHeaderSingle(req, 'idempotency-key')?.trim();
          if (rawIdemKey !== undefined && rawIdemKey.length > 0 && !IDEMPOTENCY_KEY_RE.test(rawIdemKey)) {
            throw new HttpRequestError(
              400,
              'INVALID_IDEMPOTENCY_KEY',
              'Idempotency-Key must be 1..128 printable ASCII non-whitespace characters',
            );
          }
          const rawBody = await readJsonBody(req, config.maxBodyBytes);
          const parsedBody = CreateCustomerBodySchema.safeParse(rawBody);
          if (!parsedBody.success) {
            throw new HttpRequestError(400, 'VALIDATION_ERROR', 'Invalid customer payload', {
              issues: parsedBody.error.issues.map((i) => ({
                path: i.path.join('.'),
                message: i.message,
              })),
            });
          }

          const idempotencyKey = rawIdemKey && rawIdemKey.length > 0 ? rawIdemKey : null;
          const requestHash = idempotencyKey
            ? computeRequestHash('POST', '/v1/customers', parsedBody.data)
            : null;

          const result = await provisionTenantCustomerAndWAddress(pool, {
            tenantId: principal.tenantId,
            actorKeyId: principal.keyId,
            externalRef: parsedBody.data.externalRef,
            vaultId: parsedBody.data.vaultId ?? null,
            deploymentMode: config.deploymentMode,
            expectedPinnedWasmHash: pinnedWasmHash,
            maxHealthAgeSeconds: config.maxHealthAgeSeconds,
            maxReconAgeSeconds: config.maxReconAgeSeconds,
            maxIndexerLagLedgers: config.maxIndexerLagLedgers,
            idempotencyKey,
            requestHash,
          });

          sendJson(res, result.statusCode, requestId, {
            ...result.body,
            idempotencyReplayed: result.replayedFromIdempotency,
          });
          return;
        }

        if (method === 'GET') {
          requireScope(principal, 'customers:read');
          const limit = parseLimitParam(searchParams.get('limit'));
          const cursor = searchParams.get('cursor');
          const status = parseOptionalEnum(searchParams.get('status'), CUSTOMER_STATUSES, 'status');
          const externalRef = searchParams.get('externalRef')?.trim() || null;

          const page = await listTenantCustomers(pool, {
            tenantId: principal.tenantId,
            limit,
            cursor,
            status,
            externalRef,
          });
          sendJson(res, 200, requestId, page);
          return;
        }

        res.setHeader('allow', 'GET, POST');
        throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed on /v1/customers');
      }

      const customerAddrMatch = /^\/v1\/customers\/([^/]+)\/deposit-address$/.exec(pathname);
      if (customerAddrMatch) {
        if (method !== 'GET') {
          res.setHeader('allow', 'GET');
          throw new HttpRequestError(
            405,
            'METHOD_NOT_ALLOWED',
            'Only GET is allowed on /v1/customers/:id/deposit-address',
          );
        }
        requireScope(principal, 'customers:read');
        const customerId = parseUuidParam(customerAddrMatch[1]!, 'customerId');
        const vaultIdRaw = searchParams.get('vaultId');
        const vaultId = vaultIdRaw ? parseUuidParam(vaultIdRaw, 'vaultId') : null;

        const addr = await getTenantCustomerDepositAddress(pool, {
          tenantId: principal.tenantId,
          customerId,
          vaultId,
        });
        if (!addr) {
          throw new HttpRequestError(404, 'NOT_FOUND', 'Customer deposit address not found');
        }
        sendJson(res, 200, requestId, { depositAddress: addr });
        return;
      }

      const customerByIdMatch = /^\/v1\/customers\/([^/]+)$/.exec(pathname);
      if (customerByIdMatch) {
        if (method !== 'GET') {
          res.setHeader('allow', 'GET');
          throw new HttpRequestError(
            405,
            'METHOD_NOT_ALLOWED',
            'Only GET is allowed on /v1/customers/:id',
          );
        }
        requireScope(principal, 'customers:read');
        const customerId = parseUuidParam(customerByIdMatch[1]!, 'customerId');
        const customer = await getTenantCustomerById(pool, principal.tenantId, customerId);
        if (!customer) {
          throw new HttpRequestError(404, 'NOT_FOUND', 'Customer not found');
        }
        sendJson(res, 200, requestId, { customer });
        return;
      }

      // --- Deposits (read-only) ---
      if (pathname === '/v1/deposits') {
        if (method !== 'GET') {
          res.setHeader('allow', 'GET');
          throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', 'Only GET is allowed on /v1/deposits');
        }
        requireScope(principal, 'deposits:read');
        const limit = parseLimitParam(searchParams.get('limit'));
        const cursor = searchParams.get('cursor');
        const customerIdRaw = searchParams.get('customerId');
        const vaultIdRaw = searchParams.get('vaultId');

        const page = await listTenantDeposits(pool, {
          tenantId: principal.tenantId,
          limit,
          cursor,
          customerId: customerIdRaw ? parseUuidParam(customerIdRaw, 'customerId') : null,
          vaultId: vaultIdRaw ? parseUuidParam(vaultIdRaw, 'vaultId') : null,
          status: parseOptionalEnum(searchParams.get('status'), DEPOSIT_STATUSES, 'status'),
          classification: parseOptionalEnum(
            searchParams.get('classification'),
            DEPOSIT_CLASSIFICATIONS,
            'classification',
          ),
          sacContractId: parseOptionalContractId(
            searchParams.get('sacContractId'),
            'sacContractId',
          ),
        });
        sendJson(res, 200, requestId, page);
        return;
      }

      const depositByIdMatch = /^\/v1\/deposits\/([^/]+)$/.exec(pathname);
      if (depositByIdMatch) {
        if (method !== 'GET') {
          res.setHeader('allow', 'GET');
          throw new HttpRequestError(
            405,
            'METHOD_NOT_ALLOWED',
            'Only GET is allowed on /v1/deposits/:id',
          );
        }
        requireScope(principal, 'deposits:read');
        const depositId = parseUuidParam(depositByIdMatch[1]!, 'depositId');
        const deposit = await getTenantDepositById(pool, principal.tenantId, depositId);
        if (!deposit) {
          throw new HttpRequestError(404, 'NOT_FOUND', 'Deposit not found');
        }
        sendJson(res, 200, requestId, { deposit });
        return;
      }

      // --- Settlements (strictly read-only; sweeps execute only via apps/settler) ---
      if (pathname === '/v1/settlements') {
        if (method !== 'GET') {
          res.setHeader('allow', 'GET');
          throw new HttpRequestError(
            405,
            'METHOD_NOT_ALLOWED',
            'Only GET is allowed on /v1/settlements; sweeps execute exclusively via apps/settler',
          );
        }
        requireScope(principal, 'settlements:read');
        const limit = parseLimitParam(searchParams.get('limit'));
        const cursor = searchParams.get('cursor');
        const vaultIdRaw = searchParams.get('vaultId');

        const page = await listTenantSettlements(pool, {
          tenantId: principal.tenantId,
          limit,
          cursor,
          vaultId: vaultIdRaw ? parseUuidParam(vaultIdRaw, 'vaultId') : null,
          state: parseOptionalEnum(searchParams.get('state'), SWEEP_BATCH_STATES, 'state'),
          sacContractId: parseOptionalContractId(
            searchParams.get('sacContractId'),
            'sacContractId',
          ),
          isRescue: parseOptionalBoolean(searchParams.get('isRescue'), 'isRescue'),
        });
        sendJson(res, 200, requestId, page);
        return;
      }

      const settlementByIdMatch = /^\/v1\/settlements\/([^/]+)$/.exec(pathname);
      if (settlementByIdMatch) {
        if (method !== 'GET') {
          res.setHeader('allow', 'GET');
          throw new HttpRequestError(
            405,
            'METHOD_NOT_ALLOWED',
            'Only GET is allowed on /v1/settlements/:id',
          );
        }
        requireScope(principal, 'settlements:read');
        const sweepBatchId = parseUuidParam(settlementByIdMatch[1]!, 'settlementId');
        const settlement = await getTenantSettlementById(pool, principal.tenantId, sweepBatchId);
        if (!settlement) {
          throw new HttpRequestError(404, 'NOT_FOUND', 'Settlement batch not found');
        }
        sendJson(res, 200, requestId, { settlement });
        return;
      }

      // --- Tenant Operational Summary (read-only, per-asset aggregates) ---
      if (pathname === '/v1/summary') {
        if (method !== 'GET') {
          res.setHeader('allow', 'GET');
          throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', 'Only GET is allowed on /v1/summary');
        }
        requireScope(principal, 'deposits:read');
        requireScope(principal, 'settlements:read');
        requireScope(principal, 'vaults:read');

        if ([...searchParams.keys()].length > 0) {
          throw new HttpRequestError(
            400,
            'INVALID_QUERY',
            'GET /v1/summary does not accept query parameters; tenant scope is derived solely from Bearer authentication',
          );
        }

        try {
          const summary = await getTenantOperationalSummary(pool, {
            tenantId: principal.tenantId,
            statementTimeoutMs: 5_000,
          });
          sendJson(res, 200, requestId, { summary });
          return;
        } catch (err) {
          const pgCode =
            typeof err === 'object' && err !== null && 'code' in err
              ? (err as { code?: unknown }).code
              : undefined;
          if (pgCode === '57014') {
            throw new HttpRequestError(
              503,
              'SUMMARY_QUERY_TIMEOUT',
              'Tenant summary query timed out; refusing to return incomplete aggregates',
            );
          }
          throw err;
        }
      }

      // --- Vaults (read-only health & operational posture) ---
      const vaultHealthMatch = /^\/v1\/vaults\/([^/]+)\/health$/.exec(pathname);
      if (vaultHealthMatch) {
        if (method !== 'GET') {
          res.setHeader('allow', 'GET');
          throw new HttpRequestError(
            405,
            'METHOD_NOT_ALLOWED',
            'Only GET is allowed on /v1/vaults/:id/health',
          );
        }
        requireScope(principal, 'vaults:read');
        const vaultId = parseUuidParam(vaultHealthMatch[1]!, 'vaultId');
        const health = await getTenantVaultHealthSnapshot(pool, {
          tenantId: principal.tenantId,
          vaultId,
          maxHealthAgeSeconds: config.maxHealthAgeSeconds,
          maxReconAgeSeconds: config.maxReconAgeSeconds,
          maxIndexerLagLedgers: config.maxIndexerLagLedgers,
        });
        if (!health) {
          throw new HttpRequestError(404, 'NOT_FOUND', 'Vault not found');
        }
        sendJson(res, 200, requestId, { vault: health });
        return;
      }

      // --- API Key Lifecycle Management (operator / api_keys:manage) ---
      if (pathname === '/v1/api-keys/rotate') {
        if (method !== 'POST') {
          res.setHeader('allow', 'POST');
          throw new HttpRequestError(
            405,
            'METHOD_NOT_ALLOWED',
            'Only POST is allowed on /v1/api-keys/rotate',
          );
        }
        requireScope(principal, 'api_keys:manage');
        const rawBody = await readJsonBody(req, config.maxBodyBytes, { allowEmpty: true });
        const parsedBody = RotateApiKeyBodySchema.safeParse(rawBody);
        if (!parsedBody.success) {
          throw new HttpRequestError(400, 'VALIDATION_ERROR', 'Invalid rotation request', {
            issues: parsedBody.error.issues.map((i) => ({
              path: i.path.join('.'),
              message: i.message,
            })),
          });
        }

        const generated = generateApiKey(config.apiKeyPepper);
        const expiresAt =
          parsedBody.data.expiresInSeconds !== undefined
            ? new Date(nowFn() + parsedBody.data.expiresInSeconds * 1_000)
            : null;
        const rotated = await rotateTenantApiKey(pool, {
          tenantId: principal.tenantId,
          actorKeyId: principal.keyId,
          targetKeyId: parsedBody.data.keyId ?? principal.keyId,
          newKeyPrefix: generated.keyPrefix,
          newKeyHash: generated.keyHash,
          revokePrevious: parsedBody.data.revokePrevious,
          ...(parsedBody.data.label !== undefined ? { label: parsedBody.data.label } : {}),
          expiresAt,
        });

        sendJson(res, 201, requestId, {
          apiKey: generated.plaintextKey,
          keyId: rotated.newKey.keyId,
          keyPrefix: rotated.newKey.keyPrefix,
          role: rotated.newKey.role,
          scopes: rotated.newKey.scopes,
          label: rotated.newKey.label,
          expiresAt: rotated.newKey.expiresAt ? rotated.newKey.expiresAt.toISOString() : null,
          previousKeyId: rotated.previousKeyId,
          previousRevoked: rotated.previousRevoked,
          warning: 'Store this API key securely; it will not be displayed again.',
        });
        return;
      }

      const revokeKeyMatch = /^\/v1\/api-keys\/([^/]+)\/revoke$/.exec(pathname);
      if (revokeKeyMatch) {
        if (method !== 'POST') {
          res.setHeader('allow', 'POST');
          throw new HttpRequestError(
            405,
            'METHOD_NOT_ALLOWED',
            'Only POST is allowed on /v1/api-keys/:id/revoke',
          );
        }
        requireScope(principal, 'api_keys:manage');
        const targetKeyId = parseUuidParam(revokeKeyMatch[1]!, 'keyId');
        const rawBody = await readJsonBody(req, config.maxBodyBytes, { allowEmpty: true });
        const parsedBody = RevokeApiKeyBodySchema.safeParse(rawBody);
        if (!parsedBody.success) {
          throw new HttpRequestError(400, 'VALIDATION_ERROR', 'Invalid revoke request', {
            issues: parsedBody.error.issues.map((i) => ({
              path: i.path.join('.'),
              message: i.message,
            })),
          });
        }
        const revoked = await revokeTenantApiKey(pool, {
          tenantId: principal.tenantId,
          targetKeyId,
          actorKeyId: principal.keyId,
          ...(parsedBody.data.reason !== undefined ? { reason: parsedBody.data.reason } : {}),
        });
        sendJson(res, 200, requestId, {
          keyId: revoked.keyId,
          revokedAt: revoked.revokedAt,
          status: 'REVOKED',
        });
        return;
      }

      throw new HttpRequestError(404, 'NOT_FOUND', 'Route not found');
    } catch (err) {
      if (err instanceof ApiAuthError) {
        sendError(res, 401, requestId, err.code, err.message);
      } else if (err instanceof ApiForbiddenError) {
        sendError(res, 403, requestId, err.code, err.message);
      } else if (err instanceof HttpRequestError) {
        sendError(res, err.statusCode, requestId, err.code, err.message, err.details);
      } else if (err instanceof IdempotencyConflictError) {
        sendError(res, 409, requestId, 'IDEMPOTENCY_CONFLICT', err.message);
      } else if (err instanceof SettlerConflictError) {
        sendError(res, 409, requestId, 'CONFLICT', err.message);
      } else if (err instanceof VaultNotEligibleForIssuanceError) {
        sendError(res, 503, requestId, 'VAULT_NOT_ELIGIBLE_FOR_ISSUANCE', err.message, {
          vaultId: err.vaultId,
          blockingReasons: err.blockingReasons,
        });
      } else if (err instanceof ControlPlaneNotFoundError) {
        sendError(res, 404, requestId, 'NOT_FOUND', 'Requested resource not found');
      } else if (err instanceof TenantPolicyError) {
        const status = err.code === 'MAINNET_FORBIDDEN' ? 403 : 400;
        sendError(res, status, requestId, err.code, err.message);
      } else if (err instanceof InvariantViolationError) {
        sendError(res, 400, requestId, 'INVALID_REQUEST', err.message);
      } else {
        // Never leak internal error messages, SQL details, stack traces, or credentials
        logger.error(
          {
            requestId,
            method,
            path: pathname,
            tenantId: principal?.tenantId ?? null,
            keyPrefix: principal?.keyPrefix ?? null,
            errName: err instanceof Error ? err.name : 'UnknownError',
          },
          'Unhandled Control-Plane API error',
        );
        sendError(res, 500, requestId, 'INTERNAL_ERROR', 'Internal server error');
      }
    } finally {
      const durationMs = Math.max(0, nowFn() - startedAt);
      logger.info(
        {
          requestId,
          method,
          path: pathname,
          statusCode: res.statusCode,
          durationMs,
          tenantId: principal?.tenantId ?? null,
          keyPrefix: principal?.keyPrefix ?? null,
        },
        'control_plane_http_request',
      );
    }
  };

  return http.createServer((req, res) => {
    void handleRequest(req, res);
  });
}
