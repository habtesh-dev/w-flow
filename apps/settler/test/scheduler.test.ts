import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import type { Pool } from 'pg';
import {
  parseAccountAddress,
  parseContractId,
  parseHexSha256,
  parseLedgerSeq,
  parseU64,
} from '../../../packages/core/src/index.js';
import { type SettlementVaultRecord, createDbLogger } from '../../../packages/db/src/index.js';
import {
  FailoverSettlerRpcManager,
  ForbiddenSettlerEnvError,
  LocalTestnetKeypairSigner,
  PINNED_WFLOW_VAULT_WASM_SHA256,
  type SettlerConfig,
  SettlementScheduler,
  SettlerStartupError,
  type VaultSettlementCycleResult,
  classifySettlerDiscoveryError,
  loadSettlerConfig,
  startSettlerService,
} from '../src/index.js';

const TESTNET = Networks.TESTNET;
const VAULT_C = parseContractId('CABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34HS3K');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function makeVault(id: string, status: SettlementVaultRecord['status'] = 'ACTIVE'): SettlementVaultRecord {
  const kp = Keypair.random();
  const addr = parseAccountAddress(kp.publicKey());
  return {
    vaultId: id,
    networkPassphrase: TESTNET,
    contractId: VAULT_C,
    expectedWasmHash: PINNED_WFLOW_VAULT_WASM_SHA256,
    lastVerifiedWasmHash: PINNED_WFLOW_VAULT_WASM_SHA256,
    status,
    pausedOnChain: status === 'PAUSED',
    haltReason: status === 'HALTED' ? 'TEST_HALT' : null,
    adminAddress: addr,
    sweeperAddress: addr,
    pauserAddress: addr,
    openingLedger: parseLedgerSeq('1000'),
    lastHealthCheckAt: new Date(),
  };
}

function makeConfig(overrides: Partial<SettlerConfig> = {}): SettlerConfig {
  return {
    databaseUrl: 'postgres://wflow:wflow@127.0.0.1:5432/wflow_dev',
    networkPassphrase: TESTNET,
    primaryRpcUrl: 'https://soroban-testnet.stellar.org',
    primaryRpcProviderId: 'primary',
    secondaryRpcUrl: undefined,
    secondaryRpcProviderId: 'secondary',
    rpcTimeoutMs: 5_000,
    txTimeoutLedgers: 24n,
    txPollIntervalMs: 500,
    txMaxInlinePolls: 5,
    maxSendRetries: 1,
    maxFeeStroops: parseU64('1000000'),
    maxDepositsPerBatch: 500,
    maxIndexerLagLedgers: 2n,
    maxHealthAgeSeconds: 120,
    maxReconAgeSeconds: 300,
    pollIntervalMs: 250,
    maxConcurrentVaults: 2,
    shutdownTimeoutMs: 1_000,
    signerLockMaxAttempts: 10,
    signerLockRetryDelayMs: 20,
    logLevel: 'silent',
    ...overrides,
  };
}

function makeStubDeps() {
  const pool = {
    query: async () => ({ rows: [] }),
    end: async () => undefined,
  } as unknown as Pool;
  const rpcManager = {
    providerIds: ['primary'],
  } as unknown as FailoverSettlerRpcManager;
  const signer = new LocalTestnetKeypairSigner({ secretKey: Keypair.random().secret() });
  const logger = createDbLogger('silent');
  return { pool, rpcManager, signer, logger };
}

describe('apps/settler SettlementScheduler unit tests (Phase 3D.3)', () => {
  it('runs multiple vaults independently with strict bounded concurrency', async () => {
    const { pool, rpcManager, signer, logger } = makeStubDeps();
    const vaults = Array.from({ length: 5 }, (_, i) => makeVault(`vault-${i + 1}`));

    let active = 0;
    let peak = 0;
    const completed: string[] = [];

    const scheduler = new SettlementScheduler({
      pool,
      rpcManager,
      signer,
      config: makeConfig({ maxConcurrentVaults: 2 }),
      logger,
      listVaultsFn: async () => vaults,
      runVaultCycleFn: async ({ vault }): Promise<VaultSettlementCycleResult> => {
        active += 1;
        peak = Math.max(peak, active);
        await sleep(35);
        completed.push(vault.vaultId);
        active -= 1;
        return { outcome: 'DEFERRED_NO_SWEEPABLE_TOKEN', vaultId: vault.vaultId, reasons: ['NONE'] };
      },
    });

    const tick = await scheduler.runTick();
    assert.equal(tick.skippedBecauseDraining, false);
    assert.equal(tick.vaultsDiscovered, 5);
    assert.equal(tick.results.length, 5);
    assert.equal(tick.errors.length, 0);
    assert.equal(peak, 2, `Expected peak concurrency === 2, got ${peak}`);
    assert.deepEqual(completed.sort(), vaults.map((v) => v.vaultId).sort());
    assert.equal(scheduler.getStatus().inFlightCount, 0);
    assert.equal(scheduler.getStatus().totalTicksCompleted, 1);
    assert.equal(scheduler.getStatus().totalCyclesCompleted, 5);
  });

  it('prevents same-vault overlap across concurrent runTick calls and non-overlapping periodic ticks', async () => {
    const { pool, rpcManager, signer, logger } = makeStubDeps();
    const v1 = makeVault('vault-overlap-1');
    const v2 = makeVault('vault-overlap-2');

    let releaseV1!: () => void;
    const v1Gate = new Promise<void>((resolve) => {
      releaseV1 = resolve;
    });
    let v1Started!: () => void;
    const v1StartedP = new Promise<void>((resolve) => {
      v1Started = resolve;
    });
    let v2FirstDone!: () => void;
    const v2FirstDoneP = new Promise<void>((resolve) => {
      v2FirstDone = resolve;
    });

    let v1Calls = 0;
    let v2Calls = 0;

    const scheduler = new SettlementScheduler({
      pool,
      rpcManager,
      signer,
      config: makeConfig({ maxConcurrentVaults: 2 }),
      logger,
      listVaultsFn: async () => [v1, v2],
      runVaultCycleFn: async ({ vault }): Promise<VaultSettlementCycleResult> => {
        if (vault.vaultId === v1.vaultId) {
          v1Calls += 1;
          v1Started();
          await v1Gate;
        } else {
          v2Calls += 1;
          await sleep(10);
          if (v2Calls === 1) {
            v2FirstDone();
          }
        }
        return { outcome: 'DEFERRED_NO_SWEEPABLE_TOKEN', vaultId: vault.vaultId, reasons: [] };
      },
    });

    // Launch tick 1; wait until v1 is blocked in flight and v2 has finished its first cycle, then launch overlapping tick 2!
    const tick1P = scheduler.runTick();
    await Promise.all([v1StartedP, v2FirstDoneP]);
    await sleep(5);
    assert.deepEqual(scheduler.getStatus().inFlightVaultIds, [v1.vaultId]);

    const tick2 = await scheduler.runTick();
    assert.deepEqual(tick2.skippedOverlappingVaultIds, [v1.vaultId]);
    assert.equal(v1Calls, 1, 'v1 MUST NOT be entered concurrently');

    releaseV1();
    const tick1 = await tick1P;
    assert.equal(tick1.results.length, 2);
    assert.equal(v1Calls, 1);
    assert.equal(v2Calls, 2);

    // Periodic start() must also never create overlapping ticks when a tick exceeds pollIntervalMs
    let periodicActive = 0;
    let periodicMaxOverlap = 0;
    let periodicTicks = 0;
    const periodicScheduler = new SettlementScheduler({
      pool,
      rpcManager,
      signer,
      config: makeConfig({ pollIntervalMs: 25, maxConcurrentVaults: 1 }),
      logger,
      listVaultsFn: async () => [v1],
      runVaultCycleFn: async ({ vault }): Promise<VaultSettlementCycleResult> => {
        periodicActive += 1;
        periodicMaxOverlap = Math.max(periodicMaxOverlap, periodicActive);
        periodicTicks += 1;
        await sleep(60);
        periodicActive -= 1;
        return { outcome: 'DEFERRED_NO_SWEEPABLE_TOKEN', vaultId: vault.vaultId, reasons: [] };
      },
    });
    periodicScheduler.start();
    await sleep(170);
    const drain = await periodicScheduler.stop(1_000);
    assert.equal(drain.drainedCleanly, true);
    assert.ok(periodicTicks >= 2);
    assert.equal(periodicMaxOverlap, 1);
  });

  it('isolates single-vault failures and recovers cleanly from transient DB discovery errors', async () => {
    const { pool, rpcManager, signer, logger } = makeStubDeps();
    assert.equal(classifySettlerDiscoveryError(Object.assign(new Error('conn refused'), { code: 'ECONNREFUSED' })), 'TRANSIENT_DB_ERROR');
    assert.equal(classifySettlerDiscoveryError(Object.assign(new Error('shutdown'), { code: '57P01' })), 'TRANSIENT_DB_ERROR');
    assert.equal(classifySettlerDiscoveryError(new Error('syntax bug')), 'UNEXPECTED_DISCOVERY_ERROR');

    const v1 = makeVault('vault-ok-1');
    const vFail = makeVault('vault-boom-2');
    const v3 = makeVault('vault-ok-3');

    let discoveryAttempt = 0;
    const scheduler = new SettlementScheduler({
      pool,
      rpcManager,
      signer,
      config: makeConfig({ maxConcurrentVaults: 3 }),
      logger,
      listVaultsFn: async () => {
        discoveryAttempt += 1;
        if (discoveryAttempt === 1) {
          throw Object.assign(new Error('PostgreSQL connection refused'), { code: 'ECONNREFUSED' });
        }
        return [v1, vFail, v3];
      },
      runVaultCycleFn: async ({ vault }): Promise<VaultSettlementCycleResult> => {
        if (vault.vaultId === vFail.vaultId) {
          throw new Error('Simulated unexpected vault failure');
        }
        return { outcome: 'DEFERRED_NO_SWEEPABLE_TOKEN', vaultId: vault.vaultId, reasons: [] };
      },
    });

    // Tick 1: transient discovery failure -> scheduler stays alive and records failure count
    const t1 = await scheduler.runTick();
    assert.equal(t1.discoveryErrorKind, 'TRANSIENT_DB_ERROR');
    assert.equal(scheduler.consecutiveDiscoveryFailures, 1);

    // Tick 2: discovery recovers; vault-boom-2 throws, yet v1 & v3 complete cleanly!
    const t2 = await scheduler.runTick();
    assert.equal(scheduler.consecutiveDiscoveryFailures, 0);
    assert.equal(t2.vaultsDiscovered, 3);
    assert.equal(t2.results.length, 2);
    assert.deepEqual(
      t2.results.map((r) => r.vaultId).sort(),
      [v1.vaultId, v3.vaultId].sort(),
    );
    assert.equal(t2.errors.length, 1);
    assert.equal(t2.errors[0]?.vaultId, vFail.vaultId);
    assert.equal(scheduler.getStatus().totalCycleErrors, 1);
  });

  it('drains in-flight cycles cleanly on graceful shutdown and rejects new cycles once draining', async () => {
    const { pool, rpcManager, signer, logger } = makeStubDeps();
    const v1 = makeVault('vault-drain-1');
    const v2 = makeVault('vault-drain-2');
    const startedVaults: string[] = [];
    let v1Completed = false;

    let v1Entered!: () => void;
    const v1EnteredP = new Promise<void>((r) => {
      v1Entered = r;
    });

    const scheduler = new SettlementScheduler({
      pool,
      rpcManager,
      signer,
      config: makeConfig({ maxConcurrentVaults: 1, pollIntervalMs: 500, shutdownTimeoutMs: 2_000 }),
      logger,
      listVaultsFn: async () => [v1, v2],
      runVaultCycleFn: async ({ vault }): Promise<VaultSettlementCycleResult> => {
        startedVaults.push(vault.vaultId);
        if (vault.vaultId === v1.vaultId) {
          v1Entered();
          await sleep(80);
          v1Completed = true;
        }
        return { outcome: 'DEFERRED_NO_SWEEPABLE_TOKEN', vaultId: vault.vaultId, reasons: [] };
      },
    });

    scheduler.start();
    await v1EnteredP;

    // Trigger graceful shutdown while v1 is in flight and v2 is still queued
    const drain = await scheduler.stop();
    assert.equal(drain.drainedCleanly, true);
    assert.equal(drain.timedOut, false);
    assert.deepEqual(drain.remainingInFlightVaultIds, []);
    assert.equal(v1Completed, true, 'In-flight v1 MUST finish cleanly during drain');
    assert.deepEqual(startedVaults, [v1.vaultId], 'Queued v2 MUST NOT start after shutdown begins');

    // Subsequent runTick() calls after shutdown MUST be skipped immediately
    const postStopTick = await scheduler.runTick();
    assert.equal(postStopTick.skippedBecauseDraining, true);
  });

  it('reports shutdown timeout cleanly when an in-flight cycle exceeds shutdownTimeoutMs without corrupting state', async () => {
    const { pool, rpcManager, signer, logger } = makeStubDeps();
    const vSlow = makeVault('vault-slow-drain');

    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });
    let slowEntered!: () => void;
    const slowEnteredP = new Promise<void>((r) => {
      slowEntered = r;
    });

    const scheduler = new SettlementScheduler({
      pool,
      rpcManager,
      signer,
      config: makeConfig({ maxConcurrentVaults: 1, shutdownTimeoutMs: 60 }),
      logger,
      listVaultsFn: async () => [vSlow],
      runVaultCycleFn: async ({ vault }): Promise<VaultSettlementCycleResult> => {
        slowEntered();
        await slowGate;
        return { outcome: 'DEFERRED_NO_SWEEPABLE_TOKEN', vaultId: vault.vaultId, reasons: [] };
      },
    });

    scheduler.start();
    await slowEnteredP;

    const drain = await scheduler.stop(60);
    assert.equal(drain.drainedCleanly, false);
    assert.equal(drain.timedOut, true);
    assert.deepEqual(drain.remainingInFlightVaultIds, [vSlow.vaultId]);

    // Release stuck promise so the Node test process exits cleanly without hanging
    releaseSlow();
    await sleep(10);
    assert.equal(scheduler.getStatus().inFlightCount, 0);
  });

  it('rejects invalid startup configurations and verifies startSettlerService readiness & SIGTERM lifecycle', async () => {
    const validSweeper = Keypair.random().secret();
    const baseEnv: NodeJS.ProcessEnv = {
      DATABASE_URL: 'postgres://wflow:wflow@127.0.0.1:5432/wflow_dev',
      PRIMARY_RPC_URL: 'https://soroban-testnet.stellar.org',
      SWEEPER_SECRET_KEY: validSweeper,
      LOG_LEVEL: 'silent',
    };

    // 1. Forbidden privileged key fails before DB/RPC setup
    await assert.rejects(
      () =>
        startSettlerService({
          env: { ...baseEnv, ADMIN_SECRET_KEY: Keypair.random().secret() },
          loadDotEnv: false,
        }),
      ForbiddenSettlerEnvError,
    );

    // 2. Mainnet passphrase fails fast
    await assert.rejects(
      () =>
        startSettlerService({
          env: { ...baseEnv, SETTLER_NETWORK_PASSPHRASE: Networks.PUBLIC },
          loadDotEnv: false,
        }),
      /Mainnet/i,
    );

    // 3. Invalid scheduler numeric bounds fail fast
    assert.throws(() =>
      loadSettlerConfig({ ...baseEnv, SETTLER_MAX_CONCURRENT_VAULTS: '0' }, { loadDotEnv: false }),
    );
    assert.throws(() =>
      loadSettlerConfig({ ...baseEnv, SETTLER_SHUTDOWN_TIMEOUT_MS: '500' }, { loadDotEnv: false }),
    );

    // 4. Missing SWEEPER_SECRET_KEY fails fast before DB setup
    await assert.rejects(
      () =>
        startSettlerService({
          env: { DATABASE_URL: baseEnv['DATABASE_URL'], PRIMARY_RPC_URL: baseEnv['PRIMARY_RPC_URL'] },
          loadDotEnv: false,
        }),
      /SWEEPER_SECRET_KEY/i,
    );

    // 5. Missing 0003 migration rejects startup with SettlerStartupError
    const unmigratedPool = {
      query: async (sql: string) => (sql.includes('schema_migrations') ? { rows: [] } : { rows: [{ '?column?': 1 }] }),
      end: async () => undefined,
    } as unknown as Pool;
    await assert.rejects(
      () =>
        startSettlerService({
          env: baseEnv,
          loadDotEnv: false,
          pool: unmigratedPool,
          registerSignalHandlers: false,
        }),
      SettlerStartupError,
    );

    // 6. Valid startup + clean SIGTERM shutdown removes signal handlers and drains cleanly
    const migratedPool = {
      query: async (sql: string) =>
        sql.includes('schema_migrations')
          ? { rows: [{ version: '0003_settler_audit.sql' }] }
          : { rows: [{ '?column?': 1 }] },
      end: async () => undefined,
    } as unknown as Pool;

    const sigTermBefore = process.listenerCount('SIGTERM');
    const sigIntBefore = process.listenerCount('SIGINT');
    const handle = await startSettlerService({
      env: { ...baseEnv, SETTLER_POLL_INTERVAL_MS: '250', SETTLER_SHUTDOWN_TIMEOUT_MS: '1000' },
      loadDotEnv: false,
      pool: migratedPool,
      listVaultsFn: async () => [],
      registerSignalHandlers: true,
      exitProcessOnSignal: false,
    });
    assert.equal(process.listenerCount('SIGTERM'), sigTermBefore + 1);
    assert.equal(process.listenerCount('SIGINT'), sigIntBefore + 1);

    // Idempotent shutdown returns identical result and cleans up listeners
    const [s1, s2] = await Promise.all([handle.shutdown('SIGTERM'), handle.shutdown('SIGINT')]);
    assert.equal(s1, s2);
    assert.equal(s1.exitCode, 0);
    assert.equal(s1.drain.drainedCleanly, true);
    assert.equal(process.listenerCount('SIGTERM'), sigTermBefore);
    assert.equal(process.listenerCount('SIGINT'), sigIntBefore);

    // Confirm parseHexSha256 helper sanity stays unused-free
    assert.equal(parseHexSha256(crypto.createHash('sha256').update('ok').digest('hex')).length, 64);
  });
});
