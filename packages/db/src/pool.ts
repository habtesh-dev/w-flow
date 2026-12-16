import pg, { type Pool, type PoolClient, type PoolConfig } from 'pg';

const PG_OID_INT8 = 20;
const PG_OID_NUMERIC = 1700;

/**
 * Runtime guard asserting pg returns INT8 (OID 20) and NUMERIC (OID 1700) strictly as strings,
 * never converting u64/i128/BIGINT columns into unsafe JavaScript Numbers.
 */
export function assertPgStringNumericParsers(): void {
  const int8Parser = pg.types.getTypeParser(PG_OID_INT8, 'text');
  const numericParser = pg.types.getTypeParser(PG_OID_NUMERIC, 'text');

  const sampleU64 = '18446744073709551615';
  const sampleI128 = '170141183460469231731687303715884105727';

  const parsedInt8: unknown = int8Parser(sampleU64);
  const parsedNumeric: unknown = numericParser(sampleI128);

  if (typeof parsedInt8 !== 'string' || parsedInt8 !== sampleU64) {
    throw new Error(
      `Unsafe pg INT8 parser detected (returned ${typeof parsedInt8}); expected exact string`,
    );
  }
  if (typeof parsedNumeric !== 'string' || parsedNumeric !== sampleI128) {
    throw new Error(
      `Unsafe pg NUMERIC parser detected (returned ${typeof parsedNumeric}); expected exact string`,
    );
  }
}

export function createDbPool(connectionString: string, overrides: Omit<PoolConfig, 'connectionString'> = {}): Pool {
  assertPgStringNumericParsers();
  return new pg.Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ...overrides,
  });
}

export async function withClientTransaction<T>(
  client: PoolClient,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  await client.query('BEGIN');
  try {
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve original error if rollback fails on dropped socket
    }
    throw err;
  }
}

export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    return await withClientTransaction(client, fn);
  } finally {
    client.release();
  }
}

export interface AdvisoryLockResult<T> {
  acquired: boolean;
  result?: T;
}

/**
 * Acquire a session-scoped PostgreSQL advisory lock on a single checked-out PoolClient
 * and guarantee unlock before releasing the connection back to the pool.
 *
 * If pg_advisory_unlock fails or returns false, destroys the underlying PoolClient session
 * via client.release(err) so a locked backend can NEVER return to the idle pool.
 * Preserves the primary operation error if both fn() and unlock fail.
 */
export async function withTryAdvisoryLock<T>(
  pool: Pool,
  lockKey: bigint,
  fn: (client: PoolClient) => Promise<T>,
): Promise<AdvisoryLockResult<T>> {
  const client = await pool.connect();
  let acquired = false;
  let hasPrimaryError = false;
  try {
    const lockRes = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock($1::bigint) AS acquired',
      [lockKey.toString(10)],
    );
    acquired = lockRes.rows[0]?.acquired === true;
    if (!acquired) {
      return { acquired: false };
    }
    const result = await fn(client);
    return { acquired: true, result };
  } catch (err) {
    hasPrimaryError = true;
    throw err;
  } finally {
    let unlockError: Error | undefined;
    if (acquired) {
      try {
        const unlockRes = await client.query<{ unlocked: boolean }>(
          'SELECT pg_advisory_unlock($1::bigint) AS unlocked',
          [lockKey.toString(10)],
        );
        if (unlockRes.rows[0]?.unlocked !== true) {
          unlockError = new Error(
            `pg_advisory_unlock(${lockKey.toString(10)}) returned false; destroying pooled session`,
          );
        }
      } catch (err) {
        unlockError = err instanceof Error ? err : new Error(String(err));
      }
    }
    client.release(unlockError);
    if (unlockError && !hasPrimaryError) {
      throw unlockError;
    }
  }
}
