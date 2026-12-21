import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import pino, { type Logger } from 'pino';
import type { HexSha256 } from '../../../packages/core/src/index.js';
import { createDbPool } from '../../../packages/db/src/index.js';
import { type ControlPlaneConfig, loadControlPlaneConfig } from './config.js';
import { ControlPlaneRateLimiter, InFlightAuthLimiter } from './rate-limit.js';
import { REQUIRED_CONTROL_PLANE_MIGRATION, createControlPlaneServer } from './server.js';

export class ControlPlaneStartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ControlPlaneStartupError';
  }
}

export interface ControlPlaneShutdownResult {
  readonly signal: string;
  readonly serverClosed: boolean;
  readonly timedOut: boolean;
  readonly poolClosed: boolean;
  readonly exitCode: 0 | 1;
}

export interface ControlPlaneServiceHandle {
  readonly config: ControlPlaneConfig;
  readonly pool: Pool;
  readonly server: http.Server;
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly shutdown: (signal?: string) => Promise<ControlPlaneShutdownResult>;
}

export interface StartControlPlaneServiceOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly loadDotEnv?: boolean;
  readonly config?: ControlPlaneConfig;
  readonly pool?: Pool;
  readonly logger?: Logger;
  readonly pinnedWasmHash?: HexSha256;
  readonly rateLimiter?: ControlPlaneRateLimiter;
  readonly apiKeyRateLimiter?: ControlPlaneRateLimiter;
  readonly unauthRateLimiter?: ControlPlaneRateLimiter;
  readonly ipRateLimiter?: ControlPlaneRateLimiter;
  readonly inFlightAuthLimiter?: InFlightAuthLimiter;
  readonly maxConcurrentAuthPerIp?: number;
  readonly nowFn?: () => number;
  readonly skipMigrationCheck?: boolean;
  readonly registerSignalHandlers?: boolean;
  readonly exitProcessOnSignal?: boolean;
}

export function createControlPlaneLogger(level: string): Logger {
  return pino({
    level,
    base: { service: 'w-flow-control-plane' },
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers["x-api-key"]',
        'headers.authorization',
        'authorization',
        'apiKey',
        'apiKeyPepper',
        'databaseUrl',
        '*.authorization',
        '*.apiKey',
        '*.apiKeyPepper',
        '*.password',
        '*.secret',
      ],
      censor: '[REDACTED]',
    },
  });
}

export async function verifyControlPlaneDatabaseReadiness(pool: Pool): Promise<void> {
  try {
    await pool.query('SELECT 1');
  } catch (err) {
    throw new ControlPlaneStartupError(
      `PostgreSQL connectivity check failed during Control-Plane startup: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let res: { rows: Array<{ version: string }> };
  try {
    res = await pool.query<{ version: string }>(
      'SELECT version FROM schema_migrations WHERE version = $1',
      [REQUIRED_CONTROL_PLANE_MIGRATION],
    );
  } catch (err) {
    throw new ControlPlaneStartupError(
      `schema_migrations table unavailable during Control-Plane startup (run npm run db:migrate first): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (res.rows.length === 0) {
    throw new ControlPlaneStartupError(
      `Required migration ${REQUIRED_CONTROL_PLANE_MIGRATION} is not applied; run npm run db:migrate before starting apps/control-plane`,
    );
  }
}

export async function startControlPlaneService(
  options: StartControlPlaneServiceOptions = {},
): Promise<ControlPlaneServiceHandle> {
  const env = options.env ?? process.env;

  // 1. Validate zero-signing-key boundary, pepper strength, Mainnet refusal, and config bounds
  const config =
    options.config ?? loadControlPlaneConfig(env, { loadDotEnv: options.loadDotEnv ?? true });

  const logger = options.logger ?? createControlPlaneLogger(config.logLevel);
  const ownsPool = options.pool === undefined;
  const pool = options.pool ?? createDbPool(config.databaseUrl);

  // 2. Verify PostgreSQL readiness & close owned pool cleanly on failure
  if (!options.skipMigrationCheck) {
    try {
      await verifyControlPlaneDatabaseReadiness(pool);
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

  // 3. Create HTTP server with explicit timeouts and bind to configured interface
  const server = createControlPlaneServer({
    pool,
    config,
    logger,
    ...(options.pinnedWasmHash ? { pinnedWasmHash: options.pinnedWasmHash } : {}),
    ...(options.rateLimiter ? { rateLimiter: options.rateLimiter } : {}),
    ...(options.apiKeyRateLimiter ? { apiKeyRateLimiter: options.apiKeyRateLimiter } : {}),
    ...(options.unauthRateLimiter ? { unauthRateLimiter: options.unauthRateLimiter } : {}),
    ...(options.ipRateLimiter ? { ipRateLimiter: options.ipRateLimiter } : {}),
    ...(options.inFlightAuthLimiter ? { inFlightAuthLimiter: options.inFlightAuthLimiter } : {}),
    ...(options.maxConcurrentAuthPerIp !== undefined
      ? { maxConcurrentAuthPerIp: options.maxConcurrentAuthPerIp }
      : {}),
    ...(options.nowFn ? { nowFn: options.nowFn } : {}),
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;

  await new Promise<void>((resolve, reject) => {
    const onErr = (err: Error) => {
      server.off('listening', onListen);
      reject(err);
    };
    const onListen = () => {
      server.off('error', onErr);
      resolve();
    };
    server.once('error', onErr);
    server.once('listening', onListen);
    server.listen(config.port, config.host);
  }).catch(async (err) => {
    if (ownsPool) {
      try {
        await pool.end();
      } catch {
        // Preserve bind error
      }
    }
    throw err;
  });

  const addr = server.address() as AddressInfo;
  const boundHost = addr.address === '::' ? '127.0.0.1' : addr.address;
  const boundPort = addr.port;
  const baseUrl = `http://${boundHost}:${boundPort}`;

  // 4. Idempotent graceful shutdown (SIGINT / SIGTERM)
  let shutdownPromise: Promise<ControlPlaneShutdownResult> | null = null;
  const registerSignals = options.registerSignalHandlers ?? true;
  const exitOnSignal = options.exitProcessOnSignal ?? false;

  const onSigInt = (): void => {
    void shutdown('SIGINT').then((res) => {
      if (exitOnSignal) process.exitCode = res.exitCode;
    });
  };
  const onSigTerm = (): void => {
    void shutdown('SIGTERM').then((res) => {
      if (exitOnSignal) process.exitCode = res.exitCode;
    });
  };

  const cleanupSignals = (): void => {
    if (registerSignals) {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    }
  };

  const shutdown = (signal = 'MANUAL'): Promise<ControlPlaneShutdownResult> => {
    if (shutdownPromise !== null) {
      return shutdownPromise;
    }
    shutdownPromise = (async (): Promise<ControlPlaneShutdownResult> => {
      cleanupSignals();
      logger.info(
        { signal, shutdownTimeoutMs: config.shutdownTimeoutMs },
        'Shutting down W-Flow Control-Plane API gracefully',
      );

      let serverClosed = false;
      let timedOut = false;

      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          timedOut = true;
          server.closeAllConnections?.();
          resolve();
        }, config.shutdownTimeoutMs);
        timer.unref();

        server.close(() => {
          clearTimeout(timer);
          serverClosed = true;
          resolve();
        });
        server.closeIdleConnections?.();
      });

      let poolClosed = false;
      if (ownsPool) {
        try {
          await pool.end();
          poolClosed = true;
        } catch (err) {
          logger.error(
            { errName: err instanceof Error ? err.name : 'UnknownError' },
            'Error closing PostgreSQL pool during Control-Plane shutdown',
          );
        }
      }

      const exitCode: 0 | 1 = serverClosed && !timedOut ? 0 : 1;
      logger.info(
        { signal, serverClosed, timedOut, poolClosed, exitCode },
        'W-Flow Control-Plane API shutdown complete',
      );

      return { signal, serverClosed, timedOut, poolClosed, exitCode };
    })();
    return shutdownPromise;
  };

  if (registerSignals) {
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
  }

  logger.info(
    {
      host: boundHost,
      port: boundPort,
      deploymentMode: config.deploymentMode,
      maxBodyBytes: config.maxBodyBytes,
      rateLimitMax: config.rateLimitMax,
      rateLimitWindowMs: config.rateLimitWindowMs,
    },
    'W-Flow Phase 3F Control-Plane API listening',
  );

  return {
    config,
    pool,
    server,
    host: boundHost,
    port: boundPort,
    baseUrl,
    shutdown,
  };
}

function isExecutedDirectly(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(entryArg);
}

if (isExecutedDirectly()) {
  startControlPlaneService({
    registerSignalHandlers: true,
    exitProcessOnSignal: true,
  }).catch((err: unknown) => {
    console.error(
      'W-Flow Control-Plane fatal startup error:',
      err instanceof Error ? err.message : String(err),
    );
    process.exitCode = 1;
  });
}
