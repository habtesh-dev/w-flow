import { createDbLogger, createDbPool } from '../../../packages/db/src/index.js';
import { loadIndexerConfig, redactRpcUrlForLogging } from './config.js';
import { FailoverRpcManager, JsonRpcStellarProvider, type StellarRpcProvider } from './rpc-client.js';
import { StreamScheduler } from './scheduler.js';

async function main(): Promise<void> {
  const config = loadIndexerConfig();
  const logger = createDbLogger(config.logLevel);
  const pool = createDbPool(config.databaseUrl);

  const providers: StellarRpcProvider[] = [
    new JsonRpcStellarProvider({
      providerId: config.primaryRpcProviderId,
      url: config.primaryRpcUrl,
      timeoutMs: config.rpcTimeoutMs,
    }),
  ];
  if (config.secondaryRpcUrl) {
    providers.push(
      new JsonRpcStellarProvider({
        providerId: config.secondaryRpcProviderId,
        url: config.secondaryRpcUrl,
        timeoutMs: config.rpcTimeoutMs,
      }),
    );
  }

  const rpcManager = new FailoverRpcManager(providers, { logger });
  const scheduler = new StreamScheduler({ pool, rpcManager, config, logger });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down W-Flow indexer gracefully');
    await scheduler.stop();
    await pool.end();
    logger.info('W-Flow indexer shutdown complete');
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  logger.info(
    {
      primaryRpcOrigin: redactRpcUrlForLogging(config.primaryRpcUrl),
      hasSecondaryRpc: config.secondaryRpcUrl !== undefined,
      ...(config.secondaryRpcUrl
        ? { secondaryRpcOrigin: redactRpcUrlForLogging(config.secondaryRpcUrl) }
        : {}),
      pollIntervalMs: config.pollIntervalMs,
      pageLimit: config.pageLimit,
      maxScanSpanLedgers: config.maxScanSpanLedgers.toString(10),
    },
    'Starting W-Flow Milestone 3C persistent Stellar event indexer',
  );
  scheduler.start();
}

main().catch((err: unknown) => {
  console.error('W-Flow indexer fatal startup error:', err);
  process.exitCode = 1;
});
