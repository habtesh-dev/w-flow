import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logger } from 'pino';
import type { Pool } from 'pg';
import type { HexSha256 } from '../../../packages/core/src/index.js';
import { createDbLogger, createDbPool } from '../../../packages/db/src/index.js';
import {
  type SettlerConfig,
  loadSettlerConfig,
  redactRpcUrlForLogging,
} from './config.js';
import {
  FailoverSettlerRpcManager,
  JsonRpcSettlerProvider,
  type SettlerRpcProvider,
} from './rpc-client.js';
import {
  type ListSettlementVaultsFn,
  type RunVaultCycleFn,
  SettlementScheduler,
  type ShutdownDrainResult,
} from './scheduler.js';
import { type VaultSigner, createLocalTestnetSignerFromEnv } from './signer.js';

export const REQUIRED_SETTLER_MIGRATION = '0003_settler_audit.sql';

export class SettlerStartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettlerStartupError';
  }
}

export interface SettlerShutdownResult {
  readonly signal: string;
  readonly drain: ShutdownDrainResult;
  readonly poolClosed: boolean;
  readonly exitCode: 0 | 1;
}

export interface SettlerServiceHandle {
  readonly config: SettlerConfig;
  readonly pool: Pool;
  readonly rpcManager: FailoverSettlerRpcManager;
  readonly signer: VaultSigner;
  readonly scheduler: SettlementScheduler;
  readonly shutdown: (signal?: string) => Promise<SettlerShutdownResult>;
}

export interface StartSettlerServiceOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly loadDotEnv?: boolean;
  readonly config?: SettlerConfig;
  readonly signer?: VaultSigner;
  readonly pool?: Pool;
  readonly rpcManager?: FailoverSettlerRpcManager;
  readonly logger?: Logger;
  readonly pinnedWasmHash?: HexSha256;
  readonly listVaultsFn?: ListSettlementVaultsFn;
  readonly runVaultCycleFn?: RunVaultCycleFn;
  readonly skipMigrationCheck?: boolean;
  readonly autoStart?: boolean;
  readonly registerSignalHandlers?: boolean;
  readonly exitProcessOnSignal?: boolean;
}

/**
 * Verify PostgreSQL connectivity and confirm that the required Phase 3D schema
 * migration (`0003_settler_audit.sql`) has been applied before starting settlement.
 */
export async function verifySettlerDatabaseReadiness(pool: Pool): Promise<void> {
  try {
    await pool.query('SELECT 1');
  } catch (err) {
    throw new SettlerStartupError(
      `PostgreSQL connectivity check failed during settler startup: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let res: { rows: Array<{ version: string }> };
  try {
    res = await pool.query<{ version: string }>(
      'SELECT version FROM schema_migrations WHERE version = $1',
      [REQUIRED_SETTLER_MIGRATION],
    );
  } catch (err) {
    throw new SettlerStartupError(
      `schema_migrations table unavailable during settler startup (run npm run db:migrate first): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (res.rows.length === 0) {
    throw new SettlerStartupError(
      `Required migration ${REQUIRED_SETTLER_MIGRATION} is not applied; run npm run db:migrate before starting apps/settler`,
    );
  }
}

/**
 * Validate config and signer, verify PostgreSQL readiness, wire RPC providers,
 * register SIGINT/SIGTERM graceful shutdown handlers, and start SettlementScheduler.
 */
export async function startSettlerService(
  options: StartSettlerServiceOptions = {},
): Promise<SettlerServiceHandle> {
  const env = options.env ?? process.env;

  // 1. Validate configuration and privileged-key boundaries strictly BEFORE opening resources
  const config =
    options.config ?? loadSettlerConfig(env, { loadDotEnv: options.loadDotEnv ?? true });

  // 2. Construct isolated Sweeper-only signer strictly BEFORE opening DB/RPC resources
  const signer = options.signer ?? createLocalTestnetSignerFromEnv(env);

  const logger = options.logger ?? createDbLogger(config.logLevel);
  const ownsPool = options.pool === undefined;
  const pool = options.pool ?? createDbPool(config.databaseUrl);

  // 3. Verify database connectivity & required schema migrations (cleanly closing pool on failure)
  if (!options.skipMigrationCheck) {
    try {
      await verifySettlerDatabaseReadiness(pool);
    } catch (err) {
      if (ownsPool) {
        try {
          await pool.end();
        } catch {
          // Preserve original startup error
        }
      }
      throw err;
    }
  }

  // 4. Construct Soroban RPC failover manager
  const rpcManager =
    options.rpcManager ??
    (() => {
      const providers: SettlerRpcProvider[] = [
        new JsonRpcSettlerProvider({
          providerId: config.primaryRpcProviderId,
          url: config.primaryRpcUrl,
          timeoutMs: config.rpcTimeoutMs,
        }),
      ];
      if (config.secondaryRpcUrl) {
        providers.push(
          new JsonRpcSettlerProvider({
            providerId: config.secondaryRpcProviderId,
            url: config.secondaryRpcUrl,
            timeoutMs: config.rpcTimeoutMs,
          }),
        );
      }
      return new FailoverSettlerRpcManager(providers, { logger });
    })();

  // 5. Construct multi-vault SettlementScheduler
  const scheduler = new SettlementScheduler({
    pool,
    rpcManager,
    signer,
    config,
    logger,
    ...(options.pinnedWasmHash ? { pinnedWasmHash: options.pinnedWasmHash } : {}),
    ...(options.listVaultsFn ? { listVaultsFn: options.listVaultsFn } : {}),
    ...(options.runVaultCycleFn ? { runVaultCycleFn: options.runVaultCycleFn } : {}),
  });

  // 6. Wire idempotent graceful SIGINT / SIGTERM shutdown and drain
  let shutdownPromise: Promise<SettlerShutdownResult> | null = null;
  const registerSignals = options.registerSignalHandlers ?? true;
  const exitOnSignal = options.exitProcessOnSignal ?? false;

  const onSigInt = (): void => {
    void shutdown('SIGINT').then((res) => {
      if (exitOnSignal) {
        process.exitCode = res.exitCode;
      }
    });
  };
  const onSigTerm = (): void => {
    void shutdown('SIGTERM').then((res) => {
      if (exitOnSignal) {
        process.exitCode = res.exitCode;
      }
    });
  };

  const cleanupSignalHandlers = (): void => {
    if (registerSignals) {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    }
  };

  const shutdown = (signal = 'MANUAL'): Promise<SettlerShutdownResult> => {
    if (shutdownPromise !== null) {
      return shutdownPromise;
    }
    shutdownPromise = (async (): Promise<SettlerShutdownResult> => {
      cleanupSignalHandlers();
      logger.info(
        {
          signal,
          shutdownTimeoutMs: config.shutdownTimeoutMs,
          inFlightVaultIds: scheduler.getStatus().inFlightVaultIds,
        },
        'Shutting down W-Flow settlement worker gracefully; stopping new cycles and draining in-flight work',
      );

      const drain = await scheduler.stop(config.shutdownTimeoutMs);

      let poolClosed = false;
      if (ownsPool) {
        try {
          await pool.end();
          poolClosed = true;
        } catch (err) {
          logger.error(
            { err: err instanceof Error ? err.message : String(err) },
            'Error closing PostgreSQL pool during settler shutdown',
          );
        }
      }

      const exitCode: 0 | 1 = drain.drainedCleanly ? 0 : 1;
      logger.info(
        {
          signal,
          drainedCleanly: drain.drainedCleanly,
          timedOut: drain.timedOut,
          remainingInFlightVaultIds: drain.remainingInFlightVaultIds,
          elapsedMs: drain.elapsedMs,
          poolClosed,
          exitCode,
        },
        'W-Flow settlement worker shutdown complete',
      );

      return {
        signal,
        drain,
        poolClosed,
        exitCode,
      };
    })();
    return shutdownPromise;
  };

  if (registerSignals) {
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
  }

  // Redacted startup banner — NEVER logs DATABASE_URL, raw RPC URLs, or SWEEPER_SECRET_KEY
  logger.info(
    {
      signerId: signer.signerId,
      signerPublicKey: signer.publicKey,
      primaryRpcOrigin: redactRpcUrlForLogging(config.primaryRpcUrl),
      hasSecondaryRpc: config.secondaryRpcUrl !== undefined,
      ...(config.secondaryRpcUrl
        ? { secondaryRpcOrigin: redactRpcUrlForLogging(config.secondaryRpcUrl) }
        : {}),
      pollIntervalMs: config.pollIntervalMs,
      maxConcurrentVaults: config.maxConcurrentVaults,
      shutdownTimeoutMs: config.shutdownTimeoutMs,
      txTimeoutLedgers: config.txTimeoutLedgers.toString(10),
      maxFeeStroops: config.maxFeeStroops.toString(10),
    },
    'Starting W-Flow Phase 3D multi-vault settlement worker',
  );

  if (options.autoStart !== false) {
    scheduler.start();
  }

  return {
    config,
    pool,
    rpcManager,
    signer,
    scheduler,
    shutdown,
  };
}

function isExecutedDirectly(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) {
    return false;
  }
  const currentFile = path.resolve(fileURLToPath(import.meta.url));
  const invokedFile = path.resolve(entryArg);
  return currentFile === invokedFile;
}

if (isExecutedDirectly()) {
  startSettlerService({
    registerSignalHandlers: true,
    exitProcessOnSignal: true,
  }).catch((err: unknown) => {
    console.error(
      'W-Flow settlement worker fatal startup error:',
      err instanceof Error ? err.message : String(err),
    );
    process.exitCode = 1;
  });
}
