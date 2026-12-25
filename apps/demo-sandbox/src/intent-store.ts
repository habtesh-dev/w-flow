import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from 'pino';
import type { Pool, PoolClient } from 'pg';
import {
  type HexSha256,
  parseHexSha256,
} from '../../../packages/core/src/index.js';
import {
  MigrationChecksumMismatchError,
  MissingAppliedMigrationError,
  computeMigrationChecksum,
} from '../../../packages/db/src/migrator.js';
import {
  redactSecretsDeep,
  redactSecretsFromString,
} from './config.js';
import type {
  DemoJobOutcome,
  DemoJobStepRecord,
} from './job-manager.js';
import type { SandboxScenarioKind } from './signer.js';

const SANDBOX_MIGRATION_LOCK_KEY = 6_492_031_847_291_502n;

export type SandboxIntentState =
  | 'INTENT_CREATED'
  | 'SUBMISSION_PENDING'
  | 'SUBMITTED'
  | 'CONFIRMED'
  | 'SETTLED'
  | 'FAILED'
  | 'RECOVERY_REQUIRED';

export const UNRESOLVED_DEPOSIT_INTENT_STATES: readonly SandboxIntentState[] = [
  'INTENT_CREATED',
  'SUBMISSION_PENDING',
  'SUBMITTED',
  'CONFIRMED',
  'RECOVERY_REQUIRED',
];

const ALLOWED_TRANSITIONS: Readonly<Record<SandboxIntentState, readonly SandboxIntentState[]>> = {
  INTENT_CREATED: ['SUBMISSION_PENDING', 'FAILED', 'RECOVERY_REQUIRED'],
  SUBMISSION_PENDING: ['SUBMITTED', 'CONFIRMED', 'FAILED', 'RECOVERY_REQUIRED'],
  SUBMITTED: ['CONFIRMED', 'FAILED', 'RECOVERY_REQUIRED'],
  CONFIRMED: ['SETTLED', 'RECOVERY_REQUIRED'],
  RECOVERY_REQUIRED: ['CONFIRMED', 'SETTLED', 'FAILED', 'RECOVERY_REQUIRED'],
  SETTLED: [],
  FAILED: [],
};

export function isTerminalIntentState(
  scenario: SandboxScenarioKind,
  state: SandboxIntentState,
): boolean {
  if (state === 'FAILED' || state === 'SETTLED') return true;
  if (scenario === 'NEGATIVE_UNAUTHORIZED_SWEEP' && state === 'CONFIRMED') return true;
  return false;
}

export function isUnresolvedDepositIntent(intent: Pick<SandboxExecutionIntentRecord, 'scenario' | 'state'>): boolean {
  return (
    intent.scenario === 'CAP84_DEPOSIT_AND_SETTLE' &&
    UNRESOLVED_DEPOSIT_INTENT_STATES.includes(intent.state)
  );
}

export class SandboxIntentError extends Error {
  readonly code:
    | 'DUPLICATE_REQUEST_ID'
    | 'UNRESOLVED_DEPOSIT_EXISTS'
    | 'INVALID_STATE_TRANSITION'
    | 'INTENT_NOT_FOUND'
    | 'SECRET_DETECTED'
    | 'VAULT_LOCK_CONTENDED';

  constructor(
    code:
      | 'DUPLICATE_REQUEST_ID'
      | 'UNRESOLVED_DEPOSIT_EXISTS'
      | 'INVALID_STATE_TRANSITION'
      | 'INTENT_NOT_FOUND'
      | 'SECRET_DETECTED'
      | 'VAULT_LOCK_CONTENDED',
    message: string,
  ) {
    super(`[SANDBOX_INTENT:${code}] ${message}`);
    this.name = 'SandboxIntentError';
    this.code = code;
  }
}

/**
 * Derive a deterministic signed 64-bit PostgreSQL session advisory lock key
 * scoped strictly to `apps/demo-sandbox` per-vault execution & recovery serialization.
 * Distinct from core Settler, Keeper, and migration lock namespaces.
 */
export function deriveSandboxVaultExecutionLockKey(vaultId: string): bigint {
  const digest = crypto
    .createHash('sha256')
    .update(`wflow:demo-sandbox:vault-execution-lock:v1:${vaultId}`, 'utf8')
    .digest();
  return digest.readBigInt64BE(0);
}

export interface SandboxVaultLockHandle {
  readonly vaultId: string;
  readonly lockKey: bigint;
  release(): Promise<void>;
}

export function assertValidIntentTransition(
  from: SandboxIntentState,
  to: SandboxIntentState,
): void {
  const allowed = ALLOWED_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new SandboxIntentError(
      'INVALID_STATE_TRANSITION',
      `Forbidden sandbox execution intent state transition: ${from} -> ${to}`,
    );
  }
}

export interface SandboxExecutionIntentRecord {
  readonly executionId: string;
  readonly jobId: string;
  readonly vaultId: string;
  readonly networkPassphrase: string;
  readonly scenario: SandboxScenarioKind;
  readonly requestId: string;
  readonly expectedAmountStroops: string;
  readonly state: SandboxIntentState;
  readonly txHash: HexSha256 | null;
  readonly sourceAccountSeq: string | null;
  readonly createdLedger: number | null;
  readonly maxLedger: number | null;
  readonly txConfirmedLedger: number | null;
  readonly depositId: string | null;
  readonly sweepBatchId: string | null;
  readonly settlementTxHash: HexSha256 | null;
  readonly settlementLedger: number | null;
  readonly errorCode: string | null;
  readonly errorDetail: string | null;
  readonly steps: readonly DemoJobStepRecord[];
  readonly outcome: DemoJobOutcome | null;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
  readonly finishedAtIso: string | null;
}

export interface DepositSettlementDbLookup {
  readonly depositId: string | null;
  readonly depositStatus: string | null;
  readonly sweepBatchId: string | null;
  readonly sweepBatchState: string | null;
  readonly settlementTxHash: HexSha256 | null;
  readonly settlementLedger: number | null;
  readonly vaultEventId: string | null;
  readonly vaultEventVerified: boolean;
  readonly indexerCheckpointsReady: boolean;
  readonly postSettlementReconciliationMatch: boolean;
}

export function isSettlementFullyReconciled(lookup: DepositSettlementDbLookup): boolean {
  return (
    lookup.depositId !== null &&
    lookup.depositStatus === 'SWEPT' &&
    lookup.sweepBatchId !== null &&
    lookup.sweepBatchState === 'CONFIRMED' &&
    lookup.settlementTxHash !== null &&
    lookup.settlementLedger !== null &&
    lookup.vaultEventId !== null &&
    lookup.vaultEventVerified === true &&
    lookup.indexerCheckpointsReady === true &&
    lookup.postSettlementReconciliationMatch === true
  );
}

export interface SandboxIntentStore {
  createIntent(params: {
    readonly executionId?: string;
    readonly jobId: string;
    readonly vaultId: string;
    readonly networkPassphrase: string;
    readonly scenario: SandboxScenarioKind;
    readonly requestId: string;
    readonly expectedAmountStroops: bigint;
    readonly steps: readonly DemoJobStepRecord[];
  }): Promise<SandboxExecutionIntentRecord>;

  markSubmissionPending(
    executionId: string,
    params: {
      readonly txHash: HexSha256;
      readonly sourceAccountSeq: string;
      readonly createdLedger: number;
      readonly maxLedger: number;
      readonly steps?: readonly DemoJobStepRecord[];
    },
  ): Promise<SandboxExecutionIntentRecord>;

  markSubmitted(
    executionId: string,
    params?: { readonly steps?: readonly DemoJobStepRecord[] },
  ): Promise<SandboxExecutionIntentRecord>;

  markConfirmed(
    executionId: string,
    params: {
      readonly confirmedLedger: number;
      readonly depositId?: string | null;
      readonly outcome?: DemoJobOutcome | null;
      readonly steps?: readonly DemoJobStepRecord[];
      readonly markFinished?: boolean;
    },
  ): Promise<SandboxExecutionIntentRecord>;

  markSettled(
    executionId: string,
    params: {
      readonly depositId: string;
      readonly sweepBatchId: string;
      readonly settlementTxHash: HexSha256;
      readonly settlementLedger: number | null;
      readonly outcome?: DemoJobOutcome | null;
      readonly steps?: readonly DemoJobStepRecord[];
    },
  ): Promise<SandboxExecutionIntentRecord>;

  markFailed(
    executionId: string,
    params: {
      readonly errorCode: string;
      readonly errorDetail: string;
      readonly steps?: readonly DemoJobStepRecord[];
    },
  ): Promise<SandboxExecutionIntentRecord>;

  markRecoveryRequired(
    executionId: string,
    params: {
      readonly errorCode: string;
      readonly errorDetail: string;
      readonly steps?: readonly DemoJobStepRecord[];
    },
  ): Promise<SandboxExecutionIntentRecord>;

  updateSteps(
    executionId: string,
    steps: readonly DemoJobStepRecord[],
  ): Promise<void>;

  getByRequestId(
    vaultId: string,
    requestId: string,
  ): Promise<SandboxExecutionIntentRecord | null>;

  getByJobId(jobId: string): Promise<SandboxExecutionIntentRecord | null>;

  getByExecutionId(executionId: string): Promise<SandboxExecutionIntentRecord | null>;

  listUnresolvedIntents(vaultId: string): Promise<readonly SandboxExecutionIntentRecord[]>;

  listRecentIntents(
    vaultId: string,
    limit?: number,
  ): Promise<readonly SandboxExecutionIntentRecord[]>;

  findDepositAndSettlementByTxHash(
    vaultId: string,
    depositTxHash: HexSha256,
  ): Promise<DepositSettlementDbLookup>;

  acquireVaultLock(
    vaultId: string,
    mode: 'wait' | 'try',
  ): Promise<SandboxVaultLockHandle | null>;
}

/**
 * Run checksum-verified, forward-only sandbox-only SQL migrations tracked in
 * `sandbox_schema_migrations` so core `db/migrations/0001..0006` and
 * `schema_migrations` are never touched.
 */
export async function runSandboxMigrations(
  pool: Pool,
  sandboxMigrationsDir: string,
  logger?: Logger,
): Promise<{ readonly applied: readonly string[]; readonly alreadyApplied: readonly string[] }> {
  if (!fs.existsSync(sandboxMigrationsDir)) {
    throw new Error(`Sandbox migrations directory does not exist: ${sandboxMigrationsDir}`);
  }
  const files = fs
    .readdirSync(sandboxMigrationsDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.sql'))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b))
    .map((version) => {
      const sql = fs.readFileSync(path.join(sandboxMigrationsDir, version), 'utf8');
      return { version, sql, sha256: computeMigrationChecksum(sql) };
    });

  const fileByVersion = new Map(files.map((f) => [f.version, f]));
  const client: PoolClient = await pool.connect();
  let lockAcquired = false;
  try {
    await client.query('SELECT pg_advisory_lock($1::bigint)', [
      SANDBOX_MIGRATION_LOCK_KEY.toString(10),
    ]);
    lockAcquired = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS sandbox_schema_migrations (
        version TEXT PRIMARY KEY,
        sha256 CHAR(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const existingRes = await client.query<{ version: string; sha256: string }>(
      'SELECT version, sha256 FROM sandbox_schema_migrations ORDER BY version ASC',
    );
    const appliedMap = new Map<string, string>();
    for (const row of existingRes.rows) {
      const disk = fileByVersion.get(row.version);
      if (!disk) {
        throw new MissingAppliedMigrationError(row.version);
      }
      if (disk.sha256 !== row.sha256) {
        throw new MigrationChecksumMismatchError(row.version, row.sha256, disk.sha256);
      }
      appliedMap.set(row.version, row.sha256);
    }

    const applied: string[] = [];
    const alreadyApplied: string[] = [];
    for (const file of files) {
      if (appliedMap.has(file.version)) {
        alreadyApplied.push(file.version);
        continue;
      }
      logger?.info({ version: file.version, sha256: file.sha256 }, 'Applying sandbox SQL migration');
      await client.query('BEGIN');
      try {
        await client.query(file.sql);
        await client.query(
          'INSERT INTO sandbox_schema_migrations (version, sha256) VALUES ($1, $2)',
          [file.version, file.sha256],
        );
        await client.query('COMMIT');
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Preserve original error
        }
        throw err;
      }
      applied.push(file.version);
    }
    return { applied, alreadyApplied };
  } finally {
    if (lockAcquired) {
      try {
        await client.query('SELECT pg_advisory_unlock($1::bigint)', [
          SANDBOX_MIGRATION_LOCK_KEY.toString(10),
        ]);
      } catch {
        // Released on connection close
      }
    }
    client.release();
  }
}

interface RawIntentRow {
  execution_id: string;
  job_id: string;
  vault_id: string;
  network_passphrase: string;
  scenario: SandboxScenarioKind;
  request_id: string;
  expected_amount_stroops: string;
  state: SandboxIntentState;
  tx_hash: string | null;
  source_account_seq: string | null;
  created_ledger: string | null;
  max_ledger: string | null;
  tx_confirmed_ledger: string | null;
  deposit_id: string | null;
  sweep_batch_id: string | null;
  settlement_tx_hash: string | null;
  settlement_ledger: string | null;
  error_code: string | null;
  error_detail: string | null;
  steps_json: unknown;
  outcome_json: unknown;
  created_at: Date;
  updated_at: Date;
  finished_at: Date | null;
}

const INTENT_SELECT_COLUMNS = `
  execution_id, job_id, vault_id, network_passphrase, scenario, request_id,
  expected_amount_stroops::text, state, tx_hash, source_account_seq,
  created_ledger::text, max_ledger::text, tx_confirmed_ledger::text,
  deposit_id, sweep_batch_id, settlement_tx_hash, settlement_ledger::text,
  error_code, error_detail, steps_json, outcome_json,
  created_at, updated_at, finished_at
`;

function mapIntentRow(row: RawIntentRow): SandboxExecutionIntentRecord {
  const steps = Array.isArray(row.steps_json)
    ? (row.steps_json as DemoJobStepRecord[])
    : [];
  const outcome =
    row.outcome_json !== null && typeof row.outcome_json === 'object'
      ? (row.outcome_json as DemoJobOutcome)
      : null;
  return {
    executionId: row.execution_id,
    jobId: row.job_id,
    vaultId: row.vault_id,
    networkPassphrase: row.network_passphrase,
    scenario: row.scenario,
    requestId: row.request_id,
    expectedAmountStroops: row.expected_amount_stroops,
    state: row.state,
    txHash: row.tx_hash !== null ? parseHexSha256(row.tx_hash.trim(), 'intent.tx_hash') : null,
    sourceAccountSeq: row.source_account_seq,
    createdLedger: row.created_ledger !== null ? Number(row.created_ledger) : null,
    maxLedger: row.max_ledger !== null ? Number(row.max_ledger) : null,
    txConfirmedLedger: row.tx_confirmed_ledger !== null ? Number(row.tx_confirmed_ledger) : null,
    depositId: row.deposit_id,
    sweepBatchId: row.sweep_batch_id,
    settlementTxHash:
      row.settlement_tx_hash !== null
        ? parseHexSha256(row.settlement_tx_hash.trim(), 'intent.settlement_tx_hash')
        : null,
    settlementLedger: row.settlement_ledger !== null ? Number(row.settlement_ledger) : null,
    errorCode: row.error_code,
    errorDetail: row.error_detail,
    steps,
    outcome,
    createdAtIso: row.created_at.toISOString(),
    updatedAtIso: row.updated_at.toISOString(),
    finishedAtIso: row.finished_at ? row.finished_at.toISOString() : null,
  };
}

function assertNoSignedXdrOrSecret(serialized: string, knownSecrets: readonly string[]): void {
  if (serialized.includes('AAAAAgAAA') || /\bS[A-Z2-7]{55}\b/.test(serialized)) {
    throw new SandboxIntentError(
      'SECRET_DETECTED',
      'Refusing to persist signed XDR or Stellar secret material in PostgreSQL',
    );
  }
  for (const secret of knownSecrets) {
    if (secret.length > 0 && serialized.includes(secret)) {
      throw new SandboxIntentError(
        'SECRET_DETECTED',
        'Refusing to persist known secret material in PostgreSQL',
      );
    }
  }
}

export class PostgresSandboxIntentStore implements SandboxIntentStore {
  private readonly pool: Pool;
  private readonly knownSecrets: readonly string[];

  constructor(pool: Pool, knownSecrets: readonly string[] = []) {
    this.pool = pool;
    this.knownSecrets = knownSecrets;
  }

  private sanitizeDetail(detail: string): string {
    const clean = redactSecretsFromString(detail, this.knownSecrets).slice(0, 1_000);
    assertNoSignedXdrOrSecret(clean, this.knownSecrets);
    return clean;
  }

  private sanitizeJson(val: unknown): string {
    const redacted = redactSecretsDeep(val, this.knownSecrets);
    const json = JSON.stringify(redacted);
    assertNoSignedXdrOrSecret(json, this.knownSecrets);
    return json;
  }

  async createIntent(params: {
    readonly executionId?: string;
    readonly jobId: string;
    readonly vaultId: string;
    readonly networkPassphrase: string;
    readonly scenario: SandboxScenarioKind;
    readonly requestId: string;
    readonly expectedAmountStroops: bigint;
    readonly steps: readonly DemoJobStepRecord[];
  }): Promise<SandboxExecutionIntentRecord> {
    const executionId = params.executionId ?? crypto.randomUUID();
    const stepsJson = this.sanitizeJson(params.steps);
    try {
      const res = await this.pool.query<RawIntentRow>(
        `INSERT INTO sandbox_execution_intents (
           execution_id, job_id, vault_id, network_passphrase, scenario,
           request_id, expected_amount_stroops, state, steps_json
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::numeric, 'INTENT_CREATED', $8::jsonb)
         RETURNING ${INTENT_SELECT_COLUMNS}`,
        [
          executionId,
          params.jobId,
          params.vaultId,
          params.networkPassphrase,
          params.scenario,
          params.requestId,
          params.expectedAmountStroops.toString(10),
          stepsJson,
        ],
      );
      return mapIntentRow(res.rows[0]!);
    } catch (err) {
      const pgErr = err as { code?: string; constraint?: string };
      if (pgErr.code === '23505') {
        if (pgErr.constraint === 'uq_sandbox_one_unresolved_deposit_per_vault') {
          throw new SandboxIntentError(
            'UNRESOLVED_DEPOSIT_EXISTS',
            `An unresolved CAP-84 deposit intent already exists in PostgreSQL for vault ${params.vaultId}`,
          );
        }
        if (pgErr.constraint === 'uq_sandbox_intent_vault_request_id') {
          throw new SandboxIntentError(
            'DUPLICATE_REQUEST_ID',
            `Request "${params.requestId}" already exists in PostgreSQL for vault ${params.vaultId}`,
          );
        }
      }
      throw err;
    }
  }

  private async transitionLocked<T>(
    executionId: string,
    targetState: SandboxIntentState,
    updater: (client: PoolClient, current: SandboxExecutionIntentRecord) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const curRes = await client.query<RawIntentRow>(
        `SELECT ${INTENT_SELECT_COLUMNS}
         FROM sandbox_execution_intents
         WHERE execution_id = $1
         FOR UPDATE`,
        [executionId],
      );
      if (!curRes.rows[0]) {
        throw new SandboxIntentError(
          'INTENT_NOT_FOUND',
          `Sandbox execution intent ${executionId} not found`,
        );
      }
      const current = mapIntentRow(curRes.rows[0]);
      assertValidIntentTransition(current.state, targetState);
      const out = await updater(client, current);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve original error
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async markSubmissionPending(
    executionId: string,
    params: {
      readonly txHash: HexSha256;
      readonly sourceAccountSeq: string;
      readonly createdLedger: number;
      readonly maxLedger: number;
      readonly steps?: readonly DemoJobStepRecord[];
    },
  ): Promise<SandboxExecutionIntentRecord> {
    const stepsJson = params.steps !== undefined ? this.sanitizeJson(params.steps) : null;
    return this.transitionLocked(executionId, 'SUBMISSION_PENDING', async (client) => {
      const res = await client.query<RawIntentRow>(
        `UPDATE sandbox_execution_intents
         SET state = 'SUBMISSION_PENDING',
             tx_hash = $2,
             source_account_seq = $3,
             created_ledger = $4,
             max_ledger = $5,
             steps_json = COALESCE($6::jsonb, steps_json),
             updated_at = now()
         WHERE execution_id = $1
         RETURNING ${INTENT_SELECT_COLUMNS}`,
        [
          executionId,
          params.txHash,
          params.sourceAccountSeq,
          params.createdLedger,
          params.maxLedger,
          stepsJson,
        ],
      );
      return mapIntentRow(res.rows[0]!);
    });
  }

  async markSubmitted(
    executionId: string,
    params?: { readonly steps?: readonly DemoJobStepRecord[] },
  ): Promise<SandboxExecutionIntentRecord> {
    const stepsJson = params?.steps !== undefined ? this.sanitizeJson(params.steps) : null;
    return this.transitionLocked(executionId, 'SUBMITTED', async (client) => {
      const res = await client.query<RawIntentRow>(
        `UPDATE sandbox_execution_intents
         SET state = 'SUBMITTED',
             steps_json = COALESCE($2::jsonb, steps_json),
             updated_at = now()
         WHERE execution_id = $1
         RETURNING ${INTENT_SELECT_COLUMNS}`,
        [executionId, stepsJson],
      );
      return mapIntentRow(res.rows[0]!);
    });
  }

  async markConfirmed(
    executionId: string,
    params: {
      readonly confirmedLedger: number;
      readonly depositId?: string | null;
      readonly outcome?: DemoJobOutcome | null;
      readonly steps?: readonly DemoJobStepRecord[];
      readonly markFinished?: boolean;
    },
  ): Promise<SandboxExecutionIntentRecord> {
    const stepsJson = params.steps !== undefined ? this.sanitizeJson(params.steps) : null;
    const outcomeJson =
      params.outcome !== undefined && params.outcome !== null
        ? this.sanitizeJson(params.outcome)
        : null;
    return this.transitionLocked(executionId, 'CONFIRMED', async (client) => {
      const res = await client.query<RawIntentRow>(
        `UPDATE sandbox_execution_intents
         SET state = 'CONFIRMED',
             tx_confirmed_ledger = $2,
             deposit_id = COALESCE($3::uuid, deposit_id),
             outcome_json = COALESCE($4::jsonb, outcome_json),
             steps_json = COALESCE($5::jsonb, steps_json),
             error_code = NULL,
             error_detail = NULL,
             finished_at = CASE WHEN $6::boolean THEN COALESCE(finished_at, now()) ELSE finished_at END,
             updated_at = now()
         WHERE execution_id = $1
         RETURNING ${INTENT_SELECT_COLUMNS}`,
        [
          executionId,
          params.confirmedLedger,
          params.depositId ?? null,
          outcomeJson,
          stepsJson,
          params.markFinished === true,
        ],
      );
      return mapIntentRow(res.rows[0]!);
    });
  }

  async markSettled(
    executionId: string,
    params: {
      readonly depositId: string;
      readonly sweepBatchId: string;
      readonly settlementTxHash: HexSha256;
      readonly settlementLedger: number | null;
      readonly outcome?: DemoJobOutcome | null;
      readonly steps?: readonly DemoJobStepRecord[];
    },
  ): Promise<SandboxExecutionIntentRecord> {
    const stepsJson = params.steps !== undefined ? this.sanitizeJson(params.steps) : null;
    const outcomeJson =
      params.outcome !== undefined && params.outcome !== null
        ? this.sanitizeJson(params.outcome)
        : null;
    return this.transitionLocked(executionId, 'SETTLED', async (client) => {
      const res = await client.query<RawIntentRow>(
        `UPDATE sandbox_execution_intents
         SET state = 'SETTLED',
             deposit_id = $2::uuid,
             sweep_batch_id = $3::uuid,
             settlement_tx_hash = $4,
             settlement_ledger = COALESCE($5::bigint, settlement_ledger),
             outcome_json = COALESCE($6::jsonb, outcome_json),
             steps_json = COALESCE($7::jsonb, steps_json),
             error_code = NULL,
             error_detail = NULL,
             finished_at = COALESCE(finished_at, now()),
             updated_at = now()
         WHERE execution_id = $1
         RETURNING ${INTENT_SELECT_COLUMNS}`,
        [
          executionId,
          params.depositId,
          params.sweepBatchId,
          params.settlementTxHash,
          params.settlementLedger,
          outcomeJson,
          stepsJson,
        ],
      );
      return mapIntentRow(res.rows[0]!);
    });
  }

  async markFailed(
    executionId: string,
    params: {
      readonly errorCode: string;
      readonly errorDetail: string;
      readonly steps?: readonly DemoJobStepRecord[];
    },
  ): Promise<SandboxExecutionIntentRecord> {
    const cleanDetail = this.sanitizeDetail(params.errorDetail);
    const stepsJson = params.steps !== undefined ? this.sanitizeJson(params.steps) : null;
    return this.transitionLocked(executionId, 'FAILED', async (client) => {
      const res = await client.query<RawIntentRow>(
        `UPDATE sandbox_execution_intents
         SET state = 'FAILED',
             error_code = $2,
             error_detail = $3,
             steps_json = COALESCE($4::jsonb, steps_json),
             finished_at = COALESCE(finished_at, now()),
             updated_at = now()
         WHERE execution_id = $1
         RETURNING ${INTENT_SELECT_COLUMNS}`,
        [executionId, params.errorCode, cleanDetail, stepsJson],
      );
      return mapIntentRow(res.rows[0]!);
    });
  }

  async markRecoveryRequired(
    executionId: string,
    params: {
      readonly errorCode: string;
      readonly errorDetail: string;
      readonly steps?: readonly DemoJobStepRecord[];
    },
  ): Promise<SandboxExecutionIntentRecord> {
    const cleanDetail = this.sanitizeDetail(params.errorDetail);
    const stepsJson = params.steps !== undefined ? this.sanitizeJson(params.steps) : null;
    return this.transitionLocked(executionId, 'RECOVERY_REQUIRED', async (client) => {
      const res = await client.query<RawIntentRow>(
        `UPDATE sandbox_execution_intents
         SET state = 'RECOVERY_REQUIRED',
             error_code = $2,
             error_detail = $3,
             steps_json = COALESCE($4::jsonb, steps_json),
             updated_at = now()
         WHERE execution_id = $1
         RETURNING ${INTENT_SELECT_COLUMNS}`,
        [executionId, params.errorCode, cleanDetail, stepsJson],
      );
      return mapIntentRow(res.rows[0]!);
    });
  }

  async updateSteps(
    executionId: string,
    steps: readonly DemoJobStepRecord[],
  ): Promise<void> {
    const stepsJson = this.sanitizeJson(steps);
    await this.pool.query(
      `UPDATE sandbox_execution_intents
       SET steps_json = $2::jsonb, updated_at = now()
       WHERE execution_id = $1`,
      [executionId, stepsJson],
    );
  }

  async getByRequestId(
    vaultId: string,
    requestId: string,
  ): Promise<SandboxExecutionIntentRecord | null> {
    const res = await this.pool.query<RawIntentRow>(
      `SELECT ${INTENT_SELECT_COLUMNS}
       FROM sandbox_execution_intents
       WHERE vault_id = $1 AND request_id = $2`,
      [vaultId, requestId],
    );
    return res.rows[0] ? mapIntentRow(res.rows[0]) : null;
  }

  async getByJobId(jobId: string): Promise<SandboxExecutionIntentRecord | null> {
    const res = await this.pool.query<RawIntentRow>(
      `SELECT ${INTENT_SELECT_COLUMNS}
       FROM sandbox_execution_intents
       WHERE job_id = $1`,
      [jobId],
    );
    return res.rows[0] ? mapIntentRow(res.rows[0]) : null;
  }

  async getByExecutionId(executionId: string): Promise<SandboxExecutionIntentRecord | null> {
    const res = await this.pool.query<RawIntentRow>(
      `SELECT ${INTENT_SELECT_COLUMNS}
       FROM sandbox_execution_intents
       WHERE execution_id = $1`,
      [executionId],
    );
    return res.rows[0] ? mapIntentRow(res.rows[0]) : null;
  }

  async listUnresolvedIntents(vaultId: string): Promise<readonly SandboxExecutionIntentRecord[]> {
    const res = await this.pool.query<RawIntentRow>(
      `SELECT ${INTENT_SELECT_COLUMNS}
       FROM sandbox_execution_intents
       WHERE vault_id = $1
         AND (
           (scenario = 'CAP84_DEPOSIT_AND_SETTLE'
            AND state IN ('INTENT_CREATED', 'SUBMISSION_PENDING', 'SUBMITTED', 'CONFIRMED', 'RECOVERY_REQUIRED'))
           OR
           (scenario = 'NEGATIVE_UNAUTHORIZED_SWEEP'
            AND state IN ('INTENT_CREATED', 'SUBMISSION_PENDING', 'SUBMITTED', 'RECOVERY_REQUIRED'))
         )
       ORDER BY created_at ASC`,
      [vaultId],
    );
    return res.rows.map(mapIntentRow);
  }

  async listRecentIntents(
    vaultId: string,
    limit = 50,
  ): Promise<readonly SandboxExecutionIntentRecord[]> {
    const res = await this.pool.query<RawIntentRow>(
      `SELECT ${INTENT_SELECT_COLUMNS}
       FROM sandbox_execution_intents
       WHERE vault_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [vaultId, limit],
    );
    return res.rows.map(mapIntentRow);
  }

  async findDepositAndSettlementByTxHash(
    vaultId: string,
    depositTxHash: HexSha256,
  ): Promise<DepositSettlementDbLookup> {
    const empty: DepositSettlementDbLookup = {
      depositId: null,
      depositStatus: null,
      sweepBatchId: null,
      sweepBatchState: null,
      settlementTxHash: null,
      settlementLedger: null,
      vaultEventId: null,
      vaultEventVerified: false,
      indexerCheckpointsReady: false,
      postSettlementReconciliationMatch: false,
    };

    const depRes = await this.pool.query<{
      deposit_id: string;
      status: string;
      sweep_batch_id: string | null;
    }>(
      `SELECT deposit_id, status, sweep_batch_id
       FROM deposits
       WHERE vault_id = $1 AND tx_hash = $2
       LIMIT 1`,
      [vaultId, depositTxHash],
    );
    const dep = depRes.rows[0];
    if (!dep) {
      return empty;
    }
    if (!dep.sweep_batch_id) {
      return {
        ...empty,
        depositId: dep.deposit_id,
        depositStatus: dep.status,
      };
    }

    const batchRes = await this.pool.query<{
      state: string;
      tx_hash: string | null;
      confirmed_ledger: string | null;
      vault_event_id: string | null;
      sac_contract_id: string;
      sweep_id: string;
      created_seq: string;
      vault_contract_id: string;
    }>(
      `SELECT sb.state, sb.tx_hash, sb.confirmed_ledger::text, sb.vault_event_id,
              sb.sac_contract_id, sb.sweep_id, sb.created_seq::text,
              v.contract_id AS vault_contract_id
       FROM sweep_batches sb
       JOIN vaults v ON v.vault_id = sb.vault_id
       WHERE sb.sweep_batch_id = $1 AND sb.vault_id = $2`,
      [dep.sweep_batch_id, vaultId],
    );
    const batch = batchRes.rows[0];
    const settlementTxHash =
      batch?.tx_hash ? parseHexSha256(batch.tx_hash.trim(), 'sweep_batches.tx_hash') : null;
    const settlementLedger =
      batch?.confirmed_ledger !== null && batch?.confirmed_ledger !== undefined
        ? Number(batch.confirmed_ledger)
        : null;
    const vaultEventId = batch?.vault_event_id ?? null;

    // 3. Verify indexed on-chain wflow_sweep event referenced by vault_event_id
    let vaultEventVerified = false;
    if (batch && vaultEventId && settlementTxHash) {
      const evRes = await this.pool.query<{ ok: number }>(
        `SELECT 1 AS ok
         FROM chain_events
         WHERE event_id = $1
           AND vault_id = $2
           AND stream_kind = 'VAULT_CONTRACT'
           AND event_type = 'wflow_sweep'
           AND tx_hash = $3
           AND sweep_id = $4
         LIMIT 1`,
        [vaultEventId, vaultId, settlementTxHash, batch.sweep_id.trim()],
      );
      vaultEventVerified = evRes.rows.length === 1;
    }

    // 4. Verify Indexer checkpoints for BOTH VAULT_CONTRACT and SAC_TOKEN streams
    //    are RUNNING and caught up to at least confirmed_ledger
    let indexerCheckpointsReady = false;
    if (batch && settlementLedger !== null) {
      const cpRes = await this.pool.query<{
        stream_kind: string;
        status: string;
        last_processed_ledger: string;
      }>(
        `SELECT stream_kind, status, last_processed_ledger::text
         FROM indexer_checkpoints
         WHERE vault_id = $1
           AND (
             (stream_kind = 'VAULT_CONTRACT' AND target_contract_id = $2)
             OR (stream_kind = 'SAC_TOKEN' AND target_contract_id = $3)
           )`,
        [vaultId, batch.vault_contract_id.trim(), batch.sac_contract_id.trim()],
      );
      if (cpRes.rows.length === 2) {
        const requiredLedger = BigInt(settlementLedger);
        indexerCheckpointsReady = cpRes.rows.every(
          (cp) =>
            cp.status === 'RUNNING' &&
            BigInt(cp.last_processed_ledger) >= requiredLedger,
        );
      }
    }

    // 5. Verify latest post-settlement reconciliation_runs row shows MATCH, delta=0,
    //    wasm_hash_match=TRUE, ledger >= confirmed_ledger, and run_seq > batch.created_seq
    let postSettlementReconciliationMatch = false;
    if (batch && settlementLedger !== null) {
      const reconRes = await this.pool.query<{
        status: string;
        delta_stroops: string;
        wasm_hash_match: boolean;
        ledger: string;
        run_seq: string;
      }>(
        `SELECT status, delta_stroops::text, wasm_hash_match, ledger::text, run_seq::text
         FROM reconciliation_runs
         WHERE vault_id = $1
           AND sac_contract_id = $2
         ORDER BY run_seq DESC, checked_at DESC
         LIMIT 1`,
        [vaultId, batch.sac_contract_id.trim()],
      );
      const latestRecon = reconRes.rows[0];
      if (latestRecon) {
        postSettlementReconciliationMatch =
          latestRecon.status === 'MATCH' &&
          BigInt(latestRecon.delta_stroops) === 0n &&
          latestRecon.wasm_hash_match === true &&
          BigInt(latestRecon.ledger) >= BigInt(settlementLedger) &&
          BigInt(latestRecon.run_seq) > BigInt(batch.created_seq);
      }
    }

    return {
      depositId: dep.deposit_id,
      depositStatus: dep.status,
      sweepBatchId: dep.sweep_batch_id,
      sweepBatchState: batch?.state ?? null,
      settlementTxHash,
      settlementLedger,
      vaultEventId,
      vaultEventVerified,
      indexerCheckpointsReady,
      postSettlementReconciliationMatch,
    };
  }

  /**
   * Acquire a PostgreSQL session-level advisory lock for `vaultId` on a dedicated
   * `PoolClient`. Because it is session-scoped, PostgreSQL automatically releases
   * the lock if the Node.js process crashes or its TCP connection drops.
   */
  async acquireVaultLock(
    vaultId: string,
    mode: 'wait' | 'try',
  ): Promise<SandboxVaultLockHandle | null> {
    const lockKey = deriveSandboxVaultExecutionLockKey(vaultId);
    const client = await this.pool.connect();
    try {
      if (mode === 'wait') {
        await client.query('SELECT pg_advisory_lock($1::bigint)', [lockKey.toString(10)]);
      } else {
        const res = await client.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_lock($1::bigint) AS acquired',
          [lockKey.toString(10)],
        );
        if (res.rows[0]?.acquired !== true) {
          client.release();
          return null;
        }
      }
    } catch (err) {
      client.release();
      throw err;
    }

    let released = false;
    return {
      vaultId,
      lockKey,
      async release(): Promise<void> {
        if (released) return;
        released = true;
        let unlockErr: Error | undefined;
        try {
          await client.query('SELECT pg_advisory_unlock($1::bigint)', [lockKey.toString(10)]);
        } catch (err) {
          // Pass error to pg-pool so a broken/errored socket is destroyed rather than reused
          unlockErr = err instanceof Error ? err : new Error(String(err));
        } finally {
          client.release(unlockErr);
        }
      },
    };
  }
}

export type ChainTxLookupResult =
  | { readonly status: 'SUCCESS'; readonly ledger: number }
  | { readonly status: 'FAILED'; readonly ledger: number }
  | { readonly status: 'NOT_FOUND' }
  | { readonly status: 'UNAVAILABLE'; readonly reason: string };

export interface ChainLedgerWindow {
  readonly rpcLatestLedger: number;
  readonly rpcOldestLedger: number;
  readonly horizonLatestLedger: number | null;
  readonly horizonOldestLedger: number | null;
}

export interface ChainTxReconciliationClient {
  getLatestLedgerWindow(): Promise<ChainLedgerWindow>;
  getRpcTransaction(txHash: HexSha256): Promise<ChainTxLookupResult>;
  getHorizonTransaction(txHash: HexSha256): Promise<ChainTxLookupResult>;
}

export interface IntentReconciliationAction {
  readonly executionId: string;
  readonly jobId: string;
  readonly requestId: string;
  readonly scenario: SandboxScenarioKind;
  readonly previousState: SandboxIntentState;
  readonly newState: SandboxIntentState;
  readonly reason: string;
}

export interface SandboxStartupRecoveryReport {
  readonly inspectedCount: number;
  readonly actions: readonly IntentReconciliationAction[];
  readonly unresolvedDepositCount: number;
  readonly blockedNewDeposits: boolean;
}

function hasConclusiveNonInclusionCoverage(
  intent: Pick<SandboxExecutionIntentRecord, 'createdLedger' | 'maxLedger'>,
  rpcRes: ChainTxLookupResult,
  horizonRes: ChainTxLookupResult,
  ledgerWindow: ChainLedgerWindow | null,
): boolean {
  if (rpcRes.status !== 'NOT_FOUND' || horizonRes.status !== 'NOT_FOUND') {
    return false;
  }
  if (ledgerWindow === null) {
    return false;
  }
  // Missing createdLedger or maxLedger MUST NEVER bypass archival coverage checks
  if (intent.createdLedger === null || intent.maxLedger === null) {
    return false;
  }
  // Independent Soroban RPC expiry + archival coverage
  const rpcCovers =
    ledgerWindow.rpcLatestLedger > intent.maxLedger &&
    ledgerWindow.rpcOldestLedger <= intent.createdLedger;
  // Independent Horizon expiry + history window coverage (Horizon 404 alone is NEVER sufficient)
  const horizonCovers =
    ledgerWindow.horizonLatestLedger !== null &&
    ledgerWindow.horizonOldestLedger !== null &&
    ledgerWindow.horizonLatestLedger > intent.maxLedger &&
    ledgerWindow.horizonOldestLedger <= intent.createdLedger;

  return rpcCovers && horizonCovers;
}

function hasProviderDisagreement(
  rpcRes: ChainTxLookupResult,
  horizonRes: ChainTxLookupResult,
  ledgerWindow: ChainLedgerWindow | null,
): boolean {
  if (
    (rpcRes.status === 'SUCCESS' && horizonRes.status === 'FAILED') ||
    (rpcRes.status === 'FAILED' && horizonRes.status === 'SUCCESS')
  ) {
    return true;
  }
  // If one provider reports finalized SUCCESS/FAILED at ledger L while the other
  // reports NOT_FOUND despite its verified history window covering ledger L -> disagreement!
  if (
    (rpcRes.status === 'SUCCESS' || rpcRes.status === 'FAILED') &&
    horizonRes.status === 'NOT_FOUND' &&
    ledgerWindow !== null &&
    ledgerWindow.horizonLatestLedger !== null &&
    ledgerWindow.horizonOldestLedger !== null &&
    ledgerWindow.horizonLatestLedger > rpcRes.ledger &&
    ledgerWindow.horizonOldestLedger <= rpcRes.ledger
  ) {
    return true;
  }
  if (
    (horizonRes.status === 'SUCCESS' || horizonRes.status === 'FAILED') &&
    rpcRes.status === 'NOT_FOUND' &&
    ledgerWindow !== null &&
    ledgerWindow.rpcLatestLedger > horizonRes.ledger &&
    ledgerWindow.rpcOldestLedger <= horizonRes.ledger
  ) {
    return true;
  }
  return false;
}

/**
 * Safe shutdown-timeout resolution for the intent that was active when the drain window expired.
 * - Definitely pre-broadcast (`INTENT_CREATED`, no tx_hash): resolved `FAILED (SHUTDOWN_BEFORE_BROADCAST)`.
 *   Because `markSubmissionPending` enforces a state-machine check under `FOR UPDATE`, the
 *   still-running coroutine can no longer persist a tx_hash and therefore can never broadcast.
 * - Ambiguous post-broadcast (`SUBMISSION_PENDING` / `SUBMITTED`): `RECOVERY_REQUIRED`
 *   (never marked safely failed).
 * - `CONFIRMED` / terminal states are left untouched (already durably block or are resolved).
 */
export async function resolveActiveIntentOnShutdownTimeout(
  store: SandboxIntentStore,
  activeJobId: string,
  timeoutMs: number,
): Promise<SandboxIntentState | null> {
  const intent = await store.getByJobId(activeJobId);
  if (!intent) return null;
  if (intent.state === 'INTENT_CREATED' && intent.txHash === null) {
    const updated = await store.markFailed(intent.executionId, {
      errorCode: 'SHUTDOWN_BEFORE_BROADCAST',
      errorDetail: `Shutdown drain timed out after ${timeoutMs}ms before any transaction hash was persisted; nothing was broadcast.`,
    });
    return updated.state;
  }
  if (intent.state === 'SUBMISSION_PENDING' || intent.state === 'SUBMITTED') {
    const updated = await store.markRecoveryRequired(intent.executionId, {
      errorCode: 'SHUTDOWN_DRAIN_TIMEOUT',
      errorDetail: `Shutdown drain timed out after ${timeoutMs}ms while job ${activeJobId} was in ambiguous state ${intent.state}`,
    });
    return updated.state;
  }
  return intent.state;
}

/**
 * Conservative, fail-closed startup and pre-deposit reconciler for durable
 * `sandbox_execution_intents`.
 *
 * Serialization:
 * - Acquires the per-vault PostgreSQL session advisory lock (`deriveSandboxVaultExecutionLockKey`)
 *   unless the caller already holds it (`alreadyHoldingVaultLock: true`).
 * - Guarantees that recovery NEVER races with a live in-flight execution (same process
 *   or separate DB connection) and NEVER mutates an actively executing intent.
 *
 * Non-inclusion fail-closed rules:
 * - Never blindly rebroadcasts an uncertain transaction.
 * - `INTENT_CREATED` with `tx_hash IS NULL` is only reachable under the vault advisory lock
 *   when no live execution holds it, proving the prior holder crashed before broadcast ->
 *   marked `FAILED (CRASHED_BEFORE_BROADCAST)`.
 * - Any intent with a `tx_hash` is checked against BOTH Soroban RPC and Horizon,
 *   requiring independent archival & expiry coverage on BOTH before marking `TX_EXPIRED_NOT_INCLUDED`.
 */
export async function reconcilePendingSandboxIntents(params: {
  readonly store: SandboxIntentStore;
  readonly vaultId: string;
  readonly chainClient: ChainTxReconciliationClient;
  readonly runIndexerCatchUp?: () => Promise<void>;
  readonly runKeeperReconcile?: () => Promise<void>;
  readonly logger?: Logger;
  readonly alreadyHoldingVaultLock?: boolean;
  readonly lockMode?: 'wait' | 'try';
}): Promise<SandboxStartupRecoveryReport> {
  let lockHandle: SandboxVaultLockHandle | null = null;
  if (!params.alreadyHoldingVaultLock) {
    const mode = params.lockMode ?? 'wait';
    lockHandle = await params.store.acquireVaultLock(params.vaultId, mode);
    if (!lockHandle) {
      throw new SandboxIntentError(
        'VAULT_LOCK_CONTENDED',
        `Vault ${params.vaultId} execution/recovery lock is currently held by an active operation`,
      );
    }
  }

  try {
    const unresolved = await params.store.listUnresolvedIntents(params.vaultId);
    const actions: IntentReconciliationAction[] = [];

    if (unresolved.length === 0) {
      return {
        inspectedCount: 0,
        actions: [],
        unresolvedDepositCount: 0,
        blockedNewDeposits: false,
      };
    }

    let ledgerWindow: ChainLedgerWindow | null = null;
    let ledgerWindowError: string | null = null;
    const needsChainCheck = unresolved.some(
      (i) => i.txHash !== null && i.state !== 'CONFIRMED',
    );
    if (needsChainCheck) {
      try {
        ledgerWindow = await params.chainClient.getLatestLedgerWindow();
      } catch (err) {
        ledgerWindowError = err instanceof Error ? err.message : String(err);
      }
    }

    let indexerCatchUpRan = false;
    const ensureIndexerCatchUp = async () => {
      if (!indexerCatchUpRan && params.runIndexerCatchUp) {
        indexerCatchUpRan = true;
        await params.runIndexerCatchUp();
      }
    };

    let keeperReconcileRan = false;
    const ensureKeeperReconcile = async () => {
      if (!keeperReconcileRan && params.runKeeperReconcile) {
        keeperReconcileRan = true;
        await params.runKeeperReconcile();
      }
    };

    for (const intent of unresolved) {
      // 1. Crash strictly before SUBMISSION_PENDING persisted tx_hash (safe under vault advisory lock)
      if (intent.state === 'INTENT_CREATED' && intent.txHash === null) {
        const updated = await params.store.markFailed(intent.executionId, {
          errorCode: 'CRASHED_BEFORE_BROADCAST',
          errorDetail:
            'Process terminated before transaction hash was prepared/broadcast; original requestId remains durably blocked.',
        });
        actions.push({
          executionId: intent.executionId,
          jobId: intent.jobId,
          requestId: intent.requestId,
          scenario: intent.scenario,
          previousState: intent.state,
          newState: updated.state,
          reason: 'CRASHED_BEFORE_BROADCAST',
        });
        continue;
      }

      // 2. Deposit already confirmed on-chain: run Indexer catch-up & optional read-only Keeper
      //    reconciliation, then promote to SETTLED ONLY if ALL 5 settlement & reconciliation invariants hold
      if (intent.state === 'CONFIRMED' && intent.scenario === 'CAP84_DEPOSIT_AND_SETTLE') {
        if (intent.txHash) {
          try {
            await ensureIndexerCatchUp();
            let lookup = await params.store.findDepositAndSettlementByTxHash(
              params.vaultId,
              intent.txHash,
            );
            // If deposit is swept & vault_event_id + checkpoints are ready but no post-settlement
            // Keeper MATCH run exists yet, run read-only Keeper reconciliation once and re-check
            if (
              lookup.depositStatus === 'SWEPT' &&
              lookup.sweepBatchState === 'CONFIRMED' &&
              lookup.vaultEventVerified &&
              lookup.indexerCheckpointsReady &&
              !lookup.postSettlementReconciliationMatch &&
              params.runKeeperReconcile
            ) {
              await ensureKeeperReconcile();
              lookup = await params.store.findDepositAndSettlementByTxHash(
                params.vaultId,
                intent.txHash,
              );
            }
            if (isSettlementFullyReconciled(lookup)) {
              const updated = await params.store.markSettled(intent.executionId, {
                depositId: lookup.depositId!,
                sweepBatchId: lookup.sweepBatchId!,
                settlementTxHash: lookup.settlementTxHash!,
                settlementLedger: lookup.settlementLedger,
              });
              actions.push({
                executionId: intent.executionId,
                jobId: intent.jobId,
                requestId: intent.requestId,
                scenario: intent.scenario,
                previousState: intent.state,
                newState: updated.state,
                reason: 'RECOVERED_CONFIRMED_SETTLEMENT',
              });
              continue;
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const updated = await params.store.markRecoveryRequired(intent.executionId, {
              errorCode: 'INDEXER_OR_DB_RECOVERY_FAILED',
              errorDetail: `Failed checking confirmed deposit settlement status: ${msg}`,
            });
            actions.push({
              executionId: intent.executionId,
              jobId: intent.jobId,
              requestId: intent.requestId,
              scenario: intent.scenario,
              previousState: intent.state,
              newState: updated.state,
              reason: 'INDEXER_OR_DB_RECOVERY_FAILED',
            });
            continue;
          }
        }
        // Still confirmed and unsettled -> remains CONFIRMED and blocks new deposits
        actions.push({
          executionId: intent.executionId,
          jobId: intent.jobId,
          requestId: intent.requestId,
          scenario: intent.scenario,
          previousState: intent.state,
          newState: intent.state,
          reason: 'CONFIRMED_DEPOSIT_AWAITING_SETTLEMENT',
        });
        continue;
      }

      // 3. SUBMISSION_PENDING / SUBMITTED / RECOVERY_REQUIRED with tx_hash: reconcile against Testnet RPC + Horizon
      if (!intent.txHash) {
        const updated = await params.store.markRecoveryRequired(intent.executionId, {
          errorCode: 'MISSING_TX_HASH',
          errorDetail: `Intent in state ${intent.state} has no tx_hash; blocking fail-closed.`,
        });
        actions.push({
          executionId: intent.executionId,
          jobId: intent.jobId,
          requestId: intent.requestId,
          scenario: intent.scenario,
          previousState: intent.state,
          newState: updated.state,
          reason: 'MISSING_TX_HASH',
        });
        continue;
      }

      const [rpcRes, horizonRes] = await Promise.all([
        params.chainClient.getRpcTransaction(intent.txHash).catch(
          (err): ChainTxLookupResult => ({
            status: 'UNAVAILABLE',
            reason: err instanceof Error ? err.message : String(err),
          }),
        ),
        params.chainClient.getHorizonTransaction(intent.txHash).catch(
          (err): ChainTxLookupResult => ({
            status: 'UNAVAILABLE',
            reason: err instanceof Error ? err.message : String(err),
          }),
        ),
      ]);

      // Reject provider disagreement fail-closed
      if (hasProviderDisagreement(rpcRes, horizonRes, ledgerWindow)) {
        const updated = await params.store.markRecoveryRequired(intent.executionId, {
          errorCode: 'PROVIDER_DISAGREEMENT',
          errorDetail: `RPC (${rpcRes.status}) and Horizon (${horizonRes.status}) disagree on tx ${intent.txHash}`,
        });
        actions.push({
          executionId: intent.executionId,
          jobId: intent.jobId,
          requestId: intent.requestId,
          scenario: intent.scenario,
          previousState: intent.state,
          newState: updated.state,
          reason: 'PROVIDER_DISAGREEMENT',
        });
        continue;
      }

      const confirmedSuccessLedger =
        rpcRes.status === 'SUCCESS'
          ? rpcRes.ledger
          : horizonRes.status === 'SUCCESS'
            ? horizonRes.ledger
            : null;
      const confirmedFailedLedger =
        rpcRes.status === 'FAILED'
          ? rpcRes.ledger
          : horizonRes.status === 'FAILED'
            ? horizonRes.ledger
            : null;

      if (intent.scenario === 'CAP84_DEPOSIT_AND_SETTLE') {
        if (confirmedSuccessLedger !== null) {
          let current = await params.store.markConfirmed(intent.executionId, {
            confirmedLedger: confirmedSuccessLedger,
          });
          let reason = 'RECOVERED_CONFIRMED_DEPOSIT';
          try {
            await ensureIndexerCatchUp();
            let lookup = await params.store.findDepositAndSettlementByTxHash(
              params.vaultId,
              intent.txHash,
            );
            if (
              lookup.depositStatus === 'SWEPT' &&
              lookup.sweepBatchState === 'CONFIRMED' &&
              lookup.vaultEventVerified &&
              lookup.indexerCheckpointsReady &&
              !lookup.postSettlementReconciliationMatch &&
              params.runKeeperReconcile
            ) {
              await ensureKeeperReconcile();
              lookup = await params.store.findDepositAndSettlementByTxHash(
                params.vaultId,
                intent.txHash,
              );
            }
            if (isSettlementFullyReconciled(lookup)) {
              current = await params.store.markSettled(intent.executionId, {
                depositId: lookup.depositId!,
                sweepBatchId: lookup.sweepBatchId!,
                settlementTxHash: lookup.settlementTxHash!,
                settlementLedger: lookup.settlementLedger,
              });
              reason = 'RECOVERED_CONFIRMED_SETTLEMENT';
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            params.logger?.warn(
              { executionId: intent.executionId, err: msg },
              'Confirmed deposit recovered on-chain; indexer/settlement lookup deferred',
            );
          }
          actions.push({
            executionId: intent.executionId,
            jobId: intent.jobId,
            requestId: intent.requestId,
            scenario: intent.scenario,
            previousState: intent.state,
            newState: current.state,
            reason,
          });
          continue;
        }

        if (confirmedFailedLedger !== null) {
          const updated = await params.store.markFailed(intent.executionId, {
            errorCode: 'ONCHAIN_TX_FAILED',
            errorDetail: `Deposit tx ${intent.txHash} finalized FAILED on-chain at ledger ${confirmedFailedLedger}`,
          });
          actions.push({
            executionId: intent.executionId,
            jobId: intent.jobId,
            requestId: intent.requestId,
            scenario: intent.scenario,
            previousState: intent.state,
            newState: updated.state,
            reason: 'ONCHAIN_TX_FAILED',
          });
          continue;
        }

        // Neither SUCCESS nor FAILED observed: ONLY mark expired if BOTH RPC & Horizon
        // agree NOT_FOUND AND BOTH independently prove archival & maxLedger coverage!
        if (hasConclusiveNonInclusionCoverage(intent, rpcRes, horizonRes, ledgerWindow)) {
          const updated = await params.store.markFailed(intent.executionId, {
            errorCode: 'TX_EXPIRED_NOT_INCLUDED',
            errorDetail: `Deposit tx ${intent.txHash} was NOT_FOUND on both RPC and Horizon with verified archival coverage past maxLedger ${intent.maxLedger}`,
          });
          actions.push({
            executionId: intent.executionId,
            jobId: intent.jobId,
            requestId: intent.requestId,
            scenario: intent.scenario,
            previousState: intent.state,
            newState: updated.state,
            reason: 'TX_EXPIRED_NOT_INCLUDED',
          });
          continue;
        }

        const detail =
          ledgerWindowError !== null
            ? `Ledger window unavailable (${ledgerWindowError})`
            : `Outcome of tx ${intent.txHash} is uncertain or archival coverage insufficient (rpc=${rpcRes.status}, horizon=${horizonRes.status}, rpcLatest=${ledgerWindow?.rpcLatestLedger ?? 'unknown'}, rpcOldest=${ledgerWindow?.rpcOldestLedger ?? 'unknown'}, horizonLatest=${ledgerWindow?.horizonLatestLedger ?? 'unknown'}, horizonOldest=${ledgerWindow?.horizonOldestLedger ?? 'unknown'}, createdLedger=${intent.createdLedger ?? 'null'}, maxLedger=${intent.maxLedger ?? 'null'})`;
        const updated = await params.store.markRecoveryRequired(intent.executionId, {
          errorCode: 'OUTCOME_UNCERTAIN',
          errorDetail: detail,
        });
        actions.push({
          executionId: intent.executionId,
          jobId: intent.jobId,
          requestId: intent.requestId,
          scenario: intent.scenario,
          previousState: intent.state,
          newState: updated.state,
          reason: 'OUTCOME_UNCERTAIN',
        });
        continue;
      }

      // NEGATIVE_UNAUTHORIZED_SWEEP reconciliation
      if (confirmedFailedLedger !== null) {
        const updated = await params.store.markConfirmed(intent.executionId, {
          confirmedLedger: confirmedFailedLedger,
          markFinished: true,
        });
        actions.push({
          executionId: intent.executionId,
          jobId: intent.jobId,
          requestId: intent.requestId,
          scenario: intent.scenario,
          previousState: intent.state,
          newState: updated.state,
          reason: 'RECOVERED_NEGATIVE_REFUSAL',
        });
      } else if (confirmedSuccessLedger !== null) {
        const updated = await params.store.markRecoveryRequired(intent.executionId, {
          errorCode: 'UNEXPECTED_AUTH_BYPASS',
          errorDetail: `Negative test tx ${intent.txHash} unexpectedly succeeded at ledger ${confirmedSuccessLedger}`,
        });
        actions.push({
          executionId: intent.executionId,
          jobId: intent.jobId,
          requestId: intent.requestId,
          scenario: intent.scenario,
          previousState: intent.state,
          newState: updated.state,
          reason: 'UNEXPECTED_AUTH_BYPASS',
        });
      } else if (hasConclusiveNonInclusionCoverage(intent, rpcRes, horizonRes, ledgerWindow)) {
        const updated = await params.store.markFailed(intent.executionId, {
          errorCode: 'TX_EXPIRED_NOT_INCLUDED',
          errorDetail: `Negative test tx ${intent.txHash} expired without inclusion after maxLedger ${intent.maxLedger}`,
        });
        actions.push({
          executionId: intent.executionId,
          jobId: intent.jobId,
          requestId: intent.requestId,
          scenario: intent.scenario,
          previousState: intent.state,
          newState: updated.state,
          reason: 'TX_EXPIRED_NOT_INCLUDED',
        });
      } else {
        const updated = await params.store.markRecoveryRequired(intent.executionId, {
          errorCode: 'OUTCOME_UNCERTAIN',
          errorDetail: `Outcome of negative test tx ${intent.txHash} is uncertain or archival coverage insufficient (rpc=${rpcRes.status}, horizon=${horizonRes.status})`,
        });
        actions.push({
          executionId: intent.executionId,
          jobId: intent.jobId,
          requestId: intent.requestId,
          scenario: intent.scenario,
          previousState: intent.state,
          newState: updated.state,
          reason: 'OUTCOME_UNCERTAIN',
        });
      }
    }

    const remaining = await params.store.listUnresolvedIntents(params.vaultId);
    const unresolvedDeposits = remaining.filter(isUnresolvedDepositIntent);
    return {
      inspectedCount: unresolved.length,
      actions,
      unresolvedDepositCount: unresolvedDeposits.length,
      blockedNewDeposits: unresolvedDeposits.length > 0,
    };
  } finally {
    if (lockHandle) {
      await lockHandle.release();
    }
  }
}
