import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Pool } from 'pg';
import pino from 'pino';
import { parseContractId, parseHexSha256, parseLedgerSeq } from '../../../packages/core/src/index.js';
import type { MonitoredStreamDescriptor, PersistedCheckpoint } from '../../../packages/db/src/index.js';
import type { IndexerConfig } from '../src/config.js';
import { FailoverRpcManager, type StellarRpcProvider } from '../src/rpc-client.js';
import { StreamScheduler, classifyDiscoveryError } from '../src/scheduler.js';
import type { PollStreamResult } from '../src/stream-poller.js';

const VAULT_C = parseContractId('CABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34HS3K');
const FP = parseHexSha256('aa'.repeat(32));

function makeDummyStream(): MonitoredStreamDescriptor {
  return {
    vaultId: '11111111-1111-4111-8111-111111111111',
    streamKind: 'VAULT_CONTRACT',
    targetContractId: VAULT_C,
    networkPassphrase: 'Test SDF Network ; September 2015',
    vaultContractId: VAULT_C,
    assetDescriptor: null,
    initialLedger: parseLedgerSeq('100'),
    expectedFilterFingerprint: FP,
  };
}

function makeCaughtUpCheckpoint(): PersistedCheckpoint {
  return {
    vaultId: '11111111-1111-4111-8111-111111111111',
    streamKind: 'VAULT_CONTRACT',
    targetContractId: VAULT_C,
    filterFingerprint: FP,
    rpcProviderId: 'primary',
    lastCursor: '105-0',
    lastProcessedLedger: parseLedgerSeq('105'),
    lastEventId: null,
    lastChainLedger: parseLedgerSeq('105'),
    lastPollAt: new Date(),
    status: 'RUNNING',
    lastError: null,
  };
}

function makeConfig(pollIntervalMs = 20): IndexerConfig {
  return {
    databaseUrl: 'postgres://wflow:test@127.0.0.1:5432/wflow_dev',
    primaryRpcUrl: 'https://soroban-testnet.stellar.org',
    primaryRpcProviderId: 'primary',
    secondaryRpcUrl: undefined,
    secondaryRpcProviderId: 'secondary',
    pollIntervalMs,
    pageLimit: 50,
    maxPagesPerTick: 5,
    maxScanSpanLedgers: 500n,
    maxConcurrentStreams: 2,
    rpcTimeoutMs: 5_000,
    catchupMaxLagLedgers: 2n,
    logLevel: 'silent',
  };
}

const dummyRpcProvider: StellarRpcProvider = {
  providerId: 'primary',
  getHealth: async () => ({
    providerId: 'primary',
    status: 'healthy',
    oldestLedger: parseLedgerSeq('1'),
    latestLedger: parseLedgerSeq('105'),
    ledgerRetentionWindow: 100,
  }),
  getEvents: async () => ({
    providerId: 'primary',
    events: [],
    latestLedger: parseLedgerSeq('105'),
    oldestLedger: parseLedgerSeq('1'),
    cursor: null,
  }),
};

describe('apps/indexer StreamScheduler resilience & non-overlapping loops (F-03, F-08)', () => {
  it('classifies transient PostgreSQL/network discovery errors accurately', () => {
    assert.equal(classifyDiscoveryError(Object.assign(new Error('admin shutdown'), { code: '57P01' })), 'TRANSIENT_DB_ERROR');
    assert.equal(classifyDiscoveryError(Object.assign(new Error('conn fail'), { code: '08006' })), 'TRANSIENT_DB_ERROR');
    assert.equal(classifyDiscoveryError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })), 'TRANSIENT_DB_ERROR');
    assert.equal(classifyDiscoveryError(new Error('Connection terminated unexpectedly')), 'TRANSIENT_DB_ERROR');
    assert.equal(classifyDiscoveryError(new Error('syntax error at or near')), 'UNEXPECTED_DISCOVERY_ERROR');
  });

  it('catches transient discoverMonitoredStreams failures, stays alive, and recovers on subsequent tick', async () => {
    let discoverCalls = 0;
    let pollCalls = 0;
    const stream = makeDummyStream();

    const scheduler = new StreamScheduler({
      pool: {} as Pool,
      rpcManager: new FailoverRpcManager([dummyRpcProvider]),
      config: makeConfig(15),
      logger: pino({ level: 'silent' }),
      discoverStreamsFn: async () => {
        discoverCalls += 1;
        if (discoverCalls <= 2) {
          throw Object.assign(new Error('the database system is starting up'), { code: '57P03' });
        }
        return [stream];
      },
      pollStreamFn: async (): Promise<PollStreamResult> => {
        pollCalls += 1;
        return {
          outcome: 'POLLED',
          providerId: 'primary',
          pagesProcessed: 1,
          insertedEvents: 0,
          duplicateEvents: 0,
          insertedDeposits: 0,
          checkpoint: makeCaughtUpCheckpoint(),
        };
      },
    });

    // Direct runTick verification
    const t1 = await scheduler.runTick();
    assert.equal(t1.discoveryErrorKind, 'TRANSIENT_DB_ERROR');
    assert.equal(t1.caughtUp, false);
    assert.equal(scheduler.consecutiveDiscoveryFailures, 1);

    // Start live loop: tick 2 fails transiently, tick 3+ recover cleanly without killing loop
    scheduler.start();
    scheduler.start(); // idempotent start must not spawn duplicate loop
    assert.equal(scheduler.isRunning, true);

    const deadline = Date.now() + 2_000;
    while (!scheduler.isStartupCaughtUp && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    await scheduler.stop();
    assert.equal(scheduler.isRunning, false);
    assert.equal(scheduler.isStartupCaughtUp, true);
    assert.equal(scheduler.consecutiveDiscoveryFailures, 0);
    assert.ok(discoverCalls >= 3);
    assert.ok(pollCalls >= 1);
  });

  it('never creates overlapping polling ticks when a tick takes longer than pollIntervalMs', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let completedTicks = 0;
    const stream = makeDummyStream();

    const scheduler = new StreamScheduler({
      pool: {} as Pool,
      rpcManager: new FailoverRpcManager([dummyRpcProvider]),
      config: makeConfig(10),
      logger: pino({ level: 'silent' }),
      discoverStreamsFn: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 35));
        inFlight -= 1;
        completedTicks += 1;
        return [stream];
      },
      pollStreamFn: async (): Promise<PollStreamResult> => ({
        outcome: 'POLLED',
        providerId: 'primary',
        pagesProcessed: 1,
        insertedEvents: 0,
        duplicateEvents: 0,
        insertedDeposits: 0,
        checkpoint: makeCaughtUpCheckpoint(),
      }),
    });

    scheduler.start();
    const deadline = Date.now() + 2_000;
    while (completedTicks < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await scheduler.stop();

    assert.ok(completedTicks >= 3);
    assert.equal(maxInFlight, 1);
  });
});
