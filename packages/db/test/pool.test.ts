import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { withTryAdvisoryLock } from '../src/pool.js';

function createFakePool(options: {
  readonly acquireResult: boolean;
  readonly unlockBehavior: 'ok' | 'false' | 'throw';
}): {
  pool: Pool;
  releaseCalls: Array<Error | boolean | undefined>;
} {
  const releaseCalls: Array<Error | boolean | undefined> = [];

  const fakeClient = {
    query: async (sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) {
        return { rows: [{ acquired: options.acquireResult }] };
      }
      if (sql.includes('pg_advisory_unlock')) {
        if (options.unlockBehavior === 'throw') {
          throw new Error('SIMULATED_UNLOCK_FAILURE');
        }
        return { rows: [{ unlocked: options.unlockBehavior === 'ok' }] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    release: (err?: Error | boolean) => {
      releaseCalls.push(err);
    },
  } as unknown as PoolClient;

  const pool = {
    connect: async () => fakeClient,
  } as unknown as Pool;

  return { pool, releaseCalls };
}

describe('packages/db withTryAdvisoryLock cleanup & connection disposal (F-02)', () => {
  it('releases client cleanly (without error) when fn and pg_advisory_unlock succeed', async () => {
    const { pool, releaseCalls } = createFakePool({ acquireResult: true, unlockBehavior: 'ok' });
    const res = await withTryAdvisoryLock(pool, 42n, async () => 'done');
    assert.deepEqual(res, { acquired: true, result: 'done' });
    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0], undefined);
  });

  it('destroys pooled session (client.release(err)) and throws when pg_advisory_unlock fails after fn succeeds', async () => {
    const { pool, releaseCalls } = createFakePool({ acquireResult: true, unlockBehavior: 'throw' });
    await assert.rejects(
      () => withTryAdvisoryLock(pool, 42n, async () => 'done'),
      /SIMULATED_UNLOCK_FAILURE/,
    );
    assert.equal(releaseCalls.length, 1);
    assert.ok(releaseCalls[0] instanceof Error);
    assert.match(releaseCalls[0].message, /SIMULATED_UNLOCK_FAILURE/);
  });

  it('destroys pooled session and preserves original fn() error when BOTH fn() and pg_advisory_unlock fail', async () => {
    const { pool, releaseCalls } = createFakePool({ acquireResult: true, unlockBehavior: 'throw' });
    await assert.rejects(
      () =>
        withTryAdvisoryLock(pool, 42n, async () => {
          throw new Error('ORIGINAL_OPERATION_FAILURE');
        }),
      /ORIGINAL_OPERATION_FAILURE/,
    );
    assert.equal(releaseCalls.length, 1);
    assert.ok(releaseCalls[0] instanceof Error);
    assert.match(releaseCalls[0].message, /SIMULATED_UNLOCK_FAILURE/);
  });

  it('destroys pooled session and throws when pg_advisory_unlock returns false', async () => {
    const { pool, releaseCalls } = createFakePool({ acquireResult: true, unlockBehavior: 'false' });
    await assert.rejects(
      () => withTryAdvisoryLock(pool, 42n, async () => 'done'),
      /returned false/,
    );
    assert.equal(releaseCalls.length, 1);
    assert.ok(releaseCalls[0] instanceof Error);
  });
});
