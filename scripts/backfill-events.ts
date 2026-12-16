import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type LedgerSeq, type StreamKind, parseLedgerSeq } from '../packages/core/src/index.js';
import {
  createDbLogger,
  createDbPool,
  discoverMonitoredStreams,
} from '../packages/db/src/index.js';
import {
  loadIndexerConfig,
  parseStrictSafeInt,
  redactRpcUrlForLogging,
} from '../apps/indexer/src/config.js';
import { FailoverRpcManager, JsonRpcStellarProvider } from '../apps/indexer/src/rpc-client.js';
import { backfillStreamRange } from '../apps/indexer/src/stream-poller.js';

function getArg(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1) {
    return undefined;
  }
  const value = argv[idx + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`Missing value for CLI flag ${flag}`);
  }
  return value;
}

function hasFlag(argv: readonly string[], flag: string): boolean {
  return argv.includes(flag);
}

export interface ParsedBackfillCliArgs {
  readonly vaultArg: string;
  readonly streamKind: StreamKind;
  readonly targetContractId: string;
  readonly fromLedger: LedgerSeq;
  readonly toLedger: LedgerSeq;
  readonly chunkLedgers: bigint;
  readonly pageLimit: number;
  readonly maxPagesPerChunk: number;
  readonly rpcUrl: string | undefined;
  readonly filterResetAuth?: {
    readonly operatorId: string;
    readonly reason: string;
  };
}

export function parseBackfillCliArgs(
  argv: readonly string[],
  defaults: {
    readonly maxScanSpanLedgers: bigint;
    readonly pageLimit: number;
    readonly maxPagesPerTick: number;
  },
): ParsedBackfillCliArgs {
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
    throw new Error(
      `Invalid --stream format "${streamArg}"; expected SAC_TOKEN:C... or VAULT_CONTRACT:C...`,
    );
  }

  if (allowFilterReset && (!operatorId?.trim() || !reason?.trim())) {
    throw new Error(
      '--allow-filter-reset requires both --operator-id <id> and --reason "<text>" for mandatory audit logging',
    );
  }

  const fromLedger = parseLedgerSeq(fromLedgerArg);
  const toLedger = parseLedgerSeq(toLedgerArg);
  if (toLedger < fromLedger) {
    throw new RangeError(
      `--to-ledger (${toLedger.toString(10)}) must be >= --from-ledger (${fromLedger.toString(10)})`,
    );
  }

  const chunkLedgersNum =
    chunkLedgersArg !== undefined
      ? parseStrictSafeInt(chunkLedgersArg, '--chunk-ledgers', 1, 10_000)
      : Number(defaults.maxScanSpanLedgers);
  const pageLimit =
    pageLimitArg !== undefined
      ? parseStrictSafeInt(pageLimitArg, '--page-limit', 1, 1_000)
      : parseStrictSafeInt(defaults.pageLimit, 'pageLimit', 1, 1_000);
  const maxPagesPerChunk =
    maxPagesArg !== undefined
      ? parseStrictSafeInt(maxPagesArg, '--max-pages', 1, 500)
      : parseStrictSafeInt(defaults.maxPagesPerTick, 'maxPagesPerTick', 1, 500);

  if (rpcUrlArg !== undefined) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rpcUrlArg);
    } catch {
      throw new Error('Invalid --rpc-url: must be a valid http(s) URL');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('Invalid --rpc-url: protocol must be http:// or https://');
    }
  }

  return {
    vaultArg,
    streamKind,
    targetContractId,
    fromLedger,
    toLedger,
    chunkLedgers: BigInt(chunkLedgersNum),
    pageLimit,
    maxPagesPerChunk,
    rpcUrl: rpcUrlArg,
    ...(allowFilterReset && operatorId && reason
      ? { filterResetAuth: { operatorId: operatorId.trim(), reason: reason.trim() } }
      : {}),
  };
}

async function main(): Promise<void> {
  const config = loadIndexerConfig();
  const parsed = parseBackfillCliArgs(process.argv.slice(2), {
    maxScanSpanLedgers: config.maxScanSpanLedgers,
    pageLimit: config.pageLimit,
    maxPagesPerTick: config.maxPagesPerTick,
  });

  const logger = createDbLogger(config.logLevel);
  const pool = createDbPool(config.databaseUrl);

  const effectiveRpcUrl = parsed.rpcUrl ?? config.primaryRpcUrl;
  const rpcProvider = new JsonRpcStellarProvider({
    providerId: parsed.rpcUrl ? 'backfill-custom' : config.primaryRpcProviderId,
    url: effectiveRpcUrl,
    timeoutMs: config.rpcTimeoutMs,
  });
  const rpcManager = new FailoverRpcManager([rpcProvider], { logger });

  try {
    const streams = await discoverMonitoredStreams(pool);
    const stream = streams.find(
      (s) =>
        (s.vaultId === parsed.vaultArg || s.vaultContractId === parsed.vaultArg) &&
        s.streamKind === parsed.streamKind &&
        s.targetContractId === parsed.targetContractId,
    );
    if (!stream) {
      throw new Error(
        `No monitored stream matched vault=${parsed.vaultArg} stream=${parsed.streamKind}:${parsed.targetContractId}`,
      );
    }

    logger.info(
      {
        rpcOrigin: redactRpcUrlForLogging(effectiveRpcUrl),
        streamKind: stream.streamKind,
        fromLedger: parsed.fromLedger.toString(10),
        toLedger: parsed.toLedger.toString(10),
        chunkLedgers: parsed.chunkLedgers.toString(10),
        pageLimit: parsed.pageLimit,
        maxPagesPerChunk: parsed.maxPagesPerChunk,
      },
      'Starting bounded ledger backfill',
    );

    const summary = await backfillStreamRange(pool, rpcManager, {
      stream,
      fromLedger: parsed.fromLedger,
      toLedger: parsed.toLedger,
      chunkLedgers: parsed.chunkLedgers,
      pageLimit: parsed.pageLimit,
      maxPagesPerChunk: parsed.maxPagesPerChunk,
      ...(parsed.filterResetAuth ? { filterResetAuth: parsed.filterResetAuth } : {}),
      logger,
    });

    if (!summary.completed) {
      logger.error(
        {
          chunksProcessed: summary.chunksProcessed,
          pagesProcessed: summary.pagesProcessed,
          insertedEvents: summary.insertedEvents,
          duplicateEvents: summary.duplicateEvents,
          insertedDeposits: summary.insertedDeposits,
          finalStatus: summary.finalCheckpoint.status,
          incompleteChunk: summary.incompleteChunk
            ? {
                chunkStart: summary.incompleteChunk.chunkStart.toString(10),
                chunkEndInclusive: summary.incompleteChunk.chunkEndInclusive.toString(10),
                pagesProcessedInChunk: summary.incompleteChunk.pagesProcessedInChunk,
                reason: summary.incompleteChunk.reason,
              }
            : undefined,
        },
        'Backfill stopped incomplete; stream kept in BACKFILLING without advancing past incomplete chunk',
      );
      process.exitCode = 1;
      return;
    }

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

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((err: unknown) => {
    console.error('Backfill failed:', err);
    process.exitCode = 1;
  });
}
