import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import {
  type LedgerSeq,
  type RawRpcEventInput,
  deriveSweepId,
  encodeWAddress,
  parseContractId,
  parseLedgerSeq,
} from '../../../packages/core/src/index.js';
import {
  CheckpointConflictError,
  type MonitoredStreamDescriptor,
  authorizeAuditedFilterReset,
  commitIndexedPage,
  createDbPool,
  discoverMonitoredStreams,
  ensureStreamCheckpoint,
  getStreamCheckpoint,
  getTokenAccountingSummary,
  loadDbEnv,
  runMigrations,
  withTryAdvisoryLock,
} from '../../../packages/db/src/index.js';
import {
  FailoverRpcManager,
  type GetEventsRequest,
  type RpcGetEventsResult,
  type RpcHealthResult,
  RpcProtocolError,
  RpcTransientError,
  type StellarRpcProvider,
} from '../src/rpc-client.js';
import { backfillStreamRange, pollSingleStream } from '../src/stream-poller.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '..', '..', '..', 'db', 'migrations');

const VAULT_C = parseContractId('CABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34HS3K');
const SAC_C = parseContractId('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');
const ADMIN_G = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
const WASM_HASH = '528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003';
const TESTNET = 'Test SDF Network ; September 2015';

function makeMuxedTransferEvent(params: {
  id: string;
  ledger: number;
  amount: bigint;
  muxedId: bigint | null;
  txHash?: string;
}): RawRpcEventInput {
  const val =
    params.muxedId !== null
      ? xdr.ScVal.scvMap([
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol('amount'),
            val: nativeToScVal(params.amount, { type: 'i128' }),
          }),
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol('to_muxed_id'),
            val: nativeToScVal(params.muxedId, { type: 'u64' }),
          }),
        ])
      : nativeToScVal(params.amount, { type: 'i128' });

  return {
    id: params.id,
    pagingToken: params.id,
    ledger: params.ledger,
    ledgerClosedAt: '2026-12-16T09:00:00Z',
    txHash: params.txHash ?? crypto.randomBytes(32).toString('hex'),
    contractId: SAC_C,
    topic: [
      xdr.ScVal.scvSymbol('transfer').toXDR('base64'),
      Address.fromString(ADMIN_G).toScVal().toXDR('base64'),
      Address.fromString(VAULT_C).toScVal().toXDR('base64'),
      xdr.ScVal.scvString('native').toXDR('base64'),
    ],
    value: val.toXDR('base64'),
  };
}

function makeClawbackEvent(params: { id: string; ledger: number; amount: bigint }): RawRpcEventInput {
  return {
    id: params.id,
    pagingToken: params.id,
    ledger: params.ledger,
    ledgerClosedAt: '2026-12-16T09:01:00Z',
    txHash: crypto.randomBytes(32).toString('hex'),
    contractId: SAC_C,
    topic: [
      xdr.ScVal.scvSymbol('clawback').toXDR('base64'),
      Address.fromString(VAULT_C).toScVal().toXDR('base64'),
      xdr.ScVal.scvString('native').toXDR('base64'),
    ],
    value: nativeToScVal(params.amount, { type: 'i128' }).toXDR('base64'),
  };
}

function makeVaultActionEvent(params: {
  id: string;
  ledger: number;
  eventType: 'wflow_sweep' | 'wflow_rescue';
  sweepId: string;
  nonce: bigint;
  amount: bigint;
  txHash?: string;
}): RawRpcEventInput {
  return {
    id: params.id,
    pagingToken: params.id,
    ledger: params.ledger,
    ledgerClosedAt: '2026-12-16T09:02:00Z',
    txHash: params.txHash ?? crypto.randomBytes(32).toString('hex'),
    contractId: VAULT_C,
    topic: [
      xdr.ScVal.scvSymbol(params.eventType).toXDR('base64'),
      Address.fromString(SAC_C).toScVal().toXDR('base64'),
      Address.fromString(ADMIN_G).toScVal().toXDR('base64'),
    ],
    value: xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('amount'), val: nativeToScVal(params.amount, { type: 'i128' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('ledger'), val: nativeToScVal(params.ledger, { type: 'u32' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('nonce'), val: nativeToScVal(params.nonce, { type: 'u64' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('sweep_id'), val: xdr.ScVal.scvBytes(Buffer.from(params.sweepId, 'hex')) }),
    ]).toXDR('base64'),
  };
}

function makePauseEvent(params: { id: string; ledger: number; paused: boolean }): RawRpcEventInput {
  return {
    id: params.id,
    pagingToken: params.id,
    ledger: params.ledger,
    ledgerClosedAt: '2026-12-16T09:03:00Z',
    txHash: crypto.randomBytes(32).toString('hex'),
    contractId: VAULT_C,
    topic: [xdr.ScVal.scvSymbol('wflow_pause').toXDR('base64')],
    value: xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('caller'), val: Address.fromString(ADMIN_G).toScVal() }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('ledger'), val: nativeToScVal(params.ledger, { type: 'u32' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('paused'), val: xdr.ScVal.scvBool(params.paused) }),
    ]).toXDR('base64'),
  };
}

class InMemoryRpcProvider implements StellarRpcProvider {
  readonly providerId: string;
  oldestLedger: LedgerSeq;
  latestLedger: LedgerSeq;
  events: RawRpcEventInput[];
  failHealthWith: Error | null = null;
  failEventsWith: Error | null = null;
  receivedRequests: GetEventsRequest[] = [];

  constructor(providerId: string, oldest: bigint, latest: bigint, events: RawRpcEventInput[] = []) {
    this.providerId = providerId;
    this.oldestLedger = parseLedgerSeq(oldest);
    this.latestLedger = parseLedgerSeq(latest);
    this.events = events;
  }

  async getHealth(): Promise<RpcHealthResult> {
    if (this.failHealthWith) throw this.failHealthWith;
    return {
      providerId: this.providerId,
      status: 'healthy',
      oldestLedger: this.oldestLedger,
      latestLedger: this.latestLedger,
      ledgerRetentionWindow: 120_960,
    };
  }

  async getEvents(request: GetEventsRequest): Promise<RpcGetEventsResult> {
    this.receivedRequests.push(request);
    if (this.failEventsWith) throw this.failEventsWith;

    let filtered = [...this.events];
    if ('cursor' in request) {
      const idx = filtered.findIndex((e) => (e.pagingToken ?? e.id) === request.cursor);
      filtered = idx >= 0 ? filtered.slice(idx + 1) : filtered;
    } else {
      const start = Number(request.startLedger);
      filtered = filtered.filter((e) => e.ledger >= start);
      if (request.endLedger !== undefined) {
        const end = Number(request.endLedger);
        filtered = filtered.filter((e) => e.ledger < end);
      }
    }

    const page = filtered.slice(0, request.limit);
    const tail = page[page.length - 1];
    return {
      providerId: this.providerId,
      events: page,
      latestLedger: this.latestLedger,
      oldestLedger: this.oldestLedger,
      cursor: tail ? (tail.pagingToken ?? tail.id) : ('cursor' in request ? request.cursor : null),
    };
  }
}

describe('apps/indexer PostgreSQL 16.16 integration, crash-recovery & safety tests (3C.4)', () => {
  let adminPool: Pool;
  let schemaName: string;

  async function createIsolatedTestPool(): Promise<{
    pool: Pool;
    vaultId: string;
    customerId: string;
    depositAddressId: string;
    sacStream: MonitoredStreamDescriptor;
    vaultStream: MonitoredStreamDescriptor;
    cleanup: () => Promise<void>;
  }> {
    const env = loadDbEnv();
    const sName = `wflow_idx_${crypto.randomBytes(6).toString('hex')}`;
    await adminPool.query(`CREATE SCHEMA ${sName}`);
    const pool = createDbPool(env.DATABASE_URL, { options: `-c search_path=${sName}` });
    await runMigrations(pool, MIGRATIONS_DIR);

    const vaultId = crypto.randomUUID();
    const customerId = crypto.randomUUID();
    const depositAddressId = crypto.randomUUID();
    const muxedId = 9007199254740999n;
    const wAddress = encodeWAddress(VAULT_C, muxedId);

    await pool.query(
      `INSERT INTO vaults (
         vault_id, network_passphrase, contract_id, expected_wasm_hash,
         status, admin_address, sweeper_address, pauser_address, opening_ledger
       ) VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $5, $5, 1000)`,
      [vaultId, TESTNET, VAULT_C, WASM_HASH, ADMIN_G],
    );
    await pool.query(
      `INSERT INTO vault_tokens (
         id, vault_id, sac_contract_id, asset_descriptor, onboarding_ledger,
         max_single_sweep, window_ledgers, window_limit
       ) VALUES ($1, $2, $3, 'native', 1000, 50000000, 17280, 200000000)`,
      [crypto.randomUUID(), vaultId, SAC_C],
    );
    await pool.query(
      `INSERT INTO customers (customer_id, external_ref, status) VALUES ($1, $2, 'ACTIVE')`,
      [customerId, `ext-${crypto.randomBytes(4).toString('hex')}`],
    );
    await pool.query(
      `INSERT INTO deposit_addresses (id, vault_id, customer_id, muxed_id, w_address, status)
       VALUES ($1, $2, $3, $4::numeric, $5, 'ACTIVE')`,
      [depositAddressId, vaultId, customerId, muxedId.toString(10), wAddress],
    );

    const streams = await discoverMonitoredStreams(pool);
    const sacStream = streams.find((s) => s.streamKind === 'SAC_TOKEN')!;
    const vaultStream = streams.find((s) => s.streamKind === 'VAULT_CONTRACT')!;
    assert.ok(sacStream && vaultStream);

    return {
      pool,
      vaultId,
      customerId,
      depositAddressId,
      sacStream,
      vaultStream,
      cleanup: async () => {
        await pool.end();
        await adminPool.query(`DROP SCHEMA IF EXISTS ${sName} CASCADE`);
      },
    };
  }

  before(async () => {
    const env = loadDbEnv();
    schemaName = `wflow_idx_base_${crypto.randomBytes(4).toString('hex')}`;
    adminPool = createDbPool(env.DATABASE_URL);
    await adminPool.query(`CREATE SCHEMA ${schemaName}`);
  });

  after(async () => {
    await adminPool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await adminPool.end();
  });

  it('recovers cleanly from crash during page ingestion (pre-COMMIT rollback) and suppresses duplicate replay', async () => {
    const ctx = await createIsolatedTestPool();
    try {
      const ev1 = makeMuxedTransferEvent({ id: '1001-0', ledger: 1001, amount: 25_000_000n, muxedId: 9007199254740999n });
      const ev2 = makeMuxedTransferEvent({ id: '1002-0', ledger: 1002, amount: 5_000_000n, muxedId: null });
      const rpc = new InMemoryRpcProvider('primary', 900n, 1010n, [ev1, ev2]);
      const mgr = new FailoverRpcManager([rpc], { maxTransientRetriesPerProvider: 0 });

      // Simulate crash right before COMMIT -> entire TX rolls back (events, deposits, checkpoint!)
      await assert.rejects(
        () =>
          pollSingleStream(ctx.pool, mgr, ctx.sacStream, {
            pageLimit: 10,
            maxPagesPerTick: 5,
            maxScanSpanLedgers: 500n,
            beforeCommitHook: async () => {
              throw new Error('SIMULATED_CRASH_BEFORE_COMMIT');
            },
          }),
        /SIMULATED_CRASH_BEFORE_COMMIT/,
      );

      const eventsAfterCrash = await ctx.pool.query('SELECT COUNT(*)::text AS c FROM chain_events');
      const depositsAfterCrash = await ctx.pool.query('SELECT COUNT(*)::text AS c FROM deposits');
      const cpAfterCrash = await getStreamCheckpoint(ctx.pool, ctx.sacStream);
      assert.equal(eventsAfterCrash.rows[0]?.['c'], '0');
      assert.equal(depositsAfterCrash.rows[0]?.['c'], '0');
      assert.equal(cpAfterCrash?.lastProcessedLedger, 1000n);
      assert.equal(cpAfterCrash?.lastCursor, null);

      // Restart and poll cleanly -> both events & deposits commit atomically
      const res = await pollSingleStream(ctx.pool, mgr, ctx.sacStream, {
        pageLimit: 10,
        maxPagesPerTick: 5,
        maxScanSpanLedgers: 500n,
      });
      assert.equal(res.outcome, 'POLLED');
      assert.equal(res.insertedEvents, 2);
      assert.equal(res.insertedDeposits, 2);
      assert.equal(res.checkpoint?.lastProcessedLedger, 1002n);

      // Replay same events by forcing startLedger again (failover overlap) -> 0 duplicates added
      const rpc2 = new InMemoryRpcProvider('secondary', 900n, 1010n, [ev1, ev2]);
      const mgr2 = new FailoverRpcManager([rpc2], { maxTransientRetriesPerProvider: 0 });
      const replayRes = await pollSingleStream(ctx.pool, mgr2, ctx.sacStream, {
        pageLimit: 10,
        maxPagesPerTick: 5,
        maxScanSpanLedgers: 500n,
      });
      assert.equal(replayRes.insertedEvents, 0);
      assert.equal(replayRes.duplicateEvents, 1); // ev2 at ledger 1002 re-seen on overlap
      const depCount = await ctx.pool.query('SELECT COUNT(*)::text AS c FROM deposits');
      assert.equal(depCount.rows[0]?.['c'], '2');
    } finally {
      await ctx.cleanup();
    }
  });

  it('NEVER advances checkpoint on malformed mid-page event or incomplete RPC error', async () => {
    const ctx = await createIsolatedTestPool();
    try {
      const goodEv = makeMuxedTransferEvent({ id: '1001-0', ledger: 1001, amount: 10_000n, muxedId: 9007199254740999n });
      const badEv = makeMuxedTransferEvent({ id: '1001-1', ledger: 1001, amount: 0n, muxedId: 9007199254740999n }); // invalid amount <= 0

      // 1. Incomplete/protocol RPC error -> throws, checkpoint completely unchanged
      const badRpc = new InMemoryRpcProvider('primary', 900n, 1010n, [goodEv]);
      badRpc.failEventsWith = new RpcProtocolError('primary', 'Incomplete response');
      const mgrBadRpc = new FailoverRpcManager([badRpc], { maxTransientRetriesPerProvider: 0 });
      await assert.rejects(
        () =>
          pollSingleStream(ctx.pool, mgrBadRpc, ctx.sacStream, {
            pageLimit: 10,
            maxPagesPerTick: 5,
            maxScanSpanLedgers: 500n,
          }),
        RpcProtocolError,
      );
      const cpAfterRpcErr = await getStreamCheckpoint(ctx.pool, ctx.sacStream);
      assert.equal(cpAfterRpcErr?.lastProcessedLedger, 1000n);
      assert.equal(cpAfterRpcErr?.lastCursor, null);
      assert.equal(cpAfterRpcErr?.lastEventId, null);
      assert.equal(cpAfterRpcErr?.status, 'RUNNING');

      // 2. Partial page decode failure (1 bad event after 1 good event) -> 0 rows persisted, ERROR_HALTED, checkpoint unchanged
      const decodeRpc = new InMemoryRpcProvider('primary', 900n, 1010n, [goodEv, badEv]);
      const mgrDecode = new FailoverRpcManager([decodeRpc], { maxTransientRetriesPerProvider: 0 });
      const haltedRes = await pollSingleStream(ctx.pool, mgrDecode, ctx.sacStream, {
        pageLimit: 10,
        maxPagesPerTick: 5,
        maxScanSpanLedgers: 500n,
      });
      assert.equal(haltedRes.outcome, 'HALTED_DECODE_ERROR');
      assert.equal(haltedRes.checkpoint?.status, 'ERROR_HALTED');
      assert.equal(haltedRes.checkpoint?.lastProcessedLedger, 1000n);
      assert.equal(haltedRes.checkpoint?.lastCursor, null);
      assert.equal(haltedRes.checkpoint?.lastEventId, null);

      const evCount = await ctx.pool.query('SELECT COUNT(*)::text AS c FROM chain_events');
      assert.equal(evCount.rows[0]?.['c'], '0');
    } finally {
      await ctx.cleanup();
    }
  });

  it('handles crash after transaction submission (SUBMITTED -> CONFIRMED & SWEPT) and Requirement A rescue-vs-settlement halt without unlinking deposits', async () => {
    const ctx = await createIsolatedTestPool();
    try {
      // Seed 2 confirmed deposits first via Stream A
      const depEv1 = makeMuxedTransferEvent({ id: '1001-0', ledger: 1001, amount: 25_000_000n, muxedId: 9007199254740999n });
      const depEv2 = makeMuxedTransferEvent({ id: '1002-0', ledger: 1002, amount: 15_000_000n, muxedId: 9007199254740999n });
      const sacRpc = new InMemoryRpcProvider('primary', 900n, 1010n, [depEv1, depEv2]);
      await pollSingleStream(ctx.pool, new FailoverRpcManager([sacRpc]), ctx.sacStream, {
        pageLimit: 10,
        maxPagesPerTick: 5,
        maxScanSpanLedgers: 500n,
      });

      const deps = await ctx.pool.query<{ deposit_id: string }>('SELECT deposit_id FROM deposits ORDER BY ledger ASC');
      const dep1Id = deps.rows[0]!.deposit_id;
      const dep2Id = deps.rows[1]!.deposit_id;

      // Batch 0: SUBMITTED before crash, then confirmed on restart via wflow_sweep (nonce=0)
      const batch0Id = crypto.randomUUID();
      const sweep0Id = deriveSweepId({ vaultContractId: VAULT_C, expectedNonce: 0n, sweepBatchId: batch0Id });
      await ctx.pool.query(
        `INSERT INTO sweep_batches (
           sweep_batch_id, vault_id, sac_contract_id, destination_address,
           expected_nonce, sweep_id, amount_stroops, state, tx_hash, timeout_ledger
         ) VALUES ($1, $2, $3, $4, 0, $5, 25000000, 'SUBMITTED', $6, 1030)`,
        [batch0Id, ctx.vaultId, SAC_C, ADMIN_G, sweep0Id, 'aa'.repeat(32)],
      );
      await ctx.pool.query(
        `UPDATE deposits SET status = 'SWEEP_QUEUED', sweep_batch_id = $1 WHERE deposit_id = $2`,
        [batch0Id, dep1Id],
      );

      const sweepEv0 = makeVaultActionEvent({
        id: '1005-0',
        ledger: 1005,
        eventType: 'wflow_sweep',
        sweepId: sweep0Id,
        nonce: 0n,
        amount: 25_000_000n,
      });

      // Poll 1: confirm Batch 0 on restart before next in-flight batch (S-3 single-in-flight per vault)
      const vaultRpc = new InMemoryRpcProvider('primary', 900n, 1005n, [sweepEv0]);
      const vaultRes0 = await pollSingleStream(ctx.pool, new FailoverRpcManager([vaultRpc]), ctx.vaultStream, {
        pageLimit: 10,
        maxPagesPerTick: 5,
        maxScanSpanLedgers: 500n,
      });
      assert.equal(vaultRes0.outcome, 'POLLED');
      assert.equal(vaultRes0.insertedEvents, 1);

      // Verify Batch 0 confirmed & dep1 SWEPT
      const b0 = await ctx.pool.query<{ state: string; vault_event_id: string }>('SELECT state, vault_event_id FROM sweep_batches WHERE sweep_batch_id = $1', [batch0Id]);
      assert.equal(b0.rows[0]?.state, 'CONFIRMED');
      assert.equal(b0.rows[0]?.vault_event_id, '1005-0');
      const d1 = await ctx.pool.query<{ status: string }>('SELECT status FROM deposits WHERE deposit_id = $1', [dep1Id]);
      assert.equal(d1.rows[0]?.status, 'SWEPT');

      // Batch 1: SUBMITTED at nonce=1, competing out-of-band Admin wflow_rescue arrives at nonce=1!
      const batch1Id = crypto.randomUUID();
      const sweep1Id = deriveSweepId({ vaultContractId: VAULT_C, expectedNonce: 1n, sweepBatchId: batch1Id });
      const rescue1SweepId = 'ff'.repeat(32);
      await ctx.pool.query(
        `INSERT INTO sweep_batches (
           sweep_batch_id, vault_id, sac_contract_id, destination_address,
           expected_nonce, sweep_id, amount_stroops, state, tx_hash, timeout_ledger
         ) VALUES ($1, $2, $3, $4, 1, $5, 15000000, 'SUBMITTED', $6, 1035)`,
        [batch1Id, ctx.vaultId, SAC_C, ADMIN_G, sweep1Id, 'bb'.repeat(32)],
      );
      await ctx.pool.query(
        `UPDATE deposits SET status = 'SWEEP_QUEUED', sweep_batch_id = $1 WHERE deposit_id = $2`,
        [batch1Id, dep2Id],
      );

      const rescueEv1 = makeVaultActionEvent({
        id: '1006-0',
        ledger: 1006,
        eventType: 'wflow_rescue',
        sweepId: rescue1SweepId,
        nonce: 1n,
        amount: 5_000_000n,
      });
      vaultRpc.latestLedger = parseLedgerSeq(1010n);
      vaultRpc.events.push(rescueEv1);

      // Poll 2: ingest competing out-of-band rescue event at nonce=1
      const vaultRes1 = await pollSingleStream(ctx.pool, new FailoverRpcManager([vaultRpc]), ctx.vaultStream, {
        pageLimit: 10,
        maxPagesPerTick: 5,
        maxScanSpanLedgers: 500n,
      });
      assert.equal(vaultRes1.outcome, 'POLLED');
      assert.equal(vaultRes1.insertedEvents, 1);

      // REQUIREMENT A VERIFICATION:
      // Batch 1 MUST be RECONCILIATION_REQUIRED (NOT FAILED_TERMINAL!),
      // dep2 MUST remain SWEEP_QUEUED (NOT unlinked!),
      // vault MUST be HALTED (NONCE_CONFLICT_RECONCILIATION_REQUIRED),
      // and rescueEv1 IS durably persisted in chain_events with token_contract_id!
      const b1 = await ctx.pool.query<{ state: string; error_code: string }>('SELECT state, error_code FROM sweep_batches WHERE sweep_batch_id = $1', [batch1Id]);
      assert.equal(b1.rows[0]?.state, 'RECONCILIATION_REQUIRED');
      assert.equal(b1.rows[0]?.error_code, 'COMPETING_ONCHAIN_NONCE_EVENT');

      const d2 = await ctx.pool.query<{ status: string; sweep_batch_id: string }>('SELECT status, sweep_batch_id FROM deposits WHERE deposit_id = $1', [dep2Id]);
      assert.equal(d2.rows[0]?.status, 'SWEEP_QUEUED');
      assert.equal(d2.rows[0]?.sweep_batch_id, batch1Id);

      const vaultRow = await ctx.pool.query<{ status: string; halt_reason: string }>('SELECT status, halt_reason FROM vaults WHERE vault_id = $1', [ctx.vaultId]);
      assert.equal(vaultRow.rows[0]?.status, 'HALTED');
      assert.equal(vaultRow.rows[0]?.halt_reason, 'NONCE_CONFLICT_RECONCILIATION_REQUIRED');

      const rescueEvRow = await ctx.pool.query<{ token_contract_id: string; amount_stroops: string }>(
        "SELECT token_contract_id, amount_stroops FROM chain_events WHERE event_id = '1006-0'",
      );
      assert.equal(rescueEvRow.rows[0]?.token_contract_id.trim(), SAC_C);
      assert.equal(rescueEvRow.rows[0]?.amount_stroops, '5000000');
    } finally {
      await ctx.cleanup();
    }
  });

  it('preserves deposits on clawback, halts vault, and deducts clawback in conservative available-balance estimate (Requirement C)', async () => {
    const ctx = await createIsolatedTestPool();
    try {
      const depEv = makeMuxedTransferEvent({ id: '1001-0', ledger: 1001, amount: 30_000_000n, muxedId: 9007199254740999n });
      const clawbackEv = makeClawbackEvent({ id: '1002-0', ledger: 1002, amount: 12_000_000n });
      const rpc = new InMemoryRpcProvider('primary', 900n, 1010n, [depEv, clawbackEv]);

      const res = await pollSingleStream(ctx.pool, new FailoverRpcManager([rpc]), ctx.sacStream, {
        pageLimit: 10,
        maxPagesPerTick: 5,
        maxScanSpanLedgers: 500n,
      });
      assert.equal(res.outcome, 'POLLED');
      assert.equal(res.insertedEvents, 2);

      // Historical deposit preserved untouched
      const depRes = await ctx.pool.query<{ amount_stroops: string; status: string }>('SELECT amount_stroops, status FROM deposits');
      assert.equal(depRes.rows.length, 1);
      assert.equal(depRes.rows[0]?.amount_stroops, '30000000');
      assert.equal(depRes.rows[0]?.status, 'CONFIRMED');

      // Vault halted immediately
      const vRes = await ctx.pool.query<{ status: string; halt_reason: string }>('SELECT status, halt_reason FROM vaults WHERE vault_id = $1', [ctx.vaultId]);
      assert.equal(vRes.rows[0]?.status, 'HALTED');
      assert.equal(vRes.rows[0]?.halt_reason, 'CLAWBACK_HALTED');

      // Conservative net available estimate deducts clawbackOut so clawed-back funds cannot be treated as available
      const summary = await getTokenAccountingSummary(ctx.pool, ctx.vaultId, SAC_C);
      assert.equal(summary.attributedIn, 30_000_000n);
      assert.equal(summary.clawbackOut, 12_000_000n);
      assert.equal(summary.confirmedUnsweptAttributed, 30_000_000n);
      assert.equal(summary.conservativeNetAvailableEstimate, 18_000_000n);
    } finally {
      await ctx.cleanup();
    }
  });

  it('handles lagging secondary RPC without checkpoint regression, retention gaps, CAS conflict rollback, concurrent workers, and audited chunked backfill', async () => {
    const ctx = await createIsolatedTestPool();
    try {
      const ev1 = makeMuxedTransferEvent({ id: '1005-0', ledger: 1005, amount: 10_000_000n, muxedId: 9007199254740999n });
      const primary = new InMemoryRpcProvider('primary', 900n, 1008n, [ev1]);
      const laggingSecondary = new InMemoryRpcProvider('secondary', 900n, 1003n, []); // behind 1005!

      // Advance checkpoint to ledger 1005 on Primary
      const mgr1 = new FailoverRpcManager([primary, laggingSecondary], { maxTransientRetriesPerProvider: 0 });
      const r1 = await pollSingleStream(ctx.pool, mgr1, ctx.sacStream, {
        pageLimit: 10,
        maxPagesPerTick: 5,
        maxScanSpanLedgers: 500n,
      });
      assert.equal(r1.checkpoint?.lastProcessedLedger, 1005n);
      assert.equal(r1.checkpoint?.lastChainLedger, 1008n);

      // Primary fails -> Secondary is at 1003 (< 1005) -> PROVIDER_BEHIND_CHECKPOINT, zero getEvents call, zero regression!
      primary.failHealthWith = new RpcTransientError('primary', 'down');
      const rLag = await pollSingleStream(ctx.pool, mgr1, ctx.sacStream, {
        pageLimit: 10,
        maxPagesPerTick: 5,
        maxScanSpanLedgers: 500n,
      });
      assert.equal(rLag.outcome, 'PROVIDER_BEHIND_CHECKPOINT');
      assert.equal(laggingSecondary.receivedRequests.length, 0);
      const cpAfterLag = await getStreamCheckpoint(ctx.pool, ctx.sacStream);
      assert.equal(cpAfterLag?.lastProcessedLedger, 1005n);
      assert.equal(cpAfterLag?.lastChainLedger, 1008n);
      assert.equal(cpAfterLag?.status, 'RUNNING');

      // Secondary catches up to 1010 -> resumes from startLedger=1005 cleanly
      const ev2 = makeMuxedTransferEvent({ id: '1007-0', ledger: 1007, amount: 4_000_000n, muxedId: 9007199254740999n });
      laggingSecondary.latestLedger = parseLedgerSeq('1010');
      laggingSecondary.events = [ev1, ev2];
      const rCatchup = await pollSingleStream(ctx.pool, mgr1, ctx.sacStream, {
        pageLimit: 10,
        maxPagesPerTick: 5,
        maxScanSpanLedgers: 500n,
      });
      assert.equal(rCatchup.outcome, 'POLLED');
      assert.equal(rCatchup.providerId, 'secondary');
      assert.equal(rCatchup.insertedEvents, 1); // only ev2 new; ev1 deduplicated
      assert.equal(rCatchup.checkpoint?.lastProcessedLedger, 1007n);

      // Compare-and-Swap Safeguard 1: stale expectedCheckpoint MUST throw CheckpointConflictError & roll back
      const staleCp = { ...rCatchup.checkpoint!, lastProcessedLedger: parseLedgerSeq('1000') };
      const client = await ctx.pool.connect();
      try {
        await assert.rejects(
          () =>
            commitIndexedPage(client, {
              stream: ctx.sacStream,
              expectedCheckpoint: staleCp,
              rpcProviderId: 'secondary',
              events: [],
              rawPayloadsByEventId: new Map(),
              nextCursor: null,
              nextProcessedLedger: parseLedgerSeq('1008'),
              nextEventId: null,
              observedChainLedger: parseLedgerSeq('1010'),
            }),
          CheckpointConflictError,
        );
      } finally {
        client.release();
      }

      // Concurrent worker contention: hold advisory lock manually -> second poller returns LOCK_CONTENDED
      const lockCheck = await withTryAdvisoryLock(
        ctx.pool,
        (await import('../../../packages/core/src/index.js')).deriveStreamLockKey(
          ctx.sacStream.vaultId,
          ctx.sacStream.streamKind,
          ctx.sacStream.targetContractId,
        ),
        async () => {
          const contended = await pollSingleStream(ctx.pool, mgr1, ctx.sacStream, {
            pageLimit: 10,
            maxPagesPerTick: 5,
            maxScanSpanLedgers: 500n,
          });
          assert.equal(contended.outcome, 'LOCK_CONTENDED');
        },
      );
      assert.equal(lockCheck.acquired, true);

      // Retention gap -> halts stream & vault without advancing checkpoint
      laggingSecondary.oldestLedger = parseLedgerSeq('1050');
      laggingSecondary.latestLedger = parseLedgerSeq('1100');
      const rGap = await pollSingleStream(ctx.pool, mgr1, ctx.sacStream, {
        pageLimit: 10,
        maxPagesPerTick: 5,
        maxScanSpanLedgers: 500n,
      });
      assert.equal(rGap.outcome, 'HALTED_RETENTION_GAP');
      assert.equal(rGap.checkpoint?.lastProcessedLedger, 1007n);

      // Filter-fingerprint mismatch + audited filter reset + configurable chunk backfill (--chunk-ledgers 2, --page-limit 1)
      await ctx.pool.query(
        `UPDATE indexer_checkpoints
         SET status = 'RUNNING', filter_fingerprint = $4
         WHERE vault_id = $1 AND stream_kind = $2 AND target_contract_id = $3`,
        [ctx.sacStream.vaultId, ctx.sacStream.streamKind, ctx.sacStream.targetContractId, '00'.repeat(32)],
      );
      const rFp = await pollSingleStream(ctx.pool, mgr1, ctx.sacStream, {
        pageLimit: 10,
        maxPagesPerTick: 5,
        maxScanSpanLedgers: 500n,
      });
      assert.equal(rFp.outcome, 'HALTED_FILTER_MISMATCH');
      assert.equal(rFp.checkpoint?.lastProcessedLedger, 1007n);

      // Backfill with audited filter reset across ledgers 1005..1010 using chunkLedgers=2, pageLimit=1
      const ev3 = makeMuxedTransferEvent({ id: '1009-0', ledger: 1009, amount: 2_000_000n, muxedId: 9007199254740999n });
      const archivalRpc = new InMemoryRpcProvider('archival', 1000n, 1012n, [ev1, ev2, ev3]);
      const bfRes = await backfillStreamRange(ctx.pool, new FailoverRpcManager([archivalRpc]), {
        stream: ctx.sacStream,
        fromLedger: parseLedgerSeq('1005'),
        toLedger: parseLedgerSeq('1010'),
        chunkLedgers: 2n,
        pageLimit: 1,
        maxPagesPerChunk: 5,
        filterResetAuth: { operatorId: 'op-habtamu', reason: 'Upgrade filter schema for Milestone 3C' },
      });
      assert.equal(bfRes.completed, true);
      assert.equal(bfRes.chunksProcessed, 3); // [1005..1006], [1007..1008], [1009..1010]
      assert.equal(bfRes.insertedEvents, 1); // ev3 newly ingested; ev1 & ev2 deduplicated
      assert.equal(bfRes.finalCheckpoint.status, 'RUNNING');
      assert.equal(bfRes.finalCheckpoint.filterFingerprint, ctx.sacStream.expectedFilterFingerprint);

      const auditReset = await ctx.pool.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM audit_logs WHERE action = 'OPERATOR_FILTER_RESET_AUTHORIZED'",
      );
      assert.equal(auditReset.rows[0]?.count, '1');

      // Monotonic wflow_pause & unmatched wflow_sweep post-restore halt
      const pauseNewer = makePauseEvent({ id: '1010-0', ledger: 1010, paused: true });
      const pauseOlder = makePauseEvent({ id: '1008-0', ledger: 1008, paused: false });
      const unmatchedSweep = makeVaultActionEvent({
        id: '1011-0',
        ledger: 1011,
        eventType: 'wflow_sweep',
        sweepId: 'cc'.repeat(32),
        nonce: 9n,
        amount: 1_000_000n,
      });
      const vaultRpc = new InMemoryRpcProvider('primary', 1000n, 1015n, [pauseNewer, pauseOlder, unmatchedSweep]);
      await ctx.pool.query("UPDATE vaults SET status = 'ACTIVE', halt_reason = NULL WHERE vault_id = $1", [ctx.vaultId]);
      await ensureStreamCheckpoint(ctx.pool, ctx.vaultStream, 'primary');
      await pollSingleStream(ctx.pool, new FailoverRpcManager([vaultRpc]), ctx.vaultStream, {
        pageLimit: 10,
        maxPagesPerTick: 5,
        maxScanSpanLedgers: 500n,
      });

      const vFinal = await ctx.pool.query<{ paused_on_chain: boolean; status: string; halt_reason: string }>(
        'SELECT paused_on_chain, status, halt_reason FROM vaults WHERE vault_id = $1',
        [ctx.vaultId],
      );
      assert.equal(vFinal.rows[0]?.paused_on_chain, true); // older ledger 1008 did NOT overwrite ledger 1010!
      assert.equal(vFinal.rows[0]?.status, 'HALTED');
      assert.equal(vFinal.rows[0]?.halt_reason, 'POST_RESTORE_SWEEP_RECONCILIATION_REQUIRED');
    } finally {
      await ctx.cleanup();
    }
  });

  it('prevents backfill silent event loss on chunk overflow, exact page-boundary exhaustion, invalid args, and preserves historical last_event_id (F-01, F-08, F-09)', async () => {
    const ctx = await createIsolatedTestPool();
    try {
      // Seed 3 events in chunk [1005..1006] and 1 event in chunk [1007..1008]
      const ev1 = makeMuxedTransferEvent({ id: '1005-0', ledger: 1005, amount: 1_000_000n, muxedId: 9007199254740999n });
      const ev2 = makeMuxedTransferEvent({ id: '1005-1', ledger: 1005, amount: 2_000_000n, muxedId: 9007199254740999n });
      const ev3 = makeMuxedTransferEvent({ id: '1006-0', ledger: 1006, amount: 3_000_000n, muxedId: 9007199254740999n });
      const ev4 = makeMuxedTransferEvent({ id: '1007-0', ledger: 1007, amount: 4_000_000n, muxedId: 9007199254740999n });
      const rpc = new InMemoryRpcProvider('archival', 1000n, 1020n, [ev1, ev2, ev3, ev4]);
      const mgr = new FailoverRpcManager([rpc], { maxTransientRetriesPerProvider: 0 });

      // Invalid numeric inputs MUST fail immediately
      for (const badArgs of [
        { pageLimit: 0, maxPagesPerChunk: 5, chunkLedgers: 2n },
        { pageLimit: Number.NaN, maxPagesPerChunk: 5, chunkLedgers: 2n },
        { pageLimit: 1.5, maxPagesPerChunk: 5, chunkLedgers: 2n },
        { pageLimit: 2, maxPagesPerChunk: 0, chunkLedgers: 2n },
        { pageLimit: 2, maxPagesPerChunk: Number.NaN, chunkLedgers: 2n },
        { pageLimit: 2, maxPagesPerChunk: 5, chunkLedgers: 0n },
      ]) {
        await assert.rejects(() =>
          backfillStreamRange(ctx.pool, mgr, {
            stream: ctx.sacStream,
            fromLedger: parseLedgerSeq('1005'),
            toLedger: parseLedgerSeq('1008'),
            ...badArgs,
          }),
        );
      }

      // Overflow: chunk [1005..1006] has 3 events; pageLimit=1, maxPagesPerChunk=2 -> MUST stop incomplete!
      const overflowRes = await backfillStreamRange(ctx.pool, mgr, {
        stream: ctx.sacStream,
        fromLedger: parseLedgerSeq('1005'),
        toLedger: parseLedgerSeq('1008'),
        chunkLedgers: 2n,
        pageLimit: 1,
        maxPagesPerChunk: 2,
      });
      assert.equal(overflowRes.completed, false);
      assert.equal(overflowRes.chunksProcessed, 0);
      assert.equal(overflowRes.finalCheckpoint.status, 'BACKFILLING'); // NEVER transitions to RUNNING!
      assert.equal(overflowRes.incompleteChunk?.chunkStart, 1005n);
      assert.equal(overflowRes.incompleteChunk?.chunkEndInclusive, 1006n);
      assert.equal(overflowRes.incompleteChunk?.pagesProcessedInChunk, 2);
      // Chunk [1007..1008] (ev4) MUST NOT have been skipped/started yet
      const ev4Check = await ctx.pool.query("SELECT COUNT(*)::text AS c FROM chain_events WHERE event_id = '1007-0'");
      assert.equal(ev4Check.rows[0]?.['c'], '0');

      // Exact page-boundary exhaustion: chunk [1005..1005] has EXACTLY 2 events (ev1, ev2).
      // With pageLimit=2, maxPagesPerChunk=1 -> page 0 returns 2 === pageLimit, CANNOT positively confirm exhaustion!
      const boundaryIncomplete = await backfillStreamRange(ctx.pool, mgr, {
        stream: ctx.sacStream,
        fromLedger: parseLedgerSeq('1005'),
        toLedger: parseLedgerSeq('1005'),
        chunkLedgers: 1n,
        pageLimit: 2,
        maxPagesPerChunk: 1,
      });
      assert.equal(boundaryIncomplete.completed, false);
      assert.equal(boundaryIncomplete.finalCheckpoint.status, 'BACKFILLING');

      // With pageLimit=2, maxPagesPerChunk=2 -> page 1 confirms exhaustion (0 events / endLedger) -> completed: true!
      const boundaryComplete = await backfillStreamRange(ctx.pool, mgr, {
        stream: ctx.sacStream,
        fromLedger: parseLedgerSeq('1005'),
        toLedger: parseLedgerSeq('1005'),
        chunkLedgers: 1n,
        pageLimit: 2,
        maxPagesPerChunk: 2,
      });
      assert.equal(boundaryComplete.completed, true);
      assert.equal(boundaryComplete.finalCheckpoint.status, 'RUNNING');

      // Complete full range [1005..1008] with sufficient maxPagesPerChunk -> all 4 events ingested, 0 lost
      const fullRes = await backfillStreamRange(ctx.pool, mgr, {
        stream: ctx.sacStream,
        fromLedger: parseLedgerSeq('1005'),
        toLedger: parseLedgerSeq('1008'),
        chunkLedgers: 2n,
        pageLimit: 1,
        maxPagesPerChunk: 10,
      });
      assert.equal(fullRes.completed, true);
      assert.equal(fullRes.finalCheckpoint.status, 'RUNNING');
      assert.equal(fullRes.finalCheckpoint.lastProcessedLedger, 1008n); // scanned inclusive through toLedger=1008
      assert.equal(fullRes.finalCheckpoint.lastEventId, '1007-0');
      const totalEvs = await ctx.pool.query('SELECT COUNT(*)::text AS c FROM chain_events');
      assert.equal(totalEvs.rows[0]?.['c'], '4');

      // F-09: Historical backfill of earlier range [1005..1005] MUST preserve both lastProcessedLedger AND lastEventId!
      const histRes = await backfillStreamRange(ctx.pool, mgr, {
        stream: ctx.sacStream,
        fromLedger: parseLedgerSeq('1005'),
        toLedger: parseLedgerSeq('1005'),
        chunkLedgers: 1n,
        pageLimit: 10,
        maxPagesPerChunk: 5,
      });
      assert.equal(histRes.completed, true);
      assert.equal(histRes.finalCheckpoint.lastProcessedLedger, 1008n);
      assert.equal(histRes.finalCheckpoint.lastEventId, '1007-0'); // NOT overwritten with 1005-1!

      // F-08: authorizeAuditedFilterReset negative rejection checks (checkpoint untouched)
      const client = await ctx.pool.connect();
      try {
        await assert.rejects(
          () =>
            authorizeAuditedFilterReset(client, {
              stream: ctx.sacStream,
              operatorId: '   ',
              reason: 'valid reason',
              fromLedger: parseLedgerSeq('1005'),
              toLedger: parseLedgerSeq('1008'),
            }),
          /operatorId is required/,
        );
        await assert.rejects(
          () =>
            authorizeAuditedFilterReset(client, {
              stream: ctx.sacStream,
              operatorId: 'op-1',
              reason: '',
              fromLedger: parseLedgerSeq('1005'),
              toLedger: parseLedgerSeq('1008'),
            }),
          /reason is required/,
        );
        await assert.rejects(
          () =>
            authorizeAuditedFilterReset(client, {
              stream: ctx.sacStream,
              operatorId: 'op-1',
              reason: 'bad range',
              fromLedger: parseLedgerSeq('1008'),
              toLedger: parseLedgerSeq('1007'),
            }),
          /toLedger must be >= fromLedger/,
        );
        await assert.rejects(
          () =>
            authorizeAuditedFilterReset(client, {
              stream: ctx.sacStream,
              operatorId: 'op-1',
              reason: 'attempts to skip ahead',
              fromLedger: parseLedgerSeq('1009'), // > persisted 1008!
              toLedger: parseLedgerSeq('1010'),
            }),
          /refusing to skip ledgers/,
        );
      } finally {
        client.release();
      }
      const cpAfterRejects = await getStreamCheckpoint(ctx.pool, ctx.sacStream);
      assert.equal(cpAfterRejects?.status, 'RUNNING');
      assert.equal(cpAfterRejects?.lastProcessedLedger, 1008n);
    } finally {
      await ctx.cleanup();
    }
  });

  it('fails over to Secondary when Primary passes getHealth() but fails getEvents(), and leaves checkpoint untouched when both fail (F-04)', async () => {
    const ctx = await createIsolatedTestPool();
    try {
      const ev1 = makeMuxedTransferEvent({ id: '1002-0', ledger: 1002, amount: 7_000_000n, muxedId: 9007199254740999n });
      const primary = new InMemoryRpcProvider('primary', 900n, 1010n, [ev1]);
      const secondary = new InMemoryRpcProvider('secondary', 900n, 1010n, [ev1]);

      // Primary passes getHealth() cleanly, but fails getEvents() with RpcTransientError
      primary.failEventsWith = new RpcTransientError('primary', '503 on getEvents');
      const mgr = new FailoverRpcManager([primary, secondary], { maxTransientRetriesPerProvider: 0 });

      const res = await pollSingleStream(ctx.pool, mgr, ctx.sacStream, {
        pageLimit: 10,
        maxPagesPerTick: 5,
        maxScanSpanLedgers: 500n,
      });
      assert.equal(res.outcome, 'POLLED');
      assert.equal(res.providerId, 'secondary');
      assert.equal(res.insertedEvents, 1);
      assert.equal(res.insertedDeposits, 1);
      assert.equal(res.checkpoint?.rpcProviderId, 'secondary');
      assert.equal(res.checkpoint?.lastProcessedLedger, 1002n);

      // Now BOTH Primary and Secondary pass getHealth() but fail getEvents() -> throws, checkpoint UNCHANGED
      primary.failEventsWith = new RpcProtocolError('primary', 'malformed getEvents');
      secondary.failEventsWith = new RpcTransientError('secondary', 'timeout on getEvents');
      await assert.rejects(
        () =>
          pollSingleStream(ctx.pool, mgr, ctx.sacStream, {
            pageLimit: 10,
            maxPagesPerTick: 5,
            maxScanSpanLedgers: 500n,
          }),
        RpcTransientError,
      );

      const cpAfterBothFail = await getStreamCheckpoint(ctx.pool, ctx.sacStream);
      assert.equal(cpAfterBothFail?.lastProcessedLedger, 1002n);
      assert.equal(cpAfterBothFail?.rpcProviderId, 'secondary');
      assert.equal(cpAfterBothFail?.status, 'RUNNING');
    } finally {
      await ctx.cleanup();
    }
  });

  it('enforces vault_id and attribute parity on sweep_id match and same-ledger deterministic pause ordering (F-06, F-09)', async () => {
    const ctx = await createIsolatedTestPool();
    try {
      // Seed a deposit and local SUBMITTED batch on Vault 1
      const depEv = makeMuxedTransferEvent({ id: '1001-0', ledger: 1001, amount: 25_000_000n, muxedId: 9007199254740999n });
      await pollSingleStream(ctx.pool, new FailoverRpcManager([new InMemoryRpcProvider('primary', 900n, 1010n, [depEv])]), ctx.sacStream, {
        pageLimit: 10,
        maxPagesPerTick: 5,
        maxScanSpanLedgers: 500n,
      });
      const depId = (await ctx.pool.query<{ deposit_id: string }>('SELECT deposit_id FROM deposits')).rows[0]!.deposit_id;

      const batchId = crypto.randomUUID();
      const sweepId = deriveSweepId({ vaultContractId: VAULT_C, expectedNonce: 0n, sweepBatchId: batchId });
      await ctx.pool.query(
        `INSERT INTO sweep_batches (
           sweep_batch_id, vault_id, sac_contract_id, destination_address,
           expected_nonce, sweep_id, amount_stroops, is_rescue, state, tx_hash
         ) VALUES ($1, $2, $3, $4, 0, $5, 25000000, FALSE, 'SUBMITTED', $6)`,
        [batchId, ctx.vaultId, SAC_C, ADMIN_G, sweepId, 'aa'.repeat(32)],
      );
      await ctx.pool.query(
        `UPDATE deposits SET status = 'SWEEP_QUEUED', sweep_batch_id = $1 WHERE deposit_id = $2`,
        [batchId, depId],
      );

      // 1. Mismatched-attribute event: same sweep_id on same vault, but DIFFERENT amount (20M vs 25M)!
      const mismatchEv = makeVaultActionEvent({
        id: '1005-0',
        ledger: 1005,
        eventType: 'wflow_sweep',
        sweepId,
        nonce: 0n,
        amount: 20_000_000n, // MISMATCH!
      });
      await pollSingleStream(
        ctx.pool,
        new FailoverRpcManager([new InMemoryRpcProvider('primary', 900n, 1010n, [mismatchEv])]),
        ctx.vaultStream,
        { pageLimit: 10, maxPagesPerTick: 5, maxScanSpanLedgers: 500n },
      );

      const batchAfterMismatch = await ctx.pool.query<{ state: string; error_code: string }>(
        'SELECT state, error_code FROM sweep_batches WHERE sweep_batch_id = $1',
        [batchId],
      );
      assert.equal(batchAfterMismatch.rows[0]?.state, 'RECONCILIATION_REQUIRED');
      assert.equal(batchAfterMismatch.rows[0]?.error_code, 'SWEEP_EVENT_ATTRIBUTE_MISMATCH');

      const depAfterMismatch = await ctx.pool.query<{ status: string }>(
        'SELECT status FROM deposits WHERE deposit_id = $1',
        [depId],
      );
      assert.equal(depAfterMismatch.rows[0]?.status, 'SWEEP_QUEUED'); // NOT prematurely SWEPT!

      const vault1AfterMismatch = await ctx.pool.query<{ status: string; halt_reason: string }>(
        'SELECT status, halt_reason FROM vaults WHERE vault_id = $1',
        [ctx.vaultId],
      );
      assert.equal(vault1AfterMismatch.rows[0]?.status, 'HALTED');
      assert.equal(vault1AfterMismatch.rows[0]?.halt_reason, 'SWEEP_ATTRIBUTE_MISMATCH_RECONCILIATION_REQUIRED');

      // 2. Cross-vault sweep_id collision: Vault 2 emits event carrying Vault 1's sweep_id!
      const vault2Id = crypto.randomUUID();
      const vault2C = parseContractId('CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA');
      await ctx.pool.query(
        `INSERT INTO vaults (
           vault_id, network_passphrase, contract_id, expected_wasm_hash,
           status, admin_address, sweeper_address, pauser_address, opening_ledger
         ) VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $5, $5, 1000)`,
        [vault2Id, TESTNET, vault2C, WASM_HASH, ADMIN_G],
      );
      const streams2 = await discoverMonitoredStreams(ctx.pool);
      const vault2Stream = streams2.find((s) => s.vaultId === vault2Id && s.streamKind === 'VAULT_CONTRACT')!;

      const crossVaultEv: RawRpcEventInput = {
        ...makeVaultActionEvent({
          id: '1006-0',
          ledger: 1006,
          eventType: 'wflow_sweep',
          sweepId, // Vault 1's sweep_id!
          nonce: 0n,
          amount: 25_000_000n,
        }),
        contractId: vault2C,
      };
      await pollSingleStream(
        ctx.pool,
        new FailoverRpcManager([new InMemoryRpcProvider('primary', 900n, 1010n, [crossVaultEv])]),
        vault2Stream,
        { pageLimit: 10, maxPagesPerTick: 5, maxScanSpanLedgers: 500n },
      );

      // Vault 1's batch MUST remain untouched (still RECONCILIATION_REQUIRED, NOT CONFIRMED!)
      const batch1AfterCross = await ctx.pool.query<{ state: string }>(
        'SELECT state FROM sweep_batches WHERE sweep_batch_id = $1',
        [batchId],
      );
      assert.equal(batch1AfterCross.rows[0]?.state, 'RECONCILIATION_REQUIRED');

      // Vault 2 MUST halt with CROSS_VAULT_SWEEP_ID_COLLISION
      const vault2AfterCross = await ctx.pool.query<{ status: string; halt_reason: string }>(
        'SELECT status, halt_reason FROM vaults WHERE vault_id = $1',
        [vault2Id],
      );
      assert.equal(vault2AfterCross.rows[0]?.status, 'HALTED');
      assert.equal(vault2AfterCross.rows[0]?.halt_reason, 'CROSS_VAULT_SWEEP_ID_COLLISION');

      // 3. F-09: Same-ledger deterministic wflow_pause ordering via (ledger, event_id)
      const pauseSameLedgerNewer = makePauseEvent({ id: '0000001010-0000000001', ledger: 1010, paused: true });
      const pauseSameLedgerOlder = makePauseEvent({ id: '0000001010-0000000000', ledger: 1010, paused: false });
      await pollSingleStream(
        ctx.pool,
        new FailoverRpcManager([
          new InMemoryRpcProvider('primary', 900n, 1015n, [pauseSameLedgerNewer, pauseSameLedgerOlder]),
        ]),
        ctx.vaultStream,
        { pageLimit: 10, maxPagesPerTick: 5, maxScanSpanLedgers: 500n },
      );
      const pauseCheck = await ctx.pool.query<{ paused_on_chain: boolean }>(
        'SELECT paused_on_chain FROM vaults WHERE vault_id = $1',
        [ctx.vaultId],
      );
      assert.equal(pauseCheck.rows[0]?.paused_on_chain, true);
    } finally {
      await ctx.cleanup();
    }
  });
});
