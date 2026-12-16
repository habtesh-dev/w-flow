import type { Logger } from 'pino';
import type { Pool } from 'pg';
import {
  type MonitoredStreamDescriptor,
  discoverMonitoredStreams,
} from '../../../packages/db/src/index.js';
import type { IndexerConfig } from './config.js';
import type { FailoverRpcManager } from './rpc-client.js';
import {
  type PollStreamOptions,
  type PollStreamResult,
  pollSingleStream,
} from './stream-poller.js';

export type DiscoveryErrorKind = 'TRANSIENT_DB_ERROR' | 'UNEXPECTED_DISCOVERY_ERROR';

const TRANSIENT_PG_CODES = new Set([
  '08000', // connection_exception
  '08003', // connection_does_not_exist
  '08006', // connection_failure
  '53300', // too_many_connections
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
]);

const TRANSIENT_NODE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
]);

export function classifyDiscoveryError(err: unknown): DiscoveryErrorKind {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = String((err as { code?: unknown }).code ?? '');
    if (TRANSIENT_PG_CODES.has(code) || TRANSIENT_NODE_CODES.has(code)) {
      return 'TRANSIENT_DB_ERROR';
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (
    /timeout|connection terminated|cannot connect|ECONNREFUSED|ECONNRESET|ETIMEDOUT/i.test(msg)
  ) {
    return 'TRANSIENT_DB_ERROR';
  }
  return 'UNEXPECTED_DISCOVERY_ERROR';
}

export interface TickSummary {
  readonly streamsDiscovered: number;
  readonly results: readonly PollStreamResult[];
  readonly caughtUp: boolean;
  readonly discoveryErrorKind?: DiscoveryErrorKind;
}

export type DiscoverStreamsFn = (pool: Pool) => Promise<MonitoredStreamDescriptor[]>;
export type PollStreamFn = (
  pool: Pool,
  rpcManager: FailoverRpcManager,
  stream: MonitoredStreamDescriptor,
  options: PollStreamOptions,
) => Promise<PollStreamResult>;

export class StreamScheduler {
  private readonly pool: Pool;
  private readonly rpcManager: FailoverRpcManager;
  private readonly config: IndexerConfig;
  private readonly logger: Logger;
  private readonly discoverStreamsFn: DiscoverStreamsFn;
  private readonly pollStreamFn: PollStreamFn;
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private activeTick: Promise<TickSummary> | null = null;
  private _startupCaughtUp = false;
  private _consecutiveDiscoveryFailures = 0;

  constructor(params: {
    readonly pool: Pool;
    readonly rpcManager: FailoverRpcManager;
    readonly config: IndexerConfig;
    readonly logger: Logger;
    readonly discoverStreamsFn?: DiscoverStreamsFn;
    readonly pollStreamFn?: PollStreamFn;
  }) {
    this.pool = params.pool;
    this.rpcManager = params.rpcManager;
    this.config = params.config;
    this.logger = params.logger;
    this.discoverStreamsFn = params.discoverStreamsFn ?? discoverMonitoredStreams;
    this.pollStreamFn = params.pollStreamFn ?? pollSingleStream;
  }

  get isStartupCaughtUp(): boolean {
    return this._startupCaughtUp;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get consecutiveDiscoveryFailures(): number {
    return this._consecutiveDiscoveryFailures;
  }

  /**
   * Execute one bounded-concurrency poll pass across all discovered streams.
   * Classifies and catches transient discoverMonitoredStreams() failures so the
   * scheduler stays alive and retries safely on the next interval (F-03).
   */
  async runTick(): Promise<TickSummary> {
    let streams: MonitoredStreamDescriptor[];
    try {
      streams = await this.discoverStreamsFn(this.pool);
      this._consecutiveDiscoveryFailures = 0;
    } catch (err) {
      this._consecutiveDiscoveryFailures += 1;
      const errorKind = classifyDiscoveryError(err);
      this.logger.error(
        {
          errorKind,
          consecutiveDiscoveryFailures: this._consecutiveDiscoveryFailures,
          err: err instanceof Error ? err.message : String(err),
        },
        'Stream discovery failed; keeping scheduler alive for safe retry on next interval',
      );
      return {
        streamsDiscovered: 0,
        results: [],
        caughtUp: false,
        discoveryErrorKind: errorKind,
      };
    }

    const results: PollStreamResult[] = [];
    const concurrency = Math.max(1, this.config.maxConcurrentStreams);

    let index = 0;
    const worker = async (): Promise<void> => {
      while (index < streams.length) {
        const currentIdx = index;
        index += 1;
        const stream = streams[currentIdx]!;
        try {
          const res = await this.pollStreamFn(this.pool, this.rpcManager, stream, {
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

    const scheduleNext = (): void => {
      if (!this.running || this.timer !== null) {
        return;
      }
      this.timer = setTimeout(() => {
        this.timer = null;
        void loop();
      }, this.config.pollIntervalMs);
    };

    const loop = async (): Promise<void> => {
      if (!this.running || this.activeTick !== null) {
        return;
      }
      this.activeTick = this.runTick();
      try {
        await this.activeTick;
      } catch (err) {
        // Defensive net: runTick() already handles discovery/poll errors,
        // but loop() must NEVER leak an unhandled rejection or kill the timer.
        this.logger.error(
          { err: err instanceof Error ? err.message : String(err) },
          'Unexpected scheduler tick failure; rescheduling cleanly',
        );
      } finally {
        this.activeTick = null;
      }
      scheduleNext();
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
      try {
        await this.activeTick;
      } catch {
        // Already logged inside loop()
      }
    }
  }
}
