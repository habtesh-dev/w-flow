import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logger } from 'pino';
import type { Pool } from 'pg';
import type { HexSha256 } from '../../../packages/core/src/index.js';
import { createDbLogger, createDbPool } from '../../../packages/db/src/index.js';
import {
  type KeeperConfig,
  loadKeeperConfig,
  redactKeeperRpcUrl,
} from './config.js';
import {
  ConsensusKeeperRpcClient,
  JsonRpcKeeperProvider,
  type KeeperRpcProvider,
} from './rpc-client.js';
import {
  type InspectVaultFn,
  KeeperScheduler,
  type KeeperShutdownDrainResult,
  type ListKeeperVaultsFn,
} from './scheduler.js';

export const REQUIRED_KEEPER_MIGRATION = '0003_settler_audit.sql';

export class KeeperStartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeeperStartupError';
  }
}

export interface KeeperShutdownResult {
  readonly signal: string;
  readonly drain: KeeperShutdownDrainResult;
  readonly poolClosed: boolean;
  readonly exitCode: 0 | 1;
}

export interface KeeperServiceHandle {
  readonly config: KeeperConfig;
  readonly pool: Pool;
  readonly rpcClient: ConsensusKeeperRpcClient;
  readonly scheduler: KeeperScheduler;
  readonly shutdown: (signal?: string) => Promise<KeeperShutdownResult>;
}

export interface StartKeeperServiceOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly loadDotEnv?: boolean;
  readonly config?: KeeperConfig;
  readonly pool?: Pool;
  readonly rpcClient?: ConsensusKeeperRpcClient;
  readonly logger?: Logger;
  readonly pinnedWasmHash?: HexSha256;
  readonly listVaultsFn?: ListKeeperVaultsFn;
  readonly inspectVaultFn?: InspectVaultFn;
  readonly skipMigrationCheck?: boolean;
  readonly autoStart?: boolean;
  readonly registerSignalHandlers?: boolean;
  readonly exitProcessOnSignal?: boolean;
}

/**
 * Verify PostgreSQL connectivity and required schema migrations (`0003_settler_audit.sql`)
 * before starting the Keeper monitoring loop.
 */
export async function verifyKeeperDatabaseReadiness(pool: Pool): Promise<void> {
  try {
    await pool.query('SELECT 1');
  } catch (err) {
    throw new KeeperStartupError(
      `PostgreSQL connectivity check failed during Keeper startup: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let res: { rows: Array<{ version: string }> };
  try {
    res = await pool.query<{ version: string }>(
      'SELECT version FROM schema_migrations WHERE version = $1',
      [REQUIRED_KEEPER_MIGRATION],
    );
  } catch (err) {
    throw new KeeperStartupError(
      `schema_migrations table unavailable during Keeper startup (run npm run db:migrate first): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (res.rows.length === 0) {
    throw new KeeperStartupError(
      `Required migration ${REQUIRED_KEEPER_MIGRATION} is not applied; run npm run db:migrate before starting apps/keeper`,
    );
  }
}

/**
 * Validate zero-signing-key config, verify PostgreSQL readiness, wire strictly read-only
 * consensus RPC client, register SIGINT/SIGTERM handlers, and start KeeperScheduler.
 */
export async function startKeeperService(
  options: StartKeeperServiceOptions = {},
): Promise<KeeperServiceHandle> {
  const env = options.env ?? process.env;

  // 1. Validate config & enforce zero-signing-key boundary before touching DB/RPC
  const config =
    options.config ?? loadKeeperConfig(env, { loadDotEnv: options.loadDotEnv ?? true });

  const logger = options.logger ?? createDbLogger(config.logLevel);
  const ownsPool = options.pool === undefined;
  const pool = options.pool ?? createDbPool(config.databaseUrl);

  // 2. Verify PostgreSQL readiness & close owned pool cleanly on failure
  if (!options.skipMigrationCheck) {
    try {
      await verifyKeeperDatabaseReadiness(pool);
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

  // 3. Wire read-only multi-provider consensus RPC client
  const rpcClient =
    options.rpcClient ??
    (() => {
      const providers: KeeperRpcProvider[] = [
        new JsonRpcKeeperProvider({
          providerId: config.primaryRpcProviderId,
          url: config.primaryRpcUrl,
          timeoutMs: config.rpcTimeoutMs,
        }),
      ];
      if (config.secondaryRpcUrl) {
        providers.push(
          new JsonRpcKeeperProvider({
            providerId: config.secondaryRpcProviderId,
            url: config.secondaryRpcUrl,
            timeoutMs: config.rpcTimeoutMs,
          }),
        );
      }
      return new ConsensusKeeperRpcClient(providers, {
        maxProviderLedgerSkew: config.maxProviderLedgerSkew,
      });
    })();

  // 4. Construct multi-vault KeeperScheduler
  const scheduler = new KeeperScheduler({
    pool,
    rpcClient,
    config,
    logger,
    ...(options.pinnedWasmHash ? { pinnedWasmHash: options.pinnedWasmHash } : {}),
    ...(options.listVaultsFn ? { listVaultsFn: options.listVaultsFn } : {}),
    ...(options.inspectVaultFn ? { inspectVaultFn: options.inspectVaultFn } : {}),
  });

  // 5. Idempotent SIGINT/SIGTERM graceful shutdown
  let shutdownPromise: Promise<KeeperShutdownResult> | null = null;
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

  const shutdown = (signal = 'MANUAL'): Promise<KeeperShutdownResult> => {
    if (shutdownPromise !== null) {
      return shutdownPromise;
    }
    shutdownPromise = (async (): Promise<KeeperShutdownResult> => {
      cleanupSignalHandlers();
      logger.info(
        { signal, shutdownTimeoutMs: config.shutdownTimeoutMs },
        'Shutting down W-Flow Keeper gracefully',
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
            'Error closing PostgreSQL pool during Keeper shutdown',
          );
        }
      }

      const exitCode: 0 | 1 = drain.drainedCleanly ? 0 : 1;
      logger.info(
        {
          signal,
          drainedCleanly: drain.drainedCleanly,
          timedOut: drain.timedOut,
          elapsedMs: drain.elapsedMs,
          poolClosed,
          exitCode,
        },
        'W-Flow Keeper shutdown complete',
      );

      return { signal, drain, poolClosed, exitCode };
    })();
    return shutdownPromise;
  };

  if (registerSignals) {
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
  }

  logger.info(
    {
      primaryRpcOrigin: redactKeeperRpcUrl(config.primaryRpcUrl),
      hasSecondaryRpc: config.secondaryRpcUrl !== undefined,
      ...(config.secondaryRpcUrl
        ? { secondaryRpcOrigin: redactKeeperRpcUrl(config.secondaryRpcUrl) }
        : {}),
      pollIntervalMs: config.pollIntervalMs,
      maxConcurrentVaults: config.maxConcurrentVaults,
      shutdownTimeoutMs: config.shutdownTimeoutMs,
      maxIndexerLagLedgers: config.maxIndexerLagLedgers.toString(10),
      maxIndexerStaleSeconds: config.maxIndexerStaleSeconds,
    },
    'Starting W-Flow Phase 3E read-only safety Keeper service',
  );

  if (options.autoStart !== false) {
    scheduler.start();
  }

  return {
    config,
    pool,
    rpcClient,
    scheduler,
    shutdown,
  };
}

function isExecutedDirectly(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) {
    return false;
  }
  return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(entryArg);
}

if (isExecutedDirectly()) {
  startKeeperService({
    registerSignalHandlers: true,
    exitProcessOnSignal: true,
  }).catch((err: unknown) => {
    console.error(
      'W-Flow Keeper fatal startup error:',
      err instanceof Error ? err.message : String(err),
    );
    process.exitCode = 1;
  });
}
