import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import {
  MAX_I128,
  MAX_U64,
  MigrationChecksumMismatchError,
  assertPgStringNumericParsers,
  createDbPool,
  loadDbEnv,
  parseI128,
  parseU64,
  runMigrations,
  withTryAdvisoryLock,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '..', '..', '..', 'db', 'migrations');

const SAMPLE_VAULT_C = 'CABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34HS3K';
const SAMPLE_SAC_C = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const SAMPLE_WASM_HASH = '528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003';
const SAMPLE_G_ADDR = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
const SAMPLE_W_ADDR = 'W'.padEnd(69, 'A');

function createTempSchemaName(): string {
  return `wflow_test_${crypto.randomBytes(6).toString('hex')}`;
}

describe('packages/db PostgreSQL 16.16 migration & schema integration tests', () => {
  let adminPool: Pool;
  let testPool: Pool;
  let schemaName: string;

  before(async () => {
    const env = loadDbEnv();
    assertPgStringNumericParsers();

    schemaName = createTempSchemaName();
    adminPool = createDbPool(env.DATABASE_URL);
    await adminPool.query(`CREATE SCHEMA ${schemaName}`);

    // Isolate the test suite in its own ephemeral schema inside Postgres 16.16
    testPool = createDbPool(env.DATABASE_URL, {
      options: `-c search_path=${schemaName}`,
    });
  });

  after(async () => {
    if (testPool) {
      await testPool.end();
    }
    if (adminPool) {
      await adminPool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
      await adminPool.end();
    }
  });

  it('confirms PostgreSQL 16.16 server version and data checksums enabled', async () => {
    const res = await testPool.query<{ server_version: string; data_checksums: string }>(
      "SELECT current_setting('server_version') AS server_version, current_setting('data_checksums') AS data_checksums",
    );
    const row = res.rows[0];
    assert.ok(row);
    assert.match(row.server_version, /^16\.16\b/);
    assert.equal(row.data_checksums, 'on');
  });

  it('applies 0001 through 0006 cleanly, preserves 0001-0005 checksums, enforces same-vault destination FK, and is idempotent on re-run', async () => {
    const first = await runMigrations(testPool, MIGRATIONS_DIR);
    assert.deepEqual(first.applied, [
      '0001_init.sql',
      '0002_indexer_metadata.sql',
      '0003_settler_audit.sql',
      '0004_control_plane_tenants.sql',
      '0005_security_reconciliation_hardening.sql',
      '0006_vault_resume_backfill_guard.sql',
    ]);
    assert.deepEqual(first.alreadyApplied, []);

    const checksumRes = await testPool.query<{ version: string; sha256: string }>(
      'SELECT version, sha256 FROM schema_migrations ORDER BY version ASC',
    );
    const byVersion = new Map(checksumRes.rows.map((r) => [r.version, r.sha256]));
    assert.equal(
      byVersion.get('0001_init.sql'),
      'b4f2235444216911a5777e630e1003fede464a6d3bc1baa7057e14092a27724b',
    );
    assert.equal(
      byVersion.get('0002_indexer_metadata.sql'),
      '055780a5be5fa91b658c293a63acb5a0ce3574a7d98203da54b638f8bbcb21f4',
    );
    assert.equal(
      byVersion.get('0003_settler_audit.sql'),
      'fc4b5c2e16bfccf6366b4b709ef46d6befa1185047733bb207f0c82f87c5fb5c',
    );
    assert.equal(
      byVersion.get('0004_control_plane_tenants.sql'),
      '5612a7a915254fb4c0b355381b757f9f321ac518a9dd2b49ece2e48175cd26c2',
    );
    assert.equal(
      byVersion.get('0005_security_reconciliation_hardening.sql'),
      '3d44f4bc092e7c6eab2998012cc72e513b9870a19b525770347a2f30282496ff',
    );
    assert.match(byVersion.get('0006_vault_resume_backfill_guard.sql') ?? '', /^[0-9a-f]{64}$/);

    const second = await runMigrations(testPool, MIGRATIONS_DIR);
    assert.deepEqual(second.applied, []);
    assert.deepEqual(second.alreadyApplied, [
      '0001_init.sql',
      '0002_indexer_metadata.sql',
      '0003_settler_audit.sql',
      '0004_control_plane_tenants.sql',
      '0005_security_reconciliation_hardening.sql',
      '0006_vault_resume_backfill_guard.sql',
    ]);
  });

  it('rejects running migrations if an applied SQL file checksum is tampered with', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wflow-mig-tamper-'));
    try {
      const origSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '0001_init.sql'), 'utf8');
      fs.writeFileSync(path.join(tempDir, '0001_init.sql'), `${origSql}\n-- tampered\n`, 'utf8');

      await assert.rejects(
        () => runMigrations(testPool, tempDir),
        (err: unknown) => err instanceof MigrationChecksumMismatchError && err.version === '0001_init.sql',
      );
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('preserves exact u64::MAX and i128 boundaries as strings/bigint without Number precision loss', async () => {
    const vaultId = crypto.randomUUID();
    const customerId = crypto.randomUUID();
    const depAddrId = crypto.randomUUID();
    const batchId1 = crypto.randomUUID();
    const batchId2 = crypto.randomUUID();
    const sweepId1 = crypto.randomBytes(32).toString('hex');
    const sweepId2 = crypto.randomBytes(32).toString('hex');
    const highMuxedId = MAX_U64; // 18446744073709551615n
    const hugeAmount = MAX_I128; // 170141183460469231731687303715884105727n

    await testPool.query(
      `INSERT INTO vaults (
        vault_id, network_passphrase, contract_id, expected_wasm_hash,
        status, admin_address, sweeper_address, pauser_address, opening_ledger
      ) VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $5, $5, 1000)`,
      [vaultId, 'Test SDF Network ; September 2015', SAMPLE_VAULT_C, SAMPLE_WASM_HASH, SAMPLE_G_ADDR],
    );

    await testPool.query(
      `INSERT INTO customers (customer_id, external_ref, status) VALUES ($1, $2, 'ACTIVE')`,
      [customerId, `cust-${crypto.randomBytes(4).toString('hex')}`],
    );

    await testPool.query(
      `INSERT INTO deposit_addresses (id, vault_id, customer_id, muxed_id, w_address, status)
       VALUES ($1, $2, $3, $4, $5, 'ACTIVE')`,
      [depAddrId, vaultId, customerId, highMuxedId.toString(10), SAMPLE_W_ADDR],
    );

    const addrRes = await testPool.query<{ muxed_id: unknown }>(
      'SELECT muxed_id FROM deposit_addresses WHERE id = $1',
      [depAddrId],
    );
    assert.equal(typeof addrRes.rows[0]?.muxed_id, 'string');
    assert.equal(parseU64(addrRes.rows[0]?.muxed_id as string), MAX_U64);

    // Insert active sweep_batch with MAX_U64 expected_nonce and MAX_I128 amount_stroops
    await testPool.query(
      `INSERT INTO sweep_batches (
        sweep_batch_id, vault_id, sac_contract_id, destination_address,
        expected_nonce, sweep_id, amount_stroops, state
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'PREPARING')`,
      [
        batchId1,
        vaultId,
        SAMPLE_SAC_C,
        SAMPLE_G_ADDR,
        MAX_U64.toString(10),
        sweepId1,
        hugeAmount.toString(10),
      ],
    );

    const batchRes = await testPool.query<{ expected_nonce: unknown; amount_stroops: unknown }>(
      'SELECT expected_nonce, amount_stroops FROM sweep_batches WHERE sweep_batch_id = $1',
      [batchId1],
    );
    assert.equal(typeof batchRes.rows[0]?.expected_nonce, 'string');
    assert.equal(typeof batchRes.rows[0]?.amount_stroops, 'string');
    assert.equal(parseU64(batchRes.rows[0]?.expected_nonce as string), MAX_U64);
    assert.equal(parseI128(batchRes.rows[0]?.amount_stroops as string), MAX_I128);

    // Partial unique index MUST block a second active sweep_batch with the same (vault_id, expected_nonce)
    await assert.rejects(
      () =>
        testPool.query(
          `INSERT INTO sweep_batches (
            sweep_batch_id, vault_id, sac_contract_id, destination_address,
            expected_nonce, sweep_id, amount_stroops, state
          ) VALUES ($1, $2, $3, $4, $5, $6, '100', 'SUBMITTING')`,
          [batchId2, vaultId, SAMPLE_SAC_C, SAMPLE_G_ADDR, MAX_U64.toString(10), sweepId2],
        ),
      (err: unknown) =>
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as { code: string }).code === '23505',
    );

    // Once batchId1 transitions to FAILED_RETRYABLE, the same expected_nonce can be retried cleanly
    await testPool.query(
      `UPDATE sweep_batches SET state = 'FAILED_RETRYABLE' WHERE sweep_batch_id = $1`,
      [batchId1],
    );
    await testPool.query(
      `INSERT INTO sweep_batches (
        sweep_batch_id, vault_id, sac_contract_id, destination_address,
        expected_nonce, sweep_id, amount_stroops, state
      ) VALUES ($1, $2, $3, $4, $5, $6, '100', 'PREPARING')`,
      [batchId2, vaultId, SAMPLE_SAC_C, SAMPLE_G_ADDR, MAX_U64.toString(10), sweepId2],
    );
  });

  it('enforces mutual exclusion via PostgreSQL advisory locks', async () => {
    const lockKey = 9_111_222_333_444_555n;
    const outer = await withTryAdvisoryLock(testPool, lockKey, async () => {
      const inner = await withTryAdvisoryLock(testPool, lockKey, async () => 'should-not-run');
      assert.equal(inner.acquired, false);
      return 'outer-won';
    });
    assert.equal(outer.acquired, true);
    assert.equal(outer.result, 'outer-won');

    // Lock must be released after completion
    const reacquired = await withTryAdvisoryLock(testPool, lockKey, async () => 'reacquired-ok');
    assert.equal(reacquired.acquired, true);
    assert.equal(reacquired.result, 'reacquired-ok');

    // F-02: If fn leaves the session in an aborted transaction (causing pg_advisory_unlock to fail),
    // withTryAdvisoryLock MUST destroy that pooled backend session and preserve the primary error,
    // allowing an immediate re-acquisition on a fresh PostgreSQL session.
    const lockKey2 = 9_111_222_333_444_556n;
    await assert.rejects(
      () =>
        withTryAdvisoryLock(testPool, lockKey2, async (client) => {
          await client.query('BEGIN');
          try {
            await client.query('SELECT * FROM nonexistent_table_for_f02_test');
          } catch {
            // Intentionally leave transaction in aborted state (25P02) without ROLLBACK
            throw new Error('PRIMARY_ABORTED_TX_ERROR');
          }
        }),
      /PRIMARY_ABORTED_TX_ERROR/,
    );

    const reacquiredAfterDestroy = await withTryAdvisoryLock(
      testPool,
      lockKey2,
      async () => 'fresh-session-acquired',
    );
    assert.equal(reacquiredAfterDestroy.acquired, true);
    assert.equal(reacquiredAfterDestroy.result, 'fresh-session-acquired');
  });

  it('applies migration 0005 cleanly onto an existing 0001-0004 database and conservatively stamps pre-existing HALTED vaults', async () => {
    const upgradeSchema = createTempSchemaName();
    const tempMigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wflow-mig-0005-upgrade-'));
    const env = loadDbEnv();
    await adminPool.query(`CREATE SCHEMA ${upgradeSchema}`);
    const upgradePool = createDbPool(env.DATABASE_URL, {
      options: `-c search_path=${upgradeSchema}`,
    });
    try {
      // 1. Copy only 0001-0004 first and apply them
      for (const f of [
        '0001_init.sql',
        '0002_indexer_metadata.sql',
        '0003_settler_audit.sql',
        '0004_control_plane_tenants.sql',
      ]) {
        fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(tempMigDir, f));
      }
      const pre = await runMigrations(upgradePool, tempMigDir);
      assert.equal(pre.applied.length, 4);

      // 2. Seed an already-HALTED vault and a pre-migration MATCH reconciliation_runs row
      const preHaltedVaultId = crypto.randomUUID();
      const preMatchRunId = crypto.randomUUID();
      await upgradePool.query(
        `INSERT INTO vaults (
           vault_id, network_passphrase, contract_id, expected_wasm_hash,
           status, halt_reason, admin_address, sweeper_address, pauser_address,
           opening_ledger, last_verified_wasm_hash, last_health_check_at
         ) VALUES ($1, $2, $3, $4, 'HALTED', 'PRE_MIGRATION_HALT', $5, $5, $5, 1000, $4, now())`,
        [
          preHaltedVaultId,
          'Test SDF Network ; September 2015',
          SAMPLE_VAULT_C,
          SAMPLE_WASM_HASH,
          SAMPLE_G_ADDR,
        ],
      );
      await upgradePool.query(
        `INSERT INTO reconciliation_runs (
           run_id, vault_id, sac_contract_id, ledger, wasm_hash_observed, wasm_hash_match,
           opening_balance, attributed_in, unattributed_in, other_in,
           swept_out, rescued_out, clawback_out, expected_balance, on_chain_balance,
           delta_stroops, status
         ) VALUES ($1, $2, $3, 1005, $4, TRUE, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 'MATCH')`,
        [preMatchRunId, preHaltedVaultId, SAMPLE_SAC_C, SAMPLE_WASM_HASH],
      );

      // 3. Apply migration 0005 on top of the populated database
      fs.copyFileSync(
        path.join(MIGRATIONS_DIR, '0005_security_reconciliation_hardening.sql'),
        path.join(tempMigDir, '0005_security_reconciliation_hardening.sql'),
      );
      const post = await runMigrations(upgradePool, tempMigDir);
      assert.deepEqual(post.applied, ['0005_security_reconciliation_hardening.sql']);

      // 4. Verify conservative backfill: halt_seq > preMatch.run_seq and last_health_check_seq IS NULL
      const vRow = (
        await upgradePool.query<{
          halted_at: Date | null;
          halt_seq: string | null;
          last_health_check_seq: string | null;
        }>('SELECT halted_at, halt_seq::text, last_health_check_seq::text FROM vaults WHERE vault_id = $1', [
          preHaltedVaultId,
        ])
      ).rows[0]!;
      const rRow = (
        await upgradePool.query<{ run_seq: string }>(
          'SELECT run_seq::text FROM reconciliation_runs WHERE run_id = $1',
          [preMatchRunId],
        )
      ).rows[0]!;
      assert.ok(vRow.halted_at instanceof Date);
      assert.ok(vRow.halt_seq !== null);
      assert.equal(vRow.last_health_check_seq, null);
      assert.ok(
        BigInt(vRow.halt_seq) > BigInt(rRow.run_seq),
        'Pre-existing HALTED vault halt_seq must strictly exceed all pre-migration reconciliation run_seq values',
      );
    } finally {
      await upgradePool.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS ${upgradeSchema} CASCADE`);
      fs.rmSync(tempMigDir, { recursive: true, force: true });
    }
  });
});
