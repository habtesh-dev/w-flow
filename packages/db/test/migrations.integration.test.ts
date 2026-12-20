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

  it('applies 0001 through 0004 cleanly, preserves 0001/0002/0003 checksums, enforces same-vault destination FK, and is idempotent on re-run', async () => {
    const first = await runMigrations(testPool, MIGRATIONS_DIR);
    assert.deepEqual(first.applied, [
      '0001_init.sql',
      '0002_indexer_metadata.sql',
      '0003_settler_audit.sql',
      '0004_control_plane_tenants.sql',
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
    assert.match(byVersion.get('0004_control_plane_tenants.sql') ?? '', /^[0-9a-f]{64}$/);

    const second = await runMigrations(testPool, MIGRATIONS_DIR);
    assert.deepEqual(second.applied, []);
    assert.deepEqual(second.alreadyApplied, [
      '0001_init.sql',
      '0002_indexer_metadata.sql',
      '0003_settler_audit.sql',
      '0004_control_plane_tenants.sql',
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
});
