import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { Writable } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import type { Pool } from 'pg';
import pino from 'pino';
import {
  decodeWAddress,
  encodeWAddress,
  parseContractId,
} from '../../../packages/core/src/index.js';
import {
  DEFAULT_SELF_HOSTED_TENANT_ID,
  createDbLogger,
  createDbPool,
  createTenant,
  insertApiKeyRecord,
  loadDbEnv,
  runMigrations,
} from '../../../packages/db/src/index.js';
import {
  type ControlPlaneConfig,
  ControlPlaneRateLimiter,
  type ControlPlaneServiceHandle,
  ControlPlaneStartupError,
  InFlightAuthLimiter,
  generateApiKey,
  loadDefaultPinnedWasmHash,
  startControlPlaneService,
  verifyControlPlaneDatabaseReadiness,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '..', '..', '..', 'db', 'migrations');
const PINNED_WASM_HASH = loadDefaultPinnedWasmHash();
const TEST_PEPPER = 'f4e3d2c1b0a99887766554433221100ffedcba9876543210abcdef0123456789';
const VAULT_A_CONTRACT = parseContractId('CABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34HS3K');
const VAULT_B_CONTRACT = parseContractId('CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA');
const SAC_CONTRACT = parseContractId('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');

interface JsonResp {
  status: number;
  headers: Headers;
  body: Record<string, unknown>;
  rawText: string;
}

async function apiFetch(
  baseUrl: string,
  route: string,
  options: {
    method?: string;
    apiKey?: string;
    headers?: Record<string, string>;
    body?: unknown;
    rawBody?: string;
  } = {},
): Promise<JsonResp> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.apiKey) {
    headers['authorization'] = `Bearer ${options.apiKey}`;
  }
  let bodyStr: string | undefined;
  if (options.rawBody !== undefined) {
    bodyStr = options.rawBody;
  } else if (options.body !== undefined) {
    bodyStr = JSON.stringify(options.body);
    if (!headers['content-type']) {
      headers['content-type'] = 'application/json';
    }
  }
  const resp = await fetch(`${baseUrl}${route}`, {
    method: options.method ?? 'GET',
    headers,
    ...(bodyStr !== undefined ? { body: bodyStr } : {}),
  });
  const rawText = await resp.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    body = { _raw: rawText };
  }
  return { status: resp.status, headers: resp.headers, body, rawText };
}

async function seedVault(
  pool: Pool,
  params: {
    tenantId: string;
    contractId: string;
    status?: string;
    pausedOnChain?: boolean;
    lastVerifiedWasmHash?: string | null;
    lastHealthCheckOffsetSeconds?: number | null;
    addHealthyRecon?: boolean;
  },
): Promise<{ vaultId: string; destinationAddress: string }> {
  const vaultId = crypto.randomUUID();
  const destId = crypto.randomUUID();
  const adminG = Keypair.random().publicKey();
  const sweeperG = Keypair.random().publicKey();
  const pauserG = Keypair.random().publicKey();
  const treasuryG = Keypair.random().publicKey();

  const healthAt =
    params.lastHealthCheckOffsetSeconds === null
      ? null
      : new Date(Date.now() - (params.lastHealthCheckOffsetSeconds ?? 5) * 1_000);

  await pool.query(
    `INSERT INTO vaults (
       vault_id, tenant_id, network_passphrase, contract_id, expected_wasm_hash,
       last_verified_wasm_hash, last_health_check_at, status, paused_on_chain,
       admin_address, sweeper_address, pauser_address, opening_ledger
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1000)`,
    [
      vaultId,
      params.tenantId,
      Networks.TESTNET,
      params.contractId,
      PINNED_WASM_HASH,
      params.lastVerifiedWasmHash === undefined ? PINNED_WASM_HASH : params.lastVerifiedWasmHash,
      healthAt,
      params.status ?? 'ACTIVE',
      params.pausedOnChain ?? false,
      adminG,
      sweeperG,
      pauserG,
    ],
  );
  await pool.query(
    `INSERT INTO vault_destinations (id, vault_id, destination_address, label, enabled)
     VALUES ($1, $2, $3, 'treasury', TRUE)`,
    [destId, vaultId, treasuryG],
  );
  await pool.query(
    `INSERT INTO vault_tokens (
       id, vault_id, sac_contract_id, asset_descriptor, onboarding_ledger, opening_balance_stroops,
       max_single_sweep, window_ledgers, window_limit, min_sweep_threshold,
       sweep_enabled, index_enabled, default_destination_id
     ) VALUES ($1, $2, $3, 'native', 1000, 0, 50000000, 17280, 100000000, 10000000, TRUE, TRUE, $4)`,
    [crypto.randomUUID(), vaultId, SAC_CONTRACT, destId],
  );
  await pool.query(
    `INSERT INTO indexer_checkpoints (
       vault_id, stream_kind, target_contract_id, filter_fingerprint,
       rpc_provider_id, last_processed_ledger, last_chain_ledger, status
     ) VALUES
       ($1, 'SAC_TOKEN', $2, $3, 'primary', 1010, 1010, 'RUNNING'),
       ($1, 'VAULT_CONTRACT', $4, $5, 'primary', 1010, 1010, 'RUNNING')`,
    [vaultId, SAC_CONTRACT, '11'.repeat(32), params.contractId, '22'.repeat(32)],
  );

  if (params.addHealthyRecon !== false) {
    await pool.query(
      `INSERT INTO reconciliation_runs (
         run_id, vault_id, sac_contract_id, ledger, wasm_hash_observed, wasm_hash_match,
         opening_balance, attributed_in, unattributed_in, other_in, swept_out, rescued_out,
         clawback_out, expected_balance, on_chain_balance, delta_stroops, status, checked_at
       ) VALUES ($1, $2, $3, 1010, $4, TRUE, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 'MATCH', now())`,
      [crypto.randomUUID(), vaultId, SAC_CONTRACT, PINNED_WASM_HASH],
    );
  }

  return { vaultId, destinationAddress: treasuryG };
}

describe('apps/control-plane PostgreSQL 16.16 integration & security tests (Phase 3F)', () => {
  let adminPool: Pool;

  before(() => {
    const env = loadDbEnv();
    adminPool = createDbPool(env.DATABASE_URL);
  });

  after(async () => {
    await adminPool.end();
  });

  async function createServerFixture(
    overrides: Partial<ControlPlaneConfig> = {},
    limiters: {
      apiKeyRateLimiter?: ControlPlaneRateLimiter;
      unauthRateLimiter?: ControlPlaneRateLimiter;
      ipRateLimiter?: ControlPlaneRateLimiter;
      inFlightAuthLimiter?: InFlightAuthLimiter;
      maxConcurrentAuthPerIp?: number;
    } = {},
  ) {
    const env = loadDbEnv();
    const schemaName = `test_api_${crypto.randomBytes(6).toString('hex')}`;
    await adminPool.query(`CREATE SCHEMA ${schemaName}`);
    const sep = env.DATABASE_URL.includes('?') ? '&' : '?';
    const schemaUrl = `${env.DATABASE_URL}${sep}options=${encodeURIComponent(`-c search_path=${schemaName}`)}`;
    const pool = createDbPool(schemaUrl);
    await runMigrations(pool, MIGRATIONS_DIR, createDbLogger('silent'));

    const logLines: string[] = [];
    const logStream = new Writable({
      write(chunk, _enc, cb) {
        logLines.push(chunk.toString('utf8'));
        cb();
      },
    });
    const logger = pino({ level: 'info' }, logStream);

    const trustTlsProxy = overrides.trustTlsProxy ?? false;
    const rateLimitMax = overrides.rateLimitMax ?? 200;
    const config: ControlPlaneConfig = {
      databaseUrl: schemaUrl,
      deploymentMode: 'hosted',
      host: '127.0.0.1',
      port: 0,
      trustTlsProxy,
      trustedProxyHops: overrides.trustedProxyHops ?? (trustTlsProxy ? 1 : 0),
      trustedProxyIps: overrides.trustedProxyIps ?? [],
      networkPassphrase: Networks.TESTNET,
      apiKeyPepper: TEST_PEPPER,
      maxBodyBytes: 4_096,
      rateLimitMax,
      ipRateLimitMax: overrides.ipRateLimitMax ?? Math.min(100_000, rateLimitMax * 5),
      unauthRateLimitMax: overrides.unauthRateLimitMax ?? rateLimitMax,
      rateLimitWindowMs: 60_000,
      shutdownTimeoutMs: 5_000,
      maxHealthAgeSeconds: 120,
      maxReconAgeSeconds: 300,
      maxIndexerLagLedgers: 10n,
      logLevel: 'info',
      ...overrides,
    };

    const handle: ControlPlaneServiceHandle = await startControlPlaneService({
      config,
      pool,
      logger,
      pinnedWasmHash: PINNED_WASM_HASH,
      registerSignalHandlers: false,
      ...(limiters.apiKeyRateLimiter ? { apiKeyRateLimiter: limiters.apiKeyRateLimiter } : {}),
      ...(limiters.unauthRateLimiter ? { unauthRateLimiter: limiters.unauthRateLimiter } : {}),
      ...(limiters.ipRateLimiter ? { ipRateLimiter: limiters.ipRateLimiter } : {}),
      ...(limiters.inFlightAuthLimiter ? { inFlightAuthLimiter: limiters.inFlightAuthLimiter } : {}),
      ...(limiters.maxConcurrentAuthPerIp !== undefined
        ? { maxConcurrentAuthPerIp: limiters.maxConcurrentAuthPerIp }
        : {}),
    });

    const cleanup = async () => {
      await handle.shutdown('TEST_CLEANUP');
      await pool.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    };

    return { pool, handle, logLines, schemaName, cleanup };
  }

  it('serves /health/live and /health/ready, and fails closed when migration 0004, 0005, or 0006 is absent (ARCH-01)', async () => {
    const fx = await createServerFixture();
    try {
      const live = await apiFetch(fx.handle.baseUrl, '/health/live', {
        headers: { 'x-request-id': 'req-live-123' },
      });
      assert.equal(live.status, 200);
      assert.equal(live.body['status'], 'ok');
      assert.equal(live.headers.get('x-request-id'), 'req-live-123');
      assert.equal(live.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(live.headers.get('x-frame-options'), 'DENY');
      assert.equal(live.headers.get('cache-control'), 'no-store');

      const ready = await apiFetch(fx.handle.baseUrl, '/health/ready');
      assert.equal(ready.status, 200);
      assert.equal(ready.body['status'], 'ready');

      // Test removing each critical security/schema migration (0005, 0006, 0004) in this isolated
      // schema and verifying BOTH /health/ready (503) and startup readiness fail closed!
      for (const version of [
        '0005_security_reconciliation_hardening.sql',
        '0006_vault_resume_backfill_guard.sql',
        '0004_control_plane_tenants.sql',
      ]) {
        const saved = await fx.pool.query<{ sha256: string; applied_at: Date }>(
          'SELECT sha256, applied_at FROM schema_migrations WHERE version = $1',
          [version],
        );
        assert.equal(saved.rows.length, 1);

        await fx.pool.query('DELETE FROM schema_migrations WHERE version = $1', [version]);
        const notReady = await apiFetch(fx.handle.baseUrl, '/health/ready');
        assert.equal(notReady.status, 503);
        assert.equal(notReady.body['reason'], 'REQUIRED_MIGRATION_MISSING');

        await assert.rejects(
          () => verifyControlPlaneDatabaseReadiness(fx.pool),
          (err: unknown) =>
            err instanceof ControlPlaneStartupError && err.message.includes(version),
        );

        await fx.pool.query(
          'INSERT INTO schema_migrations (version, sha256, applied_at) VALUES ($1, $2, $3)',
          [version, saved.rows[0]!.sha256, saved.rows[0]!.applied_at],
        );
        const restored = await apiFetch(fx.handle.baseUrl, '/health/ready');
        assert.equal(restored.status, 200);
        assert.equal(restored.body['status'], 'ready');
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('provisions tenant customers & CAP-84 W-addresses with idempotency, conflict 409, concurrency safety, and Tier 2 issuance gate', async () => {
    const fx = await createServerFixture();
    try {
      const { vaultId } = await seedVault(fx.pool, {
        tenantId: DEFAULT_SELF_HOSTED_TENANT_ID,
        contractId: VAULT_A_CONTRACT,
      });

      const opKey = generateApiKey(TEST_PEPPER);
      await insertApiKeyRecord(fx.pool, {
        tenantId: DEFAULT_SELF_HOSTED_TENANT_ID,
        keyPrefix: opKey.keyPrefix,
        keyHash: opKey.keyHash,
        role: 'operator',
        label: 'primary-op',
      });

      // 1. Create customer with Idempotency-Key
      const c1 = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
        method: 'POST',
        apiKey: opKey.plaintextKey,
        headers: { 'Idempotency-Key': 'idem-cust-001' },
        body: { externalRef: 'acct_alice_01', vaultId },
      });
      assert.equal(c1.status, 201);
      assert.equal(c1.body['idempotencyReplayed'], false);
      const customer1 = c1.body['customer'] as Record<string, string>;
      const addr1 = c1.body['depositAddress'] as Record<string, string>;
      assert.equal(customer1['externalRef'], 'acct_alice_01');
      assert.equal(customer1['tenantId'], DEFAULT_SELF_HOSTED_TENANT_ID);
      assert.ok(addr1['wAddress']!.startsWith('W'));

      // Verify round-trip CAP-84 W-address matches vaultContractId & exact bigint muxedId
      const decoded = decodeWAddress(addr1['wAddress']!);
      assert.equal(decoded.baseContractId, VAULT_A_CONTRACT);
      assert.equal(decoded.customerIdDecimal, addr1['muxedId']);
      assert.ok(decoded.customerId > 0n);

      // 2. Replay same Idempotency-Key with same payload -> exact replay, zero new address
      const c1Replay = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
        method: 'POST',
        apiKey: opKey.plaintextKey,
        headers: { 'Idempotency-Key': 'idem-cust-001' },
        body: { externalRef: 'acct_alice_01', vaultId },
      });
      assert.equal(c1Replay.status, 201);
      assert.equal(c1Replay.body['idempotencyReplayed'], true);
      assert.equal(
        (c1Replay.body['depositAddress'] as Record<string, string>)['wAddress'],
        addr1['wAddress'],
      );

      // 3. Reuse same Idempotency-Key with different payload -> 409 conflict
      const c1Conflict = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
        method: 'POST',
        apiKey: opKey.plaintextKey,
        headers: { 'Idempotency-Key': 'idem-cust-001' },
        body: { externalRef: 'acct_bob_DIFFERENT', vaultId },
      });
      assert.equal(c1Conflict.status, 409);
      assert.equal((c1Conflict.body['error'] as Record<string, string>)['code'], 'IDEMPOTENCY_CONFLICT');

      // 4. Concurrent natural idempotency (no Idempotency-Key, identical externalRef)
      const [p1, p2] = await Promise.all([
        apiFetch(fx.handle.baseUrl, '/v1/customers', {
          method: 'POST',
          apiKey: opKey.plaintextKey,
          body: { externalRef: 'acct_concurrent_99', vaultId },
        }),
        apiFetch(fx.handle.baseUrl, '/v1/customers', {
          method: 'POST',
          apiKey: opKey.plaintextKey,
          body: { externalRef: 'acct_concurrent_99', vaultId },
        }),
      ]);
      assert.deepEqual([p1.status, p2.status].sort(), [200, 201]);
      assert.equal(
        (p1.body['depositAddress'] as Record<string, string>)['wAddress'],
        (p2.body['depositAddress'] as Record<string, string>)['wAddress'],
      );

      // 5. Read customer, deposit address, and paginate list
      const getCust = await apiFetch(
        fx.handle.baseUrl,
        `/v1/customers/${customer1['customerId']}`,
        { apiKey: opKey.plaintextKey },
      );
      assert.equal(getCust.status, 200);
      const getAddr = await apiFetch(
        fx.handle.baseUrl,
        `/v1/customers/${customer1['customerId']}/deposit-address`,
        { apiKey: opKey.plaintextKey },
      );
      assert.equal(getAddr.status, 200);
      assert.equal(
        (getAddr.body['depositAddress'] as Record<string, string>)['wAddress'],
        addr1['wAddress'],
      );

      const page1 = await apiFetch(fx.handle.baseUrl, '/v1/customers?limit=1', {
        apiKey: opKey.plaintextKey,
      });
      assert.equal(page1.status, 200);
      assert.equal((page1.body['items'] as unknown[]).length, 1);
      assert.ok(typeof page1.body['nextCursor'] === 'string');

      const page2 = await apiFetch(
        fx.handle.baseUrl,
        `/v1/customers?limit=1&cursor=${encodeURIComponent(page1.body['nextCursor'] as string)}`,
        { apiKey: opKey.plaintextKey },
      );
      assert.equal(page2.status, 200);
      assert.equal((page2.body['items'] as unknown[]).length, 1);

      // 6. Tier 2 W-address issuance safety gate: HALTED vault must block new W-address issuance (503)
      await fx.pool.query(
        "UPDATE vaults SET status = 'HALTED', halt_reason = 'TEST_HALT' WHERE vault_id = $1",
        [vaultId],
      );
      const haltedCreate = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
        method: 'POST',
        apiKey: opKey.plaintextKey,
        body: { externalRef: 'acct_blocked_halted', vaultId },
      });
      assert.equal(haltedCreate.status, 503);
      assert.equal(
        (haltedCreate.body['error'] as Record<string, string>)['code'],
        'VAULT_NOT_ELIGIBLE_FOR_ISSUANCE',
      );

      // Verify audit log recorded customer creation
      const auditCount = await fx.pool.query<{ cnt: string }>(
        "SELECT count(*)::text AS cnt FROM audit_logs WHERE action = 'CUSTOMER_AND_WADDRESS_PROVISIONED'",
      );
      assert.equal(auditCount.rows[0]!.cnt, '2');
    } finally {
      await fx.cleanup();
    }
  });

  it('enforces strict multi-tenant isolation at HTTP and PostgreSQL levels, BigInt exactness, read-only settlements, and vault health accuracy', async () => {
    const fx = await createServerFixture();
    try {
      const tenantA = await createTenant(fx.pool, { slug: 'tenant-alpha', name: 'Alpha Fintech' });
      const tenantB = await createTenant(fx.pool, { slug: 'tenant-beta', name: 'Beta Exchange' });

      const vaultA = await seedVault(fx.pool, {
        tenantId: tenantA.tenantId,
        contractId: VAULT_A_CONTRACT,
      });
      const vaultB = await seedVault(fx.pool, {
        tenantId: tenantB.tenantId,
        contractId: VAULT_B_CONTRACT,
        addHealthyRecon: false,
      });

      const keyA = generateApiKey(TEST_PEPPER);
      const keyB = generateApiKey(TEST_PEPPER);
      const recA = await insertApiKeyRecord(fx.pool, {
        tenantId: tenantA.tenantId,
        keyPrefix: keyA.keyPrefix,
        keyHash: keyA.keyHash,
        role: 'operator',
      });
      const recB = await insertApiKeyRecord(fx.pool, {
        tenantId: tenantB.tenantId,
        keyPrefix: keyB.keyPrefix,
        keyHash: keyB.keyHash,
        role: 'operator',
      });

      // Provision customer on Tenant A and Tenant B
      const custAResp = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
        method: 'POST',
        apiKey: keyA.plaintextKey,
        body: { externalRef: 'shared-ref-001', vaultId: vaultA.vaultId },
      });
      assert.equal(custAResp.status, 201);
      const custAId = (custAResp.body['customer'] as Record<string, string>)['customerId']!;

      const custBResp = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
        method: 'POST',
        apiKey: keyB.plaintextKey,
        body: { externalRef: 'shared-ref-001', vaultId: vaultB.vaultId },
      });
      // Same externalRef allowed across different tenants!
      assert.equal(custBResp.status, 201);
      const custBId = (custBResp.body['customer'] as Record<string, string>)['customerId']!;

      // Direct PostgreSQL composite FK check: cross-tenant deposit_address MUST fail with 23503!
      const badW = encodeWAddress(VAULT_B_CONTRACT, 999999n);
      await assert.rejects(
        () =>
          fx.pool.query(
            `INSERT INTO deposit_addresses (id, tenant_id, vault_id, customer_id, muxed_id, w_address, status)
             VALUES ($1, $2, $3, $4, 999999, $5, 'ACTIVE')`,
            [crypto.randomUUID(), tenantA.tenantId, vaultB.vaultId, custAId, badW],
          ),
        (err: unknown) => (err as { code?: string })?.code === '23503',
      );

      // Seed high-precision u64::MAX muxed_id and > MAX_SAFE_INTEGER i128 deposit on Tenant A, plus one on Tenant B
      const depAId = crypto.randomUUID();
      const depAQuarId = crypto.randomUUID();
      const depBId = crypto.randomUUID();
      const batchAId = crypto.randomUUID();
      const batchBId = crypto.randomUUID();
      const u64Max = '18446744073709551615';
      const hugeStroops = '99999999999999999999';

      await fx.pool.query(
        `INSERT INTO chain_events (event_id, vault_id, stream_kind, contract_id, event_type, ledger, ledger_closed_at, tx_hash, amount_stroops, to_muxed_id, raw_payload)
         VALUES
           ('ev-a-1', $1, 'SAC_TOKEN', $3, 'transfer', 1005, now(), $4, $5::numeric, $6::numeric, '{}'::jsonb),
           ('ev-a-2', $1, 'SAC_TOKEN', $3, 'transfer', 1006, now(), $4, 5000000, NULL, '{}'::jsonb),
           ('ev-b-1', $2, 'SAC_TOKEN', $3, 'transfer', 1007, now(), $4, 1234567, 42, '{}'::jsonb)`,
        [vaultA.vaultId, vaultB.vaultId, SAC_CONTRACT, 'aa'.repeat(32), hugeStroops, u64Max],
      );
      await fx.pool.query(
        `INSERT INTO deposits (deposit_id, event_id, vault_id, sac_contract_id, classification, customer_id, to_muxed_id, amount_stroops, status, ledger, tx_hash)
         VALUES
           ($1, 'ev-a-1', $4, $6, 'ATTRIBUTED', $7, $8::numeric, $9::numeric, 'CONFIRMED', 1005, $10),
           ($2, 'ev-a-2', $4, $6, 'UNATTRIBUTED_NO_MUXED_ID', NULL, NULL, 5000000, 'QUARANTINED', 1006, $10),
           ($3, 'ev-b-1', $5, $6, 'ATTRIBUTED', $11, 42, 1234567, 'CONFIRMED', 1007, $10)`,
        [
          depAId,
          depAQuarId,
          depBId,
          vaultA.vaultId,
          vaultB.vaultId,
          SAC_CONTRACT,
          custAId,
          u64Max,
          hugeStroops,
          'aa'.repeat(32),
          custBId,
        ],
      );
      await fx.pool.query(
        `INSERT INTO sweep_batches (sweep_batch_id, vault_id, sac_contract_id, destination_address, expected_nonce, sweep_id, amount_stroops, is_rescue, state, tx_hash)
         VALUES
           ($1, $3, $5, $6, 0, $7, $9::numeric, FALSE, 'CONFIRMED', $8),
           ($2, $4, $5, $6, 0, $10, 1234567, FALSE, 'CONFIRMED', $8)`,
        [
          batchAId,
          batchBId,
          vaultA.vaultId,
          vaultB.vaultId,
          SAC_CONTRACT,
          vaultA.destinationAddress,
          'bb'.repeat(32),
          'cc'.repeat(32),
          hugeStroops,
          'dd'.repeat(32),
        ],
      );
      await fx.pool.query(
        `INSERT INTO sweep_batch_deposits (sweep_batch_id, deposit_id, amount_stroops)
         VALUES ($1, $2, $3::numeric)`,
        [batchAId, depAId, hugeStroops],
      );
      await fx.pool.query(
        `INSERT INTO sweep_attempts (attempt_id, sweep_batch_id, vault_id, phase, outcome, rpc_provider_id, tx_hash)
         VALUES ($1, $2, $3, 'POLL', 'CONFIRMED', 'primary', $4)`,
        [crypto.randomUUID(), batchAId, vaultA.vaultId, 'cc'.repeat(32)],
      );

      // Verify BigInt exactness & deposit/settlement queries for Tenant A
      const depAResp = await apiFetch(fx.handle.baseUrl, `/v1/deposits/${depAId}`, {
        apiKey: keyA.plaintextKey,
      });
      assert.equal(depAResp.status, 200);
      const depA = depAResp.body['deposit'] as Record<string, string>;
      assert.equal(depA['toMuxedId'], u64Max);
      assert.equal(depA['amountStroops'], hugeStroops);

      const quarList = await apiFetch(fx.handle.baseUrl, '/v1/deposits?status=QUARANTINED', {
        apiKey: keyA.plaintextKey,
      });
      assert.equal(quarList.status, 200);
      assert.equal((quarList.body['items'] as unknown[]).length, 1);

      const setDetail = await apiFetch(fx.handle.baseUrl, `/v1/settlements/${batchAId}`, {
        apiKey: keyA.plaintextKey,
      });
      assert.equal(setDetail.status, 200);
      const settlement = setDetail.body['settlement'] as Record<string, unknown>;
      assert.equal(settlement['amountStroops'], hugeStroops);
      assert.equal((settlement['deposits'] as unknown[]).length, 1);
      assert.equal((settlement['attempts'] as unknown[]).length, 1);

      // Read-only settlement boundary: POST /v1/settlements -> 405
      const badPostSettlement = await apiFetch(fx.handle.baseUrl, '/v1/settlements', {
        method: 'POST',
        apiKey: keyA.plaintextKey,
        body: { vaultId: vaultA.vaultId },
      });
      assert.equal(badPostSettlement.status, 405);

      // Vault health: Vault A has MATCH recon -> HEALTHY; Vault B has missing recon -> DEGRADED (never HEALTHY!)
      const healthA = await apiFetch(fx.handle.baseUrl, `/v1/vaults/${vaultA.vaultId}/health`, {
        apiKey: keyA.plaintextKey,
      });
      assert.equal(healthA.status, 200);
      assert.equal((healthA.body['vault'] as Record<string, unknown>)['operationalStatus'], 'HEALTHY');

      const healthB = await apiFetch(fx.handle.baseUrl, `/v1/vaults/${vaultB.vaultId}/health`, {
        apiKey: keyB.plaintextKey,
      });
      assert.equal(healthB.status, 200);
      assert.equal((healthB.body['vault'] as Record<string, unknown>)['operationalStatus'], 'DEGRADED');

      // ADVERSARIAL CROSS-TENANT ISOLATION: Tenant A cannot access ANY Tenant B resource (all 404)
      for (const forbiddenRoute of [
        `/v1/customers/${custBId}`,
        `/v1/customers/${custBId}/deposit-address`,
        `/v1/deposits/${depBId}`,
        `/v1/settlements/${batchBId}`,
        `/v1/vaults/${vaultB.vaultId}/health`,
      ]) {
        const res = await apiFetch(fx.handle.baseUrl, forbiddenRoute, {
          apiKey: keyA.plaintextKey,
        });
        assert.equal(res.status, 404, `Expected 404 on cross-tenant GET ${forbiddenRoute}`);
      }

      // Tenant A cannot provision a customer against Tenant B's vault or revoke Tenant B's API key
      const crossProv = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
        method: 'POST',
        apiKey: keyA.plaintextKey,
        body: { externalRef: 'steal-vault-b', vaultId: vaultB.vaultId },
      });
      assert.equal(crossProv.status, 404);

      const crossRevoke = await apiFetch(
        fx.handle.baseUrl,
        `/v1/api-keys/${recB.keyId}/revoke`,
        { method: 'POST', apiKey: keyA.plaintextKey, body: { reason: 'hijack' } },
      );
      assert.equal(crossRevoke.status, 404);

      // Tenant A lists never include Tenant B items
      const listDepsA = await apiFetch(fx.handle.baseUrl, '/v1/deposits', {
        apiKey: keyA.plaintextKey,
      });
      const depAIds = (listDepsA.body['items'] as Array<{ depositId: string }>).map(
        (d) => d.depositId,
      );
      assert.equal(depAIds.includes(depBId), false);
      assert.equal(recA.tenantId, tenantA.tenantId);
    } finally {
      await fx.cleanup();
    }
  });

  it('enforces authN, RBAC scopes, immediate key rotation/revocation, body limits, rate limits, and zero secret leakage in logs', async () => {
    const fx = await createServerFixture({
      maxBodyBytes: 1_024,
      rateLimitMax: 25,
      rateLimitWindowMs: 60_000,
    });
    const issuedPlaintextKeys: string[] = [];
    try {
      const { vaultId } = await seedVault(fx.pool, {
        tenantId: DEFAULT_SELF_HOSTED_TENANT_ID,
        contractId: VAULT_A_CONTRACT,
      });

      const readerKey = generateApiKey(TEST_PEPPER);
      const opKey = generateApiKey(TEST_PEPPER);
      const expiredKey = generateApiKey(TEST_PEPPER);
      issuedPlaintextKeys.push(readerKey.plaintextKey, opKey.plaintextKey, expiredKey.plaintextKey);

      const readerRec = await insertApiKeyRecord(fx.pool, {
        tenantId: DEFAULT_SELF_HOSTED_TENANT_ID,
        keyPrefix: readerKey.keyPrefix,
        keyHash: readerKey.keyHash,
        role: 'reader',
      });
      await insertApiKeyRecord(fx.pool, {
        tenantId: DEFAULT_SELF_HOSTED_TENANT_ID,
        keyPrefix: opKey.keyPrefix,
        keyHash: opKey.keyHash,
        role: 'operator',
      });
      await insertApiKeyRecord(fx.pool, {
        tenantId: DEFAULT_SELF_HOSTED_TENANT_ID,
        keyPrefix: expiredKey.keyPrefix,
        keyHash: expiredKey.keyHash,
        role: 'reader',
        expiresAt: new Date(Date.now() - 60_000),
      });

      // Verify plaintext key is NEVER stored in PostgreSQL
      const dbKeys = await fx.pool.query<{ key_hash: string }>(
        'SELECT key_hash FROM api_keys',
      );
      for (const row of dbKeys.rows) {
        assert.equal(row.key_hash.includes('wflow_k_'), false);
        assert.equal(row.key_hash.length, 64);
      }

      // 1. Missing, invalid, and expired credentials -> 401
      assert.equal((await apiFetch(fx.handle.baseUrl, '/v1/customers')).status, 401);
      assert.equal(
        (await apiFetch(fx.handle.baseUrl, '/v1/customers', { apiKey: 'wflow_k_deadbeef0000_invalidinvalidinvalidinvalidinvalid' })).status,
        401,
      );
      const expRes = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
        apiKey: expiredKey.plaintextKey,
      });
      assert.equal(expRes.status, 401);
      assert.equal((expRes.body['error'] as Record<string, string>)['code'], 'API_KEY_EXPIRED');

      // 2. RBAC scope enforcement: reader cannot create customers or manage API keys (403)
      const readerPost = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
        method: 'POST',
        apiKey: readerKey.plaintextKey,
        body: { externalRef: 'forbidden-write', vaultId },
      });
      assert.equal(readerPost.status, 403);
      assert.equal((readerPost.body['error'] as Record<string, string>)['code'], 'INSUFFICIENT_SCOPE');

      const readerRotate = await apiFetch(fx.handle.baseUrl, '/v1/api-keys/rotate', {
        method: 'POST',
        apiKey: readerKey.plaintextKey,
        body: {},
      });
      assert.equal(readerRotate.status, 403);

      // 3. Immediate key revocation
      const revRes = await apiFetch(
        fx.handle.baseUrl,
        `/v1/api-keys/${readerRec.keyId}/revoke`,
        { method: 'POST', apiKey: opKey.plaintextKey, body: { reason: 'compromised_laptop' } },
      );
      assert.equal(revRes.status, 200);
      assert.equal(revRes.body['status'], 'REVOKED');

      const revokedAttempt = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
        apiKey: readerKey.plaintextKey,
      });
      assert.equal(revokedAttempt.status, 401);
      assert.equal((revokedAttempt.body['error'] as Record<string, string>)['code'], 'API_KEY_REVOKED');

      // 4. Key rotation: returns new plaintext key once, revokes previous key immediately
      const rotRes = await apiFetch(fx.handle.baseUrl, '/v1/api-keys/rotate', {
        method: 'POST',
        apiKey: opKey.plaintextKey,
        body: { revokePrevious: true, label: 'rotated-op' },
      });
      assert.equal(rotRes.status, 201);
      const newOpPlaintext = rotRes.body['apiKey'] as string;
      assert.ok(newOpPlaintext.startsWith('wflow_k_'));
      issuedPlaintextKeys.push(newOpPlaintext);

      // Old operator key is now rejected (401), new operator key succeeds (200)
      assert.equal(
        (await apiFetch(fx.handle.baseUrl, '/v1/customers', { apiKey: opKey.plaintextKey })).status,
        401,
      );
      assert.equal(
        (await apiFetch(fx.handle.baseUrl, '/v1/customers', { apiKey: newOpPlaintext })).status,
        200,
      );

      // 5. Validation & abuse controls: malformed JSON (400), extra fields (400), invalid UUID (400), oversized payload (413)
      const badJson = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
        method: 'POST',
        apiKey: newOpPlaintext,
        headers: { 'content-type': 'application/json' },
        rawBody: '{bad-json',
      });
      assert.equal(badJson.status, 400);

      const extraField = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
        method: 'POST',
        apiKey: newOpPlaintext,
        body: { externalRef: 'ok', tenantId: 'attacker-injected' },
      });
      assert.equal(extraField.status, 400);

      const badUuid = await apiFetch(fx.handle.baseUrl, '/v1/customers/not-a-uuid', {
        apiKey: newOpPlaintext,
      });
      assert.equal(badUuid.status, 400);

      const oversized = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
        method: 'POST',
        apiKey: newOpPlaintext,
        body: { externalRef: 'x'.repeat(2_000) },
      });
      assert.equal(oversized.status, 413);

      // 6. Rate limiting -> 429 with Retry-After header
      let hit429 = false;
      for (let i = 0; i < 30; i += 1) {
        const r = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
          apiKey: newOpPlaintext,
        });
        if (r.status === 429) {
          hit429 = true;
          assert.ok(r.headers.get('retry-after') !== null);
          break;
        }
      }
      assert.equal(hit429, true, 'Expected rate limiter to trigger HTTP 429');

      // 7. Zero secret leakage in structured logs
      const allLogs = fx.logLines.join('\n');
      assert.ok(allLogs.length > 0);
      assert.equal(allLogs.includes(TEST_PEPPER), false, 'Pepper must never appear in logs');
      assert.equal(allLogs.includes('Bearer '), false, 'Authorization header must never appear in logs');
      for (const secretKey of issuedPlaintextKeys) {
        assert.equal(
          allLogs.includes(secretKey),
          false,
          'Plaintext API key must never appear in logs',
        );
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('rejects suspended tenant credentials (401) and performs graceful shutdown cleanly', async () => {
    const fx = await createServerFixture();
    try {
      const tenant = await createTenant(fx.pool, { slug: 'tenant-suspend', name: 'Suspend Co' });
      const key = generateApiKey(TEST_PEPPER);
      await insertApiKeyRecord(fx.pool, {
        tenantId: tenant.tenantId,
        keyPrefix: key.keyPrefix,
        keyHash: key.keyHash,
        role: 'reader',
      });

      assert.equal(
        (await apiFetch(fx.handle.baseUrl, '/v1/customers', { apiKey: key.plaintextKey })).status,
        200,
      );

      await fx.pool.query(
        "UPDATE tenants SET status = 'SUSPENDED' WHERE tenant_id = $1",
        [tenant.tenantId],
      );
      const suspended = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
        apiKey: key.plaintextKey,
      });
      assert.equal(suspended.status, 401);
      assert.equal((suspended.body['error'] as Record<string, string>)['code'], 'TENANT_SUSPENDED');

      const shutdownRes = await fx.handle.shutdown('SIGTERM');
      assert.equal(shutdownRes.serverClosed, true);
      assert.equal(shutdownRes.timedOut, false);
      assert.equal(shutdownRes.exitCode, 0);

      await assert.rejects(() => fetch(`${fx.handle.baseUrl}/health/live`));
    } finally {
      await fx.cleanup();
    }
  });

  it('B-01: resists X-Forwarded-For spoofing, malformed headers, and untrusted proxy peers', async () => {
    const fx = await createServerFixture({
      trustTlsProxy: true,
      trustedProxyHops: 1,
      trustedProxyIps: ['127.0.0.1'],
      rateLimitMax: 20,
      unauthRateLimitMax: 3,
      ipRateLimitMax: 100,
    });
    try {
      // Attacker rotates spoofed leftmost IP while trusted proxy appends real client 203.0.113.42
      for (let i = 1; i <= 3; i += 1) {
        const res = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
          headers: { 'x-forwarded-for': `198.18.0.${i}, 203.0.113.42` },
        });
        assert.equal(res.status, 401);
      }
      // 4th attempt MUST be rate-limited despite rotating spoofed leftmost IP
      const blocked = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
        headers: { 'x-forwarded-for': '198.18.0.99, 203.0.113.42' },
      });
      assert.equal(blocked.status, 429);
      assert.ok(blocked.headers.get('retry-after') !== null);

      // Unrelated client behind the same trusted proxy is NOT affected
      const otherClient = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
        headers: { 'x-forwarded-for': '203.0.113.99' },
      });
      assert.equal(otherClient.status, 401);

      // Malformed non-IP XFF falls back fail-closed to peer IP (127.0.0.1)
      for (let i = 1; i <= 3; i += 1) {
        const res = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
          headers: { 'x-forwarded-for': `evil-spoof-${i}` },
        });
        assert.equal(res.status, 401);
      }
      const blockedMalformed = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
        headers: { 'x-forwarded-for': 'evil-spoof-999' },
      });
      assert.equal(blockedMalformed.status, 429);
    } finally {
      await fx.cleanup();
    }

    // Untrusted direct peer (127.0.0.1 NOT in trustedProxyIps) must ignore XFF completely
    const fxUntrusted = await createServerFixture({
      trustTlsProxy: true,
      trustedProxyHops: 1,
      trustedProxyIps: ['10.0.0.99'],
      rateLimitMax: 20,
      unauthRateLimitMax: 3,
      ipRateLimitMax: 100,
    });
    try {
      for (let i = 1; i <= 3; i += 1) {
        const res = await apiFetch(fxUntrusted.handle.baseUrl, '/v1/customers', {
          headers: { 'x-forwarded-for': `203.0.113.${i}` },
        });
        assert.equal(res.status, 401);
      }
      // Rotating XFF cannot bypass because 127.0.0.1 is untrusted and maps to peer IP
      const blocked = await apiFetch(fxUntrusted.handle.baseUrl, '/v1/customers', {
        headers: { 'x-forwarded-for': '203.0.113.250' },
      });
      assert.equal(blocked.status, 429);
    } finally {
      await fxUntrusted.cleanup();
    }

    // Empty allowlist at runtime MUST also fail closed to direct peer IP (never accept XFF)
    const fxEmptyAllowlist = await createServerFixture({
      trustTlsProxy: true,
      trustedProxyHops: 1,
      trustedProxyIps: [],
      rateLimitMax: 20,
      unauthRateLimitMax: 3,
      ipRateLimitMax: 100,
    });
    try {
      for (let i = 1; i <= 3; i += 1) {
        const res = await apiFetch(fxEmptyAllowlist.handle.baseUrl, '/v1/customers', {
          headers: { 'x-forwarded-for': `203.0.113.${i}` },
        });
        assert.equal(res.status, 401);
      }
      const blocked = await apiFetch(fxEmptyAllowlist.handle.baseUrl, '/v1/customers', {
        headers: { 'x-forwarded-for': '203.0.113.251' },
      });
      assert.equal(blocked.status, 429);
    } finally {
      await fxEmptyAllowlist.cleanup();
    }
  });

  it('B-02: isolates rate-limiter buckets so unauthenticated IP floods cannot evict API-key buckets', async () => {
    const apiKeyRateLimiter = new ControlPlaneRateLimiter({
      maxRequests: 2,
      windowMs: 60_000,
      maxBuckets: 10,
    });
    const unauthRateLimiter = new ControlPlaneRateLimiter({
      maxRequests: 5,
      windowMs: 60_000,
      maxBuckets: 8,
    });
    const ipRateLimiter = new ControlPlaneRateLimiter({
      maxRequests: 50,
      windowMs: 60_000,
      maxBuckets: 10,
    });

    const fx = await createServerFixture(
      {
        trustTlsProxy: true,
        trustedProxyHops: 1,
        trustedProxyIps: ['127.0.0.1'],
        rateLimitMax: 2,
        unauthRateLimitMax: 5,
        ipRateLimitMax: 50,
      },
      { apiKeyRateLimiter, unauthRateLimiter, ipRateLimiter },
    );
    try {
      const tenantA = await createTenant(fx.pool, { slug: 'b02-tenant-a', name: 'B02 Tenant A' });
      const keyA = generateApiKey(TEST_PEPPER);
      const keyARec = await insertApiKeyRecord(fx.pool, {
        tenantId: tenantA.tenantId,
        keyPrefix: keyA.keyPrefix,
        keyHash: keyA.keyHash,
        role: 'reader',
      });

      // Exhaust Tenant A's API key bucket (2 allowed -> 3rd returns 429)
      assert.equal(
        (await apiFetch(fx.handle.baseUrl, '/v1/customers', {
          apiKey: keyA.plaintextKey,
          headers: { 'x-forwarded-for': '203.0.113.10' },
        })).status,
        200,
      );
      assert.equal(
        (await apiFetch(fx.handle.baseUrl, '/v1/customers', {
          apiKey: keyA.plaintextKey,
          headers: { 'x-forwarded-for': '203.0.113.10' },
        })).status,
        200,
      );
      assert.equal(
        (await apiFetch(fx.handle.baseUrl, '/v1/customers', {
          apiKey: keyA.plaintextKey,
          headers: { 'x-forwarded-for': '203.0.113.10' },
        })).status,
        429,
      );
      assert.equal(apiKeyRateLimiter.hasBucket(`key:${keyARec.keyId}`), true);

      // Spray 20 distinct unauthenticated IPs (> unauthRateLimiter maxBuckets=8)
      for (let i = 1; i <= 20; i += 1) {
        const res = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
          headers: { 'x-forwarded-for': `198.51.100.${i}` },
        });
        assert.equal(res.status, 401);
      }
      assert.ok(unauthRateLimiter.bucketCount <= 8, 'unauthRateLimiter must stay memory-bounded');

      // Authenticated API-key bucket MUST survive untouched and remain rate-limited (429)
      assert.equal(apiKeyRateLimiter.hasBucket(`key:${keyARec.keyId}`), true);
      assert.equal(apiKeyRateLimiter.bucketCount, 1);
      const stillLimited = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
        apiKey: keyA.plaintextKey,
        headers: { 'x-forwarded-for': '203.0.113.10' },
      });
      assert.equal(stillLimited.status, 429);
    } finally {
      await fx.cleanup();
    }
  });

  it('B-03: prevents unauthenticated floods and noisy tenants from starving unrelated tenants on shared NAT while bounding abuse', async () => {
    const fx = await createServerFixture({
      trustTlsProxy: false,
      rateLimitMax: 3,
      ipRateLimitMax: 9,
      unauthRateLimitMax: 3,
    });
    try {
      const makeTenantKey = async (slug: string) => {
        const t = await createTenant(fx.pool, { slug, name: slug });
        const k = generateApiKey(TEST_PEPPER);
        await insertApiKeyRecord(fx.pool, {
          tenantId: t.tenantId,
          keyPrefix: k.keyPrefix,
          keyHash: k.keyHash,
          role: 'reader',
        });
        return k.plaintextKey;
      };

      const keyA = await makeTenantKey('b03-tenant-a');
      const keyB = await makeTenantKey('b03-tenant-b');
      const keyC = await makeTenantKey('b03-tenant-c');
      const keyD = await makeTenantKey('b03-tenant-d');

      // 1. Exhaust unauthenticated missing-header limit from shared IP (127.0.0.1)
      for (let i = 0; i < 3; i += 1) {
        assert.equal((await apiFetch(fx.handle.baseUrl, '/v1/customers')).status, 401);
      }
      assert.equal((await apiFetch(fx.handle.baseUrl, '/v1/customers')).status, 429);

      // Authenticated Tenant B on the EXACT same IP MUST still succeed (no starvation!)
      assert.equal(
        (await apiFetch(fx.handle.baseUrl, '/v1/customers', { apiKey: keyB })).status,
        200,
      );

      // 2. Noisy Tenant A exhausts its key limit (3) and hammers 10 extra rejected requests
      for (let i = 0; i < 3; i += 1) {
        assert.equal(
          (await apiFetch(fx.handle.baseUrl, '/v1/customers', { apiKey: keyA })).status,
          200,
        );
      }
      for (let i = 0; i < 10; i += 1) {
        const rej = await apiFetch(fx.handle.baseUrl, '/v1/customers', { apiKey: keyA });
        assert.equal(rej.status, 429);
      }

      // Tenant B (2 remaining) and Tenant C (3 remaining) on the same shared NAT MUST still succeed
      for (let i = 0; i < 2; i += 1) {
        assert.equal(
          (await apiFetch(fx.handle.baseUrl, '/v1/customers', { apiKey: keyB })).status,
          200,
        );
      }
      for (let i = 0; i < 3; i += 1) {
        assert.equal(
          (await apiFetch(fx.handle.baseUrl, '/v1/customers', { apiKey: keyC })).status,
          200,
        );
      }

      // 3. Aggregate shared-NAT ceiling (ipRateLimitMax=9) now reached (A:3 + B:3 + C:3 = 9);
      //    Tenant D's call from the same shared IP is bounded with 429 to protect against abuse
      const sharedCeiling = await apiFetch(fx.handle.baseUrl, '/v1/customers', { apiKey: keyD });
      assert.equal(sharedCeiling.status, 429);
      assert.equal(
        (sharedCeiling.body['error'] as Record<string, string>)['message'],
        'Shared IP rate limit exceeded',
      );
    } finally {
      await fx.cleanup();
    }

    // 4. Credential-stuffing (syntactically valid fake Bearer tokens) triggers 429 cooldown
    const fxAuthFail = await createServerFixture({
      trustTlsProxy: false,
      rateLimitMax: 20,
      ipRateLimitMax: 100,
      unauthRateLimitMax: 3,
    });
    try {
      for (let i = 0; i < 3; i += 1) {
        const res = await apiFetch(fxAuthFail.handle.baseUrl, '/v1/customers', {
          apiKey: `wflow_k_deadbeef000${i}_invalidinvalidinvalidinvalidinvalid`,
        });
        assert.equal(res.status, 401);
      }
      const throttled = await apiFetch(fxAuthFail.handle.baseUrl, '/v1/customers', {
        apiKey: 'wflow_k_deadbeef0009_invalidinvalidinvalidinvalidinvalid',
      });
      assert.equal(throttled.status, 429);
    } finally {
      await fxAuthFail.cleanup();
    }
  });

  it('REV-02: enforces bounded synchronous per-IP in-flight auth concurrency before DB calls and cleans up exception-safely', async () => {
    const inFlightAuthLimiter = new InFlightAuthLimiter({
      maxConcurrentPerIp: 3,
      maxTrackedIps: 100,
    });
    const fx = await createServerFixture(
      {
        trustTlsProxy: false,
        rateLimitMax: 100,
        ipRateLimitMax: 500,
        unauthRateLimitMax: 100,
      },
      { inFlightAuthLimiter },
    );
    try {
      const tenant = await createTenant(fx.pool, { slug: 'rev02-tenant', name: 'REV02 Tenant' });
      const validKey = generateApiKey(TEST_PEPPER);
      await insertApiKeyRecord(fx.pool, {
        tenantId: tenant.tenantId,
        keyPrefix: validKey.keyPrefix,
        keyHash: validKey.keyHash,
        role: 'reader',
      });

      // Intercept pool.query for api_keys lookups so we can deterministically hold 3 concurrent
      // DB auth queries open while 7 excess concurrent fake-Bearer requests arrive and get 429.
      const originalQuery = fx.pool.query.bind(fx.pool);
      let inFlightDbAuth = 0;
      let peakDbAuth = 0;
      let totalDbAuthCalls = 0;
      let forceDbThrow = false;
      let releaseAuthBarrier!: () => void;
      const authBarrier = new Promise<void>((r) => {
        releaseAuthBarrier = r;
      });
      let signalThreeInDb!: () => void;
      const threeInDb = new Promise<void>((r) => {
        signalThreeInDb = r;
      });
      let gateActive = true;

      (fx.pool as unknown as { query: (...args: unknown[]) => Promise<unknown> }).query = async (
        ...args: unknown[]
      ) => {
        const sql = typeof args[0] === 'string' ? args[0] : '';
        if (sql.includes('FROM api_keys')) {
          totalDbAuthCalls += 1;
          inFlightDbAuth += 1;
          if (inFlightDbAuth > peakDbAuth) peakDbAuth = inFlightDbAuth;
          try {
            if (forceDbThrow) {
              throw new Error('SIMULATED_AUTH_DB_FAILURE');
            }
            if (gateActive) {
              if (inFlightDbAuth === 3) {
                signalThreeInDb();
              }
              await authBarrier;
            }
            return await (originalQuery as (...a: unknown[]) => Promise<unknown>)(...args);
          } finally {
            inFlightDbAuth -= 1;
          }
        }
        return await (originalQuery as (...a: unknown[]) => Promise<unknown>)(...args);
      };

      try {
        // Launch 3 requests first to saturate the in-flight auth slots deterministically
        const firstThreePromises = Array.from({ length: 3 }, (_, i) =>
          apiFetch(fx.handle.baseUrl, '/v1/customers', {
            apiKey: `wflow_k_deadbeef000${i}_invalidinvalidinvalidinvalidinvalid`,
          }),
        );
        await threeInDb;
        assert.equal(inFlightAuthLimiter.getInFlightCount('127.0.0.1'), 3);

        // Now fire 7 more concurrent syntactically valid fake Bearer requests while the 3 DB lookups
        // are still in flight -> ALL 7 MUST be rejected with 429 BEFORE touching PostgreSQL!
        const excessSeven = await Promise.all(
          Array.from({ length: 7 }, (_, i) =>
            apiFetch(fx.handle.baseUrl, '/v1/customers', {
              apiKey: `wflow_k_deadbeef001${i}_invalidinvalidinvalidinvalidinvalid`,
            }),
          ),
        );
        for (const res of excessSeven) {
          assert.equal(res.status, 429);
          assert.equal(res.headers.get('retry-after'), '1');
        }
        assert.equal(peakDbAuth, 3, 'DB auth queries must NEVER exceed maxConcurrentPerIp=3');
        assert.equal(totalDbAuthCalls, 3, 'Excess 7 concurrent requests must NOT query PostgreSQL');

        // Release the 3 held DB auth lookups -> all 3 return 401 and release their in-flight slots
        gateActive = false;
        releaseAuthBarrier();
        const firstThree = await Promise.all(firstThreePromises);
        for (const res of firstThree) {
          assert.equal(res.status, 401);
        }
        assert.equal(inFlightAuthLimiter.trackedIpCount, 0);
        assert.equal(inFlightAuthLimiter.getInFlightCount('127.0.0.1'), 0);

        // Verify exception-safe cleanup when DB throws unexpectedly during auth (500 -> count returns to 0)
        forceDbThrow = true;
        const dbErrRes = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
          apiKey: validKey.plaintextKey,
        });
        assert.equal(dbErrRes.status, 500);
        assert.equal(inFlightAuthLimiter.trackedIpCount, 0);

        // Restore normal DB -> valid authenticated request succeeds cleanly and releases slot
        forceDbThrow = false;
        const okRes = await apiFetch(fx.handle.baseUrl, '/v1/customers', {
          apiKey: validKey.plaintextKey,
        });
        assert.equal(okRes.status, 200);
        assert.equal(inFlightAuthLimiter.trackedIpCount, 0);
      } finally {
        (fx.pool as unknown as { query: typeof fx.pool.query }).query = originalQuery;
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('Phase 5: GET /v1/summary enforces auth, scopes, tenant isolation, per-asset exact precision, and fail-closed timeout handling', async () => {
    const fx = await createServerFixture();
    try {
      const secondSac = parseContractId('CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA');

      // 1. Unauthenticated request rejected (401)
      const unauth = await apiFetch(fx.handle.baseUrl, '/v1/summary');
      assert.equal(unauth.status, 401);

      // Setup Tenant A, Tenant B, and Empty Tenant C
      const tenantA = await createTenant(fx.pool, { slug: 'sum-tenant-a', name: 'Summary A' });
      const tenantB = await createTenant(fx.pool, { slug: 'sum-tenant-b', name: 'Summary B' });
      const tenantC = await createTenant(fx.pool, { slug: 'sum-tenant-c', name: 'Summary C Empty' });

      const keyAReader = generateApiKey(TEST_PEPPER);
      await insertApiKeyRecord(fx.pool, {
        tenantId: tenantA.tenantId,
        keyPrefix: keyAReader.keyPrefix,
        keyHash: keyAReader.keyHash,
        role: 'reader',
      });

      const keyAMissingScope = generateApiKey(TEST_PEPPER);
      await insertApiKeyRecord(fx.pool, {
        tenantId: tenantA.tenantId,
        keyPrefix: keyAMissingScope.keyPrefix,
        keyHash: keyAMissingScope.keyHash,
        role: 'reader',
        scopes: ['deposits:read', 'settlements:read'], // Missing vaults:read
      });

      const keyBReader = generateApiKey(TEST_PEPPER);
      await insertApiKeyRecord(fx.pool, {
        tenantId: tenantB.tenantId,
        keyPrefix: keyBReader.keyPrefix,
        keyHash: keyBReader.keyHash,
        role: 'reader',
      });

      const keyCEmpty = generateApiKey(TEST_PEPPER);
      await insertApiKeyRecord(fx.pool, {
        tenantId: tenantC.tenantId,
        keyPrefix: keyCEmpty.keyPrefix,
        keyHash: keyCEmpty.keyHash,
        role: 'reader',
      });

      // 2. Missing required scope rejected (403)
      const missingScope = await apiFetch(fx.handle.baseUrl, '/v1/summary', {
        apiKey: keyAMissingScope.plaintextKey,
      });
      assert.equal(missingScope.status, 403);

      // 3. Invalid method (405) and unexpected query params like tenantId (400) rejected
      const badMethod = await apiFetch(fx.handle.baseUrl, '/v1/summary', {
        method: 'POST',
        apiKey: keyAReader.plaintextKey,
      });
      assert.equal(badMethod.status, 405);

      const badQuery = await apiFetch(
        fx.handle.baseUrl,
        `/v1/summary?tenantId=${tenantB.tenantId}`,
        { apiKey: keyAReader.plaintextKey },
      );
      assert.equal(badQuery.status, 400);

      // 4. Empty tenant returns accurate zero/empty arrays
      const emptyRes = await apiFetch(fx.handle.baseUrl, '/v1/summary', {
        apiKey: keyCEmpty.plaintextKey,
      });
      assert.equal(emptyRes.status, 200);
      const emptySummary = emptyRes.body['summary'] as {
        tenantId: string;
        vaults: unknown[];
        assets: unknown[];
      };
      assert.equal(emptySummary.tenantId, tenantC.tenantId);
      assert.deepEqual(emptySummary.vaults, []);
      assert.deepEqual(emptySummary.assets, []);

      // Seed Tenant A vault + 2 distinct assets + exact large i128 amounts + quarantined + pending/failed/rescue batches
      const vaultA = await seedVault(fx.pool, {
        tenantId: tenantA.tenantId,
        contractId: VAULT_A_CONTRACT,
      });
      await fx.pool.query(
        `INSERT INTO vault_tokens (id, vault_id, sac_contract_id, asset_descriptor, onboarding_ledger, max_single_sweep, window_ledgers, window_limit, sweep_enabled, index_enabled)
         VALUES ($1, $2, $3, 'USDC:TESTNET', 1000, 1000000000000000000000, 17280, 10000000000000000000000, TRUE, TRUE)`,
        [crypto.randomUUID(), vaultA.vaultId, secondSac],
      );

      // Tenant B vault + deposit (must NEVER leak into Tenant A summary)
      const vaultB = await seedVault(fx.pool, {
        tenantId: tenantB.tenantId,
        contractId: VAULT_B_CONTRACT,
      });

      const largeAmt1 = '100000000000000000001'; // > Number.MAX_SAFE_INTEGER
      const largeAmt2 = '200000000000000000002';
      const largeSum = '300000000000000000003';
      const quarantinedAmt = '50000000';
      const asset2Amt = '77777777';

      const insertDep = async (p: {
        vaultId: string;
        sac: string;
        classification: string;
        status: string;
        amount: string;
        ledger: number;
      }) => {
        const depId = crypto.randomUUID();
        const evId = `000000${p.ledger}-${crypto.randomUUID().slice(0, 8)}`;
        const txHash = crypto.randomBytes(32).toString('hex');
        await fx.pool.query(
          `INSERT INTO chain_events (event_id, vault_id, stream_kind, contract_id, event_type, ledger, ledger_closed_at, tx_hash, amount_stroops, raw_payload)
           VALUES ($1, $2, 'SAC_TOKEN', $3, 'transfer', $4, now(), $5, $6::numeric, '{}'::jsonb)`,
          [evId, p.vaultId, p.sac, p.ledger, txHash, p.amount],
        );
        await fx.pool.query(
          `INSERT INTO deposits (
             deposit_id, event_id, vault_id, sac_contract_id, classification,
             amount_stroops, status, ledger, tx_hash
           ) VALUES ($1, $2, $3, $4, $5, $6::numeric, $7, $8, $9)`,
          [depId, evId, p.vaultId, p.sac, p.classification, p.amount, p.status, p.ledger, txHash],
        );
      };

      // Tenant A: 2 attributed deposits on SAC_CONTRACT (1 SWEPT, 1 CONFIRMED), 1 QUARANTINED on SAC_CONTRACT, 1 attributed on secondSac
      await insertDep({
        vaultId: vaultA.vaultId,
        sac: SAC_CONTRACT,
        classification: 'ATTRIBUTED',
        status: 'SWEPT',
        amount: largeAmt1,
        ledger: 1001,
      });
      await insertDep({
        vaultId: vaultA.vaultId,
        sac: SAC_CONTRACT,
        classification: 'ATTRIBUTED',
        status: 'CONFIRMED',
        amount: largeAmt2,
        ledger: 1002,
      });
      await insertDep({
        vaultId: vaultA.vaultId,
        sac: SAC_CONTRACT,
        classification: 'UNATTRIBUTED_NO_MUXED_ID',
        status: 'QUARANTINED',
        amount: quarantinedAmt,
        ledger: 1003,
      });
      await insertDep({
        vaultId: vaultA.vaultId,
        sac: secondSac,
        classification: 'ATTRIBUTED',
        status: 'CONFIRMED',
        amount: asset2Amt,
        ledger: 1004,
      });

      // Tenant B deposit
      await insertDep({
        vaultId: vaultB.vaultId,
        sac: SAC_CONTRACT,
        classification: 'ATTRIBUTED',
        status: 'SWEPT',
        amount: '999999999',
        ledger: 1005,
      });

      const insertBatch = async (p: {
        vaultId: string;
        sac: string;
        dest: string;
        nonce: number;
        amount: string;
        state: string;
        isRescue: boolean;
      }) => {
        const batchId = crypto.randomUUID();
        const sweepId = crypto.randomBytes(32).toString('hex');
        await fx.pool.query(
          `INSERT INTO sweep_batches (
             sweep_batch_id, vault_id, sac_contract_id, destination_address, expected_nonce,
             sweep_id, amount_stroops, is_rescue, state
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::numeric, $8, $9)`,
          [
            batchId,
            p.vaultId,
            p.sac,
            p.dest,
            p.nonce,
            sweepId,
            p.amount,
            p.isRescue,
            p.state,
          ],
        );
      };

      // Tenant A batches: 1 CONFIRMED normal sweep (counted), 1 SUBMITTED (excluded), 1 FAILED_TERMINAL (excluded), 1 CONFIRMED rescue (excluded)
      await insertBatch({
        vaultId: vaultA.vaultId,
        sac: SAC_CONTRACT,
        dest: vaultA.destinationAddress,
        nonce: 0,
        amount: largeAmt1,
        state: 'CONFIRMED',
        isRescue: false,
      });
      await insertBatch({
        vaultId: vaultA.vaultId,
        sac: SAC_CONTRACT,
        dest: vaultA.destinationAddress,
        nonce: 1,
        amount: '555555',
        state: 'SUBMITTED',
        isRescue: false,
      });
      await insertBatch({
        vaultId: vaultA.vaultId,
        sac: SAC_CONTRACT,
        dest: vaultA.destinationAddress,
        nonce: 2,
        amount: '666666',
        state: 'FAILED_TERMINAL',
        isRescue: false,
      });
      await insertBatch({
        vaultId: vaultA.vaultId,
        sac: SAC_CONTRACT,
        dest: vaultA.destinationAddress,
        nonce: 3,
        amount: '777777',
        state: 'CONFIRMED',
        isRescue: true,
      });
      // Tenant B confirmed batch (must never appear in Tenant A)
      await insertBatch({
        vaultId: vaultB.vaultId,
        sac: SAC_CONTRACT,
        dest: vaultB.destinationAddress,
        nonce: 0,
        amount: '888888888',
        state: 'CONFIRMED',
        isRescue: false,
      });

      // 5. Verify Tenant A summary: exact large precision, separated assets, zero Tenant B leakage
      const resA = await apiFetch(fx.handle.baseUrl, '/v1/summary', {
        apiKey: keyAReader.plaintextKey,
      });
      assert.equal(resA.status, 200);
      const sumA = resA.body['summary'] as {
        tenantId: string;
        generatedAt: string;
        vaults: Array<{ vaultId: string; contractId: string }>;
        assets: Array<{
          sacContractId: string;
          assetDescriptor: string | null;
          attributedDepositCount: string;
          attributedAmountStroops: string;
          quarantinedDepositCount: string;
          quarantinedAmountStroops: string;
          pendingSweepDepositCount: string;
          pendingSweepAmountStroops: string;
          confirmedSettlementBatchCount: string;
          confirmedSettlementAmountStroops: string;
        }>;
      };
      assert.equal(sumA.tenantId, tenantA.tenantId);
      assert.equal(sumA.vaults.length, 1);
      assert.equal(sumA.vaults[0]?.vaultId, vaultA.vaultId);
      assert.equal(sumA.assets.length, 2);

      const xlmAgg = sumA.assets.find((a) => a.sacContractId === SAC_CONTRACT);
      const usdcAgg = sumA.assets.find((a) => a.sacContractId === secondSac);
      assert.ok(xlmAgg);
      assert.ok(usdcAgg);

      assert.equal(xlmAgg.attributedDepositCount, '2');
      assert.equal(xlmAgg.attributedAmountStroops, largeSum);
      assert.equal(xlmAgg.quarantinedDepositCount, '1');
      assert.equal(xlmAgg.quarantinedAmountStroops, quarantinedAmt);
      assert.equal(xlmAgg.pendingSweepDepositCount, '1');
      assert.equal(xlmAgg.pendingSweepAmountStroops, largeAmt2);
      assert.equal(xlmAgg.confirmedSettlementBatchCount, '1');
      assert.equal(xlmAgg.confirmedSettlementAmountStroops, largeAmt1);

      assert.equal(usdcAgg.assetDescriptor, 'USDC:TESTNET');
      assert.equal(usdcAgg.attributedDepositCount, '1');
      assert.equal(usdcAgg.attributedAmountStroops, asset2Amt);
      assert.equal(usdcAgg.confirmedSettlementBatchCount, '0');
      assert.equal(usdcAgg.confirmedSettlementAmountStroops, '0');

      // 6. Verify Tenant B sees only Tenant B
      const resB = await apiFetch(fx.handle.baseUrl, '/v1/summary', {
        apiKey: keyBReader.plaintextKey,
      });
      assert.equal(resB.status, 200);
      const sumB = resB.body['summary'] as {
        vaults: Array<{ vaultId: string }>;
        assets: Array<{ attributedAmountStroops: string; confirmedSettlementAmountStroops: string }>;
      };
      assert.equal(sumB.vaults.length, 1);
      assert.equal(sumB.vaults[0]?.vaultId, vaultB.vaultId);
      assert.equal(sumB.assets.length, 1);
      assert.equal(sumB.assets[0]?.attributedAmountStroops, '999999999');
      assert.equal(sumB.assets[0]?.confirmedSettlementAmountStroops, '888888888');

      // 7. Verify PostgreSQL statement_timeout (code 57014) fails closed with HTTP 503 (never fabricated zeros)
      const originalConnect = fx.pool.connect.bind(fx.pool);
      (fx.pool as unknown as { connect: (...args: unknown[]) => unknown }).connect = (
        ...args: unknown[]
      ) => {
        if (typeof args[0] === 'function') {
          return (originalConnect as (...a: unknown[]) => unknown)(...args);
        }
        return originalConnect().then((client) => {
          const origClientQuery = client.query.bind(client);
          const origRelease = client.release.bind(client);
          (client as unknown as { query: typeof client.query }).query = ((
            sql: unknown,
            ...rest: unknown[]
          ) => {
            if (typeof sql === 'string' && sql.includes('FROM deposits d')) {
              const err = Object.assign(new Error('canceling statement due to statement timeout'), {
                code: '57014',
              });
              return Promise.reject(err);
            }
            return (origClientQuery as (...a: unknown[]) => unknown)(sql, ...rest);
          }) as typeof client.query;
          (client as unknown as { release: typeof client.release }).release = ((
            err?: Error | boolean,
          ) => {
            (client as unknown as { query: typeof client.query }).query = origClientQuery;
            (client as unknown as { release: typeof client.release }).release = origRelease;
            return origRelease(err);
          }) as typeof client.release;
          return client;
        });
      };

      try {
        const timeoutRes = await apiFetch(fx.handle.baseUrl, '/v1/summary', {
          apiKey: keyAReader.plaintextKey,
        });
        assert.equal(timeoutRes.status, 503);
        assert.equal(
          (timeoutRes.body['error'] as Record<string, string>)['code'],
          'SUMMARY_QUERY_TIMEOUT',
        );
      } finally {
        (fx.pool as unknown as { connect: typeof fx.pool.connect }).connect = originalConnect;
      }
    } finally {
      await fx.cleanup();
    }
  });
});
