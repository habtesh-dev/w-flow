import type { Logger } from 'pino';
import type { Pool } from 'pg';
import { discoverMonitoredStreams } from '../../../packages/db/src/index.js';
import type { IndexerConfig } from './config.js';
import type { FailoverRpcManager } from './rpc-client.js';
import { type PollStreamResult, pollSingleStream } from './stream-poller.js';

export interface TickSummary {
  readonly streamsDiscovered: number;
  readonly results: readonly PollStreamResult[];
  readonly caughtUp: boolean;
}

export class StreamScheduler {
  private readonly pool: Pool;
  private readonly rpcManager: FailoverRpcManager;
  private readonly config: IndexerConfig;
  private readonly logger: Logger;
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private activeTick: Promise<TickSummary> | null = null;
  private _startupCaughtUp = false;

  constructor(params: {
    readonly pool: Pool;
    readonly rpcManager: FailoverRpcManager;
    readonly config: IndexerConfig;
    readonly logger: Logger;
  }) {
    this.pool = params.pool;
    this.rpcManager = params.rpcManager;
    this.config = params.config;
    this.logger = params.logger;
  }

  get isStartupCaughtUp(): boolean {
    return this._startupCaughtUp;
  }

  /**
   * Execute one bounded-concurrency poll pass across all discovered streams.
   */
  async runTick(): Promise<TickSummary> {
    const streams = await discoverMonitoredStreams(this.pool);
    const results: PollStreamResult[] = [];
    const concurrency = Math.max(1, this.config.maxConcurrentStreams);

    let index = 0;
    const worker = async (): Promise<void> => {
      while (index < streams.length) {
        const currentIdx = index;
        index += 1;
        const stream = streams[currentIdx]!;
        try {
          const res = await pollSingleStream(this.pool, this.rpcManager, stream, {
            pageLimit: this.config.pageLimit,
            maxPagesPerTick: this.config.maxPagesPerTick,
            maxScanSpanLedgers: this.config.maxScanSpanLedgers,
            logger: this.logger,
          });
          results.push(res);
        } catch (err) {
          this.logger.error(
            {
              vaultId: stream.vaultId,
              streamKind: stream.streamKind,
              targetContractId: stream.targetContractId,
              err: err instanceof Error ? err.message : String(err),
            },
            'Stream poll tick failed; checkpoint left unchanged for retry',
          );
        }
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, streams.length) }, () => worker());
    await Promise.all(workers);

    const allCaughtUp =
      streams.length === results.length &&
      results.every((r) => {
        if (r.outcome !== 'POLLED' || !r.checkpoint) {
          return false;
        }
        const chainLedger = r.checkpoint.lastChainLedger;
        if (chainLedger === null) {
          return false;
        }
        const lag =
          chainLedger > r.checkpoint.lastProcessedLedger
            ? chainLedger - r.checkpoint.lastProcessedLedger
            : 0n;
        return lag <= this.config.catchupMaxLagLedgers;
      });

    if (allCaughtUp && !this._startupCaughtUp) {
      this._startupCaughtUp = true;
      this.logger.info(
        { streamsCount: streams.length },
        'Indexer startup catch-up barrier satisfied',
      );
    }

    return {
      streamsDiscovered: streams.length,
      results,
      caughtUp: allCaughtUp,
    };
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;

    const loop = async (): Promise<void> => {
      if (!this.running) {
        return;
      }
      this.activeTick = this.runTick();
      try {
        await this.activeTick;
      } finally {
        this.activeTick = null;
      }
      if (this.running) {
        this.timer = setTimeout(() => {
          void loop();
        }, this.config.pollIntervalMs);
      }
    };

    void loop();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.activeTick) {
      await this.activeTick;
    }
  }
}
