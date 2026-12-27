import crypto from 'node:crypto';
import { Networks } from '@stellar/stellar-sdk';
import type { Pool, PoolClient } from 'pg';
import {
  type ApiKeyRole,
  type ContractId,
  type CustomerStatus,
  type DepositAddressStatus,
  type DepositClassification,
  type DepositStatus,
  type HexSha256,
  IdempotencyConflictError,
  InvariantViolationError,
  type ReconciliationStatus,
  type SweepBatchState,
  type VaultEligibilityDecision,
  type VaultStatus,
  type WAddress,
  assertIdempotencyOrReplay,
  evaluateVaultEligibility,
  parseContractId,
  parseHexSha256,
  parseLedgerSeq,
  parseNonZeroU64,
  parsePositiveI128,
  parseU64,
  parseWAddress,
  provisionWAddress,
} from '../../core/src/index.js';
import {
  type VaultIndexerActivitySnapshot,
  type VaultSettlerActivitySnapshot,
  getVaultIndexerActivitySnapshot,
  getVaultSettlerActivitySnapshot,
  listAllVaultTokensForKeeper,
} from './keeper-repo.js';
import { withClientTransaction } from './pool.js';
import {
  type LatestReconciliationSnapshot,
  SettlerConflictError,
  type UnreconciledRescueSummary,
  findUnreconciledRescueForVault,
  getLatestReconciliationForToken,
  getSweepAttempts,
  getSweepBatchDeposits,
} from './settler-repo.js';

export const DEFAULT_SELF_HOSTED_TENANT_ID = '00000000-0000-4000-8000-000000000001';

export const CONTROL_PLANE_SCOPES = [
  'customers:read',
  'customers:write',
  'deposits:read',
  'settlements:read',
  'vaults:read',
  'api_keys:manage',
] as const;
export type ControlPlaneScope = (typeof CONTROL_PLANE_SCOPES)[number];

export const DEFAULT_ROLE_SCOPES: Readonly<Record<ApiKeyRole, readonly ControlPlaneScope[]>> = {
  reader: ['customers:read', 'deposits:read', 'settlements:read', 'vaults:read'],
  provisioner: [
    'customers:read',
    'customers:write',
    'deposits:read',
    'settlements:read',
    'vaults:read',
  ],
  operator: [
    'customers:read',
    'customers:write',
    'deposits:read',
    'settlements:read',
    'vaults:read',
    'api_keys:manage',
  ],
};

export function resolveEffectiveScopes(
  role: ApiKeyRole,
  explicitScopes: readonly string[],
): readonly ControlPlaneScope[] {
  const allowed = new Set<string>(CONTROL_PLANE_SCOPES);
  if (explicitScopes.length === 0) {
    return DEFAULT_ROLE_SCOPES[role];
  }
  const filtered = explicitScopes.filter((s): s is ControlPlaneScope => allowed.has(s));
  return Array.from(new Set(filtered));
}

export class ControlPlaneNotFoundError extends Error {
  readonly resource: string;
  constructor(resource: string, message: string) {
    super(message);
    this.name = 'ControlPlaneNotFoundError';
    this.resource = resource;
  }
}

export class VaultNotEligibleForIssuanceError extends Error {
  readonly vaultId: string;
  readonly blockingReasons: readonly string[];

  constructor(vaultId: string, blockingReasons: readonly string[]) {
    super(
      `Vault ${vaultId} is not eligible for CAP-84 W-address issuance: ${blockingReasons.join(', ')}`,
    );
    this.name = 'VaultNotEligibleForIssuanceError';
    this.vaultId = vaultId;
    this.blockingReasons = blockingReasons;
  }
}

export class TenantPolicyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'TenantPolicyError';
    this.code = code;
  }
}

export interface TenantRecord {
  readonly tenantId: string;
  readonly slug: string;
  readonly name: string;
  readonly status: 'ACTIVE' | 'SUSPENDED';
  readonly createdAt: string;
}

export interface StoredApiKeyRecord {
  readonly keyId: string;
  readonly tenantId: string;
  readonly tenantStatus: 'ACTIVE' | 'SUSPENDED';
  readonly keyPrefix: string;
  readonly keyHash: HexSha256;
  readonly role: ApiKeyRole;
  readonly scopes: readonly ControlPlaneScope[];
  readonly label: string | null;
  readonly enabled: boolean;
  readonly expiresAt: Date | null;
  readonly revokedAt: Date | null;
  readonly rotatedFromKeyId: string | null;
  readonly createdAt: Date;
}

export interface CustomerDepositAddressView {
  readonly id: string;
  readonly customerId: string;
  readonly vaultId: string;
  readonly vaultContractId: ContractId;
  readonly networkPassphrase: string;
  readonly muxedId: string;
  readonly wAddress: WAddress;
  readonly status: DepositAddressStatus;
  readonly createdAt: string;
}

export interface CustomerView {
  readonly customerId: string;
  readonly tenantId: string;
  readonly externalRef: string;
  readonly status: CustomerStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly depositAddresses?: readonly CustomerDepositAddressView[];
}

export interface DepositView {
  readonly depositId: string;
  readonly eventId: string;
  readonly vaultId: string;
  readonly vaultContractId: ContractId;
  readonly networkPassphrase: string;
  readonly sacContractId: ContractId;
  readonly classification: DepositClassification;
  readonly customerId: string | null;
  readonly depositAddressId: string | null;
  readonly toMuxedId: string | null;
  readonly amountStroops: string;
  readonly status: DepositStatus;
  readonly sweepBatchId: string | null;
  readonly ledger: string;
  readonly txHash: HexSha256;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SettlementView {
  readonly sweepBatchId: string;
  readonly vaultId: string;
  readonly vaultContractId: ContractId;
  readonly networkPassphrase: string;
  readonly sacContractId: ContractId;
  readonly destinationAddress: string;
  readonly expectedNonce: string;
  readonly sweepId: HexSha256;
  readonly amountStroops: string;
  readonly isRescue: boolean;
  readonly state: SweepBatchState;
  readonly txHash: HexSha256 | null;
  readonly timeoutLedger: string | null;
  readonly confirmedLedger: string | null;
  readonly vaultEventId: string | null;
  readonly feeStroops: string | null;
  readonly errorCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SettlementDetailView extends SettlementView {
  readonly deposits: readonly {
    readonly depositId: string;
    readonly amountStroops: string;
  }[];
  readonly attempts: readonly {
    readonly attemptId: string;
    readonly phase: string;
    readonly outcome: string;
    readonly rpcProviderId: string | null;
    readonly txHash: string | null;
    readonly observedChainLedger: string | null;
    readonly observedOnChainNonce: string | null;
    readonly vaultErrorCode: number | null;
    readonly createdAt: string;
  }[];
}

export interface VaultTokenHealthView {
  readonly sacContractId: ContractId;
  readonly assetDescriptor: string;
  readonly sweepEnabled: boolean;
  readonly indexEnabled: boolean;
  readonly latestReconciliation: {
    readonly runId: string;
    readonly status: ReconciliationStatus;
    readonly ledger: string;
    readonly deltaStroops: string;
    readonly checkedAt: string;
  } | null;
}

export interface VaultHealthView {
  readonly vaultId: string;
  readonly tenantId: string;
  readonly networkPassphrase: string;
  readonly contractId: ContractId;
  readonly expectedWasmHash: HexSha256;
  readonly lastVerifiedWasmHash: HexSha256 | null;
  readonly status: VaultStatus;
  readonly pausedOnChain: boolean;
  readonly haltReason: string | null;
  readonly lastHealthCheckAt: string | null;
  readonly operationalStatus: 'HEALTHY' | 'DEGRADED' | 'HALTED';
  readonly eligibility: VaultEligibilityDecision;
  readonly hasUnreconciledRescue: boolean;
  readonly unreconciledRescue: UnreconciledRescueSummary | null;
  readonly indexer: {
    readonly expectedStreamCount: number;
    readonly observedStreamCount: number;
    readonly missingStreamCount: number;
    readonly haltedStreamCount: number;
    readonly backfillingStreamCount: number;
    readonly maxLagLedgers: string | null;
    readonly maxCheckpointAgeSeconds: number | null;
  };
  readonly settler: {
    readonly hasActiveBatch: boolean;
    readonly activeBatchId: string | null;
    readonly activeBatchState: SweepBatchState | null;
    readonly activeBatchAgeSeconds: number | null;
    readonly eligibleDepositCount: number;
    readonly eligibleTotalStroops: string;
    readonly quarantinedDepositCount: number;
  };
  readonly tokens: readonly VaultTokenHealthView[];
  readonly checkedAt: string;
}

export interface TenantSummaryVaultView {
  readonly vaultId: string;
  readonly contractId: ContractId;
  readonly networkPassphrase: string;
  readonly status: VaultStatus;
  readonly pausedOnChain: boolean;
  readonly haltReason: string | null;
  readonly lastHealthCheckAt: string | null;
}

export interface TenantSummaryAssetView {
  readonly sacContractId: ContractId;
  readonly assetDescriptor: string | null;
  readonly attributedDepositCount: string;
  readonly attributedAmountStroops: string;
  readonly quarantinedDepositCount: string;
  readonly quarantinedAmountStroops: string;
  readonly pendingSweepDepositCount: string;
  readonly pendingSweepAmountStroops: string;
  readonly confirmedSettlementBatchCount: string;
  readonly confirmedSettlementAmountStroops: string;
  readonly latestDepositAt: string | null;
  readonly latestSettlementAt: string | null;
}

export interface TenantOperationalSummaryView {
  readonly tenantId: string;
  readonly generatedAt: string;
  readonly semantics: {
    readonly attributedDeposits: string;
    readonly quarantinedDeposits: string;
    readonly pendingSweepDeposits: string;
    readonly confirmedSettlements: string;
    readonly assetAggregation: string;
  };
  readonly vaults: readonly TenantSummaryVaultView[];
  readonly assets: readonly TenantSummaryAssetView[];
}

export interface PaginatedResult<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
  readonly limit: number;
}

async function appendControlPlaneAuditLog(
  tx: PoolClient,
  params: {
    readonly tenantId: string;
    readonly actorKeyId: string | null;
    readonly action: string;
    readonly resourceType: string;
    readonly resourceId: string;
    readonly details: Record<string, unknown>;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO audit_logs (actor_key_id, tenant_id, action, resource_type, resource_id, details)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [
      params.actorKeyId,
      params.tenantId,
      params.action,
      params.resourceType,
      params.resourceId,
      JSON.stringify(params.details),
    ],
  );
}

// --- Tenant & API Key Repository ---

export async function createTenant(
  pool: Pool | PoolClient,
  params: { readonly tenantId?: string; readonly slug: string; readonly name: string },
): Promise<TenantRecord> {
  const tenantId = params.tenantId ?? crypto.randomUUID();
  const slug = params.slug.trim().toLowerCase();
  const name = params.name.trim();
  const res = await pool.query<{
    tenant_id: string;
    slug: string;
    name: string;
    status: 'ACTIVE' | 'SUSPENDED';
    created_at: Date;
  }>(
    `INSERT INTO tenants (tenant_id, slug, name, status)
     VALUES ($1, $2, $3, 'ACTIVE')
     RETURNING tenant_id, slug, name, status, created_at`,
    [tenantId, slug, name],
  );
  const row = res.rows[0]!;
  return {
    tenantId: row.tenant_id,
    slug: row.slug,
    name: row.name,
    status: row.status,
    createdAt: row.created_at.toISOString(),
  };
}

export async function insertApiKeyRecord(
  client: Pool | PoolClient,
  params: {
    readonly keyId?: string;
    readonly tenantId: string;
    readonly keyPrefix: string;
    readonly keyHash: HexSha256;
    readonly role: ApiKeyRole;
    readonly scopes?: readonly ControlPlaneScope[];
    readonly label?: string | null;
    readonly expiresAt?: Date | null;
    readonly rotatedFromKeyId?: string | null;
  },
): Promise<StoredApiKeyRecord> {
  const keyId = params.keyId ?? crypto.randomUUID();
  const scopes = resolveEffectiveScopes(params.role, params.scopes ?? []);
  const res = await client.query<{
    key_id: string;
    tenant_id: string;
    key_prefix: string;
    key_hash: string;
    role: ApiKeyRole;
    scopes: string[];
    label: string | null;
    enabled: boolean;
    expires_at: Date | null;
    revoked_at: Date | null;
    rotated_from_key_id: string | null;
    created_at: Date;
  }>(
    `INSERT INTO api_keys (
       key_id, tenant_id, key_prefix, key_hash, role, scopes, label, enabled, expires_at, rotated_from_key_id
     ) VALUES ($1, $2, $3, $4, $5, $6::text[], $7, TRUE, $8, $9)
     RETURNING key_id, tenant_id, key_prefix, key_hash, role, scopes, label, enabled, expires_at, revoked_at, rotated_from_key_id, created_at`,
    [
      keyId,
      params.tenantId,
      params.keyPrefix,
      params.keyHash,
      params.role,
      scopes,
      params.label ?? null,
      params.expiresAt ?? null,
      params.rotatedFromKeyId ?? null,
    ],
  );
  const row = res.rows[0]!;
  const tenantRes = await client.query<{ status: 'ACTIVE' | 'SUSPENDED' }>(
    'SELECT status FROM tenants WHERE tenant_id = $1',
    [row.tenant_id],
  );
  return {
    keyId: row.key_id,
    tenantId: row.tenant_id,
    tenantStatus: tenantRes.rows[0]?.status ?? 'ACTIVE',
    keyPrefix: row.key_prefix,
    keyHash: parseHexSha256(row.key_hash, 'api_keys.key_hash'),
    role: row.role,
    scopes: resolveEffectiveScopes(row.role, row.scopes),
    label: row.label,
    enabled: row.enabled,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    rotatedFromKeyId: row.rotated_from_key_id,
    createdAt: row.created_at,
  };
}

export async function findApiKeysByPrefix(
  pool: Pool | PoolClient,
  keyPrefix: string,
): Promise<StoredApiKeyRecord[]> {
  const res = await pool.query<{
    key_id: string;
    tenant_id: string;
    tenant_status: 'ACTIVE' | 'SUSPENDED';
    key_prefix: string;
    key_hash: string;
    role: ApiKeyRole;
    scopes: string[];
    label: string | null;
    enabled: boolean;
    expires_at: Date | null;
    revoked_at: Date | null;
    rotated_from_key_id: string | null;
    created_at: Date;
  }>(
    `SELECT k.key_id, k.tenant_id, t.status AS tenant_status, k.key_prefix, k.key_hash,
            k.role, k.scopes, k.label, k.enabled, k.expires_at, k.revoked_at,
            k.rotated_from_key_id, k.created_at
     FROM api_keys k
     JOIN tenants t ON t.tenant_id = k.tenant_id
     WHERE k.key_prefix = $1`,
    [keyPrefix],
  );
  return res.rows.map((row) => ({
    keyId: row.key_id,
    tenantId: row.tenant_id,
    tenantStatus: row.tenant_status,
    keyPrefix: row.key_prefix,
    keyHash: parseHexSha256(row.key_hash, 'api_keys.key_hash'),
    role: row.role,
    scopes: resolveEffectiveScopes(row.role, row.scopes),
    label: row.label,
    enabled: row.enabled,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    rotatedFromKeyId: row.rotated_from_key_id,
    createdAt: row.created_at,
  }));
}

export async function touchApiKeyLastUsed(pool: Pool, keyId: string): Promise<void> {
  await pool.query('UPDATE api_keys SET last_used_at = now() WHERE key_id = $1', [keyId]);
}

export async function revokeTenantApiKey(
  pool: Pool,
  params: {
    readonly tenantId: string;
    readonly targetKeyId: string;
    readonly actorKeyId: string;
    readonly reason?: string;
  },
): Promise<{ readonly keyId: string; readonly revokedAt: string }> {
  const client = await pool.connect();
  try {
    return await withClientTransaction(client, async (tx) => {
      const res = await tx.query<{ key_id: string; enabled: boolean; revoked_at: Date | null }>(
        `SELECT key_id, enabled, revoked_at
         FROM api_keys
         WHERE key_id = $1 AND tenant_id = $2
         FOR UPDATE`,
        [params.targetKeyId, params.tenantId],
      );
      const existing = res.rows[0];
      if (!existing) {
        throw new ControlPlaneNotFoundError('api_key', `API key ${params.targetKeyId} not found`);
      }

      const upd = await tx.query<{ revoked_at: Date }>(
        `UPDATE api_keys
         SET enabled = FALSE,
             revoked_at = COALESCE(revoked_at, now())
         WHERE key_id = $1 AND tenant_id = $2
         RETURNING revoked_at`,
        [params.targetKeyId, params.tenantId],
      );
      const revokedAt = upd.rows[0]!.revoked_at.toISOString();

      await appendControlPlaneAuditLog(tx, {
        tenantId: params.tenantId,
        actorKeyId: params.actorKeyId,
        action: 'API_KEY_REVOKED',
        resourceType: 'api_key',
        resourceId: params.targetKeyId,
        details: {
          revokedAt,
          reason: params.reason ?? null,
        },
      });
      return { keyId: params.targetKeyId, revokedAt };
    });
  } finally {
    client.release();
  }
}

export async function rotateTenantApiKey(
  pool: Pool,
  params: {
    readonly tenantId: string;
    readonly actorKeyId: string;
    readonly targetKeyId: string;
    readonly newKeyPrefix: string;
    readonly newKeyHash: HexSha256;
    readonly revokePrevious: boolean;
    readonly label?: string | null;
    readonly expiresAt?: Date | null;
  },
): Promise<{
  readonly newKey: StoredApiKeyRecord;
  readonly previousKeyId: string;
  readonly previousRevoked: boolean;
}> {
  const client = await pool.connect();
  try {
    return await withClientTransaction(client, async (tx) => {
      const prevRes = await tx.query<{
        key_id: string;
        role: ApiKeyRole;
        scopes: string[];
        label: string | null;
        enabled: boolean;
      }>(
        `SELECT key_id, role, scopes, label, enabled
         FROM api_keys
         WHERE key_id = $1 AND tenant_id = $2
         FOR UPDATE`,
        [params.targetKeyId, params.tenantId],
      );
      const prev = prevRes.rows[0];
      if (!prev) {
        throw new ControlPlaneNotFoundError('api_key', `API key ${params.targetKeyId} not found`);
      }
      if (!prev.enabled) {
        throw new SettlerConflictError(`Cannot rotate already revoked API key ${params.targetKeyId}`);
      }

      const newKey = await insertApiKeyRecord(tx, {
        tenantId: params.tenantId,
        keyPrefix: params.newKeyPrefix,
        keyHash: params.newKeyHash,
        role: prev.role,
        scopes: resolveEffectiveScopes(prev.role, prev.scopes),
        label: params.label !== undefined ? params.label : prev.label,
        expiresAt: params.expiresAt ?? null,
        rotatedFromKeyId: prev.key_id,
      });

      if (params.revokePrevious) {
        await tx.query(
          `UPDATE api_keys
           SET enabled = FALSE, revoked_at = now()
           WHERE key_id = $1 AND tenant_id = $2`,
          [prev.key_id, params.tenantId],
        );
      }

      await appendControlPlaneAuditLog(tx, {
        tenantId: params.tenantId,
        actorKeyId: params.actorKeyId,
        action: 'API_KEY_ROTATED',
        resourceType: 'api_key',
        resourceId: newKey.keyId,
        details: {
          previousKeyId: prev.key_id,
          newKeyPrefix: newKey.keyPrefix,
          revokePrevious: params.revokePrevious,
        },
      });

      return {
        newKey,
        previousKeyId: prev.key_id,
        previousRevoked: params.revokePrevious,
      };
    });
  } finally {
    client.release();
  }
}

// --- Customer & CAP-84 W-Address Provisioning ---

export interface ProvisionCustomerResult {
  readonly created: boolean;
  readonly replayedFromIdempotency: boolean;
  readonly statusCode: 200 | 201;
  readonly body: {
    readonly customer: CustomerView;
    readonly depositAddress: CustomerDepositAddressView;
  };
}

/**
 * Transactionally create or idempotently retrieve a tenant-scoped customer and CAP-84 W-address.
 *
 * Safety invariants:
 * - Enforces tenant ownership on vaults (`vaults.tenant_id = $tenantId`) and composite FKs.
 * - Rejects Mainnet (`Networks.PUBLIC`) vaults fail-closed.
 * - Enforces Tier 2 W-address issuance safety gate (`evaluateVaultEligibility.canIssueWAddress`).
 * - Supports explicit `Idempotency-Key` (with 409 conflict on payload hash mismatch) AND
 *   natural `(tenant_id, external_ref)` idempotency.
 */
export async function provisionTenantCustomerAndWAddress(
  pool: Pool,
  params: {
    readonly tenantId: string;
    readonly actorKeyId: string;
    readonly externalRef: string;
    readonly vaultId?: string | null;
    readonly deploymentMode: 'self_hosted' | 'hosted';
    readonly expectedPinnedWasmHash: HexSha256;
    readonly maxHealthAgeSeconds: number;
    readonly maxReconAgeSeconds: number;
    readonly maxIndexerLagLedgers: bigint;
    readonly idempotencyKey?: string | null;
    readonly requestHash?: HexSha256 | null;
  },
): Promise<ProvisionCustomerResult> {
  const externalRef = params.externalRef.trim();
  if (externalRef.length === 0 || externalRef.length > 256) {
    throw new InvariantViolationError('externalRef must be 1..256 non-blank characters');
  }

  const client = await pool.connect();
  try {
    return await withClientTransaction(client, async (tx) => {
      const idemScope = `tenant:${params.tenantId}:POST:/v1/customers`;
      if (params.idempotencyKey && params.requestHash) {
        const idemRes = await tx.query<{
          scope: string;
          idempotency_key: string;
          request_hash: string;
          response_status: number;
          response_body: unknown;
        }>(
          `SELECT scope, idempotency_key, request_hash, response_status, response_body
           FROM idempotency_keys
           WHERE scope = $1 AND idempotency_key = $2
           FOR UPDATE`,
          [idemScope, params.idempotencyKey],
        );
        const existingIdem = idemRes.rows[0]
          ? {
              scope: idemRes.rows[0].scope,
              idempotencyKey: idemRes.rows[0].idempotency_key,
              requestHash: parseHexSha256(idemRes.rows[0].request_hash, 'idempotency.request_hash'),
              responseStatus: idemRes.rows[0].response_status,
              responseBody: idemRes.rows[0].response_body,
            }
          : null;
        const replay = assertIdempotencyOrReplay(existingIdem, params.requestHash);
        if (replay) {
          return {
            created: false,
            replayedFromIdempotency: true,
            statusCode: (replay.responseStatus === 201 ? 201 : 200) as 200 | 201,
            body: replay.responseBody as ProvisionCustomerResult['body'],
          };
        }
      }

      // Resolve target vault strictly scoped to authenticated tenant
      let vaultRow: {
        vault_id: string;
        network_passphrase: string;
        contract_id: string;
        expected_wasm_hash: string;
        last_verified_wasm_hash: string | null;
        status: VaultStatus;
        paused_on_chain: boolean;
        last_health_check_at: Date | null;
      };

      if (params.vaultId) {
        const vRes = await tx.query<typeof vaultRow>(
          `SELECT vault_id, network_passphrase, contract_id, expected_wasm_hash,
                  last_verified_wasm_hash, status, paused_on_chain, last_health_check_at
           FROM vaults
           WHERE vault_id = $1 AND tenant_id = $2`,
          [params.vaultId, params.tenantId],
        );
        if (!vRes.rows[0]) {
          throw new ControlPlaneNotFoundError('vault', `Vault ${params.vaultId} not found`);
        }
        vaultRow = vRes.rows[0];
      } else {
        const vRes = await tx.query<typeof vaultRow>(
          `SELECT vault_id, network_passphrase, contract_id, expected_wasm_hash,
                  last_verified_wasm_hash, status, paused_on_chain, last_health_check_at
           FROM vaults
           WHERE tenant_id = $1 AND status <> 'RETIRED'
           ORDER BY created_at ASC`,
          [params.tenantId],
        );
        if (vRes.rows.length === 0) {
          throw new ControlPlaneNotFoundError('vault', 'No active vault configured for tenant');
        }
        if (vRes.rows.length > 1) {
          throw new TenantPolicyError(
            'VAULT_ID_REQUIRED',
            `vaultId is required when tenant owns multiple vaults (mode=${params.deploymentMode})`,
          );
        }
        vaultRow = vRes.rows[0]!;
      }

      if (vaultRow.network_passphrase.trim() === Networks.PUBLIC) {
        throw new TenantPolicyError(
          'MAINNET_FORBIDDEN',
          'Mainnet (Networks.PUBLIC) vaults are strictly refused in Phase 3F',
        );
      }

      const vaultContractId = parseContractId(vaultRow.contract_id);

      // Serialize concurrent creations for the same (tenant_id, external_ref) inside the transaction
      await tx.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1, 314159265))`,
        [`wflow:cust:${params.tenantId}:${externalRef}`],
      );

      // Check natural tenant-scoped (tenant_id, external_ref) idempotency first
      const existingCustRes = await tx.query<{
        customer_id: string;
        tenant_id: string;
        external_ref: string;
        status: CustomerStatus;
        created_at: Date;
        updated_at: Date;
      }>(
        `SELECT customer_id, tenant_id, external_ref, status, created_at, updated_at
         FROM customers
         WHERE tenant_id = $1 AND external_ref = $2
         FOR UPDATE`,
        [params.tenantId, externalRef],
      );

      if (existingCustRes.rows[0]) {
        const cust = existingCustRes.rows[0];
        const existingAddrRes = await tx.query<{
          id: string;
          customer_id: string;
          vault_id: string;
          muxed_id: string;
          w_address: string;
          status: DepositAddressStatus;
          created_at: Date;
        }>(
          `SELECT id, customer_id, vault_id, muxed_id::text, w_address, status, created_at
           FROM deposit_addresses
           WHERE tenant_id = $1 AND customer_id = $2 AND vault_id = $3 AND status = 'ACTIVE'
           ORDER BY created_at ASC
           LIMIT 1`,
          [params.tenantId, cust.customer_id, vaultRow.vault_id],
        );
        if (existingAddrRes.rows[0]) {
          const a = existingAddrRes.rows[0];
          const body: ProvisionCustomerResult['body'] = {
            customer: {
              customerId: cust.customer_id,
              tenantId: cust.tenant_id,
              externalRef: cust.external_ref,
              status: cust.status,
              createdAt: cust.created_at.toISOString(),
              updatedAt: cust.updated_at.toISOString(),
            },
            depositAddress: {
              id: a.id,
              customerId: a.customer_id,
              vaultId: a.vault_id,
              vaultContractId,
              networkPassphrase: vaultRow.network_passphrase,
              muxedId: parseNonZeroU64(a.muxed_id).toString(10),
              wAddress: parseWAddress(a.w_address),
              status: a.status,
              createdAt: a.created_at.toISOString(),
            },
          };
          if (params.idempotencyKey && params.requestHash) {
            await tx.query(
              `INSERT INTO idempotency_keys (scope, idempotency_key, request_hash, response_status, response_body)
               VALUES ($1, $2, $3, 200, $4::jsonb)
               ON CONFLICT (scope, idempotency_key) DO NOTHING`,
              [idemScope, params.idempotencyKey, params.requestHash, JSON.stringify(body)],
            );
          }
          return { created: false, replayedFromIdempotency: false, statusCode: 200, body };
        }
      }

      // Enforce Tier 2 W-address issuance safety gate BEFORE minting any new W-address!
      const expectedWasmHash = parseHexSha256(vaultRow.expected_wasm_hash, 'vault.expected_wasm_hash');
      const lastVerifiedWasm =
        vaultRow.last_verified_wasm_hash !== null
          ? parseHexSha256(vaultRow.last_verified_wasm_hash, 'vault.last_verified_wasm_hash')
          : null;
      const healthAgeSeconds =
        vaultRow.last_health_check_at !== null
          ? Math.max(0, Math.floor((Date.now() - vaultRow.last_health_check_at.getTime()) / 1_000))
          : null;
      const idxSnap = await getVaultIndexerActivitySnapshot(tx, vaultRow.vault_id, null);
      const eligibility = evaluateVaultEligibility({
        vaultStatus: vaultRow.status,
        pausedOnChain: vaultRow.paused_on_chain,
        expectedWasmHash,
        lastVerifiedWasmHash:
          lastVerifiedWasm === params.expectedPinnedWasmHash ? lastVerifiedWasm : null,
        healthAgeSeconds,
        maxHealthAgeSeconds: params.maxHealthAgeSeconds,
        reconStatus: null,
        reconAgeSeconds: null,
        maxReconAgeSeconds: params.maxReconAgeSeconds,
        indexerLagLedgers: idxSnap.maxLagLedgers,
        maxIndexerLagLedgers: params.maxIndexerLagLedgers,
        streamStatuses: idxSnap.streamStatuses,
      });

      if (!eligibility.canIssueWAddress || expectedWasmHash !== params.expectedPinnedWasmHash) {
        const reasons = [...eligibility.blockingReasons];
        if (expectedWasmHash !== params.expectedPinnedWasmHash) {
          reasons.push('VAULT_WASM_NOT_PINNED_V1');
        }
        throw new VaultNotEligibleForIssuanceError(vaultRow.vault_id, reasons);
      }

      // Create customer row (or reuse existing row if customer existed for another vault)
      let customerRow: {
        customer_id: string;
        tenant_id: string;
        external_ref: string;
        status: CustomerStatus;
        created_at: Date;
        updated_at: Date;
      };
      if (existingCustRes.rows[0]) {
        customerRow = existingCustRes.rows[0];
      } else {
        const customerId = crypto.randomUUID();
        const insCust = await tx.query<typeof customerRow>(
          `INSERT INTO customers (customer_id, tenant_id, external_ref, status)
           VALUES ($1, $2, $3, 'ACTIVE')
           RETURNING customer_id, tenant_id, external_ref, status, created_at, updated_at`,
          [customerId, params.tenantId, externalRef],
        );
        customerRow = insCust.rows[0]!;
      }

      // Provision CSPRNG non-zero u64 CAP-84 W-address with round-trip proof (retry on rare u64 collision)
      interface InsertedDepositAddressRow {
        id: string;
        customer_id: string;
        vault_id: string;
        muxed_id: string;
        w_address: string;
        status: DepositAddressStatus;
        created_at: Date;
      }
      let depAddrRow: InsertedDepositAddressRow | null = null;

      for (let attempt = 0; attempt < 5; attempt += 1) {
        const provisioned = provisionWAddress(vaultContractId);
        const addrId = crypto.randomUUID();
        const spName = `sp_waddr_${attempt}`;
        await tx.query(`SAVEPOINT ${spName}`);
        try {
          const insAddr = await tx.query<InsertedDepositAddressRow>(
            `INSERT INTO deposit_addresses (id, tenant_id, vault_id, customer_id, muxed_id, w_address, status)
             VALUES ($1, $2, $3, $4, $5::numeric, $6, 'ACTIVE')
             RETURNING id, customer_id, vault_id, muxed_id::text, w_address, status, created_at`,
            [
              addrId,
              params.tenantId,
              vaultRow.vault_id,
              customerRow.customer_id,
              provisioned.muxedIdDecimal,
              provisioned.wAddress,
            ],
          );
          await tx.query(`RELEASE SAVEPOINT ${spName}`);
          depAddrRow = insAddr.rows[0]!;
          break;
        } catch (err) {
          await tx.query(`ROLLBACK TO SAVEPOINT ${spName}`);
          const pgCode = (err as { code?: string })?.code;
          if (pgCode === '23505' && attempt < 4) {
            continue;
          }
          throw err;
        }
      }

      if (!depAddrRow) {
        throw new InvariantViolationError('Failed to allocate unique u64 muxed_id after retries');
      }

      const body: ProvisionCustomerResult['body'] = {
        customer: {
          customerId: customerRow.customer_id,
          tenantId: customerRow.tenant_id,
          externalRef: customerRow.external_ref,
          status: customerRow.status,
          createdAt: customerRow.created_at.toISOString(),
          updatedAt: customerRow.updated_at.toISOString(),
        },
        depositAddress: {
          id: depAddrRow.id,
          customerId: depAddrRow.customer_id,
          vaultId: depAddrRow.vault_id,
          vaultContractId,
          networkPassphrase: vaultRow.network_passphrase,
          muxedId: parseNonZeroU64(depAddrRow.muxed_id).toString(10),
          wAddress: parseWAddress(depAddrRow.w_address),
          status: depAddrRow.status,
          createdAt: depAddrRow.created_at.toISOString(),
        },
      };

      if (params.idempotencyKey && params.requestHash) {
        await tx.query(
          `INSERT INTO idempotency_keys (scope, idempotency_key, request_hash, response_status, response_body)
           VALUES ($1, $2, $3, 201, $4::jsonb)`,
          [idemScope, params.idempotencyKey, params.requestHash, JSON.stringify(body)],
        );
      }

      await appendControlPlaneAuditLog(tx, {
        tenantId: params.tenantId,
        actorKeyId: params.actorKeyId,
        action: 'CUSTOMER_AND_WADDRESS_PROVISIONED',
        resourceType: 'customer',
        resourceId: customerRow.customer_id,
        details: {
          vaultId: vaultRow.vault_id,
          depositAddressId: depAddrRow.id,
          muxedId: body.depositAddress.muxedId,
          wAddress: body.depositAddress.wAddress,
        },
      });

      return { created: true, replayedFromIdempotency: false, statusCode: 201, body };
    });
  } finally {
    client.release();
  }
}

// --- Tenant-Isolated Read Queries ---

function encodeKeysetCursor(payload: Record<string, string>): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeKeysetCursor(raw: string): Record<string, string> {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not object');
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v !== 'string') throw new Error('non-string value');
      out[k] = v;
    }
    return out;
  } catch {
    throw new InvariantViolationError('Invalid pagination cursor');
  }
}

export async function listTenantCustomers(
  pool: Pool,
  params: {
    readonly tenantId: string;
    readonly limit: number;
    readonly cursor?: string | null;
    readonly status?: CustomerStatus | null;
    readonly externalRef?: string | null;
  },
): Promise<PaginatedResult<CustomerView>> {
  const values: unknown[] = [params.tenantId];
  const where: string[] = ['c.tenant_id = $1'];

  if (params.status) {
    values.push(params.status);
    where.push(`c.status = $${values.length}`);
  }
  if (params.externalRef) {
    values.push(params.externalRef);
    where.push(`c.external_ref = $${values.length}`);
  }
  if (params.cursor) {
    const cur = decodeKeysetCursor(params.cursor);
    if (!cur['createdAt'] || !cur['customerId']) {
      throw new InvariantViolationError('Malformed customers pagination cursor');
    }
    values.push(cur['createdAt'], cur['customerId']);
    where.push(`(c.created_at, c.customer_id) < ($${values.length - 1}::timestamptz, $${values.length}::uuid)`);
  }

  values.push(params.limit + 1);
  const res = await pool.query<{
    customer_id: string;
    tenant_id: string;
    external_ref: string;
    status: CustomerStatus;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT c.customer_id, c.tenant_id, c.external_ref, c.status, c.created_at, c.updated_at
     FROM customers c
     WHERE ${where.join(' AND ')}
     ORDER BY c.created_at DESC, c.customer_id DESC
     LIMIT $${values.length}`,
    values,
  );

  const hasMore = res.rows.length > params.limit;
  const slice = hasMore ? res.rows.slice(0, params.limit) : res.rows;
  const items: CustomerView[] = slice.map((r) => ({
    customerId: r.customer_id,
    tenantId: r.tenant_id,
    externalRef: r.external_ref,
    status: r.status,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  }));

  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeKeysetCursor({
          createdAt: last.created_at.toISOString(),
          customerId: last.customer_id,
        })
      : null;

  return { items, nextCursor, limit: params.limit };
}

export async function getTenantCustomerById(
  pool: Pool,
  tenantId: string,
  customerId: string,
): Promise<CustomerView | null> {
  const cRes = await pool.query<{
    customer_id: string;
    tenant_id: string;
    external_ref: string;
    status: CustomerStatus;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT customer_id, tenant_id, external_ref, status, created_at, updated_at
     FROM customers
     WHERE tenant_id = $1 AND customer_id = $2`,
    [tenantId, customerId],
  );
  const c = cRes.rows[0];
  if (!c) return null;

  const addrRes = await pool.query<{
    id: string;
    customer_id: string;
    vault_id: string;
    contract_id: string;
    network_passphrase: string;
    muxed_id: string;
    w_address: string;
    status: DepositAddressStatus;
    created_at: Date;
  }>(
    `SELECT da.id, da.customer_id, da.vault_id, v.contract_id, v.network_passphrase,
            da.muxed_id::text, da.w_address, da.status, da.created_at
     FROM deposit_addresses da
     JOIN vaults v ON v.vault_id = da.vault_id AND v.tenant_id = da.tenant_id
     WHERE da.tenant_id = $1 AND da.customer_id = $2
     ORDER BY da.created_at ASC`,
    [tenantId, customerId],
  );

  return {
    customerId: c.customer_id,
    tenantId: c.tenant_id,
    externalRef: c.external_ref,
    status: c.status,
    createdAt: c.created_at.toISOString(),
    updatedAt: c.updated_at.toISOString(),
    depositAddresses: addrRes.rows.map((a) => ({
      id: a.id,
      customerId: a.customer_id,
      vaultId: a.vault_id,
      vaultContractId: parseContractId(a.contract_id),
      networkPassphrase: a.network_passphrase,
      muxedId: parseNonZeroU64(a.muxed_id).toString(10),
      wAddress: parseWAddress(a.w_address),
      status: a.status,
      createdAt: a.created_at.toISOString(),
    })),
  };
}

export async function getTenantCustomerDepositAddress(
  pool: Pool,
  params: {
    readonly tenantId: string;
    readonly customerId: string;
    readonly vaultId?: string | null;
  },
): Promise<CustomerDepositAddressView | null> {
  const values: unknown[] = [params.tenantId, params.customerId];
  let vaultFilter = '';
  if (params.vaultId) {
    values.push(params.vaultId);
    vaultFilter = ` AND da.vault_id = $${values.length}`;
  }
  const res = await pool.query<{
    id: string;
    customer_id: string;
    vault_id: string;
    contract_id: string;
    network_passphrase: string;
    muxed_id: string;
    w_address: string;
    status: DepositAddressStatus;
    created_at: Date;
  }>(
    `SELECT da.id, da.customer_id, da.vault_id, v.contract_id, v.network_passphrase,
            da.muxed_id::text, da.w_address, da.status, da.created_at
     FROM deposit_addresses da
     JOIN vaults v ON v.vault_id = da.vault_id AND v.tenant_id = da.tenant_id
     WHERE da.tenant_id = $1 AND da.customer_id = $2 AND da.status = 'ACTIVE'${vaultFilter}
     ORDER BY da.created_at ASC
     LIMIT 1`,
    values,
  );
  const a = res.rows[0];
  if (!a) return null;
  return {
    id: a.id,
    customerId: a.customer_id,
    vaultId: a.vault_id,
    vaultContractId: parseContractId(a.contract_id),
    networkPassphrase: a.network_passphrase,
    muxedId: parseNonZeroU64(a.muxed_id).toString(10),
    wAddress: parseWAddress(a.w_address),
    status: a.status,
    createdAt: a.created_at.toISOString(),
  };
}

export async function listTenantDeposits(
  pool: Pool,
  params: {
    readonly tenantId: string;
    readonly limit: number;
    readonly cursor?: string | null;
    readonly customerId?: string | null;
    readonly vaultId?: string | null;
    readonly status?: DepositStatus | null;
    readonly classification?: DepositClassification | null;
    readonly sacContractId?: ContractId | null;
  },
): Promise<PaginatedResult<DepositView>> {
  const values: unknown[] = [params.tenantId];
  const where: string[] = ['v.tenant_id = $1'];

  if (params.customerId) {
    values.push(params.customerId);
    where.push(`d.customer_id = $${values.length}`);
  }
  if (params.vaultId) {
    values.push(params.vaultId);
    where.push(`d.vault_id = $${values.length}`);
  }
  if (params.status) {
    values.push(params.status);
    where.push(`d.status = $${values.length}`);
  }
  if (params.classification) {
    values.push(params.classification);
    where.push(`d.classification = $${values.length}`);
  }
  if (params.sacContractId) {
    values.push(params.sacContractId);
    where.push(`d.sac_contract_id = $${values.length}`);
  }
  if (params.cursor) {
    const cur = decodeKeysetCursor(params.cursor);
    if (!cur['ledger'] || !cur['depositId']) {
      throw new InvariantViolationError('Malformed deposits pagination cursor');
    }
    const curLedger = parseLedgerSeq(cur['ledger']);
    values.push(curLedger.toString(10), cur['depositId']);
    where.push(`(d.ledger, d.deposit_id) < ($${values.length - 1}::bigint, $${values.length}::uuid)`);
  }

  values.push(params.limit + 1);
  const res = await pool.query<{
    deposit_id: string;
    event_id: string;
    vault_id: string;
    contract_id: string;
    network_passphrase: string;
    sac_contract_id: string;
    classification: DepositClassification;
    customer_id: string | null;
    deposit_address_id: string | null;
    to_muxed_id: string | null;
    amount_stroops: string;
    status: DepositStatus;
    sweep_batch_id: string | null;
    ledger: string;
    tx_hash: string;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT d.deposit_id, d.event_id, d.vault_id, v.contract_id, v.network_passphrase,
            d.sac_contract_id, d.classification, d.customer_id, d.deposit_address_id,
            d.to_muxed_id::text, d.amount_stroops::text, d.status, d.sweep_batch_id,
            d.ledger::text, d.tx_hash, d.created_at, d.updated_at
     FROM deposits d
     JOIN vaults v ON v.vault_id = d.vault_id
     WHERE ${where.join(' AND ')}
     ORDER BY d.ledger DESC, d.deposit_id DESC
     LIMIT $${values.length}`,
    values,
  );

  const hasMore = res.rows.length > params.limit;
  const slice = hasMore ? res.rows.slice(0, params.limit) : res.rows;
  const items: DepositView[] = slice.map((r) => ({
    depositId: r.deposit_id,
    eventId: r.event_id,
    vaultId: r.vault_id,
    vaultContractId: parseContractId(r.contract_id),
    networkPassphrase: r.network_passphrase,
    sacContractId: parseContractId(r.sac_contract_id),
    classification: r.classification,
    customerId: r.customer_id,
    depositAddressId: r.deposit_address_id,
    toMuxedId: r.to_muxed_id !== null ? parseU64(r.to_muxed_id).toString(10) : null,
    amountStroops: parsePositiveI128(r.amount_stroops).toString(10),
    status: r.status,
    sweepBatchId: r.sweep_batch_id,
    ledger: parseLedgerSeq(r.ledger).toString(10),
    txHash: parseHexSha256(r.tx_hash, 'deposit.tx_hash'),
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  }));

  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeKeysetCursor({ ledger: last.ledger, depositId: last.deposit_id })
      : null;

  return { items, nextCursor, limit: params.limit };
}

export async function getTenantDepositById(
  pool: Pool,
  tenantId: string,
  depositId: string,
): Promise<DepositView | null> {
  const res = await pool.query<{
    deposit_id: string;
    event_id: string;
    vault_id: string;
    contract_id: string;
    network_passphrase: string;
    sac_contract_id: string;
    classification: DepositClassification;
    customer_id: string | null;
    deposit_address_id: string | null;
    to_muxed_id: string | null;
    amount_stroops: string;
    status: DepositStatus;
    sweep_batch_id: string | null;
    ledger: string;
    tx_hash: string;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT d.deposit_id, d.event_id, d.vault_id, v.contract_id, v.network_passphrase,
            d.sac_contract_id, d.classification, d.customer_id, d.deposit_address_id,
            d.to_muxed_id::text, d.amount_stroops::text, d.status, d.sweep_batch_id,
            d.ledger::text, d.tx_hash, d.created_at, d.updated_at
     FROM deposits d
     JOIN vaults v ON v.vault_id = d.vault_id
     WHERE v.tenant_id = $1 AND d.deposit_id = $2`,
    [tenantId, depositId],
  );
  const r = res.rows[0];
  if (!r) return null;
  return {
    depositId: r.deposit_id,
    eventId: r.event_id,
    vaultId: r.vault_id,
    vaultContractId: parseContractId(r.contract_id),
    networkPassphrase: r.network_passphrase,
    sacContractId: parseContractId(r.sac_contract_id),
    classification: r.classification,
    customerId: r.customer_id,
    depositAddressId: r.deposit_address_id,
    toMuxedId: r.to_muxed_id !== null ? parseU64(r.to_muxed_id).toString(10) : null,
    amountStroops: parsePositiveI128(r.amount_stroops).toString(10),
    status: r.status,
    sweepBatchId: r.sweep_batch_id,
    ledger: parseLedgerSeq(r.ledger).toString(10),
    txHash: parseHexSha256(r.tx_hash, 'deposit.tx_hash'),
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

export async function listTenantSettlements(
  pool: Pool,
  params: {
    readonly tenantId: string;
    readonly limit: number;
    readonly cursor?: string | null;
    readonly vaultId?: string | null;
    readonly state?: SweepBatchState | null;
    readonly sacContractId?: ContractId | null;
    readonly isRescue?: boolean | null;
  },
): Promise<PaginatedResult<SettlementView>> {
  const values: unknown[] = [params.tenantId];
  const where: string[] = ['v.tenant_id = $1'];

  if (params.vaultId) {
    values.push(params.vaultId);
    where.push(`b.vault_id = $${values.length}`);
  }
  if (params.state) {
    values.push(params.state);
    where.push(`b.state = $${values.length}`);
  }
  if (params.sacContractId) {
    values.push(params.sacContractId);
    where.push(`b.sac_contract_id = $${values.length}`);
  }
  if (params.isRescue !== undefined && params.isRescue !== null) {
    values.push(params.isRescue);
    where.push(`b.is_rescue = $${values.length}`);
  }
  if (params.cursor) {
    const cur = decodeKeysetCursor(params.cursor);
    if (!cur['createdAt'] || !cur['sweepBatchId']) {
      throw new InvariantViolationError('Malformed settlements pagination cursor');
    }
    values.push(cur['createdAt'], cur['sweepBatchId']);
    where.push(
      `(b.created_at, b.sweep_batch_id) < ($${values.length - 1}::timestamptz, $${values.length}::uuid)`,
    );
  }

  values.push(params.limit + 1);
  const res = await pool.query<{
    sweep_batch_id: string;
    vault_id: string;
    contract_id: string;
    network_passphrase: string;
    sac_contract_id: string;
    destination_address: string;
    expected_nonce: string;
    sweep_id: string;
    amount_stroops: string;
    is_rescue: boolean;
    state: SweepBatchState;
    tx_hash: string | null;
    timeout_ledger: string | null;
    confirmed_ledger: string | null;
    vault_event_id: string | null;
    fee_stroops: string | null;
    error_code: string | null;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT b.sweep_batch_id, b.vault_id, v.contract_id, v.network_passphrase,
            b.sac_contract_id, b.destination_address, b.expected_nonce::text,
            b.sweep_id, b.amount_stroops::text, b.is_rescue, b.state,
            b.tx_hash, b.timeout_ledger::text, b.confirmed_ledger::text,
            b.vault_event_id, b.fee_stroops::text, b.error_code,
            b.created_at, b.updated_at
     FROM sweep_batches b
     JOIN vaults v ON v.vault_id = b.vault_id
     WHERE ${where.join(' AND ')}
     ORDER BY b.created_at DESC, b.sweep_batch_id DESC
     LIMIT $${values.length}`,
    values,
  );

  const hasMore = res.rows.length > params.limit;
  const slice = hasMore ? res.rows.slice(0, params.limit) : res.rows;
  const items: SettlementView[] = slice.map((r) => ({
    sweepBatchId: r.sweep_batch_id,
    vaultId: r.vault_id,
    vaultContractId: parseContractId(r.contract_id),
    networkPassphrase: r.network_passphrase,
    sacContractId: parseContractId(r.sac_contract_id),
    destinationAddress: r.destination_address,
    expectedNonce: parseU64(r.expected_nonce).toString(10),
    sweepId: parseHexSha256(r.sweep_id, 'sweep_batch.sweep_id'),
    amountStroops: parsePositiveI128(r.amount_stroops).toString(10),
    isRescue: r.is_rescue,
    state: r.state,
    txHash: r.tx_hash !== null ? parseHexSha256(r.tx_hash, 'sweep_batch.tx_hash') : null,
    timeoutLedger: r.timeout_ledger !== null ? parseLedgerSeq(r.timeout_ledger).toString(10) : null,
    confirmedLedger:
      r.confirmed_ledger !== null ? parseLedgerSeq(r.confirmed_ledger).toString(10) : null,
    vaultEventId: r.vault_event_id,
    feeStroops: r.fee_stroops !== null ? parseU64(r.fee_stroops).toString(10) : null,
    errorCode: r.error_code,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  }));

  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeKeysetCursor({
          createdAt: last.created_at.toISOString(),
          sweepBatchId: last.sweep_batch_id,
        })
      : null;

  return { items, nextCursor, limit: params.limit };
}

export async function getTenantSettlementById(
  pool: Pool,
  tenantId: string,
  sweepBatchId: string,
): Promise<SettlementDetailView | null> {
  const res = await pool.query<{
    sweep_batch_id: string;
    vault_id: string;
    contract_id: string;
    network_passphrase: string;
    sac_contract_id: string;
    destination_address: string;
    expected_nonce: string;
    sweep_id: string;
    amount_stroops: string;
    is_rescue: boolean;
    state: SweepBatchState;
    tx_hash: string | null;
    timeout_ledger: string | null;
    confirmed_ledger: string | null;
    vault_event_id: string | null;
    fee_stroops: string | null;
    error_code: string | null;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT b.sweep_batch_id, b.vault_id, v.contract_id, v.network_passphrase,
            b.sac_contract_id, b.destination_address, b.expected_nonce::text,
            b.sweep_id, b.amount_stroops::text, b.is_rescue, b.state,
            b.tx_hash, b.timeout_ledger::text, b.confirmed_ledger::text,
            b.vault_event_id, b.fee_stroops::text, b.error_code,
            b.created_at, b.updated_at
     FROM sweep_batches b
     JOIN vaults v ON v.vault_id = b.vault_id
     WHERE v.tenant_id = $1 AND b.sweep_batch_id = $2`,
    [tenantId, sweepBatchId],
  );
  const r = res.rows[0];
  if (!r) return null;

  const [members, attempts] = await Promise.all([
    getSweepBatchDeposits(pool, sweepBatchId),
    getSweepAttempts(pool, sweepBatchId),
  ]);

  return {
    sweepBatchId: r.sweep_batch_id,
    vaultId: r.vault_id,
    vaultContractId: parseContractId(r.contract_id),
    networkPassphrase: r.network_passphrase,
    sacContractId: parseContractId(r.sac_contract_id),
    destinationAddress: r.destination_address,
    expectedNonce: parseU64(r.expected_nonce).toString(10),
    sweepId: parseHexSha256(r.sweep_id, 'sweep_batch.sweep_id'),
    amountStroops: parsePositiveI128(r.amount_stroops).toString(10),
    isRescue: r.is_rescue,
    state: r.state,
    txHash: r.tx_hash !== null ? parseHexSha256(r.tx_hash, 'sweep_batch.tx_hash') : null,
    timeoutLedger: r.timeout_ledger !== null ? parseLedgerSeq(r.timeout_ledger).toString(10) : null,
    confirmedLedger:
      r.confirmed_ledger !== null ? parseLedgerSeq(r.confirmed_ledger).toString(10) : null,
    vaultEventId: r.vault_event_id,
    feeStroops: r.fee_stroops !== null ? parseU64(r.fee_stroops).toString(10) : null,
    errorCode: r.error_code,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    deposits: members.map((m) => ({
      depositId: m.depositId,
      amountStroops: m.amountStroops.toString(10),
    })),
    attempts: attempts.map((a) => ({
      attemptId: a.attemptId,
      phase: a.phase,
      outcome: a.outcome,
      rpcProviderId: a.rpcProviderId,
      txHash: a.txHash,
      observedChainLedger: a.observedChainLedger?.toString(10) ?? null,
      observedOnChainNonce: a.observedOnChainNonce?.toString(10) ?? null,
      vaultErrorCode: a.vaultErrorCode,
      createdAt: a.createdAt ? a.createdAt.toISOString() : r.created_at.toISOString(),
    })),
  };
}

export async function getTenantVaultHealthSnapshot(
  pool: Pool,
  params: {
    readonly tenantId: string;
    readonly vaultId: string;
    readonly maxHealthAgeSeconds: number;
    readonly maxReconAgeSeconds: number;
    readonly maxIndexerLagLedgers: bigint;
  },
): Promise<VaultHealthView | null> {
  const nowMs = Date.now();
  const vRes = await pool.query<{
    vault_id: string;
    tenant_id: string;
    network_passphrase: string;
    contract_id: string;
    expected_wasm_hash: string;
    last_verified_wasm_hash: string | null;
    status: VaultStatus;
    paused_on_chain: boolean;
    halt_reason: string | null;
    last_health_check_at: Date | null;
  }>(
    `SELECT vault_id, tenant_id, network_passphrase, contract_id, expected_wasm_hash,
            last_verified_wasm_hash, status, paused_on_chain, halt_reason, last_health_check_at
     FROM vaults
     WHERE tenant_id = $1 AND vault_id = $2`,
    [params.tenantId, params.vaultId],
  );
  const v = vRes.rows[0];
  if (!v) return null;

  const [tokens, idxSnap, setSnap, unreconciledRescue]: [
    Awaited<ReturnType<typeof listAllVaultTokensForKeeper>>,
    VaultIndexerActivitySnapshot,
    VaultSettlerActivitySnapshot,
    UnreconciledRescueSummary | null,
  ] = await Promise.all([
    listAllVaultTokensForKeeper(pool, v.vault_id),
    getVaultIndexerActivitySnapshot(pool, v.vault_id, null, nowMs),
    getVaultSettlerActivitySnapshot(pool, v.vault_id, nowMs),
    findUnreconciledRescueForVault(pool, v.vault_id),
  ]);

  const tokenViews: VaultTokenHealthView[] = [];
  let worstReconStatus: ReconciliationStatus | null = null;
  let maxReconAgeSeconds: number | null = null;

  for (const t of tokens) {
    const latest: LatestReconciliationSnapshot | null = await getLatestReconciliationForToken(
      pool,
      v.vault_id,
      t.sacContractId,
    );
    tokenViews.push({
      sacContractId: t.sacContractId,
      assetDescriptor: t.assetDescriptor,
      sweepEnabled: t.sweepEnabled,
      indexEnabled: t.indexEnabled,
      latestReconciliation: latest
        ? {
            runId: latest.runId,
            status: latest.status,
            ledger: latest.ledger.toString(10),
            deltaStroops: latest.deltaStroops.toString(10),
            checkedAt: latest.checkedAt.toISOString(),
          }
        : null,
    });

    if (!latest) {
      worstReconStatus = null;
      maxReconAgeSeconds = null;
    } else {
      const age = Math.max(0, Math.floor((nowMs - latest.checkedAt.getTime()) / 1_000));
      if (worstReconStatus === null && tokenViews.every((tv) => tv.latestReconciliation !== null)) {
        worstReconStatus = latest.status;
      } else if (latest.status === 'WASM_MISMATCH_HALTED') {
        worstReconStatus = 'WASM_MISMATCH_HALTED';
      } else if (latest.status === 'DRIFT_HALTED' && worstReconStatus !== 'WASM_MISMATCH_HALTED') {
        worstReconStatus = 'DRIFT_HALTED';
      }
      if (maxReconAgeSeconds === null || age > maxReconAgeSeconds) {
        maxReconAgeSeconds = age;
      }
    }
  }
  if (tokenViews.some((tv) => tv.latestReconciliation === null)) {
    worstReconStatus = null;
    maxReconAgeSeconds = null;
  }

  const healthAgeSeconds =
    v.last_health_check_at !== null
      ? Math.max(0, Math.floor((nowMs - v.last_health_check_at.getTime()) / 1_000))
      : null;

  const expectedWasmHash = parseHexSha256(v.expected_wasm_hash, 'vault.expected_wasm_hash');
  const lastVerifiedWasmHash =
    v.last_verified_wasm_hash !== null
      ? parseHexSha256(v.last_verified_wasm_hash, 'vault.last_verified_wasm_hash')
      : null;

  const eligibility = evaluateVaultEligibility({
    vaultStatus: v.status,
    pausedOnChain: v.paused_on_chain,
    expectedWasmHash,
    lastVerifiedWasmHash,
    healthAgeSeconds,
    maxHealthAgeSeconds: params.maxHealthAgeSeconds,
    reconStatus: worstReconStatus,
    reconAgeSeconds: maxReconAgeSeconds,
    maxReconAgeSeconds: params.maxReconAgeSeconds,
    indexerLagLedgers: idxSnap.maxLagLedgers,
    maxIndexerLagLedgers: params.maxIndexerLagLedgers,
    streamStatuses: idxSnap.streamStatuses,
    hasUnresolvedSweepBatch: setSnap.activeBatch !== null,
    hasUnreconciledRescue: unreconciledRescue !== null,
  });

  // Never convert an uncertain reconciliation result or halted vault into HEALTHY!
  let operationalStatus: 'HEALTHY' | 'DEGRADED' | 'HALTED';
  if (v.status === 'HALTED' || worstReconStatus === 'DRIFT_HALTED' || worstReconStatus === 'WASM_MISMATCH_HALTED') {
    operationalStatus = 'HALTED';
  } else if (
    !eligibility.canIssueWAddress ||
    !eligibility.canCreateNewSweep ||
    idxSnap.missingStreamCount > 0 ||
    idxSnap.haltedStreams.length > 0 ||
    unreconciledRescue !== null
  ) {
    operationalStatus = 'DEGRADED';
  } else {
    operationalStatus = 'HEALTHY';
  }

  return {
    vaultId: v.vault_id,
    tenantId: v.tenant_id,
    networkPassphrase: v.network_passphrase,
    contractId: parseContractId(v.contract_id),
    expectedWasmHash,
    lastVerifiedWasmHash,
    status: v.status,
    pausedOnChain: v.paused_on_chain,
    haltReason: v.halt_reason,
    lastHealthCheckAt: v.last_health_check_at ? v.last_health_check_at.toISOString() : null,
    operationalStatus,
    eligibility,
    hasUnreconciledRescue: unreconciledRescue !== null,
    unreconciledRescue,
    indexer: {
      expectedStreamCount: idxSnap.expectedStreamCount,
      observedStreamCount: idxSnap.observedStreamCount,
      missingStreamCount: idxSnap.missingStreamCount,
      haltedStreamCount: idxSnap.haltedStreams.length,
      backfillingStreamCount: idxSnap.backfillingStreams.length,
      maxLagLedgers: idxSnap.maxLagLedgers?.toString(10) ?? null,
      maxCheckpointAgeSeconds: idxSnap.maxCheckpointAgeSeconds,
    },
    settler: {
      hasActiveBatch: setSnap.activeBatch !== null,
      activeBatchId: setSnap.activeBatch?.sweepBatchId ?? null,
      activeBatchState: setSnap.activeBatch?.state ?? null,
      activeBatchAgeSeconds: setSnap.activeBatchAgeSeconds,
      eligibleDepositCount: setSnap.eligibleDepositCount,
      eligibleTotalStroops: setSnap.eligibleTotalStroops.toString(10),
      quarantinedDepositCount: setSnap.quarantinedDepositCount,
    },
    tokens: tokenViews,
    checkedAt: new Date(nowMs).toISOString(),
  };
}

/**
 * Compute point-in-time consistent, tenant-scoped operational summary aggregates grouped by asset.
 *
 * Performance & safety:
 * - Executes inside a `REPEATABLE READ, READ ONLY` transaction with `SET LOCAL statement_timeout`.
 * - Strictly tenant-scoped (`v.tenant_id = $1`); never mixes distinct SAC assets.
 * - Uses PostgreSQL `NUMERIC` exact aggregation serialized `::text` so large i128 totals never lose precision.
 * - Cost is O(N_tenant) over tenant rows in `deposits` and `sweep_batches`; timeout fails closed rather than
 *   returning incomplete or fabricated zero totals.
 */
export async function getTenantOperationalSummary(
  pool: Pool,
  params: {
    readonly tenantId: string;
    readonly statementTimeoutMs?: number;
  },
): Promise<TenantOperationalSummaryView> {
  const timeoutMs = Math.min(Math.max(500, Math.floor(params.statementTimeoutMs ?? 5_000)), 30_000);
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query(`SET LOCAL statement_timeout = '${timeoutMs}ms'`);

    const vaultsRes = await client.query<{
      vault_id: string;
      contract_id: string;
      network_passphrase: string;
      status: VaultStatus;
      paused_on_chain: boolean;
      halt_reason: string | null;
      last_health_check_at: Date | null;
    }>(
      `SELECT v.vault_id, v.contract_id, v.network_passphrase, v.status,
              v.paused_on_chain, v.halt_reason, v.last_health_check_at
       FROM vaults v
       WHERE v.tenant_id = $1
       ORDER BY v.created_at DESC, v.vault_id DESC`,
      [params.tenantId],
    );

    const tokenDescRes = await client.query<{
      sac_contract_id: string;
      asset_descriptor: string;
    }>(
      `SELECT DISTINCT ON (vt.sac_contract_id)
              vt.sac_contract_id, vt.asset_descriptor
       FROM vault_tokens vt
       JOIN vaults v ON v.vault_id = vt.vault_id
       WHERE v.tenant_id = $1
       ORDER BY vt.sac_contract_id, vt.created_at DESC`,
      [params.tenantId],
    );

    const depositsAggRes = await client.query<{
      sac_contract_id: string;
      attributed_count: string;
      attributed_amount_stroops: string;
      quarantined_count: string;
      quarantined_amount_stroops: string;
      pending_sweep_count: string;
      pending_sweep_amount_stroops: string;
      latest_deposit_at: Date | null;
    }>(
      `SELECT d.sac_contract_id,
              COUNT(*) FILTER (WHERE d.classification = 'ATTRIBUTED')::text AS attributed_count,
              COALESCE(SUM(d.amount_stroops) FILTER (WHERE d.classification = 'ATTRIBUTED'), 0)::text AS attributed_amount_stroops,
              COUNT(*) FILTER (WHERE d.status = 'QUARANTINED')::text AS quarantined_count,
              COALESCE(SUM(d.amount_stroops) FILTER (WHERE d.status = 'QUARANTINED'), 0)::text AS quarantined_amount_stroops,
              COUNT(*) FILTER (WHERE d.status = 'CONFIRMED' AND d.classification = 'ATTRIBUTED')::text AS pending_sweep_count,
              COALESCE(SUM(d.amount_stroops) FILTER (WHERE d.status = 'CONFIRMED' AND d.classification = 'ATTRIBUTED'), 0)::text AS pending_sweep_amount_stroops,
              MAX(d.updated_at) AS latest_deposit_at
       FROM deposits d
       JOIN vaults v ON v.vault_id = d.vault_id
       WHERE v.tenant_id = $1
       GROUP BY d.sac_contract_id
       ORDER BY d.sac_contract_id ASC`,
      [params.tenantId],
    );

    const settlementsAggRes = await client.query<{
      sac_contract_id: string;
      confirmed_batch_count: string;
      confirmed_amount_stroops: string;
      latest_settlement_at: Date | null;
    }>(
      `SELECT b.sac_contract_id,
              COUNT(*)::text AS confirmed_batch_count,
              COALESCE(SUM(b.amount_stroops), 0)::text AS confirmed_amount_stroops,
              MAX(b.updated_at) AS latest_settlement_at
       FROM sweep_batches b
       JOIN vaults v ON v.vault_id = b.vault_id
       WHERE v.tenant_id = $1
         AND b.state = 'CONFIRMED'
         AND b.is_rescue = FALSE
       GROUP BY b.sac_contract_id
       ORDER BY b.sac_contract_id ASC`,
      [params.tenantId],
    );

    await client.query('COMMIT');

    const descriptors = new Map<string, string>();
    for (const row of tokenDescRes.rows) {
      descriptors.set(row.sac_contract_id, row.asset_descriptor);
    }

    const depByAsset = new Map(depositsAggRes.rows.map((r) => [r.sac_contract_id, r]));
    const setByAsset = new Map(settlementsAggRes.rows.map((r) => [r.sac_contract_id, r]));
    const allAssetIds = Array.from(
      new Set<string>([...depByAsset.keys(), ...setByAsset.keys()]),
    ).sort();

    const assets: TenantSummaryAssetView[] = allAssetIds.map((sacId) => {
      const dep = depByAsset.get(sacId);
      const set = setByAsset.get(sacId);
      return {
        sacContractId: parseContractId(sacId),
        assetDescriptor: descriptors.get(sacId) ?? null,
        attributedDepositCount: dep ? parseU64(dep.attributed_count).toString(10) : '0',
        attributedAmountStroops: dep ? dep.attributed_amount_stroops : '0',
        quarantinedDepositCount: dep ? parseU64(dep.quarantined_count).toString(10) : '0',
        quarantinedAmountStroops: dep ? dep.quarantined_amount_stroops : '0',
        pendingSweepDepositCount: dep ? parseU64(dep.pending_sweep_count).toString(10) : '0',
        pendingSweepAmountStroops: dep ? dep.pending_sweep_amount_stroops : '0',
        confirmedSettlementBatchCount: set ? parseU64(set.confirmed_batch_count).toString(10) : '0',
        confirmedSettlementAmountStroops: set ? set.confirmed_amount_stroops : '0',
        latestDepositAt: dep?.latest_deposit_at ? dep.latest_deposit_at.toISOString() : null,
        latestSettlementAt: set?.latest_settlement_at ? set.latest_settlement_at.toISOString() : null,
      };
    });

    const vaults: TenantSummaryVaultView[] = vaultsRes.rows.map((v) => ({
      vaultId: v.vault_id,
      contractId: parseContractId(v.contract_id),
      networkPassphrase: v.network_passphrase,
      status: v.status,
      pausedOnChain: v.paused_on_chain,
      haltReason: v.halt_reason,
      lastHealthCheckAt: v.last_health_check_at ? v.last_health_check_at.toISOString() : null,
    }));

    return {
      tenantId: params.tenantId,
      generatedAt: new Date().toISOString(),
      semantics: {
        attributedDeposits:
          "Deposits with classification = 'ATTRIBUTED' across all lifecycle statuses (CONFIRMED, SWEEP_QUEUED, SWEPT, MANUALLY_RESOLVED).",
        quarantinedDeposits: "Deposits with status = 'QUARANTINED'.",
        pendingSweepDeposits:
          "Deposits with classification = 'ATTRIBUTED' and status = 'CONFIRMED' awaiting settlement.",
        confirmedSettlements:
          "Sweep batches with state = 'CONFIRMED' and is_rescue = FALSE (excludes pending, failed, and rescue batches).",
        assetAggregation:
          'All totals are grouped strictly by sacContractId and returned as exact base-10 decimal strings; distinct assets are never summed together.',
      },
      vaults,
      assets,
    };
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback failure on broken/timed-out connection
    }
    throw err;
  } finally {
    client.release();
  }
}

// Re-export IdempotencyConflictError for clean HTTP 409 mapping
export { IdempotencyConflictError };
