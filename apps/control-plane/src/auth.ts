import crypto from 'node:crypto';
import type { Pool } from 'pg';
import {
  type ApiKeyRole,
  type HexSha256,
  parseHexSha256,
} from '../../../packages/core/src/index.js';
import {
  type ControlPlaneScope,
  type StoredApiKeyRecord,
  findApiKeysByPrefix,
  touchApiKeyLastUsed,
} from '../../../packages/db/src/index.js';

export const API_KEY_TOKEN_PREFIX = 'wflow_k_';
const API_KEY_FORMAT_RE = /^wflow_k_([0-9a-f]{12})_([A-Za-z0-9_-]{32,128})$/;

export class ApiAuthError extends Error {
  readonly statusCode = 401;
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ApiAuthError';
    this.code = code;
  }
}

export class ApiForbiddenError extends Error {
  readonly statusCode = 403;
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ApiForbiddenError';
    this.code = code;
  }
}

export interface GeneratedApiKey {
  readonly plaintextKey: string;
  readonly keyPrefix: string;
  readonly keyHash: HexSha256;
}

export interface AuthenticatedPrincipal {
  readonly keyId: string;
  readonly tenantId: string;
  readonly keyPrefix: string;
  readonly role: ApiKeyRole;
  readonly scopes: readonly ControlPlaneScope[];
}

export function deriveApiKeyHash(plaintextKey: string, pepper: string): HexSha256 {
  if (pepper.length < 32) {
    throw new Error('API key pepper must be at least 32 characters');
  }
  const digest = crypto
    .createHmac('sha256', pepper)
    .update(plaintextKey, 'utf8')
    .digest('hex');
  return parseHexSha256(digest, 'api_key.hmac');
}

export function generateApiKey(pepper: string): GeneratedApiKey {
  const keyPrefix = crypto.randomBytes(6).toString('hex');
  const secretPart = crypto.randomBytes(32).toString('base64url');
  const plaintextKey = `${API_KEY_TOKEN_PREFIX}${keyPrefix}_${secretPart}`;
  const keyHash = deriveApiKeyHash(plaintextKey, pepper);
  return { plaintextKey, keyPrefix, keyHash };
}

export function parseBearerApiKey(
  authorizationHeader: string | undefined,
): { readonly plaintextKey: string; readonly keyPrefix: string } | null {
  if (!authorizationHeader) {
    return null;
  }
  const trimmed = authorizationHeader.trim();
  const spaceIdx = trimmed.indexOf(' ');
  if (spaceIdx <= 0) {
    return null;
  }
  const scheme = trimmed.slice(0, spaceIdx);
  if (scheme.toLowerCase() !== 'bearer') {
    return null;
  }
  const token = trimmed.slice(spaceIdx + 1).trim();
  if (token.includes(' ')) {
    return null;
  }
  const match = API_KEY_FORMAT_RE.exec(token);
  if (!match) {
    return null;
  }
  return {
    plaintextKey: token,
    keyPrefix: match[1]!,
  };
}

export function verifyApiKeyHashConstantTime(expectedHex: string, actualHex: string): boolean {
  if (expectedHex.length !== 64 || actualHex.length !== 64) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const actualBuf = Buffer.from(actualHex, 'hex');
  if (expectedBuf.length !== 32 || actualBuf.length !== 32) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

/**
 * Authenticate a Bearer API key against PostgreSQL using peppered HMAC-SHA256
 * and constant-time comparison. Fails closed on missing, malformed, revoked,
 * disabled, expired, or suspended-tenant credentials.
 */
export async function authenticateBearerRequest(
  pool: Pool,
  authorizationHeader: string | undefined,
  pepper: string,
  nowMs: number = Date.now(),
): Promise<AuthenticatedPrincipal> {
  if (!authorizationHeader || authorizationHeader.trim().length === 0) {
    throw new ApiAuthError('MISSING_AUTHORIZATION', 'Bearer API key is required');
  }

  const parsed = parseBearerApiKey(authorizationHeader);
  if (!parsed) {
    throw new ApiAuthError('INVALID_API_KEY', 'Invalid API key credentials');
  }

  const actualHash = deriveApiKeyHash(parsed.plaintextKey, pepper);
  const candidates = await findApiKeysByPrefix(pool, parsed.keyPrefix);

  let matched: StoredApiKeyRecord | null = null;
  for (const candidate of candidates) {
    if (verifyApiKeyHashConstantTime(candidate.keyHash, actualHash)) {
      matched = candidate;
    }
  }

  if (!matched) {
    throw new ApiAuthError('INVALID_API_KEY', 'Invalid API key credentials');
  }
  if (!matched.enabled || matched.revokedAt !== null) {
    throw new ApiAuthError('API_KEY_REVOKED', 'API key has been revoked or disabled');
  }
  if (matched.expiresAt !== null && matched.expiresAt.getTime() <= nowMs) {
    throw new ApiAuthError('API_KEY_EXPIRED', 'API key has expired');
  }
  if (matched.tenantStatus !== 'ACTIVE') {
    throw new ApiAuthError('TENANT_SUSPENDED', 'Tenant account is not active');
  }

  try {
    await touchApiKeyLastUsed(pool, matched.keyId);
  } catch {
    // Non-fatal metadata update; never downgrade authentication on last_used_at write contention
  }

  return {
    keyId: matched.keyId,
    tenantId: matched.tenantId,
    keyPrefix: matched.keyPrefix,
    role: matched.role,
    scopes: matched.scopes,
  };
}

export function requireScope(
  principal: AuthenticatedPrincipal,
  requiredScope: ControlPlaneScope,
): void {
  if (!principal.scopes.includes(requiredScope)) {
    throw new ApiForbiddenError(
      'INSUFFICIENT_SCOPE',
      `API key lacks required scope "${requiredScope}"`,
    );
  }
}
