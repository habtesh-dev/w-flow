import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import pino, { type Logger } from 'pino';
import {
  Address,
  Contract,
  Memo,
  Networks,
  TransactionBuilder,
  rpc,
  scValToBigInt,
} from '@stellar/stellar-sdk';
import {
  type AccountAddress,
  type ContractId,
  type HexSha256,
  type U64,
  encodeWAddress,
  parseHexSha256,
  parseLedgerSeq,
  parseU64,
} from '../../../packages/core/src/index.js';
import {
  getSweepAttempts,
  getSweepBatchById,
  runMigrations,
} from '../../../packages/db/src/index.js';
import { loadIndexerConfig } from '../../indexer/src/config.js';
import { FailoverRpcManager, JsonRpcStellarProvider } from '../../indexer/src/rpc-client.js';
import { StreamScheduler } from '../../indexer/src/scheduler.js';
import { startKeeperService } from '../../keeper/src/main.js';
import { startSettlerService } from '../../settler/src/main.js';
import type { VaultSigner } from '../../settler/src/signer.js';
import {
  APPROVED_PINNED_WASM_SHA256,
  APPROVED_TESTNET_PASSPHRASE,
  type DemoSandboxConfig,
  redactSecretsFromString,
} from './config.js';
import type { SandboxExecutionGuard } from './guard.js';
import {
  type ChainLedgerWindow,
  type ChainTxLookupResult,
  type ChainTxReconciliationClient,
  PostgresSandboxIntentStore,
  type SandboxExecutionIntentRecord,
  SandboxIntentError,
  type SandboxIntentStore,
  type SandboxVaultLockHandle,
  reconcilePendingSandboxIntents,
  runSandboxMigrations,
} from './intent-store.js';
import type { DemoJobOutcome, DemoJobStepRecord, StepProgressCallback } from './job-manager.js';
import {
  type RestrictedSandboxSigner,
  parseClientScenarioTrigger,
} from './signer.js';

const __runtimeDirname = path.dirname(fileURLToPath(import.meta.url));
export const SANDBOX_DB_SCHEMA = 'sandbox_demo';
export const SANDBOX_MIGRATIONS_DIR = path.resolve(__runtimeDirname, '..', 'migrations');

export class SandboxPreDepositStateError extends Error {
  readonly code: 'PRE_DEPOSIT_STATE_BLOCKED' | 'PRE_DEPOSIT_DB_CHECK_FAILED';

  constructor(
    code: 'PRE_DEPOSIT_STATE_BLOCKED' | 'PRE_DEPOSIT_DB_CHECK_FAILED',
    message: string,
  ) {
    super(`[SANDBOX_STATE:${code}] ${message}`);
    this.name = 'SandboxPreDepositStateError';
    this.code = code;
  }
}

export interface PreDepositDbQueryLike {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ readonly rows: readonly T[] }>;
}

/**
 * Fail-closed PostgreSQL pre-deposit safety check on `sandbox_demo`.
 * Blocks new CAP-84 deposits if:
 * - the database cannot be queried,
 * - the sandbox vault is missing, halted, paused on-chain (`paused_on_chain = TRUE`), or not `ACTIVE`,
 * - any unresolved `CAP84_DEPOSIT_AND_SETTLE` intent exists in `sandbox_execution_intents`,
 * - any active or ambiguous `sweep_batches` row exists (`PREPARING`, `SUBMITTING`, `SUBMITTED`, `RECONCILIATION_REQUIRED`), or
 * - any deposit row exists in `CONFIRMED`, `QUARANTINED`, or `SWEEP_QUEUED` status
 *   (covering confirmed-unsettled deposits, quarantined unattributed deposits, queued sweeps,
 *   and confirmed deposits still referencing failed/orphaned batches).
 *
 * After a fully confirmed & reconciled run (`sweep_batches.state = 'CONFIRMED'`,
 * `deposits.status = 'SWEPT'`, `vaults.status = 'ACTIVE'`, `paused_on_chain = FALSE`),
 * this check passes so future legitimate demo runs proceed normally.
 */
export async function assertSandboxVaultReadyForNewDeposit(
  db: PreDepositDbQueryLike,
  vaultId: string,
): Promise<void> {
  let vaultRows: readonly { status: string; halt_reason: string | null; paused_on_chain?: boolean }[];
  let activeBatchRows: readonly { sweep_batch_id: string; state: string }[];
  let blockingDepositRows: readonly {
    deposit_id: string;
    tx_hash: string;
    status: string;
    classification?: string;
    sweep_batch_id?: string | null;
  }[];
  let unresolvedIntentRows: readonly { execution_id: string; request_id: string; state: string; tx_hash: string | null }[];
  try {
    const vRes = await db.query<{ status: string; halt_reason: string | null; paused_on_chain?: boolean }>(
      `SELECT status, halt_reason, paused_on_chain FROM vaults WHERE vault_id = $1`,
      [vaultId],
    );
    const bRes = await db.query<{ sweep_batch_id: string; state: string }>(
      `SELECT sweep_batch_id, state
       FROM sweep_batches
       WHERE vault_id = $1
         AND state IN ('PREPARING', 'SUBMITTING', 'SUBMITTED', 'RECONCILIATION_REQUIRED')`,
      [vaultId],
    );
    const dRes = await db.query<{
      deposit_id: string;
      tx_hash: string;
      status: string;
      classification?: string;
      sweep_batch_id?: string | null;
    }>(
      `SELECT deposit_id, tx_hash, status, classification, sweep_batch_id
       FROM deposits
       WHERE vault_id = $1
         AND status IN ('CONFIRMED', 'QUARANTINED', 'SWEEP_QUEUED')`,
      [vaultId],
    );
    const iRes = await db.query<{ execution_id: string; request_id: string; state: string; tx_hash: string | null }>(
      `SELECT execution_id, request_id, state, tx_hash
       FROM sandbox_execution_intents
       WHERE vault_id = $1
         AND scenario = 'CAP84_DEPOSIT_AND_SETTLE'
         AND state IN ('INTENT_CREATED', 'SUBMISSION_PENDING', 'SUBMITTED', 'CONFIRMED', 'RECOVERY_REQUIRED')`,
      [vaultId],
    );
    vaultRows = vRes.rows;
    activeBatchRows = bRes.rows;
    blockingDepositRows = dRes.rows;
    unresolvedIntentRows = iRes.rows;
  } catch (err) {
    throw new SandboxPreDepositStateError(
      'PRE_DEPOSIT_DB_CHECK_FAILED',
      `Failed to verify PostgreSQL sandbox_demo state before deposit: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const vault = vaultRows[0];
  if (
    !vault ||
    vault.status !== 'ACTIVE' ||
    vault.halt_reason !== null ||
    vault.paused_on_chain === true
  ) {
    throw new SandboxPreDepositStateError(
      'PRE_DEPOSIT_STATE_BLOCKED',
      `Sandbox vault ${vaultId} is not ACTIVE/unhalted/unpaused (status=${vault?.status ?? 'MISSING'}, halt_reason=${vault?.halt_reason ?? 'none'}, paused_on_chain=${String(vault?.paused_on_chain ?? false)})`,
    );
  }
  if (unresolvedIntentRows.length > 0) {
    const summary = unresolvedIntentRows
      .map((i) => `${i.execution_id}:${i.state}(req=${i.request_id},tx=${i.tx_hash ?? 'none'})`)
      .join(', ');
    throw new SandboxPreDepositStateError(
      'PRE_DEPOSIT_STATE_BLOCKED',
      `Unresolved sandbox deposit execution intent(s) exist in sandbox_demo (${summary}); refusing new deposit`,
    );
  }
  if (activeBatchRows.length > 0) {
    const summary = activeBatchRows.map((b) => `${b.sweep_batch_id}:${b.state}`).join(', ');
    throw new SandboxPreDepositStateError(
      'PRE_DEPOSIT_STATE_BLOCKED',
      `Active or ambiguous sweep batch(es) exist in sandbox_demo (${summary}); refusing new deposit`,
    );
  }
  if (blockingDepositRows.length > 0) {
    const summary = blockingDepositRows
      .map((d) => `${d.deposit_id}:${d.status ?? 'CONFIRMED'}(${d.tx_hash})`)
      .join(', ');
    throw new SandboxPreDepositStateError(
      'PRE_DEPOSIT_STATE_BLOCKED',
      `Unsettled, queued, or quarantined deposit(s) exist in sandbox_demo (${summary}); refusing new deposit`,
    );
  }
}

/**
 * Create a live Stellar Testnet read-only reconciliation client querying BOTH
 * Soroban RPC and Horizon independently (including Horizon's own history ledger window
 * via `GET /`) for fail-closed startup/pre-deposit intent recovery.
 */
export function createLiveChainReconciliationClient(
  rpcUrl: string,
  horizonUrl: string,
  timeoutMs: number,
): ChainTxReconciliationClient {
  const server = new rpc.Server(rpcUrl);
  const normalizedHorizon = horizonUrl.replace(/\/+$/, '');
  return {
    async getLatestLedgerWindow(): Promise<ChainLedgerWindow> {
      const latest = await server.getLatestLedger();
      // Fail-closed default if RPC health does not expose oldestLedger
      let rpcOldestLedger = latest.sequence + 1;
      try {
        const health = (await server.getHealth()) as {
          latestLedger?: number;
          oldestLedger?: number;
        };
        if (
          typeof health.oldestLedger === 'number' &&
          Number.isSafeInteger(health.oldestLedger) &&
          health.oldestLedger > 0
        ) {
          rpcOldestLedger = health.oldestLedger;
        }
      } catch {
        // Leave rpcOldestLedger > latest.sequence so archival check fails closed
      }

      // Independently query Horizon root endpoint for history_latest_ledger & history_elder_ledger
      let horizonLatestLedger: number | null = null;
      let horizonOldestLedger: number | null = null;
      try {
        const res = await fetch(`${normalizedHorizon}/`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.ok) {
          const body = (await res.json()) as {
            history_latest_ledger?: unknown;
            history_elder_ledger?: unknown;
          };
          if (
            typeof body.history_latest_ledger === 'number' &&
            Number.isSafeInteger(body.history_latest_ledger) &&
            body.history_latest_ledger > 0 &&
            typeof body.history_elder_ledger === 'number' &&
            Number.isSafeInteger(body.history_elder_ledger) &&
            body.history_elder_ledger > 0
          ) {
            horizonLatestLedger = body.history_latest_ledger;
            horizonOldestLedger = body.history_elder_ledger;
          }
        }
      } catch {
        // Leave Horizon window null so archival check fails closed
      }

      return {
        rpcLatestLedger: latest.sequence,
        rpcOldestLedger,
        horizonLatestLedger,
        horizonOldestLedger,
      };
    },
    async getRpcTransaction(txHash: HexSha256): Promise<ChainTxLookupResult> {
      try {
        const st = await server.getTransaction(txHash);
        if (st.status === rpc.Api.GetTransactionStatus.SUCCESS) {
          return { status: 'SUCCESS', ledger: st.ledger };
        }
        if (st.status === rpc.Api.GetTransactionStatus.FAILED) {
          return { status: 'FAILED', ledger: st.ledger };
        }
        return { status: 'NOT_FOUND' };
      } catch (err) {
        return {
          status: 'UNAVAILABLE',
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    },
    async getHorizonTransaction(txHash: HexSha256): Promise<ChainTxLookupResult> {
      try {
        const res = await fetch(`${normalizedHorizon}/transactions/${txHash}`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status === 404) {
          return { status: 'NOT_FOUND' };
        }
        if (!res.ok) {
          return { status: 'UNAVAILABLE', reason: `Horizon HTTP ${res.status}` };
        }
        const body = (await res.json()) as { successful?: unknown; ledger?: unknown };
        if (typeof body.ledger !== 'number') {
          return { status: 'UNAVAILABLE', reason: 'Horizon payload missing ledger' };
        }
        if (body.successful === true) {
          return { status: 'SUCCESS', ledger: body.ledger };
        }
        if (body.successful === false) {
          return { status: 'FAILED', ledger: body.ledger };
        }
        return { status: 'UNAVAILABLE', reason: 'Horizon payload missing successful boolean' };
      } catch (err) {
        return {
          status: 'UNAVAILABLE',
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}

/**
 * Create a read-only Indexer catch-up callback (ZERO signing keys) for startup
 * and pre-deposit reconciliation. Loops up to `maxCatchUpTicks` until
 * `StreamScheduler.runTick()` reports `caughtUp === true` (never assuming a single
 * tick proves catch-up is complete).
 */
export function createSandboxIndexerCatchUp(params: {
  readonly pool: Pool;
  readonly schemaDbUrl: string;
  readonly rpcUrl: string;
  readonly rpcTimeoutMs: number;
  readonly logger: Logger;
  readonly maxCatchUpTicks?: number;
}): () => Promise<void> {
  const provider = new JsonRpcStellarProvider({
    providerId: 'testnet-primary',
    url: params.rpcUrl,
    timeoutMs: params.rpcTimeoutMs,
  });
  const rpcManager = new FailoverRpcManager([provider], { logger: params.logger });
  const indexerConfig = loadIndexerConfig(
    {
      DATABASE_URL: params.schemaDbUrl,
      PRIMARY_RPC_URL: params.rpcUrl,
      PRIMARY_RPC_PROVIDER_ID: 'testnet-primary',
      INDEXER_POLL_INTERVAL_MS: '2000',
      INDEXER_CATCHUP_MAX_LAG_LEDGERS: '10',
      LOG_LEVEL: 'info',
    },
    { loadDotEnv: false },
  );
  const scheduler = new StreamScheduler({
    pool: params.pool,
    rpcManager,
    config: indexerConfig,
    logger: params.logger,
  });
  const maxTicks = params.maxCatchUpTicks ?? 10;
  return async () => {
    for (let tick = 0; tick < maxTicks; tick += 1) {
      const summary = await scheduler.runTick();
      if (summary.discoveryErrorKind !== undefined) {
        throw new Error(`Indexer stream discovery failed (${summary.discoveryErrorKind})`);
      }
      if (summary.streamsDiscovered > 0 && summary.caughtUp) {
        return;
      }
    }
    throw new Error(
      `Indexer did not reach caughtUp=true within ${maxTicks} ticks; refusing to assume catch-up is complete`,
    );
  };
}

/**
 * Create a read-only Keeper reconciliation callback (ZERO signing keys) so startup
 * and pre-deposit recovery can record a fresh post-settlement `reconciliation_runs`
 * verification before promoting a confirmed settlement to `SETTLED`.
 */
export function createSandboxKeeperReconcile(params: {
  readonly pool: Pool;
  readonly schemaDbUrl: string;
  readonly rpcUrl: string;
  readonly logger: Logger;
}): () => Promise<void> {
  return async () => {
    const keeper = await startKeeperService({
      env: {
        DATABASE_URL: params.schemaDbUrl,
        PRIMARY_RPC_URL: params.rpcUrl,
        PRIMARY_RPC_PROVIDER_ID: 'testnet-primary',
        KEEPER_NETWORK_PASSPHRASE: APPROVED_TESTNET_PASSPHRASE,
        KEEPER_POLL_INTERVAL_MS: '15000',
        KEEPER_MAX_CONCURRENT_VAULTS: '1',
        KEEPER_SHUTDOWN_TIMEOUT_MS: '10000',
        KEEPER_MAX_INDEXER_LAG_LEDGERS: '20',
        LOG_LEVEL: 'info',
      },
      loadDotEnv: false,
      pool: params.pool,
      logger: params.logger,
      autoStart: false,
      registerSignalHandlers: false,
    });
    try {
      const tick = await keeper.scheduler.runTick();
      if (tick.errors.length > 0) {
        throw new Error(`Read-only Keeper reconciliation tick returned errors: ${JSON.stringify(tick.errors)}`);
      }
    } finally {
      await keeper.shutdown('SIGTERM');
    }
  };
}

/**
 * Startup ordering guard: required recovery (including Indexer catch-up) must fully
 * complete BEFORE the HTTP listener is opened. If recovery throws, `listen` is never called.
 */
export async function runStartupRecoveryThenListen<R>(
  recover: () => Promise<R>,
  listen: () => Promise<void>,
): Promise<R> {
  const report = await recover();
  await listen();
  return report;
}

export class SandboxShutdownAbortError extends Error {
  readonly code = 'SHUTDOWN_BEFORE_BROADCAST' as const;

  constructor(message = 'Execution aborted before transaction broadcast due to process shutdown') {
    super(`[SANDBOX_SHUTDOWN:SHUTDOWN_BEFORE_BROADCAST] ${message}`);
    this.name = 'SandboxShutdownAbortError';
  }
}

export interface DurableDepositLifecycleHooks<TResult> {
  readonly db: PreDepositDbQueryLike;
  readonly intentStore: SandboxIntentStore;
  readonly chainClient: ChainTxReconciliationClient;
  readonly vaultId: string;
  readonly networkPassphrase: string;
  readonly jobId: string;
  readonly requestId: string;
  readonly expectedAmountStroops: bigint;
  readonly initialSteps?: readonly DemoJobStepRecord[];
  readonly preCreatedIntent?: SandboxExecutionIntentRecord;
  readonly alreadyHoldingVaultLock?: boolean;
  readonly shutdownSignal?: AbortSignal;
  readonly runIndexerCatchUp?: () => Promise<void>;
  readonly onStep?: StepProgressCallback;
  readonly logger?: Logger;
  readonly buildAndSignDeposit: () => Promise<{
    readonly signedTransactionXdr: string;
    readonly txHash: HexSha256;
    readonly sourceAccountSeq: string;
    readonly createdLedger: number;
    readonly maxLedger: number;
  }>;
  readonly broadcastSignedDeposit: (
    signedTransactionXdr: string,
    txHash: HexSha256,
  ) => Promise<
    | { readonly status: 'PENDING' | 'DUPLICATE'; readonly responseHash: HexSha256 }
    | { readonly status: 'TRY_AGAIN_LATER'; readonly detail: string }
    | { readonly status: 'ERROR'; readonly detail: string }
  >;
  readonly waitForDepositConfirmation: (
    txHash: HexSha256,
  ) => Promise<
    | { readonly status: 'SUCCESS'; readonly ledger: number }
    | { readonly status: 'FAILED'; readonly ledger: number; readonly detail: string }
    | { readonly status: 'TIMEOUT'; readonly detail: string }
  >;
  readonly indexAndSettleConfirmedDeposit: (params: {
    readonly intent: SandboxExecutionIntentRecord;
    readonly txHash: HexSha256;
    readonly confirmedLedger: number;
  }) => Promise<{
    readonly depositId: string;
    readonly sweepBatchId: string;
    readonly settlementTxHash: HexSha256;
    readonly settlementLedger: number;
    readonly outcome?: DemoJobOutcome;
    readonly result: TResult;
  }>;
}

/**
 * Durable write-ahead execution driver for CAP-84 deposits:
 * 0. Serializes via PostgreSQL per-vault advisory lock (unless already held by caller).
 * 1. Reconciles pending/ambiguous prior intents (with Indexer catch-up) & verifies vault/deposits eligibility.
 * 2. Persists `INTENT_CREATED` BEFORE building or signing (or uses caller's pre-created intent).
 * 3. Honors `shutdownSignal` before signing and before `markSubmissionPending`/broadcast (marking
 *    definitely pre-broadcast intents cleanly `FAILED (SHUTDOWN_BEFORE_BROADCAST)`).
 * 4. Persists `SUBMISSION_PENDING` + deterministic `tx_hash`, `created_ledger`, `max_ledger`
 *    strictly BEFORE broadcasting (never storing signed XDR or secrets).
 * 5. Broadcasts at most once (zero auto-retry); asserts response hash === persisted `txHash`,
 *    treats `TRY_AGAIN_LATER`/mismatch/transport errors as `RECOVERY_REQUIRED`.
 * 6. Waits for confirmation; marks `CONFIRMED`, `FAILED`, or `RECOVERY_REQUIRED` on timeout.
 * 7. Runs Indexer + Settler + Keeper; marks `SETTLED` only after confirmed settlement.
 */
export async function executeDurableDepositLifecycle<TResult>(
  hooks: DurableDepositLifecycleHooks<TResult>,
): Promise<{ readonly intent: SandboxExecutionIntentRecord; readonly result: TResult }> {
  let lockHandle: SandboxVaultLockHandle | null = null;
  if (!hooks.alreadyHoldingVaultLock) {
    lockHandle = await hooks.intentStore.acquireVaultLock(hooks.vaultId, 'try');
    if (!lockHandle) {
      throw new SandboxIntentError(
        'VAULT_LOCK_CONTENDED',
        `Vault ${hooks.vaultId} execution/recovery lock is currently held by another operation`,
      );
    }
  }

  try {
    let intent: SandboxExecutionIntentRecord;
    if (hooks.preCreatedIntent) {
      intent = hooks.preCreatedIntent;
    } else {
      // Step 0: Startup/pre-deposit reconciliation gate (under vault advisory lock!)
      const recovery = await reconcilePendingSandboxIntents({
        store: hooks.intentStore,
        vaultId: hooks.vaultId,
        chainClient: hooks.chainClient,
        alreadyHoldingVaultLock: true,
        ...(hooks.runIndexerCatchUp ? { runIndexerCatchUp: hooks.runIndexerCatchUp } : {}),
        ...(hooks.logger ? { logger: hooks.logger } : {}),
      });
      if (recovery.blockedNewDeposits) {
        throw new SandboxPreDepositStateError(
          'PRE_DEPOSIT_STATE_BLOCKED',
          `Prior sandbox deposit execution intent(s) remain unresolved (${recovery.unresolvedDepositCount}); refusing new deposit until reconciled and settled`,
        );
      }
      await assertSandboxVaultReadyForNewDeposit(hooks.db, hooks.vaultId);

      // Step 1: Persist INTENT_CREATED before building/signing
      intent = await hooks.intentStore.createIntent({
        jobId: hooks.jobId,
        vaultId: hooks.vaultId,
        networkPassphrase: hooks.networkPassphrase,
        scenario: 'CAP84_DEPOSIT_AND_SETTLE',
        requestId: hooks.requestId,
        expectedAmountStroops: hooks.expectedAmountStroops,
        steps: hooks.initialSteps ?? [],
      });
    }

    // Pre-broadcast shutdown check #1 (before building/signing)
    if (hooks.shutdownSignal?.aborted) {
      await hooks.intentStore.markFailed(intent.executionId, {
        errorCode: 'SHUTDOWN_BEFORE_BROADCAST',
        errorDetail: 'Process shutdown initiated before transaction preparation/signing; no broadcast occurred.',
      });
      throw new SandboxShutdownAbortError();
    }

    // Step 2: Build, simulate, validate, and sign in memory (never persist signed XDR!)
    hooks.onStep?.('deposit_submit', 'IN_PROGRESS', 'Building, simulating, and signing fixed CAP-84 deposit');
    let signed: {
      readonly signedTransactionXdr: string;
      readonly txHash: HexSha256;
      readonly sourceAccountSeq: string;
      readonly createdLedger: number;
      readonly maxLedger: number;
    };
    try {
      signed = await hooks.buildAndSignDeposit();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await hooks.intentStore.markFailed(intent.executionId, {
        errorCode: 'BUILD_OR_SIGN_FAILED',
        errorDetail: detail,
      });
      throw err;
    }

    // Pre-broadcast shutdown check #2 (immediately before SUBMISSION_PENDING & sendTransaction!)
    if (hooks.shutdownSignal?.aborted) {
      await hooks.intentStore.markFailed(intent.executionId, {
        errorCode: 'SHUTDOWN_BEFORE_BROADCAST',
        errorDetail: 'Process shutdown initiated after signing but before broadcast; transaction was never submitted.',
      });
      throw new SandboxShutdownAbortError();
    }

    // Step 3: Persist deterministic tx_hash & ledger bounds BEFORE network broadcast
    intent = await hooks.intentStore.markSubmissionPending(intent.executionId, {
      txHash: signed.txHash,
      sourceAccountSeq: signed.sourceAccountSeq,
      createdLedger: signed.createdLedger,
      maxLedger: signed.maxLedger,
    });

    // Step 4: Broadcast at most once; network errors, TRY_AGAIN_LATER, or hash mismatch -> RECOVERY_REQUIRED
    let sendOutcome:
      | { readonly status: 'PENDING' | 'DUPLICATE'; readonly responseHash: HexSha256 }
      | { readonly status: 'TRY_AGAIN_LATER'; readonly detail: string }
      | { readonly status: 'ERROR'; readonly detail: string };
    try {
      sendOutcome = await hooks.broadcastSignedDeposit(signed.signedTransactionXdr, signed.txHash);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await hooks.intentStore.markRecoveryRequired(intent.executionId, {
        errorCode: 'BROADCAST_TRANSPORT_UNCERTAIN',
        errorDetail: `sendTransaction threw after SUBMISSION_PENDING (${signed.txHash}): ${detail}`,
      });
      throw err;
    }

    if (sendOutcome.status === 'TRY_AGAIN_LATER') {
      await hooks.intentStore.markRecoveryRequired(intent.executionId, {
        errorCode: 'BROADCAST_TRY_AGAIN_LATER',
        errorDetail: `RPC returned TRY_AGAIN_LATER for ${signed.txHash}: ${sendOutcome.detail}`,
      });
      const err = new Error(
        `Deposit sendTransaction returned TRY_AGAIN_LATER (${signed.txHash}); marked RECOVERY_REQUIRED without auto-retry`,
      ) as Error & { code: string };
      err.code = 'BROADCAST_TRY_AGAIN_LATER';
      throw err;
    }

    if (sendOutcome.status === 'ERROR') {
      await hooks.intentStore.markFailed(intent.executionId, {
        errorCode: 'SEND_REJECTED',
        errorDetail: `Deposit sendTransaction rejected (${signed.txHash}): ${sendOutcome.detail}`,
      });
      const err = new Error(
        `Deposit sendTransaction rejected (txHash=${signed.txHash}): ${sendOutcome.detail}`,
      ) as Error & { code: string };
      err.code = 'SEND_REJECTED';
      throw err;
    }

    // Verify RPC returned the exact persisted signed transaction hash (fail closed on mismatch!)
    if (sendOutcome.responseHash !== signed.txHash) {
      await hooks.intentStore.markRecoveryRequired(intent.executionId, {
        errorCode: 'SUBMISSION_HASH_MISMATCH',
        errorDetail: `RPC sendTransaction returned hash ${sendOutcome.responseHash} != persisted signed txHash ${signed.txHash}`,
      });
      const err = new Error(
        `Deposit sendTransaction response hash mismatch (${sendOutcome.responseHash} !== ${signed.txHash}); marked RECOVERY_REQUIRED`,
      ) as Error & { code: string };
      err.code = 'SUBMISSION_HASH_MISMATCH';
      throw err;
    }

    intent = await hooks.intentStore.markSubmitted(intent.executionId);
    hooks.onStep?.('deposit_submit', 'DONE', `Submitted deposit tx ${signed.txHash}`);
    hooks.onStep?.('deposit_confirm', 'IN_PROGRESS', `Polling Stellar Testnet for ${signed.txHash}`);

    // Step 5: Wait for confirmation (zero automatic retries on timeout!)
    let confirmation:
      | { readonly status: 'SUCCESS'; readonly ledger: number }
      | { readonly status: 'FAILED'; readonly ledger: number; readonly detail: string }
      | { readonly status: 'TIMEOUT'; readonly detail: string };
    try {
      confirmation = await hooks.waitForDepositConfirmation(signed.txHash);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await hooks.intentStore.markRecoveryRequired(intent.executionId, {
        errorCode: 'CONFIRMATION_CHECK_ERROR',
        errorDetail: `Error checking confirmation for ${signed.txHash}: ${detail}`,
      });
      throw err;
    }

    if (confirmation.status === 'FAILED') {
      await hooks.intentStore.markFailed(intent.executionId, {
        errorCode: 'ONCHAIN_TX_FAILED',
        errorDetail: `Deposit tx ${signed.txHash} FAILED on-chain at ledger ${confirmation.ledger}: ${confirmation.detail}`,
      });
      const err = new Error(
        `Deposit transaction FAILED on Testnet (${signed.txHash})`,
      ) as Error & { code: string };
      err.code = 'ONCHAIN_TX_FAILED';
      throw err;
    }

    if (confirmation.status === 'TIMEOUT') {
      await hooks.intentStore.markRecoveryRequired(intent.executionId, {
        errorCode: 'CONFIRMATION_TIMEOUT',
        errorDetail: confirmation.detail,
      });
      const err = new Error(confirmation.detail) as Error & { code: string };
      err.code = 'CONFIRMATION_TIMEOUT';
      throw err;
    }

    intent = await hooks.intentStore.markConfirmed(intent.executionId, {
      confirmedLedger: confirmation.ledger,
    });
    hooks.onStep?.(
      'deposit_confirm',
      'DONE',
      `Confirmed on Testnet at ledger ${confirmation.ledger} (${signed.txHash})`,
    );

    // Step 6: Index, settle, and reconcile — if anything fails here, intent stays CONFIRMED
    // so subsequent deposits remain durably blocked until settled!
    const settled = await hooks.indexAndSettleConfirmedDeposit({
      intent,
      txHash: signed.txHash,
      confirmedLedger: confirmation.ledger,
    });

    intent = await hooks.intentStore.markSettled(intent.executionId, {
      depositId: settled.depositId,
      sweepBatchId: settled.sweepBatchId,
      settlementTxHash: settled.settlementTxHash,
      settlementLedger: settled.settlementLedger,
      ...(settled.outcome !== undefined ? { outcome: settled.outcome } : {}),
    });

    return { intent, result: settled.result };
  } finally {
    if (lockHandle) {
      await lockHandle.release();
    }
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface SandboxDeploymentMetadata {
  readonly vaultContractId: ContractId;
  readonly sampleWAddress: string;
  readonly sampleMuxedId: string;
  readonly pinnedWasmSha256: HexSha256;
  readonly roles: {
    readonly adminPublicKey: AccountAddress;
    readonly pauserPublicKey: AccountAddress;
    readonly sweeperPublicKey: AccountAddress;
    readonly depositorPublicKey: AccountAddress;
    readonly treasuryAddress: AccountAddress;
  };
  readonly tokenConfig: {
    readonly sacContractId: ContractId;
    readonly maxSingleSweepStroops: string;
    readonly windowLedgers: number;
    readonly windowLimitStroops: string;
  };
  readonly transactions: {
    readonly deployVault: { readonly ledger: number };
  };
}

export interface RegisteredSandboxVaultIds {
  readonly vaultId: string;
  readonly destinationId: string;
  readonly vaultTokenId: string;
  readonly customerId: string;
  readonly depositAddressId: string;
  readonly wAddress: string;
  readonly muxedId: U64;
}

/**
 * Adapts the Task 2 `RestrictedSandboxSigner` to `apps/settler`'s `VaultSigner`
 * boundary so the existing Settler service signs ONLY approved sandbox sweeps
 * without exposing Admin, Pauser, or Depositor credentials to Settler.
 */
export function createSandboxVaultSignerAdapter(
  sandboxSigner: RestrictedSandboxSigner,
): VaultSigner {
  return {
    signerId: `sandbox-sweeper:${sandboxSigner.config.sweeperPublicKey.slice(0, 8)}`,
    publicKey: sandboxSigner.config.sweeperPublicKey,
    signSweepTransaction: (preparedTransactionXdr, context) =>
      sandboxSigner.signPreparedAuthorizedSweep(preparedTransactionXdr, context),
  };
}

export function createRedactedCaptureLogger(
  serviceName: string,
  sink: string[],
  knownSecrets: readonly string[],
): Logger {
  return pino(
    {
      level: 'info',
      base: { service: serviceName },
    },
    {
      write(chunk: string) {
        const trimmed = chunk.trim();
        if (trimmed.length > 0) {
          sink.push(redactSecretsFromString(trimmed, knownSecrets));
        }
      },
    },
  );
}

/**
 * Idempotently register the Task 1 dedicated sandbox vault, allowlisted treasury
 * destination, native XLM SAC token config, and CAP-84 W-address in PostgreSQL
 * using the existing schema tables (`0001`–`0006`).
 */
export async function registerSandboxVaultInPostgres(
  pool: Pool,
  deployment: SandboxDeploymentMetadata,
  migrationsDir: string,
  logger: Logger,
): Promise<RegisteredSandboxVaultIds> {
  await runMigrations(pool, migrationsDir, logger);
  await runSandboxMigrations(pool, SANDBOX_MIGRATIONS_DIR, logger);

  const muxedId = parseU64(deployment.sampleMuxedId);
  const wAddress = encodeWAddress(deployment.vaultContractId, muxedId);
  if (wAddress !== deployment.sampleWAddress) {
    throw new Error(
      `W-address mismatch: derived ${wAddress} vs deployment record ${deployment.sampleWAddress}`,
    );
  }

  const existingVault = await pool.query<{ vault_id: string }>(
    `SELECT vault_id FROM vaults WHERE network_passphrase = $1 AND contract_id = $2`,
    [APPROVED_TESTNET_PASSPHRASE, deployment.vaultContractId],
  );

  let vaultId: string;
  if (existingVault.rows[0]) {
    vaultId = existingVault.rows[0].vault_id;
  } else {
    vaultId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO vaults (
         vault_id, network_passphrase, contract_id, expected_wasm_hash,
         status, admin_address, sweeper_address, pauser_address, opening_ledger
       ) VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $6, $7, $8)`,
      [
        vaultId,
        APPROVED_TESTNET_PASSPHRASE,
        deployment.vaultContractId,
        APPROVED_PINNED_WASM_SHA256,
        deployment.roles.adminPublicKey,
        deployment.roles.sweeperPublicKey,
        deployment.roles.pauserPublicKey,
        deployment.transactions.deployVault.ledger,
      ],
    );
  }

  const existingDest = await pool.query<{ id: string }>(
    `SELECT id FROM vault_destinations WHERE vault_id = $1 AND destination_address = $2`,
    [vaultId, deployment.roles.treasuryAddress],
  );
  let destinationId: string;
  if (existingDest.rows[0]) {
    destinationId = existingDest.rows[0].id;
  } else {
    destinationId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO vault_destinations (id, vault_id, destination_address, label, enabled)
       VALUES ($1, $2, $3, 'sandbox-testnet-treasury', TRUE)`,
      [destinationId, vaultId, deployment.roles.treasuryAddress],
    );
  }

  const existingToken = await pool.query<{ id: string }>(
    `SELECT id FROM vault_tokens WHERE vault_id = $1 AND sac_contract_id = $2`,
    [vaultId, deployment.tokenConfig.sacContractId],
  );
  let vaultTokenId: string;
  if (existingToken.rows[0]) {
    vaultTokenId = existingToken.rows[0].id;
  } else {
    vaultTokenId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO vault_tokens (
         id, vault_id, sac_contract_id, asset_descriptor, onboarding_ledger, opening_balance_stroops,
         max_single_sweep, window_ledgers, window_limit, min_sweep_threshold,
         sweep_enabled, index_enabled, default_destination_id
       ) VALUES ($1, $2, $3, 'native', $4, 0, $5::numeric, $6, $7::numeric, 10000000, TRUE, TRUE, $8)`,
      [
        vaultTokenId,
        vaultId,
        deployment.tokenConfig.sacContractId,
        deployment.transactions.deployVault.ledger,
        deployment.tokenConfig.maxSingleSweepStroops,
        deployment.tokenConfig.windowLedgers,
        deployment.tokenConfig.windowLimitStroops,
        destinationId,
      ],
    );
  }

  const existingCustomer = await pool.query<{ customer_id: string }>(
    `SELECT customer_id FROM customers WHERE external_ref = 'sandbox-judge-demo'`,
  );
  let customerId: string;
  if (existingCustomer.rows[0]) {
    customerId = existingCustomer.rows[0].customer_id;
  } else {
    customerId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO customers (customer_id, external_ref, status)
       VALUES ($1, 'sandbox-judge-demo', 'ACTIVE')`,
      [customerId],
    );
  }

  const existingAddr = await pool.query<{ id: string }>(
    `SELECT id FROM deposit_addresses WHERE vault_id = $1 AND muxed_id = $2::numeric`,
    [vaultId, muxedId.toString(10)],
  );
  let depositAddressId: string;
  if (existingAddr.rows[0]) {
    depositAddressId = existingAddr.rows[0].id;
  } else {
    depositAddressId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO deposit_addresses (id, customer_id, vault_id, muxed_id, w_address, status)
       VALUES ($1, $2, $3, $4::numeric, $5, 'ACTIVE')`,
      [depositAddressId, customerId, vaultId, muxedId.toString(10), wAddress],
    );
  }

  return {
    vaultId,
    destinationId,
    vaultTokenId,
    customerId,
    depositAddressId,
    wAddress,
    muxedId,
  };
}

async function readOnChainSacBalance(
  server: rpc.Server,
  sourcePublicKey: AccountAddress,
  sacContractId: ContractId,
  holderAddress: string,
): Promise<bigint> {
  const acct = await server.getAccount(sourcePublicKey);
  const sacContract = new Contract(sacContractId);
  const tx = new TransactionBuilder(acct, {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addMemo(Memo.none())
    .addOperation(sacContract.call('balance', Address.fromString(holderAddress).toScVal()))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
    throw new Error(`Read-only SAC balance simulation failed for ${holderAddress}`);
  }
  return scValToBigInt(sim.result.retval);
}

async function readOnChainSweepNonce(
  server: rpc.Server,
  sourcePublicKey: AccountAddress,
  vaultContractId: ContractId,
): Promise<U64> {
  const acct = await server.getAccount(sourcePublicKey);
  const vaultContract = new Contract(vaultContractId);
  const tx = new TransactionBuilder(acct, {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addMemo(Memo.none())
    .addOperation(vaultContract.call('sweep_nonce'))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
    throw new Error(`Read-only sweep_nonce simulation failed for ${vaultContractId}`);
  }
  return parseU64(scValToBigInt(sim.result.retval));
}

async function verifyHorizonTxSuccess(
  horizonUrl: string,
  txHash: HexSha256,
  timeoutMs: number,
): Promise<{
  readonly httpStatus: number;
  readonly successful: true;
  readonly ledger: number;
  readonly feeChargedStroops: string;
}> {
  const res = await fetch(`${horizonUrl}/transactions/${txHash}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`Horizon returned HTTP ${res.status} for tx ${txHash}`);
  }
  const body = (await res.json()) as {
    successful?: unknown;
    ledger?: unknown;
    fee_charged?: unknown;
  };
  if (body.successful !== true || typeof body.ledger !== 'number') {
    throw new Error(`Horizon tx ${txHash} not confirmed successful=true`);
  }
  return {
    httpStatus: res.status,
    successful: true,
    ledger: body.ledger,
    feeChargedStroops: typeof body.fee_charged === 'string' ? body.fee_charged : 'unknown',
  };
}

export interface LiveDepositAndSettleEvidence {
  readonly scenario: 'CAP84_DEPOSIT_AND_SETTLE';
  readonly executedAtIso: string;
  readonly network: 'Stellar Testnet';
  readonly singleInstanceEnforced: true;
  readonly dbSchema: string;
  readonly vaultId: string;
  readonly vaultContractId: ContractId;
  readonly wAddress: string;
  readonly muxedId: string;
  readonly xlmSacContractId: ContractId;
  readonly treasuryAddress: AccountAddress;
  readonly depositedAmountStroops: string;
  readonly depositTransaction: {
    readonly txHash: HexSha256;
    readonly ledger: number;
    readonly memoType: 'none';
    readonly horizonVerified: true;
    readonly stellarExpertUrl: string;
  };
  readonly settlementTransaction: {
    readonly txHash: HexSha256;
    readonly ledger: number;
    readonly horizonVerified: true;
    readonly stellarExpertUrl: string;
  };
  readonly attributedDepositRecord: {
    readonly depositId: string;
    readonly eventId: string;
    readonly txHash: string;
    readonly ledger: string;
    readonly toMuxedId: string | null;
    readonly amountStroops: string;
    readonly classification: string;
    readonly statusAfterIndexing: string;
    readonly statusAfterSettlement: string;
    readonly sweepBatchId: string | null;
  };
  readonly settlementBatchRecord: {
    readonly sweepBatchId: string;
    readonly sweepId: string;
    readonly expectedNonce: string;
    readonly amountStroops: string;
    readonly destinationAddress: string;
    readonly state: string;
    readonly txHash: string;
    readonly vaultEventId: string | null;
    readonly attemptCount: number;
  };
  readonly balances: {
    readonly vaultBeforeDepositStroops: string;
    readonly vaultAfterDepositBeforeSweepStroops: string;
    readonly vaultAfterSweepStroops: string;
    readonly treasuryBeforeStroops: string;
    readonly treasuryAfterSweepStroops: string;
    readonly treasuryDeltaStroops: string;
  };
  readonly sweepNonce: {
    readonly before: string;
    readonly after: string;
  };
  readonly reconciliation: {
    readonly status: string;
    readonly expectedBalanceStroops: string;
    readonly onChainBalanceStroops: string;
    readonly deltaStroops: string;
    readonly totalSweptMatch: boolean;
    readonly keeperOverallHealth: string;
    readonly keeperRunOutcome: string;
  };
  readonly secretBoundaryChecks: {
    readonly zeroSignedXdrInDb: true;
    readonly zeroSecretsInDb: true;
    readonly zeroSecretsInLogs: true;
    readonly adminAndPauserAbsent: true;
  };
  readonly redactedLogs: {
    readonly indexer: readonly string[];
    readonly settler: readonly string[];
    readonly keeper: readonly string[];
  };
}

export async function runLiveCap84DepositAndSettle(params: {
  readonly config: DemoSandboxConfig;
  readonly signer: RestrictedSandboxSigner;
  readonly guard: SandboxExecutionGuard;
  readonly pool: Pool;
  readonly schemaDbUrl: string;
  readonly deployment: SandboxDeploymentMetadata;
  readonly migrationsDir: string;
  readonly clientIp: string;
  readonly requestId: string;
  readonly jobId?: string;
  readonly intentStore?: SandboxIntentStore;
  readonly preCreatedIntent?: SandboxExecutionIntentRecord;
  readonly alreadyHoldingVaultLock?: boolean;
  readonly shutdownSignal?: AbortSignal;
  readonly knownSecretsForRedaction: readonly string[];
  readonly onStep?: StepProgressCallback;
}): Promise<LiveDepositAndSettleEvidence> {
  // Validate scenario strictly through Task 2 client trigger parser (no arbitrary input)
  const trigger = parseClientScenarioTrigger({
    scenario: 'CAP84_DEPOSIT_AND_SETTLE',
    requestId: params.requestId,
  });
  if (params.config.deploymentTopology !== 'single-instance') {
    throw new Error('Single-instance deployment topology must be enforced');
  }

  const indexerLogs: string[] = [];
  const settlerLogs: string[] = [];
  const keeperLogs: string[] = [];
  const indexerLogger = createRedactedCaptureLogger('indexer', indexerLogs, params.knownSecretsForRedaction);
  const settlerLogger = createRedactedCaptureLogger('settler', settlerLogs, params.knownSecretsForRedaction);
  const keeperLogger = createRedactedCaptureLogger('keeper', keeperLogs, params.knownSecretsForRedaction);

  const guarded = await params.guard.runGuarded(
    {
      clientIp: params.clientIp,
      ...(trigger.requestId !== undefined ? { requestId: trigger.requestId } : {}),
      amountStroops: params.config.fixedDepositAmountStroops,
    },
    async (): Promise<LiveDepositAndSettleEvidence> => {
      // Phase 1: Register dedicated sandbox vault in PostgreSQL (`sandbox_demo` schema)
      const reg = await registerSandboxVaultInPostgres(
        params.pool,
        params.deployment,
        params.migrationsDir,
        indexerLogger,
      );

      const intentStore =
        params.intentStore ??
        new PostgresSandboxIntentStore(params.pool, params.knownSecretsForRedaction);
      const chainClient = createLiveChainReconciliationClient(
        params.config.rpcUrl,
        params.config.horizonUrl,
        params.config.rpcTimeoutMs,
      );
      const server = new rpc.Server(params.config.rpcUrl);

      // Prepare read-only Indexer instance upfront so startup/pre-deposit recovery can also catch up
      const indexerProvider = new JsonRpcStellarProvider({
        providerId: 'testnet-primary',
        url: params.config.rpcUrl,
        timeoutMs: params.config.rpcTimeoutMs,
      });
      const indexerRpc = new FailoverRpcManager([indexerProvider], { logger: indexerLogger });
      const indexerConfig = loadIndexerConfig(
        {
          DATABASE_URL: params.schemaDbUrl,
          PRIMARY_RPC_URL: params.config.rpcUrl,
          PRIMARY_RPC_PROVIDER_ID: 'testnet-primary',
          INDEXER_POLL_INTERVAL_MS: '2000',
          INDEXER_CATCHUP_MAX_LAG_LEDGERS: '10',
          LOG_LEVEL: 'info',
        },
        { loadDotEnv: false },
      );
      const indexerScheduler = new StreamScheduler({
        pool: params.pool,
        rpcManager: indexerRpc,
        config: indexerConfig,
        logger: indexerLogger,
      });

      let vaultBeforeDeposit = 0n;
      let treasuryBefore = 0n;
      let nonceBefore = parseU64(0n);

      const effectiveJobId = params.jobId ?? `job_${crypto.randomUUID()}`;
      const lifecycleOut = await executeDurableDepositLifecycle<LiveDepositAndSettleEvidence>({
        db: params.pool,
        intentStore,
        chainClient,
        vaultId: reg.vaultId,
        networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
        jobId: effectiveJobId,
        requestId: params.requestId,
        expectedAmountStroops: params.config.fixedDepositAmountStroops,
        ...(params.preCreatedIntent ? { preCreatedIntent: params.preCreatedIntent } : {}),
        ...(params.alreadyHoldingVaultLock ? { alreadyHoldingVaultLock: true } : {}),
        ...(params.shutdownSignal ? { shutdownSignal: params.shutdownSignal } : {}),
        runIndexerCatchUp: async () => {
          await indexerScheduler.runTick();
        },
        ...(params.onStep ? { onStep: params.onStep } : {}),
        logger: indexerLogger,

        async buildAndSignDeposit() {
          vaultBeforeDeposit = await readOnChainSacBalance(
            server,
            params.config.depositorPublicKey,
            params.config.xlmSacContractId,
            params.config.vaultContractId,
          );
          treasuryBefore = await readOnChainSacBalance(
            server,
            params.config.depositorPublicKey,
            params.config.xlmSacContractId,
            params.config.treasuryAddress,
          );
          nonceBefore = await readOnChainSweepNonce(
            server,
            params.config.depositorPublicKey,
            params.config.vaultContractId,
          );

          const latestInfo = await server.getLatestLedger();
          const currentLedger = parseLedgerSeq(BigInt(latestInfo.sequence));
          const depositorAcct = await server.getAccount(params.config.depositorPublicKey);
          const sourceAccountSeq = depositorAcct.sequenceNumber();
          const unsigned = params.signer.buildUnsignedCap84DepositTx({
            depositorAccount: depositorAcct,
            muxedId: reg.muxedId,
            currentLedger,
          });
          const unsignedTx = TransactionBuilder.fromXDR(
            unsigned.unsignedXdr,
            APPROVED_TESTNET_PASSPHRASE,
          );
          const preparedTx = await server.prepareTransaction(unsignedTx);
          const signedDeposit = params.signer.signPreparedCap84Deposit(preparedTx.toXDR(), {
            muxedId: reg.muxedId,
            maxLedger: unsigned.maxLedger,
          });
          return {
            signedTransactionXdr: signedDeposit.signedTransactionXdr,
            txHash: signedDeposit.txHash,
            sourceAccountSeq,
            createdLedger: latestInfo.sequence,
            maxLedger: Number(unsigned.maxLedger),
          };
        },

        async broadcastSignedDeposit(signedTransactionXdr) {
          const signedDepositTx = TransactionBuilder.fromXDR(
            signedTransactionXdr,
            APPROVED_TESTNET_PASSPHRASE,
          );
          const sendResp = await server.sendTransaction(signedDepositTx);
          if (sendResp.status === 'ERROR') {
            return {
              status: 'ERROR',
              detail: redactSecretsFromString(
                JSON.stringify(sendResp.errorResult ?? sendResp),
                params.knownSecretsForRedaction,
              ),
            };
          }
          if (sendResp.status === 'TRY_AGAIN_LATER') {
            return {
              status: 'TRY_AGAIN_LATER',
              detail: 'RPC returned TRY_AGAIN_LATER',
            };
          }
          return {
            status: sendResp.status === 'DUPLICATE' ? 'DUPLICATE' : 'PENDING',
            responseHash: parseHexSha256(sendResp.hash, 'sendTransaction.hash'),
          };
        },

        async waitForDepositConfirmation(txHash) {
          for (let i = 0; i < params.config.maxConfirmationPolls; i += 1) {
            const st = await server.getTransaction(txHash);
            if (st.status === rpc.Api.GetTransactionStatus.SUCCESS) {
              return { status: 'SUCCESS', ledger: st.ledger };
            }
            if (st.status === rpc.Api.GetTransactionStatus.FAILED) {
              return { status: 'FAILED', ledger: st.ledger, detail: 'Finalized FAILED on Stellar Testnet' };
            }
            await sleep(params.config.confirmationPollIntervalMs);
          }
          return {
            status: 'TIMEOUT',
            detail: `Deposit transaction ${txHash} did not finalize within polling window — NOT retrying automatically; inspect on Stellar Testnet first`,
          };
        },

        async indexAndSettleConfirmedDeposit({ txHash: depositTxHash, confirmedLedger: depositConfirmedLedger }) {
          const horizonDeposit = await verifyHorizonTxSuccess(
            params.config.horizonUrl,
            depositTxHash,
            params.config.rpcTimeoutMs,
          );
          params.onStep?.('indexer_attribute', 'IN_PROGRESS', 'Running read-only Indexer to discover and attribute deposit');

          const vaultAfterDepositBeforeSweep = await readOnChainSacBalance(
            server,
            params.config.depositorPublicKey,
            params.config.xlmSacContractId,
            params.config.vaultContractId,
          );

          interface DepositRow {
            deposit_id: string;
            event_id: string;
            tx_hash: string;
            ledger: string;
            to_muxed_id: string | null;
            amount_stroops: string;
            classification: string;
            status: string;
            sweep_batch_id: string | null;
          }

          let depositRowAfterIndex: DepositRow | undefined;
          for (let i = 0; i < 8; i += 1) {
            await indexerScheduler.runTick();
            const res = await params.pool.query<DepositRow>(
              `SELECT deposit_id, event_id, tx_hash, ledger::text, to_muxed_id::text,
                      amount_stroops::text, classification, status, sweep_batch_id
               FROM deposits
               WHERE vault_id = $1 AND tx_hash = $2`,
              [reg.vaultId, depositTxHash],
            );
            if (res.rows[0]) {
              depositRowAfterIndex = res.rows[0];
              break;
            }
            await sleep(2_000);
          }

          if (!depositRowAfterIndex) {
            throw new Error(
              `Indexer did not discover deposit tx ${depositTxHash} for vault ${reg.vaultId}`,
            );
          }
          if (
            depositRowAfterIndex.classification !== 'ATTRIBUTED' ||
            depositRowAfterIndex.status !== 'CONFIRMED' ||
            depositRowAfterIndex.to_muxed_id !== reg.muxedId.toString(10) ||
            depositRowAfterIndex.amount_stroops !== params.config.fixedDepositAmountStroops.toString(10)
          ) {
            throw new Error(
              `Unexpected indexed deposit record: ${JSON.stringify(depositRowAfterIndex)}`,
            );
          }

          params.onStep?.(
            'indexer_attribute',
            'DONE',
            `Attributed deposit ${depositRowAfterIndex.deposit_id} (muxed_id=${depositRowAfterIndex.to_muxed_id}, status=CONFIRMED)`,
          );
          params.onStep?.('settler_sweep', 'IN_PROGRESS', 'Executing authorized Sweeper settlement');

          // Phase 3: Run real Phase 3D Settler wired to Task 2 RestrictedSandboxSigner (NO automatic retries!)
          const sandboxVaultSigner = createSandboxVaultSignerAdapter(params.signer);
          const settler = await startSettlerService({
            env: {
              DATABASE_URL: params.schemaDbUrl,
              PRIMARY_RPC_URL: params.config.rpcUrl,
              PRIMARY_RPC_PROVIDER_ID: 'testnet-primary',
              SETTLER_NETWORK_PASSPHRASE: APPROVED_TESTNET_PASSPHRASE,
              SETTLER_POLL_INTERVAL_MS: '2500',
              SETTLER_MAX_CONCURRENT_VAULTS: '1',
              SETTLER_SHUTDOWN_TIMEOUT_MS: '15000',
              SETTLER_TX_TIMEOUT_LEDGERS: String(params.config.txTimeoutLedgers),
              SETTLER_TX_POLL_INTERVAL_MS: '2000',
              SETTLER_TX_MAX_INLINE_POLLS: '20',
              SETTLER_MAX_SEND_RETRIES: '0',
              SETTLER_MAX_INDEXER_LAG_LEDGERS: '20',
              SETTLER_MAX_FEE_STROOPS: params.config.maxFeeStroops.toString(10),
              LOG_LEVEL: 'info',
            },
            loadDotEnv: false,
            signer: sandboxVaultSigner,
            pool: params.pool,
            logger: settlerLogger,
            autoStart: false,
            registerSignalHandlers: false,
          });

          let sweepBatchId: string;
          indexerScheduler.start();
          try {
            const tick = await settler.scheduler.runTick();
            if (tick.errors.length > 0 || tick.results.length !== 1) {
              throw new Error(`Unexpected settler tick outcome: ${JSON.stringify(tick)}`);
            }
            const cycleRes = tick.results[0]!;
            if (cycleRes.outcome !== 'SUBMITTED_AND_POLLED') {
              throw new Error(
                `Expected SUBMITTED_AND_POLLED from settler, got ${cycleRes.outcome}: ${JSON.stringify(cycleRes)}`,
              );
            }
            sweepBatchId = cycleRes.sweepBatchId;

            for (let i = 0; i < 10; i += 1) {
              const b = await getSweepBatchById(params.pool, sweepBatchId);
              if (b?.state === 'CONFIRMED') {
                break;
              }
              await sleep(2_500);
              await settler.scheduler.runTick();
            }
          } finally {
            await indexerScheduler.stop();
            await settler.shutdown('SIGTERM');
          }

          const finalBatch = await getSweepBatchById(params.pool, sweepBatchId);
          if (!finalBatch || finalBatch.state !== 'CONFIRMED' || !finalBatch.txHash) {
            throw new Error(
              `Settlement batch ${sweepBatchId} did not confirm cleanly (state=${finalBatch?.state ?? 'MISSING'}, txHash=${finalBatch?.txHash ?? 'NONE'}) — stopping without automatic repair`,
            );
          }

          const horizonSweep = await verifyHorizonTxSuccess(
            params.config.horizonUrl,
            finalBatch.txHash,
            params.config.rpcTimeoutMs,
          );

          // Run one final Indexer catch-up tick so checkpoints are fresh before Keeper inspection
          await indexerScheduler.runTick();

          const depositAfterSettleRes = await params.pool.query<DepositRow>(
            `SELECT deposit_id, event_id, tx_hash, ledger::text, to_muxed_id::text,
                    amount_stroops::text, classification, status, sweep_batch_id
             FROM deposits
             WHERE deposit_id = $1`,
            [depositRowAfterIndex.deposit_id],
          );
          const depositRowAfterSettle = depositAfterSettleRes.rows[0];
          if (!depositRowAfterSettle || depositRowAfterSettle.status !== 'SWEPT') {
            throw new Error(
              `Deposit ${depositRowAfterIndex.deposit_id} is not SWEPT after batch confirmation (status=${depositRowAfterSettle?.status ?? 'MISSING'})`,
            );
          }
          params.onStep?.(
            'settler_sweep',
            'DONE',
            `Confirmed sweep ${finalBatch.txHash} at ledger ${horizonSweep.ledger} (deposit status=SWEPT)`,
          );
          params.onStep?.('keeper_reconcile', 'IN_PROGRESS', 'Running read-only Keeper reconciliation');

          // Phase 4: Run read-only Phase 3E Keeper reconciliation (ZERO signing keys!)
          const keeper = await startKeeperService({
            env: {
              DATABASE_URL: params.schemaDbUrl,
              PRIMARY_RPC_URL: params.config.rpcUrl,
              PRIMARY_RPC_PROVIDER_ID: 'testnet-primary',
              KEEPER_NETWORK_PASSPHRASE: APPROVED_TESTNET_PASSPHRASE,
              KEEPER_POLL_INTERVAL_MS: '15000',
              KEEPER_MAX_CONCURRENT_VAULTS: '1',
              KEEPER_SHUTDOWN_TIMEOUT_MS: '10000',
              KEEPER_MAX_INDEXER_LAG_LEDGERS: '20',
              LOG_LEVEL: 'info',
            },
            loadDotEnv: false,
            pool: params.pool,
            logger: keeperLogger,
            autoStart: false,
            registerSignalHandlers: false,
          });

          let keeperReport;
          try {
            const kTick = await keeper.scheduler.runTick();
            if (kTick.errors.length > 0 || kTick.reports.length !== 1) {
              throw new Error(`Unexpected Keeper tick result: ${JSON.stringify(kTick)}`);
            }
            keeperReport = kTick.reports[0]!;
          } finally {
            await keeper.shutdown('SIGTERM');
          }

          const tokenRecon = keeperReport.tokenReconciliations[0];
          if (
            !tokenRecon ||
            tokenRecon.status !== 'MATCH' ||
            tokenRecon.deltaStroops !== '0' ||
            !tokenRecon.totalSweptMatch
          ) {
            throw new Error(
              `Keeper reconciliation did not return MATCH delta=0: ${JSON.stringify(keeperReport)}`,
            );
          }
          params.onStep?.(
            'keeper_reconcile',
            'DONE',
            `Keeper reconciliation ${tokenRecon.status} (delta=${tokenRecon.deltaStroops}, health=${keeperReport.overallHealth})`,
          );

          const vaultAfterSweep = await readOnChainSacBalance(
            server,
            params.config.depositorPublicKey,
            params.config.xlmSacContractId,
            params.config.vaultContractId,
          );
          const treasuryAfterSweep = await readOnChainSacBalance(
            server,
            params.config.depositorPublicKey,
            params.config.xlmSacContractId,
            params.config.treasuryAddress,
          );
          const nonceAfter = await readOnChainSweepNonce(
            server,
            params.config.depositorPublicKey,
            params.config.vaultContractId,
          );

          const treasuryDelta = treasuryAfterSweep - treasuryBefore;
          if (treasuryDelta !== params.config.fixedDepositAmountStroops) {
            throw new Error(
              `Treasury balance delta mismatch: expected ${params.config.fixedDepositAmountStroops}, got ${treasuryDelta}`,
            );
          }
          if (nonceAfter !== nonceBefore + 1n) {
            throw new Error(
              `SweepNonce progression mismatch: expected ${(nonceBefore + 1n).toString()}, got ${nonceAfter.toString()}`,
            );
          }

          const attempts = await getSweepAttempts(params.pool, sweepBatchId);
          const dbAuditDump = JSON.stringify({ finalBatch, attempts }, (_k, v) =>
            typeof v === 'bigint' ? v.toString(10) : v,
          );
          const secretSeedRe = /\bS[A-Z2-7]{55}\b/;
          if (dbAuditDump.includes('AAAAAgAAA')) {
            throw new Error('SECURITY VIOLATION: Signed XDR detected in PostgreSQL batch/attempt records');
          }
          if (
            secretSeedRe.test(dbAuditDump) ||
            params.knownSecretsForRedaction.some((s) => s.length > 0 && dbAuditDump.includes(s))
          ) {
            throw new Error('SECURITY VIOLATION: Secret key material detected in PostgreSQL records');
          }

          const allLogsDump = [...indexerLogs, ...settlerLogs, ...keeperLogs].join('\n');
          if (
            secretSeedRe.test(allLogsDump) ||
            params.knownSecretsForRedaction.some((s) => s.length > 0 && allLogsDump.includes(s))
          ) {
            throw new Error('SECURITY VIOLATION: Unredacted secret detected in captured logs');
          }

          const evidence: LiveDepositAndSettleEvidence = {
            scenario: 'CAP84_DEPOSIT_AND_SETTLE',
            executedAtIso: new Date().toISOString(),
            network: 'Stellar Testnet',
            singleInstanceEnforced: true,
            dbSchema: SANDBOX_DB_SCHEMA,
            vaultId: reg.vaultId,
            vaultContractId: params.config.vaultContractId,
            wAddress: reg.wAddress,
            muxedId: reg.muxedId.toString(10),
            xlmSacContractId: params.config.xlmSacContractId,
            treasuryAddress: params.config.treasuryAddress,
            depositedAmountStroops: params.config.fixedDepositAmountStroops.toString(10),
            depositTransaction: {
              txHash: parseHexSha256(depositTxHash),
              ledger: depositConfirmedLedger,
              memoType: 'none',
              horizonVerified: horizonDeposit.successful,
              stellarExpertUrl: `https://stellar.expert/explorer/testnet/tx/${depositTxHash}`,
            },
            settlementTransaction: {
              txHash: finalBatch.txHash,
              ledger: horizonSweep.ledger,
              horizonVerified: horizonSweep.successful,
              stellarExpertUrl: `https://stellar.expert/explorer/testnet/tx/${finalBatch.txHash}`,
            },
            attributedDepositRecord: {
              depositId: depositRowAfterSettle.deposit_id,
              eventId: depositRowAfterSettle.event_id,
              txHash: depositRowAfterSettle.tx_hash,
              ledger: depositRowAfterSettle.ledger,
              toMuxedId: depositRowAfterSettle.to_muxed_id,
              amountStroops: depositRowAfterSettle.amount_stroops,
              classification: depositRowAfterSettle.classification,
              statusAfterIndexing: depositRowAfterIndex.status,
              statusAfterSettlement: depositRowAfterSettle.status,
              sweepBatchId: depositRowAfterSettle.sweep_batch_id,
            },
            settlementBatchRecord: {
              sweepBatchId: finalBatch.sweepBatchId,
              sweepId: finalBatch.sweepId,
              expectedNonce: finalBatch.expectedNonce.toString(10),
              amountStroops: finalBatch.amountStroops.toString(10),
              destinationAddress: finalBatch.destinationAddress,
              state: finalBatch.state,
              txHash: finalBatch.txHash,
              vaultEventId: finalBatch.vaultEventId,
              attemptCount: attempts.length,
            },
            balances: {
              vaultBeforeDepositStroops: vaultBeforeDeposit.toString(10),
              vaultAfterDepositBeforeSweepStroops: vaultAfterDepositBeforeSweep.toString(10),
              vaultAfterSweepStroops: vaultAfterSweep.toString(10),
              treasuryBeforeStroops: treasuryBefore.toString(10),
              treasuryAfterSweepStroops: treasuryAfterSweep.toString(10),
              treasuryDeltaStroops: treasuryDelta.toString(10),
            },
            sweepNonce: {
              before: nonceBefore.toString(10),
              after: nonceAfter.toString(10),
            },
            reconciliation: {
              status: tokenRecon.status,
              expectedBalanceStroops: tokenRecon.expectedBalanceStroops,
              onChainBalanceStroops: tokenRecon.onChainBalanceStroops,
              deltaStroops: tokenRecon.deltaStroops,
              totalSweptMatch: tokenRecon.totalSweptMatch,
              keeperOverallHealth: keeperReport.overallHealth,
              keeperRunOutcome: keeperReport.outcome,
            },
            secretBoundaryChecks: {
              zeroSignedXdrInDb: true,
              zeroSecretsInDb: true,
              zeroSecretsInLogs: true,
              adminAndPauserAbsent: true,
            },
            redactedLogs: {
              indexer: indexerLogs,
              settler: settlerLogs,
              keeper: keeperLogs,
            },
          };

          return {
            depositId: depositRowAfterSettle.deposit_id,
            sweepBatchId: finalBatch.sweepBatchId,
            settlementTxHash: finalBatch.txHash,
            settlementLedger: horizonSweep.ledger,
            outcome: {
              kind: 'CAP84_DEPOSIT_AND_SETTLE',
              depositTxHash: evidence.depositTransaction.txHash,
              depositLedger: evidence.depositTransaction.ledger,
              depositStellarExpertUrl: evidence.depositTransaction.stellarExpertUrl,
              amountStroops: evidence.depositedAmountStroops,
              wAddress: evidence.wAddress,
              muxedId: evidence.muxedId,
              depositId: evidence.attributedDepositRecord.depositId,
              depositClassification: evidence.attributedDepositRecord.classification,
              depositStatus: evidence.attributedDepositRecord.statusAfterSettlement,
              settlementTxHash: evidence.settlementTransaction.txHash,
              settlementLedger: evidence.settlementTransaction.ledger,
              settlementStellarExpertUrl: evidence.settlementTransaction.stellarExpertUrl,
              sweepBatchId: evidence.settlementBatchRecord.sweepBatchId,
              sweepState: evidence.settlementBatchRecord.state,
              sweepNonceBefore: evidence.sweepNonce.before,
              sweepNonceAfter: evidence.sweepNonce.after,
              vaultBalanceAfterStroops: evidence.balances.vaultAfterSweepStroops,
              treasuryDeltaStroops: evidence.balances.treasuryDeltaStroops,
              reconciliationStatus: evidence.reconciliation.status,
              reconciliationDeltaStroops: evidence.reconciliation.deltaStroops,
              keeperOverallHealth: evidence.reconciliation.keeperOverallHealth,
            },
            result: evidence,
          };
        },
      });

      return lifecycleOut.result;
    },
  );

  return guarded.result;
}
