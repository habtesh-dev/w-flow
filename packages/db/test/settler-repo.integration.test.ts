import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { Keypair } from '@stellar/stellar-sdk';
import {
  InvalidStateTransitionError,
  InvariantViolationError,
  deriveVaultSettlerLockKey,
  encodeWAddress,
  evaluateReconciliation,
  parseAccountAddress,
  parseContractId,
  parseHexSha256,
  parseI128,
  parseLedgerSeq,
  parseNonNegativeI128,
  parseU64,
  validateEventId,
} from '../../core/src/index.js';
import {
  DestinationResolutionError,
  SettlerConflictError,
  abortPreparingBatchToRetryable,
  commitBatchSubmittingWriteAhead,
  confirmSweepBatchWithEvent,
  createDbPool,
  createPreparingSweepBatch,
  findActiveSweepBatchForVault,
  findIndexedVaultActionByNonce,
  findUnreconciledRescueForVault,
  getLatestReconciliationForToken,
  getMaxIndexedVaultNonce,
  getSettlementVaultById,
  getSweepAttempts,
  getSweepBatchById,
  getSweepBatchDeposits,
  getVaultStreamHealthSnapshot,
  haltVaultForSettlerSafety,
  listEligibleDepositsForToken,
  loadDbEnv,
  recordAuditedRescueReconciliation,
  recordPreflightHealthAndReconciliation,
  resolveBatchFailedRetryableAndUnlink,
  resolveBatchFailedTerminal,
  resolveVaultTokenDestination,
  runMigrations,
  syncVaultObservedPauseState,
  transitionBatchToReconciliationRequired,
  transitionBatchToSubmitted,
  verifyBatchMembershipIntegrity,
  withTryAdvisoryLock,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '..', '..', '..', 'db', 'migrations');

const VAULT_C = parseContractId('CABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34HS3K');
const VAULT2_C = parseContractId('CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA');
const SAC_C = parseContractId('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');
const ADMIN_G = parseAccountAddress(Keypair.random().publicKey());
const TREASURY1_G = parseAccountAddress(Keypair.random().publicKey());
const TREASURY2_G = parseAccountAddress(Keypair.random().publicKey());
const WASM_HASH = parseHexSha256('528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003');
const TESTNET = 'Test SDF Network ; September 2015';

describe('packages/db settler-repo PostgreSQL 16.16 integration tests (Sub-Milestone 3D.1)', () => {
  let adminPool: Pool;

  async function createFixture() {
    const env = loadDbEnv();
    const schemaName = `wflow_set_${crypto.randomBytes(6).toString('hex')}`;
    await adminPool.query(`CREATE SCHEMA ${schemaName}`);
    const pool = createDbPool(env.DATABASE_URL, { options: `-c search_path=${schemaName}` });
    await runMigrations(pool, MIGRATIONS_DIR);

    const vaultId = crypto.randomUUID();
    const tokenRowId = crypto.randomUUID();
    const dest1Id = crypto.randomUUID();
    const customerId = crypto.randomUUID();
    const depAddrId = crypto.randomUUID();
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
      `INSERT INTO vault_destinations (id, vault_id, destination_address, label, enabled)
       VALUES ($1, $2, $3, 'primary-treasury', TRUE)`,
      [dest1Id, vaultId, TREASURY1_G],
    );
    await pool.query(
      `INSERT INTO vault_tokens (
         id, vault_id, sac_contract_id, asset_descriptor, onboarding_ledger,
         max_single_sweep, window_ledgers, window_limit, default_destination_id
       ) VALUES ($1, $2, $3, 'native', 1000, 50000000, 17280, 200000000, $4)`,
      [tokenRowId, vaultId, SAC_C, dest1Id],
    );
    await pool.query(
      `INSERT INTO customers (customer_id, external_ref, status) VALUES ($1, 'cust-3d1', 'ACTIVE')`,
      [customerId],
    );
    await pool.query(
      `INSERT INTO deposit_addresses (id, vault_id, customer_id, muxed_id, w_address, status)
       VALUES ($1, $2, $3, $4::numeric, $5, 'ACTIVE')`,
      [depAddrId, vaultId, customerId, muxedId.toString(10), wAddress],
    );

    async function seedDeposit(params: {
      eventId: string;
      ledger: number;
      amount: bigint;
      classification?: 'ATTRIBUTED' | 'UNATTRIBUTED_NO_MUXED_ID';
      status?: 'CONFIRMED' | 'QUARANTINED' | 'MANUALLY_RESOLVED';
    }): Promise<string> {
      const depositId = crypto.randomUUID();
      const txHash = crypto.randomBytes(32).toString('hex');
      const classification = params.classification ?? 'ATTRIBUTED';
      const status = params.status ?? (classification === 'ATTRIBUTED' ? 'CONFIRMED' : 'QUARANTINED');

      await pool.query(
        `INSERT INTO chain_events (
           event_id, vault_id, stream_kind, contract_id, event_type,
           ledger, ledger_closed_at, tx_hash, amount_stroops, token_contract_id, raw_payload
         ) VALUES ($1, $2, 'SAC_TOKEN', $3, 'transfer', $4, now(), $5, $6::numeric, $3, '{}'::jsonb)`,
        [params.eventId, vaultId, SAC_C, params.ledger, txHash, params.amount.toString(10)],
      );
      await pool.query(
        `INSERT INTO deposits (
           deposit_id, event_id, vault_id, sac_contract_id, classification,
           customer_id, deposit_address_id, to_muxed_id, amount_stroops,
           status, ledger, tx_hash, resolution_note
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::numeric, $9::numeric, $10, $11, $12, $13)`,
        [
          depositId,
          params.eventId,
          vaultId,
          SAC_C,
          classification,
          classification === 'ATTRIBUTED' ? customerId : null,
          classification === 'ATTRIBUTED' ? depAddrId : null,
          classification === 'ATTRIBUTED' ? muxedId.toString(10) : null,
          params.amount.toString(10),
          status,
          params.ledger,
          txHash,
          status === 'MANUALLY_RESOLVED' ? 'resolved off-chain' : null,
        ],
      );
      return depositId;
    }

    return {
      pool,
      vaultId,
      tokenRowId,
      dest1Id,
      customerId,
      depAddrId,
      seedDeposit,
      cleanup: async () => {
        await pool.end();
        await adminPool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
      },
    };
  }

  before(() => {
    const env = loadDbEnv();
    adminPool = createDbPool(env.DATABASE_URL);
  });

  after(async () => {
    await adminPool.end();
  });

  it('enforces destination resolution, same-vault FK, and immutable destination snapshotting across default updates (S-1, G-4)', async () => {
    const fx = await createFixture();
    try {
      const dest2Id = crypto.randomUUID();
      await fx.pool.query(
        `INSERT INTO vault_destinations (id, vault_id, destination_address, label, enabled)
         VALUES ($1, $2, $3, 'secondary-treasury', TRUE)`,
        [dest2Id, fx.vaultId, TREASURY2_G],
      );

      // 1. Ambiguous when default_destination_id is NULL and 2 destinations are enabled
      await assert.rejects(
        () => resolveVaultTokenDestination(fx.pool, fx.vaultId, null),
        (err: unknown) => err instanceof DestinationResolutionError && err.code === 'AMBIGUOUS_DESTINATION',
      );

      // 2. Explicit default_destination_id resolves cleanly
      const resolved1 = await resolveVaultTokenDestination(fx.pool, fx.vaultId, fx.dest1Id);
      assert.equal(resolved1.destinationId, fx.dest1Id);
      assert.equal(resolved1.destinationAddress, TREASURY1_G);

      // 3. Cross-vault FK on vault_tokens.default_destination_id MUST reject another vault's destination
      const vault2Id = crypto.randomUUID();
      const foreignDestId = crypto.randomUUID();
      await fx.pool.query(
        `INSERT INTO vaults (
           vault_id, network_passphrase, contract_id, expected_wasm_hash,
           status, admin_address, sweeper_address, pauser_address, opening_ledger
         ) VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $5, $5, 1000)`,
        [vault2Id, TESTNET, VAULT2_C, WASM_HASH, ADMIN_G],
      );
      await fx.pool.query(
        `INSERT INTO vault_destinations (id, vault_id, destination_address, label, enabled)
         VALUES ($1, $2, $3, 'foreign-dest', TRUE)`,
        [foreignDestId, vault2Id, TREASURY2_G],
      );
      await assert.rejects(
        () =>
          fx.pool.query(
            `UPDATE vault_tokens SET default_destination_id = $2 WHERE id = $1`,
            [fx.tokenRowId, foreignDestId],
          ),
        (err: unknown) => typeof err === 'object' && err !== null && (err as { code?: string }).code === '23503',
      );

      // 4. Snapshot destination into PREPARING batch, then change token's default_destination_id to dest2 -> existing batch MUST remain TREASURY1_G!
      const dep1 = await fx.seedDeposit({ eventId: '1001-0', ledger: 1001, amount: 10_000_000n });
      const client = await fx.pool.connect();
      try {
        const { batch } = await createPreparingSweepBatch(client, {
          vaultId: fx.vaultId,
          networkPassphrase: TESTNET,
          vaultContractId: VAULT_C,
          sacContractId: SAC_C,
          destination: resolved1,
          expectedNonce: parseU64('0'),
          selectedDepositIds: [dep1],
          preSweepBalanceStroops: parseNonNegativeI128('10000000'),
        });

        await fx.pool.query(
          `UPDATE vault_tokens SET default_destination_id = $2 WHERE id = $1`,
          [fx.tokenRowId, dest2Id],
        );

        const reloaded = await getSweepBatchById(fx.pool, batch.sweepBatchId);
        assert.equal(reloaded?.destinationId, fx.dest1Id);
        assert.equal(reloaded?.destinationAddress, TREASURY1_G);
      } finally {
        client.release();
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('enforces S-2 membership integrity, S-3 zero replacement batch, TX 1-3 write-ahead, crash rollback, and immutable sweep_batch_deposits', async () => {
    const fx = await createFixture();
    try {
      const dep1 = await fx.seedDeposit({ eventId: '1001-0', ledger: 1001, amount: 15_000_000n });
      const dep2 = await fx.seedDeposit({ eventId: '1002-0', ledger: 1002, amount: 20_000_000n });
      const depQ = await fx.seedDeposit({
        eventId: '1003-0',
        ledger: 1003,
        amount: 5_000_000n,
        classification: 'UNATTRIBUTED_NO_MUXED_ID',
        status: 'QUARANTINED',
      });
      const depResolved = await fx.seedDeposit({
        eventId: '1004-0',
        ledger: 1004,
        amount: 3_000_000n,
        classification: 'UNATTRIBUTED_NO_MUXED_ID',
        status: 'MANUALLY_RESOLVED',
      });

      // Only ATTRIBUTED CONFIRMED deposits appear eligible (QUARANTINED & MANUALLY_RESOLVED excluded!)
      const eligible = await listEligibleDepositsForToken(fx.pool, fx.vaultId, SAC_C, 100);
      assert.deepEqual(
        eligible.map((d) => d.depositId).sort(),
        [dep1, dep2].sort(),
      );

      const dest = await resolveVaultTokenDestination(fx.pool, fx.vaultId, fx.dest1Id);
      const client = await fx.pool.connect();
      try {
        // Reject QUARANTINED or MANUALLY_RESOLVED deposit explicitly
        await assert.rejects(
          () =>
            createPreparingSweepBatch(client, {
              vaultId: fx.vaultId,
              networkPassphrase: TESTNET,
              vaultContractId: VAULT_C,
              sacContractId: SAC_C,
              destination: dest,
              expectedNonce: parseU64('0'),
              selectedDepositIds: [depQ],
              preSweepBalanceStroops: parseNonNegativeI128('43000000'),
            }),
          InvalidStateTransitionError,
        );
        await assert.rejects(
          () =>
            createPreparingSweepBatch(client, {
              vaultId: fx.vaultId,
              networkPassphrase: TESTNET,
              vaultContractId: VAULT_C,
              sacContractId: SAC_C,
              destination: dest,
              expectedNonce: parseU64('0'),
              selectedDepositIds: [depResolved],
              preSweepBalanceStroops: parseNonNegativeI128('43000000'),
            }),
          InvalidStateTransitionError,
        );

        // Crash right before TX 1 COMMIT -> zero rows persisted, deposits still CONFIRMED
        await assert.rejects(
          () =>
            createPreparingSweepBatch(client, {
              vaultId: fx.vaultId,
              networkPassphrase: TESTNET,
              vaultContractId: VAULT_C,
              sacContractId: SAC_C,
              destination: dest,
              expectedNonce: parseU64('0'),
              selectedDepositIds: [dep1, dep2],
              preSweepBalanceStroops: parseNonNegativeI128('43000000'),
              beforeCommitHook: async () => {
                throw new Error('CRASH_BEFORE_TX1_COMMIT');
              },
            }),
          /CRASH_BEFORE_TX1_COMMIT/,
        );
        assert.equal(await findActiveSweepBatchForVault(fx.pool, fx.vaultId), null);

        // Clean TX 1 -> PREPARING
        const { batch: b1 } = await createPreparingSweepBatch(client, {
          vaultId: fx.vaultId,
          networkPassphrase: TESTNET,
          vaultContractId: VAULT_C,
          sacContractId: SAC_C,
          destination: dest,
          expectedNonce: parseU64('0'),
          selectedDepositIds: [dep1],
          preSweepBalanceStroops: parseNonNegativeI128('43000000'),
        });
        assert.equal(b1.state, 'PREPARING');
        assert.equal(b1.amountStroops, 15_000_000n);
        assert.ok(b1.membershipHash);

        // Safeguard S-3: Refuse creating ANY replacement batch while b1 is active/ambiguous
        await assert.rejects(
          () =>
            createPreparingSweepBatch(client, {
              vaultId: fx.vaultId,
              networkPassphrase: TESTNET,
              vaultContractId: VAULT_C,
              sacContractId: SAC_C,
              destination: dest,
              expectedNonce: parseU64('0'),
              selectedDepositIds: [dep2],
              preSweepBalanceStroops: parseNonNegativeI128('43000000'),
            }),
          SettlerConflictError,
        );

        // Pre-sign abort PREPARING -> FAILED_RETRYABLE unlinks dep1, BUT sweep_batch_deposits remains immutably archived!
        const aborted = await abortPreparingBatchToRetryable(client, {
          sweepBatchId: b1.sweepBatchId,
          errorCode: 'SIMULATION_FAILED',
          errorDetail: 'Simulated pre-sign failure',
          vaultErrorCode: 13,
        });
        assert.equal(aborted.batch.state, 'FAILED_RETRYABLE');
        assert.equal(aborted.unlinkedDepositCount, 1);
        const archivedMembers = await getSweepBatchDeposits(fx.pool, b1.sweepBatchId);
        assert.equal(archivedMembers.length, 1);
        assert.equal(archivedMembers[0]?.depositId, dep1);

        // Create second batch covering both dep1 & dep2 -> TX 2 SUBMITTING -> TX 3 SUBMITTED -> CONFIRMED
        const { batch: b2 } = await createPreparingSweepBatch(client, {
          vaultId: fx.vaultId,
          networkPassphrase: TESTNET,
          vaultContractId: VAULT_C,
          sacContractId: SAC_C,
          destination: dest,
          expectedNonce: parseU64('0'),
          selectedDepositIds: [dep1, dep2],
          preSweepBalanceStroops: parseNonNegativeI128('43000000'),
        });

        const txHash = parseHexSha256('aa'.repeat(32));
        const sub2 = await commitBatchSubmittingWriteAhead(client, {
          sweepBatchId: b2.sweepBatchId,
          txHash,
          signerPublicKey: ADMIN_G,
          sourceAccountSeq: '100001',
          timeoutLedger: parseLedgerSeq('1050'),
          feeStroops: parseU64('150000'),
          rpcProviderId: 'primary',
          observedChainLedger: parseLedgerSeq('1026'),
        });
        assert.equal(sub2.state, 'SUBMITTING');
        assert.equal(sub2.txHash, txHash);
        assert.equal(sub2.feeStroops, 150_000n);
        await verifyBatchMembershipIntegrity(fx.pool, sub2);

        const submitted = await transitionBatchToSubmitted(client, {
          sweepBatchId: b2.sweepBatchId,
          rpcProviderId: 'primary',
          sendStatus: 'PENDING',
          observedChainLedger: parseLedgerSeq('1026'),
        });
        assert.equal(submitted.state, 'SUBMITTED');

        // Seed matching wflow_sweep chain_event for FK on sweep_batches.vault_event_id
        const sweepEvId = validateEventId('0026977398255861760-0000000001');
        await fx.pool.query(
          `INSERT INTO chain_events (
             event_id, vault_id, stream_kind, contract_id, event_type,
             ledger, ledger_closed_at, tx_hash, amount_stroops, sweep_id, sweep_nonce,
             token_contract_id, raw_payload
           ) VALUES ($1, $2, 'VAULT_CONTRACT', $3, 'wflow_sweep', 1028, now(), $4, 35000000, $5, 0, $6, '{}'::jsonb)`,
          [sweepEvId, fx.vaultId, VAULT_C, txHash, b2.sweepId, SAC_C],
        );

        const confirmed = await confirmSweepBatchWithEvent(client, {
          sweepBatchId: b2.sweepBatchId,
          vaultEventId: sweepEvId,
          confirmedLedger: parseLedgerSeq('1028'),
          onChainNonce: parseU64('1'),
          postSweepBalanceStroops: parseNonNegativeI128('8000000'),
          rpcProviderId: 'primary',
        });
        assert.equal(confirmed.batch.state, 'CONFIRMED');
        assert.equal(confirmed.sweptDepositCount, 2);
        assert.equal(confirmed.batch.postSweepBalanceStroops, 8_000_000n);

        const attempts = await getSweepAttempts(fx.pool, b2.sweepBatchId);
        assert.deepEqual(
          attempts.map((a) => a.phase),
          ['PREPARING', 'SUBMITTING', 'SUBMIT', 'CONFIRMED'],
        );
      } finally {
        client.release();
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('enforces G-2 FAILED tx recovery, archival fail-closed, Decision 3 pre-flight recon, Decision 4 rescue gate, and G-3 stream health', async () => {
    const fx = await createFixture();
    try {
      const dep1 = await fx.seedDeposit({ eventId: '1001-0', ledger: 1001, amount: 12_000_000n });
      const dest = await resolveVaultTokenDestination(fx.pool, fx.vaultId, fx.dest1Id);
      const client = await fx.pool.connect();

      try {
        // 1. G-3 stream health: no checkpoints initialized -> observedStreamCount 0, streamStatuses []
        const snap0 = await getVaultStreamHealthSnapshot(fx.pool, fx.vaultId);
        assert.equal(snap0.expectedStreamCount, 2);
        assert.equal(snap0.observedStreamCount, 0);
        assert.deepEqual(snap0.streamStatuses, []);

        // 2. Decision 3 pre-flight MATCH persists reconciliation_runs & updates vault health
        const evalOk = evaluateReconciliation({
          expectedWasmHash: WASM_HASH,
          observedWasmHash: WASM_HASH,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('12000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('0'),
          clawbackOut: parseNonNegativeI128('0'),
          onChainBalance: parseI128('12000000'),
          onChainTotalSwept: parseNonNegativeI128('0'),
          onChainTotalRescued: parseNonNegativeI128('0'),
        });
        const recOk = await recordPreflightHealthAndReconciliation(client, {
          vaultId: fx.vaultId,
          sacContractId: SAC_C,
          ledger: parseLedgerSeq('1005'),
          observedWasmHash: WASM_HASH,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('12000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('0'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: evalOk,
        });
        assert.equal(recOk.status, 'MATCH');
        const latestRec = await getLatestReconciliationForToken(fx.pool, fx.vaultId, SAC_C);
        assert.equal(latestRec?.runId, recOk.runId);

        // 3. G-2 finalized FAILED tx recovery & archival safety rejection
        const { batch } = await createPreparingSweepBatch(client, {
          vaultId: fx.vaultId,
          networkPassphrase: TESTNET,
          vaultContractId: VAULT_C,
          sacContractId: SAC_C,
          destination: dest,
          expectedNonce: parseU64('0'),
          selectedDepositIds: [dep1],
          preSweepBalanceStroops: parseNonNegativeI128('12000000'),
        });
        await commitBatchSubmittingWriteAhead(client, {
          sweepBatchId: batch.sweepBatchId,
          txHash: parseHexSha256('bb'.repeat(32)),
          signerPublicKey: ADMIN_G,
          sourceAccountSeq: '5001',
          timeoutLedger: parseLedgerSeq('1030'),
          feeStroops: parseU64('100000'),
          rpcProviderId: 'primary',
          observedChainLedger: parseLedgerSeq('1006'),
        });
        await transitionBatchToReconciliationRequired(client, {
          sweepBatchId: batch.sweepBatchId,
          errorCode: 'TX_FAILED_ON_CHAIN',
          errorDetail: 'VaultError #13 ExceedsWindowLimit',
          vaultErrorCode: 13,
        });

        // Archival error MUST throw and keep batch locked in RECONCILIATION_REQUIRED
        await assert.rejects(
          () =>
            resolveBatchFailedRetryableAndUnlink(client, {
              sweepBatchId: batch.sweepBatchId,
              transitionContext: {
                txStatus: 'FAILED',
                onChainNonce: parseU64('0'),
                sweepRecordState: 'ARCHIVAL_OR_RPC_ERROR',
                archivalOrRpcError: true,
              },
              errorCode: 'SHOULD_FAIL',
              errorDetail: 'must not pass',
            }),
          InvalidStateTransitionError,
        );

        // Clean finalized FAILED + unchanged nonce + CLEAN_NONE -> FAILED_RETRYABLE + unlink dep1
        const retried = await resolveBatchFailedRetryableAndUnlink(client, {
          sweepBatchId: batch.sweepBatchId,
          transitionContext: {
            txStatus: 'FAILED',
            onChainNonce: parseU64('0'),
            sweepRecordState: 'CLEAN_NONE',
            archivalOrRpcError: false,
          },
          errorCode: 'ONCHAIN_TX_FAILED_SAFE_RETRY',
          errorDetail: 'Verified unchanged nonce & CLEAN_NONE after finalized FAILED tx',
          vaultErrorCode: 13,
        });
        assert.equal(retried.batch.state, 'FAILED_RETRYABLE');
        assert.equal(retried.unlinkedDepositCount, 1);

        // 4. Decision 4: Any unreconciled wflow_rescue blocks createPreparingSweepBatch until audited operator clearance!
        const rescueBatchId = crypto.randomUUID();
        const rescueSweepId = 'ee'.repeat(32);
        await fx.pool.query(
          `INSERT INTO sweep_batches (
             sweep_batch_id, vault_id, sac_contract_id, destination_address,
             expected_nonce, sweep_id, amount_stroops, is_rescue, reconstructed_from_chain,
             state, confirmed_ledger
           ) VALUES ($1, $2, $3, $4, 0, $5, 1000000, TRUE, TRUE, 'CONFIRMED', 1008)`,
          [rescueBatchId, fx.vaultId, SAC_C, TREASURY1_G, rescueSweepId],
        );

        const unrec = await findUnreconciledRescueForVault(fx.pool, fx.vaultId);
        assert.equal(unrec?.kind, 'UNRECONCILED_RESCUE_BATCH');
        assert.equal(unrec?.sweepBatchId, rescueBatchId);

        await assert.rejects(
          () =>
            createPreparingSweepBatch(client, {
              vaultId: fx.vaultId,
              networkPassphrase: TESTNET,
              vaultContractId: VAULT_C,
              sacContractId: SAC_C,
              destination: dest,
              expectedNonce: parseU64('1'),
              selectedDepositIds: [dep1],
              preSweepBalanceStroops: parseNonNegativeI128('12000000'),
            }),
          SettlerConflictError,
        );

        // Reject blank operatorId, blank note, missing/non-MATCH reconciliationRunId, or direct SQL bypass
        await assert.rejects(
          () =>
            recordAuditedRescueReconciliation(client, {
              vaultId: fx.vaultId,
              sweepBatchId: rescueBatchId,
              operatorId: '  ',
              note: 'verified',
              reconciliationRunId: recOk.runId,
            }),
          InvariantViolationError,
        );
        await assert.rejects(
          () =>
            recordAuditedRescueReconciliation(client, {
              vaultId: fx.vaultId,
              sweepBatchId: rescueBatchId,
              operatorId: 'op-habtamu',
              note: '   ',
              reconciliationRunId: recOk.runId,
            }),
          InvariantViolationError,
        );
        await assert.rejects(
          () =>
            recordAuditedRescueReconciliation(client, {
              vaultId: fx.vaultId,
              sweepBatchId: rescueBatchId,
              operatorId: 'op-habtamu',
              note: 'missing run',
              reconciliationRunId: crypto.randomUUID(),
            }),
          InvariantViolationError,
        );

        // Direct SQL attempting to clear last_reconciled_at without operator/reason/evidence MUST fail CHECK (23514)
        await assert.rejects(
          () =>
            fx.pool.query(
              `UPDATE sweep_batches SET last_reconciled_at = now() WHERE sweep_batch_id = $1`,
              [rescueBatchId],
            ),
          (err: unknown) => typeof err === 'object' && err !== null && (err as { code?: string }).code === '23514',
        );

        // Ordinary settler confirmSweepBatchWithEvent MUST reject rescue batch
        await assert.rejects(
          () =>
            confirmSweepBatchWithEvent(client, {
              sweepBatchId: rescueBatchId,
              vaultEventId: validateEventId('1009-0'),
              confirmedLedger: parseLedgerSeq('1009'),
            }),
          InvariantViolationError,
        );

        // DRIFT reconciliation run MUST be rejected as rescue clearance evidence
        const driftEval = evaluateReconciliation({
          expectedWasmHash: WASM_HASH,
          observedWasmHash: WASM_HASH,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('12000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('0'),
          clawbackOut: parseNonNegativeI128('0'),
          onChainBalance: parseI128('11000000'), // 1M drift!
          onChainTotalSwept: parseNonNegativeI128('0'),
          onChainTotalRescued: parseNonNegativeI128('0'),
        });
        const recDrift = await recordPreflightHealthAndReconciliation(client, {
          vaultId: fx.vaultId,
          sacContractId: SAC_C,
          ledger: parseLedgerSeq('1007'),
          observedWasmHash: WASM_HASH,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('12000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('0'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: driftEval,
        });
        assert.equal(recDrift.status, 'DRIFT_HALTED');
        await assert.rejects(
          () =>
            recordAuditedRescueReconciliation(client, {
              vaultId: fx.vaultId,
              sweepBatchId: rescueBatchId,
              operatorId: 'op-habtamu',
              note: 'trying with drift run',
              reconciliationRunId: recDrift.runId,
            }),
          InvariantViolationError,
        );

        // Ordinary pre-flight MATCH recon accounting for the rescue MUST NOT unhalt a HALTED vault or clear the rescue batch!
        const evalPostRescueOk = evaluateReconciliation({
          expectedWasmHash: WASM_HASH,
          observedWasmHash: WASM_HASH,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('12000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('1000000'),
          clawbackOut: parseNonNegativeI128('0'),
          onChainBalance: parseI128('11000000'),
          onChainTotalSwept: parseNonNegativeI128('0'),
          onChainTotalRescued: parseNonNegativeI128('1000000'),
        });
        assert.equal(evalPostRescueOk.status, 'MATCH');
        const recPostRescueOk = await recordPreflightHealthAndReconciliation(client, {
          vaultId: fx.vaultId,
          sacContractId: SAC_C,
          ledger: parseLedgerSeq('1008'),
          observedWasmHash: WASM_HASH,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('12000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('1000000'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: evalPostRescueOk,
        });
        const stillHalted = await fx.pool.query<{ status: string }>(
          'SELECT status FROM vaults WHERE vault_id = $1',
          [fx.vaultId],
        );
        assert.equal(stillHalted.rows[0]?.status, 'HALTED');
        assert.notEqual(await findUnreconciledRescueForVault(fx.pool, fx.vaultId), null);

        // Pre-rescue recOk MUST be rejected (A-02)
        await assert.rejects(
          () =>
            recordAuditedRescueReconciliation(client, {
              vaultId: fx.vaultId,
              sweepBatchId: rescueBatchId,
              operatorId: 'op-habtamu',
              note: 'attempting pre-rescue MATCH run',
              reconciliationRunId: recOk.runId,
            }),
          InvariantViolationError,
        );

        // Audited clearance with verified post-rescue MATCH reconciliationRunId + operatorId + reason + evidence succeeds!
        const cleared = await recordAuditedRescueReconciliation(client, {
          vaultId: fx.vaultId,
          sweepBatchId: rescueBatchId,
          operatorId: 'op-habtamu',
          note: 'Verified quarantined-only rescue against on-chain balance',
          reconciliationRunId: recPostRescueOk.runId,
          evidence: { ticketId: 'OPS-304', verifiedOnChainTx: 'ee'.repeat(32) },
        });
        assert.ok(cleared.lastReconciledAt !== null);
        assert.equal(cleared.rescueReconciledBy, 'op-habtamu');
        assert.equal(cleared.rescueReconciliationNote, 'Verified quarantined-only rescue against on-chain balance');
        assert.equal(cleared.rescueReconciliationRunId, recPostRescueOk.runId);
        assert.equal(await findUnreconciledRescueForVault(fx.pool, fx.vaultId), null);

        const rescueAudit = await fx.pool.query<{ details: Record<string, unknown> }>(
          "SELECT details FROM audit_logs WHERE action = 'OPERATOR_RESCUE_RECONCILIATION_CLEARED' AND resource_id = $1",
          [rescueBatchId],
        );
        assert.equal(rescueAudit.rows.length, 1);
        assert.equal(rescueAudit.rows[0]?.details['operatorId'], 'op-habtamu');
        assert.equal(rescueAudit.rows[0]?.details['reconciliationRunId'], recPostRescueOk.runId);
        assert.ok(typeof rescueAudit.rows[0]?.details['reconciledAt'] === 'string');

        // Manually resume vault for next assertion (ordinary settler never auto-unhalts)
        await fx.pool.query("UPDATE vaults SET status = 'ACTIVE', halt_reason = NULL WHERE vault_id = $1", [
          fx.vaultId,
        ]);

        // 5. FAILED_TERMINAL refuses unlinking while vault is HALTED!
        const { batch: b3 } = await createPreparingSweepBatch(client, {
          vaultId: fx.vaultId,
          networkPassphrase: TESTNET,
          vaultContractId: VAULT_C,
          sacContractId: SAC_C,
          destination: dest,
          expectedNonce: parseU64('1'),
          selectedDepositIds: [dep1],
          preSweepBalanceStroops: parseNonNegativeI128('12000000'),
        });
        await commitBatchSubmittingWriteAhead(client, {
          sweepBatchId: b3.sweepBatchId,
          txHash: parseHexSha256('cc'.repeat(32)),
          signerPublicKey: ADMIN_G,
          sourceAccountSeq: '5002',
          timeoutLedger: parseLedgerSeq('1040'),
          feeStroops: parseU64('100000'),
          rpcProviderId: 'primary',
          observedChainLedger: parseLedgerSeq('1010'),
        });
        await transitionBatchToReconciliationRequired(client, {
          sweepBatchId: b3.sweepBatchId,
          errorCode: 'COMPETING_ONCHAIN_NONCE_EVENT',
          errorDetail: 'Competing rescue observed',
        });
        await haltVaultForSettlerSafety(client, {
          vaultId: fx.vaultId,
          haltReason: 'NONCE_CONFLICT_RECONCILIATION_REQUIRED',
          auditAction: 'VAULT_HALTED_NONCE_CONFLICT',
          details: { sweepBatchId: b3.sweepBatchId },
        });

        await assert.rejects(
          () =>
            resolveBatchFailedTerminal(client, {
              sweepBatchId: b3.sweepBatchId,
              onChainNonce: parseU64('2'),
              competingEventId: validateEventId('1012-0'),
              competingSweepId: parseHexSha256('ff'.repeat(32)),
              unlinkDeposits: true,
              errorCode: 'NONCE_CONSUMED_BY_OTHER_TX',
              errorDetail: 'Competing rescue',
            }),
          SettlerConflictError,
        );

        // Marking FAILED_TERMINAL with unlinkDeposits=false while HALTED keeps deposit safely SWEEP_QUEUED
        const termLocked = await resolveBatchFailedTerminal(client, {
          sweepBatchId: b3.sweepBatchId,
          onChainNonce: parseU64('2'),
          competingEventId: validateEventId('1012-0'),
          competingSweepId: parseHexSha256('ff'.repeat(32)),
          unlinkDeposits: false,
          errorCode: 'NONCE_CONSUMED_BY_OTHER_TX',
          errorDetail: 'Competing rescue; deposits kept locked while vault HALTED',
        });
        assert.equal(termLocked.batch.state, 'FAILED_TERMINAL');
        assert.equal(termLocked.unlinkedDepositCount, 0);
      } finally {
        client.release();
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('enforces DB-level immutability/append-only triggers on sweep_batch_deposits and sweep_attempts (Audit Area 1)', async () => {
    const fx = await createFixture();
    try {
      const dep1 = await fx.seedDeposit({ eventId: '1001-0', ledger: 1001, amount: 9_000_000n });
      const dest = await resolveVaultTokenDestination(fx.pool, fx.vaultId, fx.dest1Id);
      const client = await fx.pool.connect();
      try {
        const { batch } = await createPreparingSweepBatch(client, {
          vaultId: fx.vaultId,
          networkPassphrase: TESTNET,
          vaultContractId: VAULT_C,
          sacContractId: SAC_C,
          destination: dest,
          expectedNonce: parseU64('0'),
          selectedDepositIds: [dep1],
          preSweepBalanceStroops: parseNonNegativeI128('9000000'),
        });

        const isRestrictViolation = (err: unknown): boolean =>
          typeof err === 'object' &&
          err !== null &&
          (err as { code?: string }).code === '23001';

        // Direct SQL UPDATE, DELETE, and TRUNCATE on sweep_batch_deposits MUST be rejected by PostgreSQL trigger!
        await assert.rejects(
          () =>
            fx.pool.query(
              `UPDATE sweep_batch_deposits SET amount_stroops = 1 WHERE sweep_batch_id = $1`,
              [batch.sweepBatchId],
            ),
          isRestrictViolation,
        );
        await assert.rejects(
          () =>
            fx.pool.query(`DELETE FROM sweep_batch_deposits WHERE sweep_batch_id = $1`, [
              batch.sweepBatchId,
            ]),
          isRestrictViolation,
        );
        await assert.rejects(
          () => fx.pool.query(`TRUNCATE TABLE sweep_batch_deposits`),
          isRestrictViolation,
        );

        // Direct SQL UPDATE, DELETE, and TRUNCATE on sweep_attempts MUST be rejected by PostgreSQL trigger!
        await assert.rejects(
          () =>
            fx.pool.query(`UPDATE sweep_attempts SET outcome = 'TAMPERED' WHERE sweep_batch_id = $1`, [
              batch.sweepBatchId,
            ]),
          isRestrictViolation,
        );
        await assert.rejects(
          () => fx.pool.query(`DELETE FROM sweep_attempts WHERE sweep_batch_id = $1`, [batch.sweepBatchId]),
          isRestrictViolation,
        );
        await assert.rejects(
          () => fx.pool.query(`TRUNCATE TABLE sweep_attempts`),
          isRestrictViolation,
        );
      } finally {
        client.release();
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('prevents concurrent workers from creating duplicate active batches, double-claiming deposits, or bypassing nonce/in-flight constraints (Audit Area 2)', async () => {
    const fx = await createFixture();
    try {
      const dep1 = await fx.seedDeposit({ eventId: '1001-0', ledger: 1001, amount: 10_000_000n });
      const dep2 = await fx.seedDeposit({ eventId: '1002-0', ledger: 1002, amount: 11_000_000n });
      const dest = await resolveVaultTokenDestination(fx.pool, fx.vaultId, fx.dest1Id);

      // 1. Two concurrent PostgreSQL sessions racing createPreparingSweepBatch on the SAME deposit & SAME nonce
      const c1 = await fx.pool.connect();
      const c2 = await fx.pool.connect();
      try {
        const outcomes = await Promise.allSettled([
          createPreparingSweepBatch(c1, {
            vaultId: fx.vaultId,
            networkPassphrase: TESTNET,
            vaultContractId: VAULT_C,
            sacContractId: SAC_C,
            destination: dest,
            expectedNonce: parseU64('0'),
            selectedDepositIds: [dep1],
            preSweepBalanceStroops: parseNonNegativeI128('21000000'),
          }),
          createPreparingSweepBatch(c2, {
            vaultId: fx.vaultId,
            networkPassphrase: TESTNET,
            vaultContractId: VAULT_C,
            sacContractId: SAC_C,
            destination: dest,
            expectedNonce: parseU64('0'),
            selectedDepositIds: [dep1],
            preSweepBalanceStroops: parseNonNegativeI128('21000000'),
          }),
        ]);
        const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
        const rejected = outcomes.filter((o) => o.status === 'rejected');
        assert.equal(fulfilled.length, 1);
        assert.equal(rejected.length, 1);
        assert.ok((rejected[0] as PromiseRejectedResult).reason instanceof SettlerConflictError);

        // 2. Direct SQL bypass attempts against BOTH partial unique indexes MUST fail with 23505:
        //    (a) Different expected_nonce (1) in PREPARING on same vault -> uq_sweep_batches_single_in_flight_per_vault
        await assert.rejects(
          () =>
            fx.pool.query(
              `INSERT INTO sweep_batches (
                 sweep_batch_id, vault_id, sac_contract_id, destination_address,
                 expected_nonce, sweep_id, amount_stroops, state
               ) VALUES ($1, $2, $3, $4, 1, $5, 5000000, 'PREPARING')`,
              [crypto.randomUUID(), fx.vaultId, SAC_C, TREASURY1_G, '11'.repeat(32)],
            ),
          (err: unknown) => typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505',
        );

        //    (b) Same expected_nonce (0) in CONFIRMED on same vault -> uq_sweep_batches_active_nonce
        await assert.rejects(
          () =>
            fx.pool.query(
              `INSERT INTO sweep_batches (
                 sweep_batch_id, vault_id, sac_contract_id, destination_address,
                 expected_nonce, sweep_id, amount_stroops, state
               ) VALUES ($1, $2, $3, $4, 0, $5, 5000000, 'CONFIRMED')`,
              [crypto.randomUUID(), fx.vaultId, SAC_C, TREASURY1_G, '22'.repeat(32)],
            ),
          (err: unknown) => typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505',
        );

        // 3. Abort batch 1, then race two sessions claiming DIFFERENT deposits & DIFFERENT nonces (0 vs 1)
        const winningBatchId = (fulfilled[0] as PromiseFulfilledResult<{ batch: { sweepBatchId: string } }>).value.batch
          .sweepBatchId;
        await abortPreparingBatchToRetryable(c1, {
          sweepBatchId: winningBatchId,
          errorCode: 'RESET_FOR_CONCURRENCY_TEST',
          errorDetail: 'Reset',
        });

        const diffRace = await Promise.allSettled([
          createPreparingSweepBatch(c1, {
            vaultId: fx.vaultId,
            networkPassphrase: TESTNET,
            vaultContractId: VAULT_C,
            sacContractId: SAC_C,
            destination: dest,
            expectedNonce: parseU64('0'),
            selectedDepositIds: [dep1],
            preSweepBalanceStroops: parseNonNegativeI128('21000000'),
          }),
          createPreparingSweepBatch(c2, {
            vaultId: fx.vaultId,
            networkPassphrase: TESTNET,
            vaultContractId: VAULT_C,
            sacContractId: SAC_C,
            destination: dest,
            expectedNonce: parseU64('1'),
            selectedDepositIds: [dep2],
            preSweepBalanceStroops: parseNonNegativeI128('21000000'),
          }),
        ]);
        assert.equal(diffRace.filter((o) => o.status === 'fulfilled').length, 1);
        assert.equal(diffRace.filter((o) => o.status === 'rejected').length, 1);

        // 4. Concurrent advisory lock contention across two workers for the same vault
        const lockKey = deriveVaultSettlerLockKey(fx.vaultId);
        const outer = await withTryAdvisoryLock(fx.pool, lockKey, async () => {
          const inner = await withTryAdvisoryLock(fx.pool, lockKey, async () => 'should-not-run');
          assert.equal(inner.acquired, false);
          return 'won';
        });
        assert.equal(outer.acquired, true);
        assert.equal(outer.result, 'won');
      } finally {
        c1.release();
        c2.release();
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('rolls back atomically with zero partial state on failure at every repository transaction boundary (Audit Area 3)', async () => {
    const fx = await createFixture();
    try {
      const dep1 = await fx.seedDeposit({ eventId: '1001-0', ledger: 1001, amount: 14_000_000n });
      const dest = await resolveVaultTokenDestination(fx.pool, fx.vaultId, fx.dest1Id);
      const client = await fx.pool.connect();

      const countTable = async (table: string): Promise<number> => {
        const r = await fx.pool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM ${table}`);
        return Number(r.rows[0]?.c ?? '0');
      };

      try {
        // Boundary 1: recordPreflightHealthAndReconciliation rollback
        const evalOk = evaluateReconciliation({
          expectedWasmHash: WASM_HASH,
          observedWasmHash: WASM_HASH,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('14000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('0'),
          clawbackOut: parseNonNegativeI128('0'),
          onChainBalance: parseI128('14000000'),
          onChainTotalSwept: parseNonNegativeI128('0'),
          onChainTotalRescued: parseNonNegativeI128('0'),
        });
        await assert.rejects(
          () =>
            recordPreflightHealthAndReconciliation(client, {
              vaultId: fx.vaultId,
              sacContractId: SAC_C,
              ledger: parseLedgerSeq('1005'),
              observedWasmHash: WASM_HASH,
              pausedOnChain: false,
              openingBalance: parseI128('0'),
              attributedIn: parseNonNegativeI128('14000000'),
              unattributedIn: parseNonNegativeI128('0'),
              otherIn: parseNonNegativeI128('0'),
              sweptOut: parseNonNegativeI128('0'),
              rescuedOut: parseNonNegativeI128('0'),
              clawbackOut: parseNonNegativeI128('0'),
              evaluation: evalOk,
              beforeCommitHook: async () => {
                throw new Error('CRASH_PREFLIGHT');
              },
            }),
          /CRASH_PREFLIGHT/,
        );
        assert.equal(await countTable('reconciliation_runs'), 0);
        const vHealth = await fx.pool.query<{ last_health_check_at: Date | null }>(
          'SELECT last_health_check_at FROM vaults WHERE vault_id = $1',
          [fx.vaultId],
        );
        assert.equal(vHealth.rows[0]?.last_health_check_at, null);

        // Commit valid pre-flight recon to verify clean DB commit after rollback
        await recordPreflightHealthAndReconciliation(client, {
          vaultId: fx.vaultId,
          sacContractId: SAC_C,
          ledger: parseLedgerSeq('1005'),
          observedWasmHash: WASM_HASH,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('14000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('0'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: evalOk,
        });

        // Boundary 2: createPreparingSweepBatch rollback
        await assert.rejects(
          () =>
            createPreparingSweepBatch(client, {
              vaultId: fx.vaultId,
              networkPassphrase: TESTNET,
              vaultContractId: VAULT_C,
              sacContractId: SAC_C,
              destination: dest,
              expectedNonce: parseU64('0'),
              selectedDepositIds: [dep1],
              preSweepBalanceStroops: parseNonNegativeI128('14000000'),
              beforeCommitHook: async () => {
                throw new Error('CRASH_TX1');
              },
            }),
          /CRASH_TX1/,
        );
        assert.equal(await countTable('sweep_batches'), 0);
        assert.equal(await countTable('sweep_batch_deposits'), 0);
        assert.equal(await countTable('sweep_attempts'), 0);

        const { batch: b1 } = await createPreparingSweepBatch(client, {
          vaultId: fx.vaultId,
          networkPassphrase: TESTNET,
          vaultContractId: VAULT_C,
          sacContractId: SAC_C,
          destination: dest,
          expectedNonce: parseU64('0'),
          selectedDepositIds: [dep1],
          preSweepBalanceStroops: parseNonNegativeI128('14000000'),
        });

        // Boundary 3: abortPreparingBatchToRetryable rollback
        await assert.rejects(
          () =>
            abortPreparingBatchToRetryable(client, {
              sweepBatchId: b1.sweepBatchId,
              errorCode: 'ERR',
              errorDetail: 'detail',
              beforeCommitHook: async () => {
                throw new Error('CRASH_ABORT');
              },
            }),
          /CRASH_ABORT/,
        );
        assert.equal((await getSweepBatchById(fx.pool, b1.sweepBatchId))?.state, 'PREPARING');
        assert.equal((await getSweepAttempts(fx.pool, b1.sweepBatchId)).length, 1);

        // Boundary 4: commitBatchSubmittingWriteAhead (TX 2) rollback
        const txHash = parseHexSha256('aa'.repeat(32));
        await assert.rejects(
          () =>
            commitBatchSubmittingWriteAhead(client, {
              sweepBatchId: b1.sweepBatchId,
              txHash,
              signerPublicKey: ADMIN_G,
              sourceAccountSeq: '101',
              timeoutLedger: parseLedgerSeq('1030'),
              feeStroops: parseU64('100000'),
              rpcProviderId: 'primary',
              observedChainLedger: parseLedgerSeq('1006'),
              beforeCommitHook: async () => {
                throw new Error('CRASH_TX2');
              },
            }),
          /CRASH_TX2/,
        );
        const afterTx2Crash = await getSweepBatchById(fx.pool, b1.sweepBatchId);
        assert.equal(afterTx2Crash?.state, 'PREPARING');
        assert.equal(afterTx2Crash?.txHash, null);
        assert.equal((await getSweepAttempts(fx.pool, b1.sweepBatchId)).length, 1);

        await commitBatchSubmittingWriteAhead(client, {
          sweepBatchId: b1.sweepBatchId,
          txHash,
          signerPublicKey: ADMIN_G,
          sourceAccountSeq: '101',
          timeoutLedger: parseLedgerSeq('1030'),
          feeStroops: parseU64('100000'),
          rpcProviderId: 'primary',
          observedChainLedger: parseLedgerSeq('1006'),
        });

        // Boundary 5: transitionBatchToSubmitted (TX 3) rollback
        await assert.rejects(
          () =>
            transitionBatchToSubmitted(client, {
              sweepBatchId: b1.sweepBatchId,
              rpcProviderId: 'primary',
              sendStatus: 'PENDING',
              beforeCommitHook: async () => {
                throw new Error('CRASH_TX3');
              },
            }),
          /CRASH_TX3/,
        );
        assert.equal((await getSweepBatchById(fx.pool, b1.sweepBatchId))?.state, 'SUBMITTING');
        assert.equal((await getSweepAttempts(fx.pool, b1.sweepBatchId)).length, 2);

        await transitionBatchToSubmitted(client, {
          sweepBatchId: b1.sweepBatchId,
          rpcProviderId: 'primary',
          sendStatus: 'PENDING',
        });

        // Boundary 6: confirmSweepBatchWithEvent rollback (neither batch nor deposit updated!)
        const sweepEvId = validateEventId('0026977398255861760-0000000009');
        await fx.pool.query(
          `INSERT INTO chain_events (
             event_id, vault_id, stream_kind, contract_id, event_type,
             ledger, ledger_closed_at, tx_hash, amount_stroops, sweep_id, sweep_nonce,
             token_contract_id, raw_payload
           ) VALUES ($1, $2, 'VAULT_CONTRACT', $3, 'wflow_sweep', 1008, now(), $4, 14000000, $5, 0, $6, '{}'::jsonb)`,
          [sweepEvId, fx.vaultId, VAULT_C, txHash, b1.sweepId, SAC_C],
        );
        await assert.rejects(
          () =>
            confirmSweepBatchWithEvent(client, {
              sweepBatchId: b1.sweepBatchId,
              vaultEventId: sweepEvId,
              confirmedLedger: parseLedgerSeq('1008'),
              onChainNonce: parseU64('1'),
              beforeCommitHook: async () => {
                throw new Error('CRASH_CONFIRM');
              },
            }),
          /CRASH_CONFIRM/,
        );
        assert.equal((await getSweepBatchById(fx.pool, b1.sweepBatchId))?.state, 'SUBMITTED');
        const depStatusAfterConfirmCrash = await fx.pool.query<{ status: string }>(
          'SELECT status FROM deposits WHERE deposit_id = $1',
          [dep1],
        );
        assert.equal(depStatusAfterConfirmCrash.rows[0]?.status, 'SWEEP_QUEUED');

        // Boundary 7: resolveBatchFailedRetryableAndUnlink rollback
        await transitionBatchToReconciliationRequired(client, {
          sweepBatchId: b1.sweepBatchId,
          errorCode: 'TEST_RECON',
          errorDetail: 'Testing rollback',
        });
        await assert.rejects(
          () =>
            resolveBatchFailedRetryableAndUnlink(client, {
              sweepBatchId: b1.sweepBatchId,
              transitionContext: {
                txStatus: 'FAILED',
                onChainNonce: parseU64('0'),
                sweepRecordState: 'CLEAN_NONE',
                archivalOrRpcError: false,
              },
              errorCode: 'RETRY_ERR',
              errorDetail: 'detail',
              beforeCommitHook: async () => {
                throw new Error('CRASH_RETRYABLE');
              },
            }),
          /CRASH_RETRYABLE/,
        );
        assert.equal(
          (await getSweepBatchById(fx.pool, b1.sweepBatchId))?.state,
          'RECONCILIATION_REQUIRED',
        );
        assert.equal(
          (await fx.pool.query<{ status: string }>('SELECT status FROM deposits WHERE deposit_id = $1', [dep1]))
            .rows[0]?.status,
          'SWEEP_QUEUED',
        );

        // Boundary 8: resolveBatchFailedTerminal rollback
        await assert.rejects(
          () =>
            resolveBatchFailedTerminal(client, {
              sweepBatchId: b1.sweepBatchId,
              onChainNonce: parseU64('1'),
              competingEventId: validateEventId('1009-0'),
              competingSweepId: parseHexSha256('ff'.repeat(32)),
              unlinkDeposits: true,
              errorCode: 'TERM_ERR',
              errorDetail: 'detail',
              beforeCommitHook: async () => {
                throw new Error('CRASH_TERMINAL');
              },
            }),
          /CRASH_TERMINAL/,
        );
        assert.equal(
          (await getSweepBatchById(fx.pool, b1.sweepBatchId))?.state,
          'RECONCILIATION_REQUIRED',
        );

        // Boundary 9: recordAuditedRescueReconciliation rollback (no partial clearance or audit_logs row!)
        const rescueId = crypto.randomUUID();
        await fx.pool.query(
          `INSERT INTO sweep_batches (
             sweep_batch_id, vault_id, sac_contract_id, destination_address,
             expected_nonce, sweep_id, amount_stroops, is_rescue, reconstructed_from_chain,
             state, confirmed_ledger
           ) VALUES ($1, $2, $3, $4, 5, $5, 1000000, TRUE, TRUE, 'CONFIRMED', 1020)`,
          [rescueId, fx.vaultId, SAC_C, TREASURY1_G, 'dd'.repeat(32)],
        );
        const evalPostRescueRollback = evaluateReconciliation({
          expectedWasmHash: WASM_HASH,
          observedWasmHash: WASM_HASH,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('5000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('1000000'),
          clawbackOut: parseNonNegativeI128('0'),
          onChainBalance: parseI128('4000000'),
        });
        const recPostRescueRollback = await recordPreflightHealthAndReconciliation(client, {
          vaultId: fx.vaultId,
          sacContractId: SAC_C,
          ledger: parseLedgerSeq('1021'),
          observedWasmHash: WASM_HASH,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('5000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('1000000'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: evalPostRescueRollback,
        });
        const auditsBefore = await countTable('audit_logs');
        await assert.rejects(
          () =>
            recordAuditedRescueReconciliation(client, {
              vaultId: fx.vaultId,
              sweepBatchId: rescueId,
              operatorId: 'op-1',
              note: 'rollback test',
              reconciliationRunId: recPostRescueRollback.runId,
              beforeCommitHook: async () => {
                throw new Error('CRASH_RESCUE_CLEAR');
              },
            }),
          /CRASH_RESCUE_CLEAR/,
        );
        assert.equal((await getSweepBatchById(fx.pool, rescueId))?.lastReconciledAt, null);
        assert.equal(await countTable('audit_logs'), auditsBefore);
      } finally {
        client.release();
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('rejects direct SQL rescue clearance for cross-vault, DRIFT, and nonzero-delta MATCH runs at the PostgreSQL boundary, and succeeds for valid audited clearance', async () => {
    const fx = await createFixture();
    try {
      const client = await fx.pool.connect();
      try {
        // Seed an unreconciled on-chain rescue batch on Vault 1 (SAC_C) at confirmed_ledger = 1012
        const rescueId = crypto.randomUUID();
        await fx.pool.query(
          `INSERT INTO sweep_batches (
             sweep_batch_id, vault_id, sac_contract_id, destination_address,
             expected_nonce, sweep_id, amount_stroops, is_rescue, reconstructed_from_chain,
             state, confirmed_ledger
           ) VALUES ($1, $2, $3, $4, 7, $5, 2000000, TRUE, TRUE, 'CONFIRMED', 1012)`,
          [rescueId, fx.vaultId, SAC_C, TREASURY1_G, 'e1'.repeat(32)],
        );

        // Seed Vault 2 with a legitimate zero-delta MATCH reconciliation run on SAC_C
        const vault2Id = crypto.randomUUID();
        await fx.pool.query(
          `INSERT INTO vaults (
             vault_id, network_passphrase, contract_id, expected_wasm_hash,
             status, admin_address, sweeper_address, pauser_address, opening_ledger
           ) VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $5, $5, 1000)`,
          [vault2Id, TESTNET, VAULT2_C, WASM_HASH, ADMIN_G],
        );
        const evalMatch = evaluateReconciliation({
          expectedWasmHash: WASM_HASH,
          observedWasmHash: WASM_HASH,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('10000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('2000000'),
          clawbackOut: parseNonNegativeI128('0'),
          onChainBalance: parseI128('8000000'),
        });
        assert.equal(evalMatch.status, 'MATCH');
        assert.equal(evalMatch.deltaStroops, 0n);

        const otherVaultMatchRun = await recordPreflightHealthAndReconciliation(client, {
          vaultId: vault2Id,
          sacContractId: SAC_C,
          ledger: parseLedgerSeq('1010'),
          observedWasmHash: WASM_HASH,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('10000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('2000000'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: evalMatch,
        });

        // CASE 1 (Direct SQL): Cross-vault MATCH/zero-delta run MUST be rejected at PostgreSQL boundary (23503)
        await assert.rejects(
          () =>
            fx.pool.query(
              `UPDATE sweep_batches
               SET last_reconciled_at = now(),
                   rescue_reconciled_by = 'op-direct-sql',
                   rescue_reconciliation_note = 'cross-vault bypass attempt',
                   rescue_reconciliation_run_id = $2
               WHERE sweep_batch_id = $1`,
              [rescueId, otherVaultMatchRun.runId],
            ),
          (err: unknown) => (err as { code?: string })?.code === '23503',
        );
        assert.equal((await getSweepBatchById(fx.pool, rescueId))?.lastReconciledAt, null);

        // CASE 2 (Direct SQL): Same-vault DRIFT_HALTED (and WASM_MISMATCH_HALTED) run MUST be rejected (23514)
        const evalDrift = evaluateReconciliation({
          expectedWasmHash: WASM_HASH,
          observedWasmHash: WASM_HASH,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('10000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('2000000'),
          clawbackOut: parseNonNegativeI128('0'),
          onChainBalance: parseI128('7999500'),
        });
        assert.equal(evalDrift.status, 'DRIFT_HALTED');
        const sameVaultDriftRun = await recordPreflightHealthAndReconciliation(client, {
          vaultId: fx.vaultId,
          sacContractId: SAC_C,
          ledger: parseLedgerSeq('1011'),
          observedWasmHash: WASM_HASH,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('10000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('2000000'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: evalDrift,
        });

        await assert.rejects(
          () =>
            fx.pool.query(
              `UPDATE sweep_batches
               SET last_reconciled_at = now(),
                   rescue_reconciled_by = 'op-direct-sql',
                   rescue_reconciliation_note = 'drift bypass attempt',
                   rescue_reconciliation_run_id = $2
               WHERE sweep_batch_id = $1`,
              [rescueId, sameVaultDriftRun.runId],
            ),
          (err: unknown) => (err as { code?: string })?.code === '23514',
        );

        const wrongWasm = parseHexSha256('99'.repeat(32));
        const evalWasmMismatch = evaluateReconciliation({
          expectedWasmHash: WASM_HASH,
          observedWasmHash: wrongWasm,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('10000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('2000000'),
          clawbackOut: parseNonNegativeI128('0'),
          onChainBalance: parseI128('8000000'),
        });
        assert.equal(evalWasmMismatch.status, 'WASM_MISMATCH_HALTED');
        const sameVaultWasmMismatchRun = await recordPreflightHealthAndReconciliation(client, {
          vaultId: fx.vaultId,
          sacContractId: SAC_C,
          ledger: parseLedgerSeq('1012'),
          observedWasmHash: wrongWasm,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('10000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('2000000'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: evalWasmMismatch,
        });
        await assert.rejects(
          () =>
            fx.pool.query(
              `UPDATE sweep_batches
               SET last_reconciled_at = now(),
                   rescue_reconciled_by = 'op-direct-sql',
                   rescue_reconciliation_note = 'wasm mismatch bypass attempt',
                   rescue_reconciliation_run_id = $2
               WHERE sweep_batch_id = $1`,
              [rescueId, sameVaultWasmMismatchRun.runId],
            ),
          (err: unknown) => (err as { code?: string })?.code === '23514',
        );
        assert.equal((await getSweepBatchById(fx.pool, rescueId))?.lastReconciledAt, null);

        // CASE 3 (Direct SQL — Layer 1 & Layer 2): Same-vault MATCH run with nonzero delta MUST be rejected
        const bogusMatchRunId = crypto.randomUUID();
        // Layer 1: reconciliation_runs CHECK constraint rejects inserting MATCH with delta_stroops <> 0 (23514)
        await assert.rejects(
          () =>
            fx.pool.query(
              `INSERT INTO reconciliation_runs (
                 run_id, vault_id, sac_contract_id, ledger,
                 wasm_hash_observed, wasm_hash_match,
                 opening_balance, attributed_in, unattributed_in, other_in,
                 swept_out, rescued_out, clawback_out,
                 expected_balance, on_chain_balance, delta_stroops, status
               ) VALUES (
                 $1, $2, $3, 1013,
                 $4, TRUE,
                 0, 10000000, 0, 0,
                 0, 2000000, 0,
                 8000000, 7999500, -500, 'MATCH'
               )`,
              [bogusMatchRunId, fx.vaultId, SAC_C, WASM_HASH],
            ),
          (err: unknown) => (err as { code?: string })?.code === '23514',
        );

        // Layer 2: Even if a pre-existing corrupt MATCH row with nonzero delta existed,
        // trg_sweep_batches_validate_rescue_reconciliation independently rejects UPDATE sweep_batches (23514)
        await client.query('BEGIN');
        try {
          await client.query(
            'ALTER TABLE reconciliation_runs DROP CONSTRAINT chk_reconciliation_runs_match_invariants',
          );
          await client.query(
            `INSERT INTO reconciliation_runs (
               run_id, vault_id, sac_contract_id, ledger,
               wasm_hash_observed, wasm_hash_match,
               opening_balance, attributed_in, unattributed_in, other_in,
               swept_out, rescued_out, clawback_out,
               expected_balance, on_chain_balance, delta_stroops, status
             ) VALUES (
               $1, $2, $3, 1013,
               $4, TRUE,
               0, 10000000, 0, 0,
               0, 2000000, 0,
               8000000, 7999500, -500, 'MATCH'
             )`,
            [bogusMatchRunId, fx.vaultId, SAC_C, WASM_HASH],
          );
          await client.query('SAVEPOINT sp_case3_trigger');
          await assert.rejects(
            () =>
              client.query(
                `UPDATE sweep_batches
                 SET last_reconciled_at = now(),
                     rescue_reconciled_by = 'op-direct-sql',
                     rescue_reconciliation_note = 'nonzero-delta MATCH bypass attempt',
                     rescue_reconciliation_run_id = $2
                 WHERE sweep_batch_id = $1`,
                [rescueId, bogusMatchRunId],
              ),
            (err: unknown) => (err as { code?: string })?.code === '23514',
          );
          await client.query('ROLLBACK TO SAVEPOINT sp_case3_trigger');
        } finally {
          await client.query('ROLLBACK');
        }
        assert.equal((await getSweepBatchById(fx.pool, rescueId))?.lastReconciledAt, null);

        // Bonus DB boundary check: same-vault zero-delta MATCH for a DIFFERENT token is also rejected (23514)
        const otherTokenMatchRun = await recordPreflightHealthAndReconciliation(client, {
          vaultId: fx.vaultId,
          sacContractId: VAULT2_C,
          ledger: parseLedgerSeq('1014'),
          observedWasmHash: WASM_HASH,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('10000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('2000000'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: evalMatch,
        });
        await assert.rejects(
          () =>
            fx.pool.query(
              `UPDATE sweep_batches
               SET last_reconciled_at = now(),
                   rescue_reconciled_by = 'op-direct-sql',
                   rescue_reconciliation_note = 'wrong-token MATCH bypass attempt',
                   rescue_reconciliation_run_id = $2
               WHERE sweep_batch_id = $1`,
              [rescueId, otherTokenMatchRun.runId],
            ),
          (err: unknown) => (err as { code?: string })?.code === '23514',
        );
        await assert.rejects(
          () =>
            recordAuditedRescueReconciliation(client, {
              vaultId: fx.vaultId,
              sweepBatchId: rescueId,
              operatorId: 'op-security-lead',
              note: 'wrong-token repo attempt',
              reconciliationRunId: otherTokenMatchRun.runId,
            }),
          InvariantViolationError,
        );

        // CASE 4: Same-vault, same-token MATCH run with zero delta + complete operator identity/reason/evidence
        const validMatchRun = await recordPreflightHealthAndReconciliation(client, {
          vaultId: fx.vaultId,
          sacContractId: SAC_C,
          ledger: parseLedgerSeq('1015'),
          observedWasmHash: WASM_HASH,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('10000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('2000000'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: evalMatch,
        });

        const cleared = await recordAuditedRescueReconciliation(client, {
          vaultId: fx.vaultId,
          sweepBatchId: rescueId,
          operatorId: 'op-security-lead',
          note: 'Verified on-chain rescue tx and exact 0-stroop reconciliation delta',
          reconciliationRunId: validMatchRun.runId,
          evidence: {
            ticketId: 'INC-2026-042',
            verifiedLedger: '1015',
            txHashVerified: true,
          },
        });
        assert.ok(cleared.lastReconciledAt instanceof Date);
        assert.equal(cleared.rescueReconciledBy, 'op-security-lead');
        assert.equal(
          cleared.rescueReconciliationNote,
          'Verified on-chain rescue tx and exact 0-stroop reconciliation delta',
        );
        assert.equal(cleared.rescueReconciliationRunId, validMatchRun.runId);
        assert.equal(await findUnreconciledRescueForVault(fx.pool, fx.vaultId), null);

        const auditRes = await fx.pool.query<{ details: Record<string, unknown>; created_at: Date }>(
          `SELECT details, created_at
           FROM audit_logs
           WHERE action = 'OPERATOR_RESCUE_RECONCILIATION_CLEARED'
             AND resource_id = $1`,
          [rescueId],
        );
        assert.equal(auditRes.rows.length, 1);
        assert.equal(auditRes.rows[0]?.details['operatorId'], 'op-security-lead');
        assert.equal(auditRes.rows[0]?.details['reconciliationRunId'], validMatchRun.runId);
        assert.equal(auditRes.rows[0]?.details['reconciliationDeltaStroops'], '0');
        assert.deepEqual(auditRes.rows[0]?.details['evidence'], {
          ticketId: 'INC-2026-042',
          verifiedLedger: '1015',
          txHashVerified: true,
        });
        assert.ok(auditRes.rows[0]?.created_at instanceof Date);

        // Post-clearance immutability: direct SQL UPDATE, DELETE, TRUNCATE on reconciliation_runs MUST fail (23001)
        await assert.rejects(
          () =>
            fx.pool.query(
              `UPDATE reconciliation_runs SET status = 'DRIFT_HALTED', delta_stroops = 1 WHERE run_id = $1`,
              [validMatchRun.runId],
            ),
          (err: unknown) => (err as { code?: string })?.code === '23001',
        );
        await assert.rejects(
          () => fx.pool.query('DELETE FROM reconciliation_runs WHERE run_id = $1', [validMatchRun.runId]),
          (err: unknown) => (err as { code?: string })?.code === '23001',
        );
        await assert.rejects(
          () => fx.pool.query('TRUNCATE reconciliation_runs'),
          (err: unknown) => (err as { code?: string })?.code === '0A000',
        );
        await assert.rejects(
          () => fx.pool.query('TRUNCATE reconciliation_runs CASCADE'),
          (err: unknown) => (err as { code?: string })?.code === '23001',
        );

        // Phase 3D.2 read/sync helpers: getMaxIndexedVaultNonce, findIndexedVaultActionByNonce, syncVaultObservedPauseState
        assert.equal(await getMaxIndexedVaultNonce(fx.pool, fx.vaultId), null);
        assert.equal(await findIndexedVaultActionByNonce(fx.pool, fx.vaultId, parseU64('0')), null);

        const evSweepId = parseHexSha256('77'.repeat(32));
        const evTxHash = parseHexSha256('88'.repeat(32));
        await fx.pool.query(
          `INSERT INTO chain_events (
             event_id, vault_id, stream_kind, contract_id, event_type,
             ledger, ledger_closed_at, tx_hash, to_address, amount_stroops,
             sweep_id, sweep_nonce, token_contract_id, raw_payload
           ) VALUES ($1, $2, 'VAULT_CONTRACT', $3, 'wflow_sweep', 1020, now(), $4, $5, 5000000, $6, 4, $7, '{}'::jsonb)`,
          ['1020-0', fx.vaultId, VAULT_C, evTxHash, TREASURY1_G, evSweepId, SAC_C],
        );
        assert.equal(await getMaxIndexedVaultNonce(fx.pool, fx.vaultId), 4n);
        const foundAction = await findIndexedVaultActionByNonce(fx.pool, fx.vaultId, parseU64('4'));
        assert.ok(foundAction);
        assert.equal(foundAction.eventType, 'wflow_sweep');
        assert.equal(foundAction.sweepId, evSweepId);
        assert.equal(foundAction.amountStroops, 5_000_000n);

        await syncVaultObservedPauseState(client, {
          vaultId: fx.vaultId,
          pausedOnChain: true,
          source: 'UNIT_TEST',
        });
        const vPauseRow = await fx.pool.query<{ paused_on_chain: boolean }>(
          'SELECT paused_on_chain FROM vaults WHERE vault_id = $1',
          [fx.vaultId],
        );
        assert.equal(vPauseRow.rows[0]?.paused_on_chain, true);

        // Phase 3D.2 hardening (R-03 & R-04): getSettlementVaultById + TX2 pause/halt gate + HALTED unlink gate
        const reloadedVault = await getSettlementVaultById(fx.pool, fx.vaultId);
        assert.ok(reloadedVault);
        assert.equal(reloadedVault.pausedOnChain, true);
        assert.equal(await getSettlementVaultById(fx.pool, crypto.randomUUID()), null);

        // Create a PREPARING batch while ACTIVE/unpaused, then pause vault -> TX 2 MUST reject with SettlerConflictError (R-03)
        await fx.pool.query(`UPDATE vaults SET status = 'ACTIVE', paused_on_chain = FALSE WHERE vault_id = $1`, [
          fx.vaultId,
        ]);
        const depR03 = await fx.seedDeposit({ eventId: '1090-0', ledger: 1090, amount: 5_000_000n });
        const destR03 = await resolveVaultTokenDestination(fx.pool, fx.vaultId, fx.dest1Id);
        const { batch: prepR03 } = await createPreparingSweepBatch(client, {
          vaultId: fx.vaultId,
          networkPassphrase: TESTNET,
          vaultContractId: VAULT_C,
          sacContractId: SAC_C,
          destination: destR03,
          expectedNonce: parseU64('10'),
          selectedDepositIds: [depR03],
          preSweepBalanceStroops: parseNonNegativeI128('5000000'),
        });
        await fx.pool.query(`UPDATE vaults SET paused_on_chain = TRUE WHERE vault_id = $1`, [fx.vaultId]);
        await assert.rejects(
          () =>
            commitBatchSubmittingWriteAhead(client, {
              sweepBatchId: prepR03.sweepBatchId,
              txHash: parseHexSha256('44'.repeat(32)),
              signerPublicKey: ADMIN_G,
              sourceAccountSeq: '6001',
              timeoutLedger: parseLedgerSeq('1150'),
              feeStroops: parseU64('100000'),
              rpcProviderId: 'primary',
              observedChainLedger: parseLedgerSeq('1100'),
            }),
          SettlerConflictError,
        );
        // Unpause -> TX 2 succeeds, then HALT vault -> resolveBatchFailedRetryableAndUnlink MUST reject (R-04)
        await fx.pool.query(`UPDATE vaults SET paused_on_chain = FALSE WHERE vault_id = $1`, [fx.vaultId]);
        await commitBatchSubmittingWriteAhead(client, {
          sweepBatchId: prepR03.sweepBatchId,
          txHash: parseHexSha256('44'.repeat(32)),
          signerPublicKey: ADMIN_G,
          sourceAccountSeq: '6001',
          timeoutLedger: parseLedgerSeq('1150'),
          feeStroops: parseU64('100000'),
          rpcProviderId: 'primary',
          observedChainLedger: parseLedgerSeq('1100'),
        });
        await fx.pool.query(`UPDATE vaults SET status = 'HALTED', halt_reason = 'TEST_HALT' WHERE vault_id = $1`, [
          fx.vaultId,
        ]);
        await assert.rejects(
          () =>
            resolveBatchFailedRetryableAndUnlink(client, {
              sweepBatchId: prepR03.sweepBatchId,
              transitionContext: {
                txStatus: 'FAILED',
                sweepRecordState: 'CLEAN_NONE',
                onChainNonce: parseU64('10'),
                expectedNonce: parseU64('10'),
              },
              errorCode: 'TEST_UNLINK_ON_HALTED',
              errorDetail: 'Should reject when vault is HALTED',
            }),
          SettlerConflictError,
        );
      } finally {
        client.release();
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('Phase 4B.1 / A-02: enforces pre-rescue ledger, timestamp, cumulative rescued_out, non-superseded, non-reusable, immutability, NULL confirmed_ledger, and concurrency checks at both PostgreSQL and TS boundaries', async () => {
    const fx = await createFixture();
    try {
      const client = await fx.pool.connect();
      try {
        const makeMatchEval = (rescued: bigint) =>
          evaluateReconciliation({
            expectedWasmHash: WASM_HASH,
            observedWasmHash: WASM_HASH,
            openingBalance: parseI128('0'),
            attributedIn: parseNonNegativeI128('20000000'),
            unattributedIn: parseNonNegativeI128('0'),
            otherIn: parseNonNegativeI128('0'),
            sweptOut: parseNonNegativeI128('0'),
            rescuedOut: parseNonNegativeI128(rescued.toString(10)),
            clawbackOut: parseNonNegativeI128('0'),
            onChainBalance: parseI128((20_000_000n - rescued).toString(10)),
          });

        // 0. Pre-rescue MATCH run (recorded BEFORE rescue1 is created, with higher ledger 2000 and rescued_out 5M)
        //    Tests Test #2: older timestamp / causal sequence (run_seq < created_seq)
        const preRescueMatchRun = await recordPreflightHealthAndReconciliation(client, {
          vaultId: fx.vaultId,
          sacContractId: SAC_C,
          ledger: parseLedgerSeq('2000'),
          observedWasmHash: WASM_HASH,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('20000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('5000000'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: makeMatchEval(5_000_000n),
        });

        // Seed Rescue #1: nonce=1, confirmed_ledger=1050, amount=5,000,000
        const rescue1Id = crypto.randomUUID();
        await fx.pool.query(
          `INSERT INTO sweep_batches (
             sweep_batch_id, vault_id, sac_contract_id, destination_address,
             expected_nonce, sweep_id, amount_stroops, is_rescue, reconstructed_from_chain,
             state, confirmed_ledger
           ) VALUES ($1, $2, $3, $4, 1, $5, 5000000, TRUE, TRUE, 'CONFIRMED', 1050)`,
          [rescue1Id, fx.vaultId, SAC_C, TREASURY1_G, 'a1'.repeat(32)],
        );

        // Seed Rescue with NULL confirmed_ledger -> MUST fail closed at both SQL and TS layers!
        const nullLedgerRescueId = crypto.randomUUID();
        await fx.pool.query(
          `INSERT INTO sweep_batches (
             sweep_batch_id, vault_id, sac_contract_id, destination_address,
             expected_nonce, sweep_id, amount_stroops, is_rescue, reconstructed_from_chain,
             state, confirmed_ledger
           ) VALUES ($1, $2, $3, $4, 0, $5, 1000000, TRUE, TRUE, 'CONFIRMED', NULL)`,
          [nullLedgerRescueId, fx.vaultId, SAC_C, TREASURY1_G, 'a0'.repeat(32)],
        );

        // Helper for direct SQL rescue clearance attempt
        const directSqlClear = (batchId: string, runId: string, note = 'direct-sql') =>
          fx.pool.query(
            `UPDATE sweep_batches
             SET last_reconciled_at = now(),
                 rescue_reconciled_by = 'op-direct-sql',
                 rescue_reconciliation_note = $3,
                 rescue_reconciliation_run_id = $2
             WHERE sweep_batch_id = $1`,
            [batchId, runId, note],
          );

        // A-02 Test #2 (Pre-rescue timestamp / causal sequence): BOTH direct SQL (23514) and TS MUST reject
        await assert.rejects(
          () => directSqlClear(rescue1Id, preRescueMatchRun.runId, 'pre-rescue timestamp'),
          (err: unknown) => (err as { code?: string })?.code === '23514',
        );
        await assert.rejects(
          () =>
            recordAuditedRescueReconciliation(client, {
              vaultId: fx.vaultId,
              sweepBatchId: rescue1Id,
              operatorId: 'op-sec',
              note: 'pre-rescue timestamp',
              reconciliationRunId: preRescueMatchRun.runId,
            }),
          InvariantViolationError,
        );

        // A-02 Test #1 (Lower ledger < confirmed_ledger 1050, even though created AFTER rescue1): BOTH MUST reject
        const lowerLedgerRun = await recordPreflightHealthAndReconciliation(client, {
          vaultId: fx.vaultId,
          sacContractId: SAC_C,
          ledger: parseLedgerSeq('1049'),
          observedWasmHash: WASM_HASH,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('20000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('6000000'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: makeMatchEval(6_000_000n),
        });
        await assert.rejects(
          () => directSqlClear(rescue1Id, lowerLedgerRun.runId, 'lower ledger'),
          (err: unknown) => (err as { code?: string })?.code === '23514',
        );
        await assert.rejects(
          () =>
            recordAuditedRescueReconciliation(client, {
              vaultId: fx.vaultId,
              sweepBatchId: rescue1Id,
              operatorId: 'op-sec',
              note: 'lower ledger',
              reconciliationRunId: lowerLedgerRun.runId,
            }),
          InvariantViolationError,
        );

        // Fail-closed NULL confirmed_ledger check (even with fresh post-creation MATCH run!)
        await assert.rejects(
          () => directSqlClear(nullLedgerRescueId, lowerLedgerRun.runId, 'null confirmed_ledger'),
          (err: unknown) => (err as { code?: string })?.code === '23514',
        );
        await assert.rejects(
          () =>
            recordAuditedRescueReconciliation(client, {
              vaultId: fx.vaultId,
              sweepBatchId: nullLedgerRescueId,
              operatorId: 'op-sec',
              note: 'null confirmed_ledger',
              reconciliationRunId: lowerLedgerRun.runId,
            }),
          InvariantViolationError,
        );

        // Remove the synthetic NULL-ledger rescue before cumulative accounting assertions on real rescues
        await fx.pool.query('DELETE FROM sweep_batches WHERE sweep_batch_id = $1', [nullLedgerRescueId]);

        // A-02 Test #3 (Insufficient rescued_out: 4,999,999 < 5,000,000): BOTH MUST reject
        const insufficientRescuedRun = await recordPreflightHealthAndReconciliation(client, {
          vaultId: fx.vaultId,
          sacContractId: SAC_C,
          ledger: parseLedgerSeq('1055'),
          observedWasmHash: WASM_HASH,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('20000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('4999999'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: makeMatchEval(4_999_999n),
        });
        await assert.rejects(
          () => directSqlClear(rescue1Id, insufficientRescuedRun.runId, 'insufficient rescued_out'),
          (err: unknown) => (err as { code?: string })?.code === '23514',
        );
        await assert.rejects(
          () =>
            recordAuditedRescueReconciliation(client, {
              vaultId: fx.vaultId,
              sweepBatchId: rescue1Id,
              operatorId: 'op-sec',
              note: 'insufficient rescued_out',
              reconciliationRunId: insufficientRescuedRun.runId,
            }),
          InvariantViolationError,
        );

        // Valid post-rescue MATCH run for Rescue #1 (ledger 1060, rescued_out 5,000,000)
        const postRescue1MatchA = await recordPreflightHealthAndReconciliation(client, {
          vaultId: fx.vaultId,
          sacContractId: SAC_C,
          ledger: parseLedgerSeq('1060'),
          observedWasmHash: WASM_HASH,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('20000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('5000000'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: makeMatchEval(5_000_000n),
        });

        // A-02 Test #4 (Newer DRIFT_HALTED invalidating earlier post-rescue MATCH): BOTH MUST reject
        const driftAfterMatchEval = evaluateReconciliation({
          expectedWasmHash: WASM_HASH,
          observedWasmHash: WASM_HASH,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('20000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('5000000'),
          clawbackOut: parseNonNegativeI128('0'),
          onChainBalance: parseI128('14999999'),
        });
        await recordPreflightHealthAndReconciliation(client, {
          vaultId: fx.vaultId,
          sacContractId: SAC_C,
          ledger: parseLedgerSeq('1061'),
          observedWasmHash: WASM_HASH,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('20000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('5000000'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: driftAfterMatchEval,
        });
        await assert.rejects(
          () => directSqlClear(rescue1Id, postRescue1MatchA.runId, 'invalidated by newer drift'),
          (err: unknown) => (err as { code?: string })?.code === '23514',
        );
        await assert.rejects(
          () =>
            recordAuditedRescueReconciliation(client, {
              vaultId: fx.vaultId,
              sweepBatchId: rescue1Id,
              operatorId: 'op-sec',
              note: 'invalidated by newer drift',
              reconciliationRunId: postRescue1MatchA.runId,
            }),
          InvariantViolationError,
        );

        // Fresh MATCH after drift resolves -> A-02 Test #10 & #11 (valid clearance + concurrent race!)
        const postRescue1MatchB = await recordPreflightHealthAndReconciliation(client, {
          vaultId: fx.vaultId,
          sacContractId: SAC_C,
          ledger: parseLedgerSeq('1062'),
          observedWasmHash: WASM_HASH,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('20000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('5000000'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: makeMatchEval(5_000_000n),
        });

        // A-02 Test #11 (Concurrent reconciliation attempts on Rescue #1 -> exactly ONE succeeds, zero duplicate audit rows!)
        const cA = await fx.pool.connect();
        const cB = await fx.pool.connect();
        try {
          const [resA, resB] = await Promise.allSettled([
            recordAuditedRescueReconciliation(cA, {
              vaultId: fx.vaultId,
              sweepBatchId: rescue1Id,
              operatorId: 'op-concurrent-a',
              note: 'Concurrent clearance A',
              reconciliationRunId: postRescue1MatchB.runId,
            }),
            recordAuditedRescueReconciliation(cB, {
              vaultId: fx.vaultId,
              sweepBatchId: rescue1Id,
              operatorId: 'op-concurrent-b',
              note: 'Concurrent clearance B',
              reconciliationRunId: postRescue1MatchB.runId,
            }),
          ]);
          const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
          const rejected = [resA, resB].filter((r) => r.status === 'rejected');
          assert.equal(fulfilled.length, 1, 'Exactly one concurrent rescue clearance must succeed');
          assert.equal(rejected.length, 1, 'Second concurrent rescue clearance must fail closed');
          assert.ok((rejected[0] as PromiseRejectedResult).reason instanceof SettlerConflictError);
        } finally {
          cA.release();
          cB.release();
        }
        const clearedAudits = await fx.pool.query<{ c: string }>(
          `SELECT COUNT(*)::text AS c FROM audit_logs WHERE action = 'OPERATOR_RESCUE_RECONCILIATION_CLEARED' AND resource_id = $1`,
          [rescue1Id],
        );
        assert.equal(clearedAudits.rows[0]?.c, '1');

        // A-02 Test #8 & #9 (Overwrite already-cleared rescue evidence via Direct SQL & TS repo): BOTH MUST reject!
        const postRescue1MatchC = await recordPreflightHealthAndReconciliation(client, {
          vaultId: fx.vaultId,
          sacContractId: SAC_C,
          ledger: parseLedgerSeq('1063'),
          observedWasmHash: WASM_HASH,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('20000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('5000000'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: makeMatchEval(5_000_000n),
        });
        await assert.rejects(
          () => directSqlClear(rescue1Id, postRescue1MatchC.runId, 'silent overwrite attempt'),
          (err: unknown) => (err as { code?: string })?.code === '23001',
        );
        await assert.rejects(
          () =>
            fx.pool.query(
              `UPDATE sweep_batches
               SET last_reconciled_at = NULL, rescue_reconciled_by = NULL,
                   rescue_reconciliation_note = NULL, rescue_reconciliation_run_id = NULL
               WHERE sweep_batch_id = $1`,
              [rescue1Id],
            ),
          (err: unknown) => (err as { code?: string })?.code === '23001',
        );
        await assert.rejects(
          () =>
            recordAuditedRescueReconciliation(client, {
              vaultId: fx.vaultId,
              sweepBatchId: rescue1Id,
              operatorId: 'op-overwrite',
              note: 'TS overwrite attempt',
              reconciliationRunId: postRescue1MatchC.runId,
            }),
          SettlerConflictError,
        );

        // Seed Rescue #2: nonce=2, confirmed_ledger=1070, amount=2,000,000 (cumulative rescued now 7,000,000!)
        const rescue2Id = crypto.randomUUID();
        await fx.pool.query(
          `INSERT INTO sweep_batches (
             sweep_batch_id, vault_id, sac_contract_id, destination_address,
             expected_nonce, sweep_id, amount_stroops, is_rescue, reconstructed_from_chain,
             state, confirmed_ledger
           ) VALUES ($1, $2, $3, $4, 2, $5, 2000000, TRUE, TRUE, 'CONFIRMED', 1070)`,
          [rescue2Id, fx.vaultId, SAC_C, TREASURY1_G, 'a2'.repeat(32)],
        );

        // A-02 Test #3b (Cumulative accounting trap: rescued_out=5,000,000 >= rescue2.amount 2,000,000,
        //   yet < required cumulative 7,000,000!) -> BOTH direct SQL & TS MUST reject!
        const nonCumulativeRun = await recordPreflightHealthAndReconciliation(client, {
          vaultId: fx.vaultId,
          sacContractId: SAC_C,
          ledger: parseLedgerSeq('1075'),
          observedWasmHash: WASM_HASH,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('20000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('5000000'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: makeMatchEval(5_000_000n),
        });
        await assert.rejects(
          () => directSqlClear(rescue2Id, nonCumulativeRun.runId, 'cumulative mismatch'),
          (err: unknown) => (err as { code?: string })?.code === '23514',
        );
        await assert.rejects(
          () =>
            recordAuditedRescueReconciliation(client, {
              vaultId: fx.vaultId,
              sweepBatchId: rescue2Id,
              operatorId: 'op-sec',
              note: 'cumulative mismatch',
              reconciliationRunId: nonCumulativeRun.runId,
            }),
          InvariantViolationError,
        );

        // A-02 Test #7 (Attempt to reuse one reconciliation run for multiple distinct rescue events):
        //   Seed Rescue #3 (nonce=3, ledger=1070, amount=1,000,000) and a fresh MATCH run accounting for 8,000,000.
        //   Clear Rescue #2 with that run, then attempt to reuse the SAME runId for Rescue #3 -> MUST reject!
        const rescue3Id = crypto.randomUUID();
        await fx.pool.query(
          `INSERT INTO sweep_batches (
             sweep_batch_id, vault_id, sac_contract_id, destination_address,
             expected_nonce, sweep_id, amount_stroops, is_rescue, reconstructed_from_chain,
             state, confirmed_ledger
           ) VALUES ($1, $2, $3, $4, 3, $5, 1000000, TRUE, TRUE, 'CONFIRMED', 1070)`,
          [rescue3Id, fx.vaultId, SAC_C, TREASURY1_G, 'a3'.repeat(32)],
        );
        const postRescue2And3Run = await recordPreflightHealthAndReconciliation(client, {
          vaultId: fx.vaultId,
          sacContractId: SAC_C,
          ledger: parseLedgerSeq('1080'),
          observedWasmHash: WASM_HASH,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('20000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('8000000'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: makeMatchEval(8_000_000n),
        });
        await recordAuditedRescueReconciliation(client, {
          vaultId: fx.vaultId,
          sweepBatchId: rescue2Id,
          operatorId: 'op-sec',
          note: 'Clear rescue #2 with unique run',
          reconciliationRunId: postRescue2And3Run.runId,
        });
        // Reuse of postRescue2And3Run.runId for Rescue #3 MUST be rejected by BOTH direct SQL (23505) and TS!
        await assert.rejects(
          () => directSqlClear(rescue3Id, postRescue2And3Run.runId, 'reuse attempt SQL'),
          (err: unknown) => (err as { code?: string })?.code === '23505',
        );
        await assert.rejects(
          () =>
            recordAuditedRescueReconciliation(client, {
              vaultId: fx.vaultId,
              sweepBatchId: rescue3Id,
              operatorId: 'op-sec',
              note: 'reuse attempt TS',
              reconciliationRunId: postRescue2And3Run.runId,
            }),
          InvariantViolationError,
        );

        // Fresh dedicated run for Rescue #3 succeeds cleanly
        const postRescue3DedicatedRun = await recordPreflightHealthAndReconciliation(client, {
          vaultId: fx.vaultId,
          sacContractId: SAC_C,
          ledger: parseLedgerSeq('1081'),
          observedWasmHash: WASM_HASH,
          pausedOnChain: false,
          openingBalance: parseI128('0'),
          attributedIn: parseNonNegativeI128('20000000'),
          unattributedIn: parseNonNegativeI128('0'),
          otherIn: parseNonNegativeI128('0'),
          sweptOut: parseNonNegativeI128('0'),
          rescuedOut: parseNonNegativeI128('8000000'),
          clawbackOut: parseNonNegativeI128('0'),
          evaluation: makeMatchEval(8_000_000n),
        });
        const cleared3 = await recordAuditedRescueReconciliation(client, {
          vaultId: fx.vaultId,
          sweepBatchId: rescue3Id,
          operatorId: 'op-sec',
          note: 'Clear rescue #3 with dedicated run',
          reconciliationRunId: postRescue3DedicatedRun.runId,
        });
        assert.equal(cleared3.rescueReconciliationRunId, postRescue3DedicatedRun.runId);
      } finally {
        client.release();
      }
    } finally {
      await fx.cleanup();
    }
  });
});
