import crypto from 'node:crypto';
import {
  type DemoSandboxConfig,
  redactSecretsDeep,
  redactSecretsFromString,
} from './config.js';
import {
  type SandboxExecutionGuard,
  SandboxGuardError,
} from './guard.js';
import type {
  SandboxExecutionIntentRecord,
  SandboxIntentStore,
} from './intent-store.js';
import type { SandboxScenarioKind } from './signer.js';

export type DemoJobStatus = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED';

export interface DemoJobStepRecord {
  readonly key: string;
  readonly label: string;
  readonly status: 'PENDING' | 'IN_PROGRESS' | 'DONE' | 'FAILED';
  readonly detail?: string;
  readonly updatedAtIso?: string;
}

export interface LiveDepositSettleOutcome {
  readonly kind: 'CAP84_DEPOSIT_AND_SETTLE';
  readonly depositTxHash: string;
  readonly depositLedger: number;
  readonly depositStellarExpertUrl: string;
  readonly amountStroops: string;
  readonly wAddress: string;
  readonly muxedId: string;
  readonly depositId: string;
  readonly depositClassification: string;
  readonly depositStatus: string;
  readonly settlementTxHash: string;
  readonly settlementLedger: number;
  readonly settlementStellarExpertUrl: string;
  readonly sweepBatchId: string;
  readonly sweepState: string;
  readonly sweepNonceBefore: string;
  readonly sweepNonceAfter: string;
  readonly vaultBalanceAfterStroops: string;
  readonly treasuryDeltaStroops: string;
  readonly reconciliationStatus: string;
  readonly reconciliationDeltaStroops: string;
  readonly keeperOverallHealth: string;
}

export interface LiveNegativeAuthOutcome {
  readonly kind: 'NEGATIVE_UNAUTHORIZED_SWEEP';
  readonly txHash: string;
  readonly ledger: number;
  readonly stellarExpertUrl: string;
  readonly onChainStatus: 'FAILED';
  readonly diagnosticSummary: string;
  readonly feeChargedStroops: string;
  readonly vaultBalanceBeforeStroops: string;
  readonly vaultBalanceAfterStroops: string;
  readonly sweepNonceBefore: string;
  readonly sweepNonceAfter: string;
  readonly treasuryTransferOccurred: false;
  readonly feeNote: string;
}

export type DemoJobOutcome = LiveDepositSettleOutcome | LiveNegativeAuthOutcome;

export interface DemoJobPublicView {
  readonly jobId: string;
  readonly evidenceClass: 'LIVE_DEMO_EXECUTION';
  readonly scenario: SandboxScenarioKind;
  readonly requestId: string | null;
  readonly status: DemoJobStatus;
  readonly replayed: boolean;
  readonly createdAtIso: string;
  readonly startedAtIso: string | null;
  readonly finishedAtIso: string | null;
  readonly steps: readonly DemoJobStepRecord[];
  readonly outcome: DemoJobOutcome | null;
  readonly error: { readonly code: string; readonly message: string } | null;
}

export type StepProgressCallback = (
  stepKey: string,
  status: 'IN_PROGRESS' | 'DONE' | 'FAILED',
  detail?: string,
) => void;

export interface PreparedExecution {
  readonly intent: SandboxExecutionIntentRecord;
  /** Releases the per-vault PostgreSQL advisory lock held for the whole execution. */
  release(): Promise<void>;
}

export type PrepareExecutionHook = (ctx: {
  readonly scenario: SandboxScenarioKind;
  readonly jobId: string;
  readonly requestId: string;
  readonly steps: readonly DemoJobStepRecord[];
}) => Promise<PreparedExecution>;

export interface DemoScenarioRunContext {
  readonly jobId: string;
  readonly requestId: string;
  readonly onStep: StepProgressCallback;
  readonly preparedIntent?: SandboxExecutionIntentRecord;
  readonly shutdownSignal?: AbortSignal;
}

export interface DemoScenarioRunners {
  runDepositAndSettle(ctx: DemoScenarioRunContext): Promise<LiveDepositSettleOutcome>;

  runNegativeAuthTest(ctx: DemoScenarioRunContext): Promise<LiveNegativeAuthOutcome>;
}

const MAX_RETAINED_JOBS = 50;

function initialStepsForScenario(scenario: SandboxScenarioKind): DemoJobStepRecord[] {
  if (scenario === 'CAP84_DEPOSIT_AND_SETTLE') {
    return [
      { key: 'deposit_submit', label: 'Submit fixed 1 XLM CAP-84 deposit (Memo.none)', status: 'PENDING' },
      { key: 'deposit_confirm', label: 'Confirm deposit on Stellar Testnet', status: 'PENDING' },
      { key: 'indexer_attribute', label: 'Indexer discovery and CAP-84 attribution', status: 'PENDING' },
      { key: 'settler_sweep', label: 'Authorized Sweeper settlement to treasury', status: 'PENDING' },
      { key: 'keeper_reconcile', label: 'Read-only Keeper reconciliation', status: 'PENDING' },
    ];
  }
  return [
    { key: 'preflight', label: 'Verify vault state and read-only footprint', status: 'PENDING' },
    { key: 'submit_unauthorized', label: 'Submit unauthorized WFlowVault::sweep by Depositor', status: 'PENDING' },
    { key: 'verify_refusal', label: 'Verify Soroban refusal, fee, and unchanged state', status: 'PENDING' },
  ];
}

interface MutableJobState {
  readonly jobId: string;
  readonly scenario: SandboxScenarioKind;
  readonly requestId: string | null;
  status: DemoJobStatus;
  readonly createdAtIso: string;
  startedAtIso: string | null;
  finishedAtIso: string | null;
  steps: DemoJobStepRecord[];
  outcome: DemoJobOutcome | null;
  error: { readonly code: string; readonly message: string } | null;
}

/**
 * Single-instance asynchronous job orchestrator for the public judge demo.
 *
 * Guarantees:
 * - Server-generated unique job IDs (`job_<uuid>`).
 * - Strict single-flight concurrency via `SandboxExecutionGuard` (no parallel runs).
 * - Idempotent duplicate `requestId` replay without re-submitting transactions.
 * - Honest step progression updated only by real execution callbacks.
 * - Complete separation of `LIVE_DEMO_EXECUTION` jobs from historical evidence.
 */
const SAFE_PUBLIC_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  PRE_DEPOSIT_STATE_BLOCKED:
    'Sandbox vault has an active settlement batch or unsettled confirmed deposit; refusing new deposit until reconciled.',
  PRE_DEPOSIT_DB_CHECK_FAILED:
    'Could not verify sandbox vault PostgreSQL state prior to deposit; failing closed.',
  CONFIRMATION_TIMEOUT:
    'Transaction did not finalize within the polling window; not retrying automatically. Check Stellar Testnet status.',
  SEND_REJECTED:
    'Stellar Testnet RPC rejected the transaction submission.',
  UNEXPECTED_AUTH_BYPASS:
    'Unauthorized invocation unexpectedly succeeded; execution aborted fail-closed.',
  UNEXPECTED_BALANCE_CHANGE:
    'Post-transaction vault balance verification failed.',
  UNEXPECTED_NONCE_CHANGE:
    'Post-transaction sweep nonce verification failed.',
  FEE_EXCEEDS_CAP:
    'Simulated transaction fee exceeded the isolated sandbox fee cap; aborted before signing.',
  BROADCAST_TRY_AGAIN_LATER:
    'Stellar Testnet RPC returned TRY_AGAIN_LATER; execution marked RECOVERY_REQUIRED without automatic retry.',
  ONCHAIN_TX_FAILED:
    'Submitted Testnet transaction finalized FAILED on-chain; not retrying automatically.',
  OUTCOME_UNCERTAIN:
    'Prior execution outcome could not be established; marked RECOVERY_REQUIRED and blocking new deposits.',
  SHUTDOWN_DRAIN_TIMEOUT:
    'Server shutdown timed out while execution was active; marked RECOVERY_REQUIRED until reconciled.',
};

function toSafePublicJobError(rawCode: string): { readonly code: string; readonly message: string } {
  const mapped = SAFE_PUBLIC_ERROR_MESSAGES[rawCode];
  if (mapped !== undefined) {
    return { code: rawCode, message: mapped };
  }
  return {
    code: 'EXECUTION_FAILED',
    message:
      'Sandbox execution did not complete cleanly; inspect recorded step statuses and /proof (no automatic retry was attempted).',
  };
}

export function durableIntentToPublicView(
  intent: SandboxExecutionIntentRecord,
  replayed: boolean,
): DemoJobPublicView {
  let status: DemoJobStatus;
  if (
    intent.state === 'SETTLED' ||
    (intent.scenario === 'NEGATIVE_UNAUTHORIZED_SWEEP' && intent.state === 'CONFIRMED')
  ) {
    status = 'COMPLETED';
  } else if (intent.state === 'FAILED' || intent.state === 'RECOVERY_REQUIRED') {
    status = 'FAILED';
  } else {
    status = 'RUNNING';
  }

  const error =
    status === 'FAILED'
      ? toSafePublicJobError(intent.errorCode ?? 'EXECUTION_FAILED')
      : null;

  return {
    jobId: intent.jobId,
    evidenceClass: 'LIVE_DEMO_EXECUTION',
    scenario: intent.scenario,
    requestId: intent.requestId,
    status,
    replayed,
    createdAtIso: intent.createdAtIso,
    startedAtIso: intent.createdAtIso,
    finishedAtIso: intent.finishedAtIso,
    steps: intent.steps.length > 0 ? intent.steps.map((s) => ({ ...s })) : initialStepsForScenario(intent.scenario),
    outcome: intent.outcome,
    error,
  };
}

export interface ActiveJobDrainResult {
  readonly drainedCleanly: boolean;
  readonly timedOut: boolean;
  readonly activeJobId: string | null;
}

export interface ServerSideJobErrorDiagnostic {
  readonly jobId: string;
  readonly scenario: SandboxScenarioKind;
  readonly code: string;
  readonly sanitizedMessage: string;
}

export class DemoJobManager {
  private readonly config: DemoSandboxConfig;
  private readonly guard: SandboxExecutionGuard;
  private readonly runners: DemoScenarioRunners;
  private readonly knownSecrets: readonly string[];
  private readonly onServerError: ((diag: ServerSideJobErrorDiagnostic) => void) | undefined;
  private readonly intentStore: SandboxIntentStore | undefined;
  private readonly vaultId: string | undefined;
  private readonly prepareExecution: PrepareExecutionHook | undefined;
  private readonly shutdownSignal: AbortSignal | undefined;
  private readonly jobs = new Map<string, MutableJobState>();
  private readonly requestIdToJobId = new Map<string, string>();
  private activeJobPromise: Promise<void> | null = null;
  private activeJobId: string | null = null;

  constructor(options: {
    readonly config: DemoSandboxConfig;
    readonly guard: SandboxExecutionGuard;
    readonly runners: DemoScenarioRunners;
    readonly knownSecrets?: readonly string[];
    readonly onServerError?: (diag: ServerSideJobErrorDiagnostic) => void;
    readonly intentStore?: SandboxIntentStore;
    readonly vaultId?: string;
    readonly prepareExecution?: PrepareExecutionHook;
    readonly shutdownSignal?: AbortSignal;
  }) {
    this.config = options.config;
    this.guard = options.guard;
    this.runners = options.runners;
    this.knownSecrets = options.knownSecrets ?? [];
    this.onServerError = options.onServerError;
    this.intentStore = options.intentStore;
    this.vaultId = options.vaultId;
    this.prepareExecution = options.prepareExecution;
    this.shutdownSignal = options.shutdownSignal;
  }

  getActiveJobId(): string | null {
    return this.activeJobId;
  }

  getHealthSnapshot(): {
    readonly deploymentTopology: 'single-instance';
    readonly killSwitchEnabled: boolean;
    readonly inFlightCount: number;
    readonly retainedLiveJobCount: number;
  } {
    const snap = this.guard.getSnapshot();
    return {
      deploymentTopology: this.config.deploymentTopology,
      killSwitchEnabled: snap.killSwitchEnabled,
      inFlightCount: snap.inFlightCount,
      retainedLiveJobCount: this.jobs.size,
    };
  }

  setKillSwitch(enabled: boolean): void {
    this.guard.setKillSwitch(enabled);
  }

  async getJob(jobId: string): Promise<DemoJobPublicView | null> {
    const inMem = this.jobs.get(jobId);
    if (inMem) {
      return this.toPublicView(inMem, false);
    }
    if (this.intentStore) {
      const durable = await this.intentStore.getByJobId(jobId);
      if (durable) {
        return durableIntentToPublicView(durable, false);
      }
    }
    return null;
  }

  async listLiveExecutions(): Promise<readonly DemoJobPublicView[]> {
    if (this.intentStore && this.vaultId) {
      const durableRows = await this.intentStore.listRecentIntents(this.vaultId, MAX_RETAINED_JOBS);
      const byJobId = new Map<string, DemoJobPublicView>();
      for (const row of durableRows) {
        const live = this.jobs.get(row.jobId);
        byJobId.set(
          row.jobId,
          live ? this.toPublicView(live, false) : durableIntentToPublicView(row, false),
        );
      }
      for (const live of [...this.jobs.values()].reverse()) {
        if (!byJobId.has(live.jobId)) {
          byJobId.set(live.jobId, this.toPublicView(live, false));
        }
      }
      return [...byJobId.values()];
    }
    return [...this.jobs.values()]
      .reverse()
      .map((s) => this.toPublicView(s, false));
  }

  async waitForActiveJob(timeoutMs = 45_000): Promise<ActiveJobDrainResult> {
    const active = this.activeJobPromise;
    const jobId = this.activeJobId;
    if (!active) {
      return { drainedCleanly: true, timedOut: false, activeJobId: null };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race<'DRAINED' | 'TIMED_OUT'>([
        active.then(() => 'DRAINED' as const),
        new Promise<'TIMED_OUT'>((resolve) => {
          timer = setTimeout(() => resolve('TIMED_OUT'), timeoutMs);
        }),
      ]);
      if (outcome === 'TIMED_OUT') {
        return { drainedCleanly: false, timedOut: true, activeJobId: jobId };
      }
      return { drainedCleanly: true, timedOut: false, activeJobId: jobId };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Enqueue one predefined sandbox execution job synchronously after checking
   * guardrails (kill switch, concurrency, cooldown, rate limits, duplicate ID).
   * Returns immediately with `PENDING`/`RUNNING` job metadata for client polling.
   */
  async createJob(params: {
    readonly scenario: SandboxScenarioKind;
    readonly clientIp: string;
    readonly requestId?: string;
  }): Promise<{ readonly replayed: boolean; readonly job: DemoJobPublicView }> {
    // 1. Durable PostgreSQL source-of-truth lookup FIRST (survives restart & in-memory TTL/LRU eviction)
    if (this.intentStore && this.vaultId && params.requestId !== undefined) {
      const durable = await this.intentStore.getByRequestId(this.vaultId, params.requestId);
      if (durable) {
        const isCompleted =
          durable.state === 'SETTLED' ||
          (durable.scenario === 'NEGATIVE_UNAUTHORIZED_SWEEP' && durable.state === 'CONFIRMED');
        if (isCompleted) {
          return { replayed: true, job: durableIntentToPublicView(durable, true) };
        }
        if (this.activeJobId === durable.jobId) {
          throw new SandboxGuardError(
            'DUPLICATE_REQUEST_IN_FLIGHT',
            409,
            `Request "${params.requestId}" is already executing as job ${durable.jobId}`,
            5,
          );
        }
        throw new SandboxGuardError(
          'PRIOR_REQUEST_FAILED',
          409,
          `Prior execution for request "${params.requestId}" did not complete cleanly (state=${durable.state}, job=${durable.jobId}); inspect /api/jobs/${durable.jobId} instead of retrying`,
        );
      }
    }

    // 2. Check completed/in-flight/failed in-memory duplicate requestId before creating a new job ID
    if (params.requestId !== undefined) {
      const existingJobId = this.requestIdToJobId.get(params.requestId);
      if (existingJobId) {
        const existing = this.jobs.get(existingJobId);
        if (existing) {
          if (existing.status === 'PENDING' || existing.status === 'RUNNING') {
            throw new SandboxGuardError(
              'DUPLICATE_REQUEST_IN_FLIGHT',
              409,
              `Request "${params.requestId}" is already executing as job ${existing.jobId}`,
              5,
            );
          }
          if (existing.status === 'COMPLETED') {
            return { replayed: true, job: this.toPublicView(existing, true) };
          }
          if (existing.status === 'FAILED') {
            throw new SandboxGuardError(
              'PRIOR_REQUEST_FAILED',
              409,
              `Prior execution for request "${params.requestId}" failed or timed out (job ${existing.jobId}); inspect /api/jobs/${existing.jobId} instead of retrying with the same requestId`,
            );
          }
        }
      }
    }

    // 3. Refuse new work once shutdown has begun
    if (this.shutdownSignal?.aborted) {
      throw new SandboxGuardError(
        'KILL_SWITCH_ACTIVE',
        503,
        'Server is shutting down; not accepting new sandbox executions',
      );
    }

    const amountStroops =
      params.scenario === 'CAP84_DEPOSIT_AND_SETTLE'
        ? this.config.fixedDepositAmountStroops
        : 0n;

    const jobId = `job_${crypto.randomUUID()}`;
    const createdAtIso = new Date().toISOString();
    const jobState: MutableJobState = {
      jobId,
      scenario: params.scenario,
      requestId: params.requestId ?? null,
      status: 'PENDING',
      createdAtIso,
      startedAtIso: null,
      finishedAtIso: null,
      steps: initialStepsForScenario(params.scenario),
      outcome: null,
      error: null,
    };

    const updateStep: StepProgressCallback = (stepKey, status, detail) => {
      const updatedAtIso = new Date().toISOString();
      const safeDetail =
        detail !== undefined ? redactSecretsFromString(detail, this.knownSecrets) : undefined;
      jobState.steps = jobState.steps.map((s) =>
        s.key === stepKey
          ? {
              ...s,
              status,
              updatedAtIso,
              ...(safeDetail !== undefined ? { detail: safeDetail } : {}),
            }
          : s,
      );
    };

    // Synchronously acquire the SandboxExecutionGuard BEFORE returning 202 to the caller
    // so rate limits, kill switch, cooldown, concurrency, and daily caps reject synchronously!
    let releaseEntered!: () => void;
    let rejectEntered!: (err: unknown) => void;
    const enteredPromise = new Promise<void>((resolve, reject) => {
      releaseEntered = resolve;
      rejectEntered = reject;
    });

    // Only set activeJobPromise AFTER SandboxExecutionGuard grants single-flight lock
    // so rejected concurrent/cooldown/rate-limit calls NEVER clobber a running job!
    let resolveActiveDone!: () => void;
    const activeDonePromise = new Promise<void>((resolve) => {
      resolveActiveDone = resolve;
    });

    const effectiveReqId = params.requestId ?? jobId;
    let prepareFailed = false;
    const runnerPromise = this.guard
      .runGuarded(
        {
          clientIp: params.clientIp,
          requestId: effectiveReqId,
          amountStroops,
        },
        async () => {
          // Durable preparation (per-vault advisory lock + recovery gate + INTENT_CREATED insert)
          // happens BEFORE HTTP 202; any failure rejects the request synchronously and starts no work.
          let prepared: PreparedExecution | null = null;
          if (this.prepareExecution) {
            try {
              prepared = await this.prepareExecution({
                scenario: params.scenario,
                jobId,
                requestId: effectiveReqId,
                steps: jobState.steps,
              });
            } catch (prepErr) {
              prepareFailed = true;
              throw prepErr;
            }
          }

          this.pruneOldJobs();
          this.jobs.set(jobId, jobState);
          if (params.requestId !== undefined) {
            this.requestIdToJobId.set(params.requestId, jobId);
          }
          this.activeJobPromise = activeDonePromise;
          this.activeJobId = jobId;
          jobState.status = 'RUNNING';
          jobState.startedAtIso = new Date().toISOString();
          releaseEntered();

          const runCtx: DemoScenarioRunContext = {
            jobId,
            requestId: effectiveReqId,
            onStep: updateStep,
            ...(prepared ? { preparedIntent: prepared.intent } : {}),
            ...(this.shutdownSignal ? { shutdownSignal: this.shutdownSignal } : {}),
          };

          try {
            const outcome =
              params.scenario === 'CAP84_DEPOSIT_AND_SETTLE'
                ? await this.runners.runDepositAndSettle(runCtx)
                : await this.runners.runNegativeAuthTest(runCtx);

            jobState.outcome = redactSecretsDeep(outcome, this.knownSecrets) as DemoJobOutcome;
            jobState.status = 'COMPLETED';
            jobState.finishedAtIso = new Date().toISOString();
            return outcome;
          } catch (err) {
            const rawMessage = err instanceof Error ? err.message : String(err);
            const sanitizedDiagnostic = redactSecretsFromString(rawMessage, this.knownSecrets);
            const rawCode =
              err instanceof Error && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
                ? (err as { code: string }).code
                : 'EXECUTION_FAILED';

            // Emit sanitized diagnostic server-side; return safe fixed public error to browser
            this.onServerError?.({
              jobId,
              scenario: params.scenario,
              code: rawCode,
              sanitizedMessage: sanitizedDiagnostic,
            });

            const safePublicError = toSafePublicJobError(rawCode);
            const failedAtIso = new Date().toISOString();
            jobState.status = 'FAILED';
            jobState.finishedAtIso = failedAtIso;
            jobState.error = safePublicError;
            // Mark ONLY the currently active IN_PROGRESS step as FAILED (never earlier DONE steps)
            jobState.steps = jobState.steps.map((s) =>
              s.status === 'IN_PROGRESS'
                ? { ...s, status: 'FAILED', detail: safePublicError.message, updatedAtIso: failedAtIso }
                : s,
            );
            throw err;
          } finally {
            if (prepared) {
              try {
                await prepared.release();
              } catch {
                // Session advisory lock is released automatically on connection close
              }
            }
            if (this.activeJobId === jobId) {
              this.activeJobPromise = null;
              this.activeJobId = null;
            }
            resolveActiveDone();
          }
        },
      )
      .then(() => {})
      .catch((err) => {
        if (jobState.startedAtIso === null) {
          if (prepareFailed) {
            this.guard.forgetFailedRequestId(effectiveReqId);
          }
          rejectEntered(err);
        }
      });

    void runnerPromise;
    await enteredPromise;
    return { replayed: false, job: this.toPublicView(jobState, false) };
  }

  private pruneOldJobs(): void {
    while (this.jobs.size >= MAX_RETAINED_JOBS) {
      const oldestKey = this.jobs.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.jobs.get(oldestKey);
      if (oldest && (oldest.status === 'PENDING' || oldest.status === 'RUNNING')) break;
      if (oldest?.requestId) {
        this.requestIdToJobId.delete(oldest.requestId);
      }
      this.jobs.delete(oldestKey);
    }
  }

  private toPublicView(state: MutableJobState, replayed: boolean): DemoJobPublicView {
    return {
      jobId: state.jobId,
      evidenceClass: 'LIVE_DEMO_EXECUTION',
      scenario: state.scenario,
      requestId: state.requestId,
      status: state.status,
      replayed,
      createdAtIso: state.createdAtIso,
      startedAtIso: state.startedAtIso,
      finishedAtIso: state.finishedAtIso,
      steps: state.steps.map((s) => ({ ...s })),
      outcome: state.outcome,
      error: state.error,
    };
  }
}
