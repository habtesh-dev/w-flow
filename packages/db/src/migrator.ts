import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from 'pino';
import type { Pool, PoolClient } from 'pg';

// Fixed signed 64-bit PostgreSQL advisory lock key dedicated to W-Flow schema migrations.
const WFLOW_MIGRATION_LOCK_KEY = 6_492_031_847_291_001n;

export interface MigrationFile {
  version: string;
  filePath: string;
  sql: string;
  sha256: string;
}

export interface AppliedMigrationRow {
  version: string;
  sha256: string;
  applied_at: Date;
}

export interface MigrationRunSummary {
  applied: string[];
  alreadyApplied: string[];
}

export class MigrationChecksumMismatchError extends Error {
  readonly version: string;
  readonly expectedSha256: string;
  readonly actualSha256: string;

  constructor(version: string, expectedSha256: string, actualSha256: string) {
    super(
      `Migration checksum mismatch for "${version}": DB has ${expectedSha256}, disk has ${actualSha256}. Forward-only migrations must never be modified after application.`,
    );
    this.name = 'MigrationChecksumMismatchError';
    this.version = version;
    this.expectedSha256 = expectedSha256;
    this.actualSha256 = actualSha256;
  }
}

export class MissingAppliedMigrationError extends Error {
  readonly version: string;

  constructor(version: string) {
    super(
      `Applied migration "${version}" exists in schema_migrations but is missing from disk.`,
    );
    this.name = 'MissingAppliedMigrationError';
    this.version = version;
  }
}

/**
 * Normalize line endings to LF before hashing so Windows CRLF checkouts
 * and Linux LF checkouts produce identical deterministic migration checksums.
 */
export function computeMigrationChecksum(sql: string): string {
  const normalized = sql.replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export function loadMigrationFiles(migrationsDir: string): MigrationFile[] {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory does not exist: ${migrationsDir}`);
  }

  const entries = fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  return entries.map((fileName) => {
    const filePath = path.join(migrationsDir, fileName);
    const sql = fs.readFileSync(filePath, 'utf8');
    return {
      version: fileName,
      filePath,
      sql,
      sha256: computeMigrationChecksum(sql),
    };
  });
}

async function ensureMigrationsTable(client: PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      sha256 CHAR(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

export async function runMigrations(
  pool: Pool,
  migrationsDir: string,
  logger?: Logger,
): Promise<MigrationRunSummary> {
  const files = loadMigrationFiles(migrationsDir);
  const fileByVersion = new Map<string, MigrationFile>(
    files.map((file) => [file.version, file]),
  );

  const client = await pool.connect();
  let lockAcquired = false;
  try {
    await client.query('SELECT pg_advisory_lock($1::bigint)', [
      WFLOW_MIGRATION_LOCK_KEY.toString(10),
    ]);
    lockAcquired = true;

    await ensureMigrationsTable(client);

    const existingRes = await client.query<AppliedMigrationRow>(
      'SELECT version, sha256, applied_at FROM schema_migrations ORDER BY version ASC',
    );
    const appliedMap = new Map<string, AppliedMigrationRow>();
    for (const row of existingRes.rows) {
      appliedMap.set(row.version, row);
      const diskFile = fileByVersion.get(row.version);
      if (!diskFile) {
        throw new MissingAppliedMigrationError(row.version);
      }
      if (diskFile.sha256 !== row.sha256) {
        throw new MigrationChecksumMismatchError(row.version, row.sha256, diskFile.sha256);
      }
    }

    const applied: string[] = [];
    const alreadyApplied: string[] = [];

    for (const file of files) {
      if (appliedMap.has(file.version)) {
        alreadyApplied.push(file.version);
        continue;
      }

      logger?.info({ version: file.version, sha256: file.sha256 }, 'Applying SQL migration');
      await client.query('BEGIN');
      try {
        await client.query(file.sql);
        await client.query(
          'INSERT INTO schema_migrations (version, sha256) VALUES ($1, $2)',
          [file.version, file.sha256],
        );
        await client.query('COMMIT');
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Preserve original migration failure
        }
        throw err;
      }
      applied.push(file.version);
    }

    logger?.info(
      { appliedCount: applied.length, alreadyAppliedCount: alreadyApplied.length },
      'Database migrations up to date',
    );
    return { applied, alreadyApplied };
  } finally {
    if (lockAcquired) {
      try {
        await client.query('SELECT pg_advisory_unlock($1::bigint)', [
          WFLOW_MIGRATION_LOCK_KEY.toString(10),
        ]);
      } catch {
        // Lock released automatically if connection closed
      }
    }
    client.release();
  }
}
