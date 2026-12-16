import { parseLedgerSeq } from '../packages/core/src/index.js';
import {
  createDbLogger,
  createDbPool,
  discoverMonitoredStreams,
} from '../packages/db/src/index.js';
import { loadIndexerConfig } from '../apps/indexer/src/config.js';
import { FailoverRpcManager, JsonRpcStellarProvider } from '../apps/indexer/src/rpc-client.js';
import { backfillStreamRange } from '../apps/indexer/src/stream-poller.js';

function getArg(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  return idx !== -1 ? argv[idx + 1] : undefined;
}

function hasFlag(argv: readonly string[], flag: string): boolean {
  return argv.includes(flag);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const vaultArg = getArg(argv, '--vault');
  const streamArg = getArg(argv, '--stream'); // Format: SAC_TOKEN:C... or VAULT_CONTRACT:C...
  const fromLedgerArg = getArg(argv, '--from-ledger');
  const toLedgerArg = getArg(argv, '--to-ledger');
  const chunkLedgersArg = getArg(argv, '--chunk-ledgers');
  const pageLimitArg = getArg(argv, '--page-limit');
  const maxPagesArg = getArg(argv, '--max-pages');
  const rpcUrlArg = getArg(argv, '--rpc-url');
  const allowFilterReset = hasFlag(argv, '--allow-filter-reset');
  const operatorId = getArg(argv, '--operator-id');
  const reason = getArg(argv, '--reason');

  if (!vaultArg || !streamArg || !fromLedgerArg || !toLedgerArg) {
    throw new Error(
      'Usage: tsx scripts/backfill-events.ts --vault <vaultId|C...> --stream <SAC_TOKEN:C...|VAULT_CONTRACT:C...> --from-ledger <L1> --to-ledger <L2> [--chunk-ledgers 5000] [--page-limit 200] [--max-pages 25] [--rpc-url <url>] [--allow-filter-reset --operator-id <id> --reason "<text>"]',
    );
  }

  const [streamKind, targetContractId] = streamArg.split(':');
  if (
    (streamKind !== 'SAC_TOKEN' && streamKind !== 'VAULT_CONTRACT') ||
    !targetContractId
  ) {
    throw new Error(`Invalid --stream format "${streamArg}"; expected SAC_TOKEN:C... or VAULT_CONTRACT:C...`);
  }

  if (allowFilterReset && (!operatorId || !reason)) {
    throw new Error(
      '--allow-filter-reset requires both --operator-id <id> and --reason "<text>" for mandatory audit logging',
    );
  }

  const config = loadIndexerConfig();
  const logger = createDbLogger(config.logLevel);
  const pool = createDbPool(config.databaseUrl);

  const fromLedger = parseLedgerSeq(fromLedgerArg);
  const toLedger = parseLedgerSeq(toLedgerArg);
  const chunkLedgers = chunkLedgersArg
    ? BigInt(chunkLedgersArg)
    : config.maxScanSpanLedgers;
  const pageLimit = pageLimitArg ? Number(pageLimitArg) : config.pageLimit;
  const maxPagesPerChunk = maxPagesArg ? Number(maxPagesArg) : config.maxPagesPerTick;

  const rpcProvider = new JsonRpcStellarProvider({
    providerId: rpcUrlArg ? 'backfill-custom' : config.primaryRpcProviderId,
    url: rpcUrlArg ?? config.primaryRpcUrl,
    timeoutMs: config.rpcTimeoutMs,
  });
  const rpcManager = new FailoverRpcManager([rpcProvider], { logger });

  try {
    const streams = await discoverMonitoredStreams(pool);
    const stream = streams.find(
      (s) =>
        (s.vaultId === vaultArg || s.vaultContractId === vaultArg) &&
        s.streamKind === streamKind &&
        s.targetContractId === targetContractId,
    );
    if (!stream) {
      throw new Error(`No monitored stream matched vault=${vaultArg} stream=${streamArg}`);
    }

    const summary = await backfillStreamRange(pool, rpcManager, {
      stream,
      fromLedger,
      toLedger,
      chunkLedgers,
      pageLimit,
      maxPagesPerChunk,
      ...(allowFilterReset && operatorId && reason
        ? { filterResetAuth: { operatorId, reason } }
        : {}),
      logger,
    });

    logger.info(
      {
        chunksProcessed: summary.chunksProcessed,
        pagesProcessed: summary.pagesProcessed,
        insertedEvents: summary.insertedEvents,
        duplicateEvents: summary.duplicateEvents,
        insertedDeposits: summary.insertedDeposits,
        finalStatus: summary.finalCheckpoint.status,
        lastProcessedLedger: summary.finalCheckpoint.lastProcessedLedger.toString(10),
      },
      'Backfill completed successfully',
    );
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  console.error('Backfill failed:', err);
  process.exitCode = 1;
});
