import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TransactionBuilder, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import {
  parseHexSha256,
  parseLedgerSeq,
  parseU64,
} from '../../../packages/core/src/index.js';
import { createDbPool, loadDbEnv } from '../../../packages/db/src/index.js';
import {
  FailoverSettlerRpcManager,
  JsonRpcSettlerProvider,
} from '../../settler/src/rpc-client.js';
import {
  APPROVED_TESTNET_PASSPHRASE,
  buildSchemaScopedDatabaseUrl,
  extractDatabaseUrlSecrets,
  loadDemoSandboxRuntime,
  loadDemoWebServerEnvConfig,
  loadSandboxEnvFromFile,
  redactSecretsFromString,
} from './config.js';
import {
  type SandboxStellarClient,
  executeNegativeUnauthorizedSweep,
} from './executor.js';
import { SandboxExecutionGuard } from './guard.js';
import {
  PostgresSandboxIntentStore,
  SandboxIntentError,
  reconcilePendingSandboxIntents,
  resolveActiveIntentOnShutdownTimeout,
} from './intent-store.js';
import {
  DemoJobManager,
  type DemoScenarioRunners,
  type PrepareExecutionHook,
} from './job-manager.js';
import {
  SANDBOX_DB_SCHEMA,
  SandboxPreDepositStateError,
  SandboxShutdownAbortError,
  type SandboxDeploymentMetadata,
  assertSandboxVaultReadyForNewDeposit,
  createLiveChainReconciliationClient,
  createRedactedCaptureLogger,
  createSandboxIndexerCatchUp,
  createSandboxKeeperReconcile,
  registerSandboxVaultInPostgres,
  runLiveCap84DepositAndSettle,
  runStartupRecoveryThenListen,
} from './runtime.js';
import { createDemoWebServer } from './server.js';
import { RestrictedSandboxSigner } from './signer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..', '..', '..');
const MIGRATIONS_DIR = path.resolve(ROOT_DIR, 'db', 'migrations');
const DEFAULT_SANDBOX_ENV_PATH = path.resolve(ROOT_DIR, '.env.demo-sandbox.local');
const DEPLOYMENT_RECORD_PATH = path.resolve(
  ROOT_DIR,
  'docs',
  'engineering',
  'SANDBOX-VAULT-DEPLOYMENT.json',
);

function decodeBriefDiagnostic(metaB64: string | null): string {
  if (!metaB64) return 'FAILED_ON_CHAIN';
  try {
    const meta = xdr.TransactionMeta.fromXDR(metaB64, 'base64');
    const events: xdr.DiagnosticEvent[] =
      meta.type === 'v3' && meta.v3.sorobanMeta?.diagnosticEvents
        ? meta.v3.sorobanMeta.diagnosticEvents
        : meta.type === 'v4' && meta.v4.diagnosticEvents
          ? meta.v4.diagnosticEvents
          : [];
    for (const de of events) {
      if (de.event.body.type !== 'v0') continue;
      const str = JSON.stringify(scValToNative(de.event.body.v0.data), (_k, v) =>
        typeof v === 'bigint' ? v.toString(10) : v,
      );
      if (str.includes('sceAuth') || str.includes('Unauthorized') || str.includes('require_auth')) {
        return `Error(Auth, InvalidAction): ${str}`;
      }
    }
    return 'FAILED_ON_CHAIN (Soroban VM trap)';
  } catch {
    return 'FAILED_ON_CHAIN';
  }
}

async function startDemoWebApp(): Promise<void> {
  // Merge process.env over local gitignored `.env.demo-sandbox.local` if present (never governance env!)
  const mergedEnv: NodeJS.ProcessEnv = fs.existsSync(DEFAULT_SANDBOX_ENV_PATH)
    ? { ...loadSandboxEnvFromFile(DEFAULT_SANDBOX_ENV_PATH), ...process.env }
    : { ...process.env };

  const runtime = loadDemoSandboxRuntime(mergedEnv);
  const webCfg = loadDemoWebServerEnvConfig(mergedEnv);
  const cfg = runtime.config;

  const dbEnv = loadDbEnv(mergedEnv);
  const knownSecrets = [
    runtime.secrets.sweeperSecretKey,
    runtime.secrets.depositorSecretKey,
    ...extractDatabaseUrlSecrets(dbEnv.DATABASE_URL),
  ];

  const deployment = JSON.parse(
    fs.readFileSync(DEPLOYMENT_RECORD_PATH, 'utf8'),
  ) as SandboxDeploymentMetadata;

  // Preserve ALL DATABASE_URL query params (including sslmode=require and TLS certs)
  const adminPool = createDbPool(dbEnv.DATABASE_URL);
  try {
    await adminPool.query(`CREATE SCHEMA IF NOT EXISTS "${SANDBOX_DB_SCHEMA}"`);
  } finally {
    await adminPool.end();
  }

  const schemaDbUrl = buildSchemaScopedDatabaseUrl(dbEnv.DATABASE_URL, SANDBOX_DB_SCHEMA);
  const pool = createDbPool(schemaDbUrl);

  // Register sandbox vault + apply core & sandbox migrations + run startup recovery BEFORE listening
  const startupLogs: string[] = [];
  const startupLogger = createRedactedCaptureLogger('demo-startup', startupLogs, knownSecrets);
  const reg = await registerSandboxVaultInPostgres(pool, deployment, MIGRATIONS_DIR, startupLogger);
  const intentStore = new PostgresSandboxIntentStore(pool, knownSecrets);
  const runIndexerCatchUp = createSandboxIndexerCatchUp({
    pool,
    schemaDbUrl,
    rpcUrl: cfg.rpcUrl,
    rpcTimeoutMs: cfg.rpcTimeoutMs,
    logger: startupLogger,
  });
  const runKeeperReconcile = createSandboxKeeperReconcile({
    pool,
    schemaDbUrl,
    rpcUrl: cfg.rpcUrl,
    logger: startupLogger,
  });
  const chainReconClient = createLiveChainReconciliationClient(
    cfg.rpcUrl,
    cfg.horizonUrl,
    cfg.rpcTimeoutMs,
  );
  const signer = new RestrictedSandboxSigner(cfg, runtime.secrets);
  const guard = new SandboxExecutionGuard({
    ipRateLimitMax: cfg.ipRateLimitMax,
    ipRateLimitWindowMs: cfg.ipRateLimitWindowMs,
    globalDailyMaxExecutions: cfg.globalDailyMaxExecutions,
    maxSingleAmountStroops: cfg.fixedDepositAmountStroops,
    maxDailyVolumeStroops: cfg.maxDailyVolumeStroops,
    cooldownMs: cfg.cooldownMs,
    maxConcurrentExecutions: cfg.maxConcurrentExecutions,
    duplicateRequestTtlMs: cfg.duplicateRequestTtlMs,
    killSwitchEnabled: cfg.killSwitchEnabled,
  });

  // Inner passthrough guard for runtime functions already guarded by DemoJobManager
  const innerNoopGuard = new SandboxExecutionGuard({
    ipRateLimitMax: 100,
    ipRateLimitWindowMs: 1_000,
    globalDailyMaxExecutions: 1_000,
    maxSingleAmountStroops: cfg.fixedDepositAmountStroops,
    maxDailyVolumeStroops: cfg.maxDailyVolumeStroops,
    cooldownMs: 0,
    maxConcurrentExecutions: 1,
    duplicateRequestTtlMs: 60_000,
    killSwitchEnabled: false,
  });

  const serverRpc = new rpc.Server(cfg.rpcUrl);
  const settlerRpc = new FailoverSettlerRpcManager([
    new JsonRpcSettlerProvider({
      providerId: 'testnet-primary',
      url: cfg.rpcUrl,
      timeoutMs: cfg.rpcTimeoutMs,
    }),
  ]);

  const shutdownController = new AbortController();

  const runners: DemoScenarioRunners = {
    async runDepositAndSettle({ jobId, requestId, onStep, preparedIntent, shutdownSignal }) {
      // Forward real-time onStep directly so each phase reports completion as it happens
      // (a confirmed deposit is NEVER relabeled FAILED if a later settlement step fails).
      const evidence = await runLiveCap84DepositAndSettle({
        config: cfg,
        signer,
        guard: innerNoopGuard,
        pool,
        schemaDbUrl,
        deployment,
        migrationsDir: MIGRATIONS_DIR,
        clientIp: '127.0.0.1',
        requestId,
        jobId,
        intentStore,
        ...(preparedIntent ? { preCreatedIntent: preparedIntent, alreadyHoldingVaultLock: true } : {}),
        ...(shutdownSignal ? { shutdownSignal } : {}),
        knownSecretsForRedaction: knownSecrets,
        onStep,
      });

      return {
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
      };
    },

    async runNegativeAuthTest({ requestId, onStep, preparedIntent, shutdownSignal }) {
      onStep('preflight', 'IN_PROGRESS', 'Reading vault balance & sweep nonce');
      if (!preparedIntent) {
        throw new Error('Negative test requires a durably prepared execution intent');
      }
      const negIntent = preparedIntent;
      if (shutdownSignal?.aborted) {
        await intentStore.markFailed(negIntent.executionId, {
          errorCode: 'SHUTDOWN_BEFORE_BROADCAST',
          errorDetail: 'Process shutdown initiated before negative-test preparation; no broadcast occurred.',
        });
        throw new SandboxShutdownAbortError();
      }
      let sent = 0;
      let capturedSeq = '';
      let capturedCreatedLedger = 0;
      const liveClient: SandboxStellarClient = {
        getAccount: async (pub) => {
          const acct = await serverRpc.getAccount(pub);
          capturedSeq = acct.sequenceNumber();
          return acct;
        },
        async getVaultStateSnapshot(vaultContractId, sacContractId) {
          const latest = await serverRpc.getLatestLedger();
          capturedCreatedLedger = latest.sequence;
          const bal = await settlerRpc.readVaultBalance({
            sourceAccount: cfg.depositorPublicKey,
            networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
            vaultContractId,
            sacContractId,
          });
          const n = await settlerRpc.readSweepNonce({
            sourceAccount: cfg.depositorPublicKey,
            networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
            vaultContractId,
          });
          return {
            vaultBalanceStroops: bal.balanceStroops,
            sweepNonce: parseU64(n.sweepNonce),
            latestLedger: parseLedgerSeq(BigInt(latest.sequence)),
          };
        },
        async sendSignedTransaction(signedXdr) {
          if (sent >= 1) throw new Error('SINGLE_TX_GUARD');
          if (shutdownSignal?.aborted) {
            await intentStore.markFailed(negIntent.executionId, {
              errorCode: 'SHUTDOWN_BEFORE_BROADCAST',
              errorDetail: 'Process shutdown initiated immediately before negative-test broadcast; nothing was submitted.',
            });
            throw new SandboxShutdownAbortError();
          }
          sent += 1;
          onStep('preflight', 'DONE', 'Vault state and read-only footprint verified');
          onStep('submit_unauthorized', 'IN_PROGRESS', 'Submitting unauthorized WFlowVault::sweep');
          const tx = TransactionBuilder.fromXDR(signedXdr, APPROVED_TESTNET_PASSPHRASE);
          const txHash = parseHexSha256(Buffer.from(tx.hash()).toString('hex'));
          const maxLedger =
            'ledgerBounds' in tx && tx.ledgerBounds
              ? tx.ledgerBounds.maxLedger
              : capturedCreatedLedger + cfg.txTimeoutLedgers;
          await intentStore.markSubmissionPending(negIntent.executionId, {
            txHash,
            sourceAccountSeq: capturedSeq,
            createdLedger: capturedCreatedLedger,
            maxLedger,
          });
          const resp = await serverRpc.sendTransaction(tx);
          if (resp.status === 'ERROR') {
            await intentStore.markFailed(negIntent.executionId, {
              errorCode: 'SEND_REJECTED',
              errorDetail: JSON.stringify(resp.errorResult ?? resp),
            });
            return { status: 'ERROR', errorDetail: JSON.stringify(resp.errorResult ?? resp) };
          }
          if (resp.status === 'TRY_AGAIN_LATER') {
            await intentStore.markRecoveryRequired(negIntent.executionId, {
              errorCode: 'BROADCAST_TRY_AGAIN_LATER',
              errorDetail: `RPC returned TRY_AGAIN_LATER for ${txHash}`,
            });
            const tErr = new Error('Negative test sendTransaction returned TRY_AGAIN_LATER') as Error & {
              code: string;
            };
            tErr.code = 'BROADCAST_TRY_AGAIN_LATER';
            throw tErr;
          }
          if (resp.hash !== txHash) {
            await intentStore.markRecoveryRequired(negIntent.executionId, {
              errorCode: 'SUBMISSION_HASH_MISMATCH',
              errorDetail: `RPC returned hash ${resp.hash} != persisted txHash ${txHash}`,
            });
            const mErr = new Error('Negative test submission hash mismatch') as Error & { code: string };
            mErr.code = 'SUBMISSION_HASH_MISMATCH';
            throw mErr;
          }
          await intentStore.markSubmitted(negIntent.executionId);
          return { status: resp.status === 'DUPLICATE' ? 'DUPLICATE' : 'PENDING', hash: parseHexSha256(resp.hash) };
        },
        async getTransactionStatus(txHash) {
          const st = await serverRpc.getTransaction(txHash);
          if (st.status === rpc.Api.GetTransactionStatus.NOT_FOUND) return { status: 'NOT_FOUND' };
          if (st.status === rpc.Api.GetTransactionStatus.SUCCESS) return { status: 'SUCCESS', ledger: st.ledger };
          const metaB64 = st.resultMetaXdr ? st.resultMetaXdr.toXDR('base64') : null;
          return { status: 'FAILED', ledger: st.ledger, diagnosticSummary: decodeBriefDiagnostic(metaB64) };
        },
      };

      let out: Awaited<ReturnType<typeof executeNegativeUnauthorizedSweep>>;
      try {
        out = await executeNegativeUnauthorizedSweep({
          signer,
          guard: innerNoopGuard,
          client: liveClient,
          clientIp: '127.0.0.1',
          requestId,
          knownSecretsForRedaction: knownSecrets,
        });
      } catch (err) {
        const cur = await intentStore.getByExecutionId(negIntent.executionId);
        if (cur && cur.state !== 'FAILED' && cur.state !== 'CONFIRMED') {
          const detail = err instanceof Error ? err.message : String(err);
          const code =
            err instanceof Error && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
              ? (err as { code: string }).code
              : 'NEGATIVE_EXECUTION_FAILED';
          if (cur.state === 'INTENT_CREATED') {
            await intentStore.markFailed(negIntent.executionId, { errorCode: code, errorDetail: detail });
          } else {
            await intentStore.markRecoveryRequired(negIntent.executionId, { errorCode: code, errorDetail: detail });
          }
        }
        throw err;
      }

      onStep('submit_unauthorized', 'DONE', `Finalized FAILED at ledger ${out.result.ledger}`);
      onStep('verify_refusal', 'IN_PROGRESS', 'Checking Horizon fee & unchanged state');

      let feeChargedStroops = 'unknown';
      try {
        const hRes = await fetch(`${cfg.horizonUrl}/transactions/${out.result.txHash}`, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(cfg.rpcTimeoutMs),
        });
        if (hRes.ok) {
          const hJson = (await hRes.json()) as { fee_charged?: unknown };
          if (typeof hJson.fee_charged === 'string') feeChargedStroops = hJson.fee_charged;
        }
      } catch {
        // Non-fatal: diagnostic & unchanged state already verified via Soroban RPC
      }
      onStep('verify_refusal', 'DONE', `Refusal confirmed; balance and nonce unchanged`);

      const negOutcome = {
        kind: 'NEGATIVE_UNAUTHORIZED_SWEEP' as const,
        txHash: out.result.txHash,
        ledger: out.result.ledger,
        stellarExpertUrl: out.result.stellarExpertTxUrl,
        onChainStatus: 'FAILED' as const,
        diagnosticSummary: out.result.diagnosticSummary,
        feeChargedStroops,
        vaultBalanceBeforeStroops: out.result.vaultBalanceBeforeStroops,
        vaultBalanceAfterStroops: out.result.vaultBalanceAfterStroops,
        sweepNonceBefore: out.result.sweepNonceBefore,
        sweepNonceAfter: out.result.sweepNonceAfter,
        treasuryTransferOccurred: false as const,
        feeNote: out.result.feeNote,
      };
      await intentStore.markConfirmed(negIntent.executionId, {
        confirmedLedger: out.result.ledger,
        outcome: negOutcome,
        markFinished: true,
      });

      return negOutcome;
    },
  };

  // Per-vault durable preparation: PostgreSQL advisory lock + recovery gate + INTENT_CREATED
  // are all completed BEFORE the HTTP 202 is returned; the lock is held for the whole execution.
  const prepareExecution: PrepareExecutionHook = async ({ scenario, jobId, requestId, steps }) => {
    const lock = await intentStore.acquireVaultLock(reg.vaultId, 'try');
    if (!lock) {
      throw new SandboxIntentError(
        'VAULT_LOCK_CONTENDED',
        'Vault execution/recovery lock is held by another operation',
      );
    }
    try {
      if (scenario === 'CAP84_DEPOSIT_AND_SETTLE') {
        const recon = await reconcilePendingSandboxIntents({
          store: intentStore,
          vaultId: reg.vaultId,
          chainClient: chainReconClient,
          runIndexerCatchUp,
          runKeeperReconcile,
          alreadyHoldingVaultLock: true,
        });
        if (recon.blockedNewDeposits) {
          throw new SandboxPreDepositStateError(
            'PRE_DEPOSIT_STATE_BLOCKED',
            `Prior sandbox deposit execution intent(s) remain unresolved (${recon.unresolvedDepositCount})`,
          );
        }
        await assertSandboxVaultReadyForNewDeposit(pool, reg.vaultId);
      }
      const intent = await intentStore.createIntent({
        jobId,
        vaultId: reg.vaultId,
        networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
        scenario,
        requestId,
        expectedAmountStroops: scenario === 'CAP84_DEPOSIT_AND_SETTLE' ? cfg.fixedDepositAmountStroops : 0n,
        steps,
      });
      return { intent, release: () => lock.release() };
    } catch (err) {
      await lock.release();
      throw err;
    }
  };

  const jobManager = new DemoJobManager({
    config: cfg,
    guard,
    runners,
    knownSecrets,
    intentStore,
    vaultId: reg.vaultId,
    prepareExecution,
    shutdownSignal: shutdownController.signal,
    onServerError(diag) {
      console.error(
        JSON.stringify({
          msg: 'Sandbox job execution error (sanitized)',
          ...diag,
        }),
      );
    },
  });

  const server = createDemoWebServer({
    config: cfg,
    jobManager,
    allowedOrigins: webCfg.allowedOrigins,
    trustProxy: webCfg.trustProxy,
    trustedProxyHops: webCfg.trustedProxyHops,
    trustedProxyIps: webCfg.trustedProxyIps,
    knownSecrets,
  });

  // Required recovery (incl. Indexer catch-up) MUST complete before the listener opens.
  // If recovery throws or the vault lock is held by another live instance, startup fails and never listens.
  await runStartupRecoveryThenListen(
    async () => {
      const startupRecovery = await reconcilePendingSandboxIntents({
        store: intentStore,
        vaultId: reg.vaultId,
        chainClient: chainReconClient,
        logger: startupLogger,
        lockMode: 'try',
        runIndexerCatchUp,
        runKeeperReconcile,
      });
      console.log(
        JSON.stringify({
          msg: 'Sandbox startup intent recovery complete',
          vaultId: reg.vaultId,
          ...startupRecovery,
        }),
      );
      return startupRecovery;
    },
    () =>
      new Promise<void>((resolve) => {
        server.listen(webCfg.port, webCfg.host, () => resolve());
      }),
  );
  console.log(
    JSON.stringify({
      msg: 'W-Flow Testnet Sandbox Judge Demo server listening',
      host: webCfg.host,
      port: webCfg.port,
      network: 'Stellar Testnet',
      vaultContractId: cfg.vaultContractId,
      singleInstance: true,
      trustProxy: webCfg.trustProxy,
      killSwitchEnabled: cfg.killSwitchEnabled,
    }),
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    shutdownController.abort();
    console.log(
      JSON.stringify({
        msg: 'Shutting down demo web server; stopping new requests and draining active job',
        signal,
        shutdownTimeoutMs: webCfg.shutdownTimeoutMs,
      }),
    );
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    // Drop idle keep-alive sockets so close() cannot stall behind browser/proxy connections
    server.closeIdleConnections();
    const drain = await jobManager.waitForActiveJob(webCfg.shutdownTimeoutMs);
    if (drain.timedOut) {
      // Preserve durable recovery information before exit:
      // - definitely pre-broadcast (INTENT_CREATED, no tx_hash) -> FAILED(SHUTDOWN_BEFORE_BROADCAST);
      //   markSubmissionPending then fails its state check, so no broadcast can follow.
      // - ambiguous post-broadcast (SUBMISSION_PENDING / SUBMITTED) -> RECOVERY_REQUIRED.
      // - CONFIRMED stays CONFIRMED (already durably blocks new deposits).
      if (drain.activeJobId) {
        try {
          await resolveActiveIntentOnShutdownTimeout(
            intentStore,
            drain.activeJobId,
            webCfg.shutdownTimeoutMs,
          );
        } catch {
          // Existing durable unresolved state still blocks new deposits on restart via
          // startup recovery & the partial unique index; vault advisory lock drops with the process.
        }
      }
      console.error(
        JSON.stringify({
          msg: 'Shutdown drain TIMED OUT while sandbox job was still active; durable intent remains blocked for startup recovery',
          signal,
          drainedCleanly: false,
          timedOut: true,
          activeJobId: drain.activeJobId,
        }),
      );
      process.exit(1);
    }
    await closed;
    await pool.end();
    console.log(
      JSON.stringify({
        msg: 'Demo web server shutdown complete',
        signal,
        drainedCleanly: true,
        timedOut: false,
      }),
    );
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  startDemoWebApp().catch((err: unknown) => {
    console.error(
      'Demo web server startup failed:',
      redactSecretsFromString(err instanceof Error ? err.message : String(err)),
    );
    process.exit(1);
  });
}
