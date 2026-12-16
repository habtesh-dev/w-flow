import type { Logger } from 'pino';
import type { Pool, PoolClient } from 'pg';
import {
  type DecodedChainEvent,
  type LedgerSeq,
  type PageIngestionPlan,
  type RawRpcEventInput,
  type RpcEventFilterShape,
  EventDecodeError,
  InvariantViolationError,
  buildSacTokenEventFilter,
  buildVaultContractEventFilter,
  decodeSacEvent,
  decodeVaultContractEvent,
  deriveStreamLockKey,
  parseLedgerSeq,
  planPageIngestion,
} from '../../../packages/core/src/index.js';
import {
  type MonitoredStreamDescriptor,
  type PersistedCheckpoint,
  authorizeAuditedFilterReset,
  commitIndexedPage,
  ensureStreamCheckpoint,
  haltStreamFailClosed,
  transitionCheckpointStatus,
  withTryAdvisoryLock,
} from '../../../packages/db/src/index.js';
import {
  type FailoverRpcManager,
  type GetEventsRequest,
  RpcHistoryUnavailableError,
  RpcProtocolError,
  RpcTransientError,
} from './rpc-client.js';
import { parseStrictSafeInt } from './config.js';

export interface PollStreamOptions {
  readonly pageLimit: number;
  readonly maxPagesPerTick: number;
  readonly maxScanSpanLedgers: bigint;
  readonly logger?: Logger;
  /** Optional test-only hook invoked inside the page DB transaction right before COMMIT. */
  readonly beforeCommitHook?: (client: PoolClient) => Promise<void>;
}

export interface PollStreamResult {
  readonly outcome:
    | 'LOCK_CONTENDED'
    | 'SKIPPED_NON_RUNNING'
    | 'HALTED_FILTER_MISMATCH'
    | 'HALTED_RETENTION_GAP'
    | 'HALTED_DECODE_ERROR'
    | 'PROVIDER_BEHIND_CHECKPOINT'
    | 'POLLED';
  readonly providerId?: string;
  readonly pagesProcessed: number;
  readonly insertedEvents: number;
  readonly duplicateEvents: number;
  readonly insertedDeposits: number;
  readonly checkpoint?: PersistedCheckpoint;
}

const LAG_WARN_THRESHOLD_LEDGERS = 120n;
const RETENTION_MARGIN_ALERT_LEDGERS = 17_280n;

function buildFilterForStream(stream: MonitoredStreamDescriptor): RpcEventFilterShape {
  if (stream.streamKind === 'VAULT_CONTRACT') {
    return buildVaultContractEventFilter({ vaultContractId: stream.vaultContractId });
  }
  return buildSacTokenEventFilter({
    sacContractId: stream.targetContractId,
    vaultContractId: stream.vaultContractId,
  });
}

function decodePageOrThrow(
  stream: MonitoredStreamDescriptor,
  rawEvents: readonly RawRpcEventInput[],
): {
  decoded: DecodedChainEvent[];
  rawPayloadsByEventId: Map<string, unknown>;
} {
  const decoded: DecodedChainEvent[] = [];
  const rawPayloadsByEventId = new Map<string, unknown>();

  for (const raw of rawEvents) {
    let ev: DecodedChainEvent;
    if (stream.streamKind === 'VAULT_CONTRACT') {
      ev = decodeVaultContractEvent(raw, {
        expectedVaultContractId: stream.vaultContractId,
      });
    } else {
      if (!stream.assetDescriptor) {
        throw new EventDecodeError(
          `SAC_TOKEN stream ${stream.targetContractId} missing expected assetDescriptor`,
        );
      }
      ev = decodeSacEvent(raw, {
        expectedSacContractId: stream.targetContractId,
        expectedVaultContractId: stream.vaultContractId,
        expectedAssetDescriptor: stream.assetDescriptor,
      });
    }
    decoded.push(ev);
    rawPayloadsByEventId.set(ev.eventId, raw);
  }

  return { decoded, rawPayloadsByEventId };
}

/**
 * Poll a single monitored stream (VAULT_CONTRACT or SAC_TOKEN) under its dedicated
 * PostgreSQL advisory lock with strict Compare-and-Swap checkpoint commits.
 */
export async function pollSingleStream(
  pool: Pool,
  rpcManager: FailoverRpcManager,
  stream: MonitoredStreamDescriptor,
  options: PollStreamOptions,
): Promise<PollStreamResult> {
  parseStrictSafeInt(options.pageLimit, 'pageLimit', 1, 1_000);
  parseStrictSafeInt(options.maxPagesPerTick, 'maxPagesPerTick', 1, 500);
  if (options.maxScanSpanLedgers <= 0n || options.maxScanSpanLedgers > 10_000n) {
    throw new InvariantViolationError('maxScanSpanLedgers must be within [1, 10000]');
  }

  const lockKey = deriveStreamLockKey(stream.vaultId, stream.streamKind, stream.targetContractId);
  const filter = buildFilterForStream(stream);

  const lockResult = await withTryAdvisoryLock(pool, lockKey, async (lockClient) => {
    let checkpoint = await ensureStreamCheckpoint(
      lockClient,
      stream,
      rpcManager.defaultProviderId,
    );

    if (checkpoint.status !== 'RUNNING') {
      return {
        outcome: 'SKIPPED_NON_RUNNING' as const,
        pagesProcessed: 0,
        insertedEvents: 0,
        duplicateEvents: 0,
        insertedDeposits: 0,
        checkpoint,
      };
    }

    // Fail-closed filter-fingerprint check (Approved Decision 2)
    if (checkpoint.filterFingerprint !== stream.expectedFilterFingerprint) {
      const halted = await haltStreamFailClosed(lockClient, {
        stream,
        nextStatus: 'ERROR_HALTED',
        errorMessage: `FILTER_FINGERPRINT_MISMATCH: persisted=${checkpoint.filterFingerprint} expected=${stream.expectedFilterFingerprint}`,
        auditAction: 'STREAM_HALTED_FILTER_MISMATCH',
        auditDetails: {
          persistedFingerprint: checkpoint.filterFingerprint,
          expectedFingerprint: stream.expectedFilterFingerprint,
          lastProcessedLedger: checkpoint.lastProcessedLedger.toString(10),
        },
      });
      options.logger?.error(
        {
          vaultId: stream.vaultId,
          streamKind: stream.streamKind,
          targetContractId: stream.targetContractId,
          persistedFingerprint: checkpoint.filterFingerprint,
          expectedFingerprint: stream.expectedFilterFingerprint,
        },
        'Filter fingerprint mismatch; halted stream fail-closed without advancing cursor',
      );
      return {
        outcome: 'HALTED_FILTER_MISMATCH' as const,
        pagesProcessed: 0,
        insertedEvents: 0,
        duplicateEvents: 0,
        insertedDeposits: 0,
        checkpoint: halted,
      };
    }

    // F-04: Support Secondary RPC failover even when Primary passes getHealth() but fails getEvents().
    const failedProviderIds = new Set<string>();
    let pagesProcessed = 0;
    let insertedEvents = 0;
    let duplicateEvents = 0;
    let insertedDeposits = 0;

    while (true) {
      const { provider, health } = await rpcManager.selectHealthyProvider({
        excludeProviderIds: failedProviderIds,
      });

      // Retention-gap fail-closed guard
      if (checkpoint.lastProcessedLedger < health.oldestLedger) {
        const halted = await haltStreamFailClosed(lockClient, {
          stream,
          nextStatus: 'RETENTION_GAP_HALTED',
          errorMessage: `RETENTION_GAP: last_processed_ledger=${checkpoint.lastProcessedLedger.toString(10)} < rpc_oldest_ledger=${health.oldestLedger.toString(10)}`,
          auditAction: 'VAULT_HALTED_RETENTION_GAP',
          auditDetails: {
            providerId: provider.providerId,
            lastProcessedLedger: checkpoint.lastProcessedLedger.toString(10),
            rpcOldestLedger: health.oldestLedger.toString(10),
            rpcLatestLedger: health.latestLedger.toString(10),
          },
          haltVaultReason: 'RETENTION_GAP_HALTED',
        });
        options.logger?.error(
          {
            vaultId: stream.vaultId,
            streamKind: stream.streamKind,
            targetContractId: stream.targetContractId,
            providerId: provider.providerId,
            lastProcessedLedger: checkpoint.lastProcessedLedger.toString(10),
            oldestLedger: health.oldestLedger.toString(10),
          },
          'Retention gap detected; halted stream and vault fail-closed',
        );
        return {
          outcome: 'HALTED_RETENTION_GAP' as const,
          providerId: provider.providerId,
          pagesProcessed,
          insertedEvents,
          duplicateEvents,
          insertedDeposits,
          checkpoint: halted,
        };
      }

      // Proactive retention-margin alert
      const retentionBuffer = checkpoint.lastProcessedLedger - health.oldestLedger;
      if (retentionBuffer < RETENTION_MARGIN_ALERT_LEDGERS) {
        options.logger?.warn(
          {
            vaultId: stream.vaultId,
            streamKind: stream.streamKind,
            targetContractId: stream.targetContractId,
            retentionBufferLedgers: retentionBuffer.toString(10),
          },
          'Low RPC retention buffer remaining (< ~1 day)',
        );
      }

      // Determine query mode: discard opaque cursor if switching providers
      const sameProvider = checkpoint.rpcProviderId === provider.providerId;
      let activeCursor: string | null = sameProvider ? checkpoint.lastCursor : null;

      let chunkEndLedger: LedgerSeq | null = null;
      if (activeCursor === null) {
        // REQUIREMENT B: Explicit lagging-secondary guard (never send startLedger > latestLedger,
        // never regress checkpoint or last_chain_ledger)
        if (checkpoint.lastProcessedLedger > health.latestLedger) {
          const providerLag = checkpoint.lastProcessedLedger - health.latestLedger;
          options.logger?.warn(
            {
              vaultId: stream.vaultId,
              streamKind: stream.streamKind,
              targetContractId: stream.targetContractId,
              providerId: provider.providerId,
              checkpointLedger: checkpoint.lastProcessedLedger.toString(10),
              providerLatestLedger: health.latestLedger.toString(10),
              providerBehindLedgers: providerLag.toString(10),
            },
            'Active RPC provider is behind persisted checkpoint; skipping tick without regression',
          );
          return {
            outcome: 'PROVIDER_BEHIND_CHECKPOINT' as const,
            providerId: provider.providerId,
            pagesProcessed,
            insertedEvents,
            duplicateEvents,
            insertedDeposits,
            checkpoint,
          };
        }

        const maxBound = parseLedgerSeq(
          checkpoint.lastProcessedLedger + options.maxScanSpanLedgers,
        );
        const tipExclusive = parseLedgerSeq(health.latestLedger + 1n);
        chunkEndLedger = maxBound < tipExclusive ? maxBound : tipExclusive;
      }

      let failedOverToNextProvider = false;
      for (let page = pagesProcessed; page < options.maxPagesPerTick; page += 1) {
        const request: GetEventsRequest =
          activeCursor !== null
            ? { filters: [filter], cursor: activeCursor, limit: options.pageLimit }
            : {
                filters: [filter],
                startLedger: checkpoint.lastProcessedLedger,
                ...(chunkEndLedger !== null ? { endLedger: chunkEndLedger } : {}),
                limit: options.pageLimit,
              };

        let rpcResp;
        try {
          rpcResp = await rpcManager.getEventsFromProvider(provider, request);
        } catch (err) {
          if (err instanceof RpcHistoryUnavailableError) {
            const halted = await haltStreamFailClosed(lockClient, {
              stream,
              nextStatus: 'RETENTION_GAP_HALTED',
              errorMessage: err.message,
              auditAction: 'VAULT_HALTED_RETENTION_GAP',
              auditDetails: {
                providerId: provider.providerId,
                lastProcessedLedger: checkpoint.lastProcessedLedger.toString(10),
                error: err.message,
              },
              haltVaultReason: 'RETENTION_GAP_HALTED',
            });
            return {
              outcome: 'HALTED_RETENTION_GAP' as const,
              providerId: provider.providerId,
              pagesProcessed,
              insertedEvents,
              duplicateEvents,
              insertedDeposits,
              checkpoint: halted,
            };
          }

          const canFailover =
            (err instanceof RpcTransientError || err instanceof RpcProtocolError) &&
            failedProviderIds.size + 1 < rpcManager.providerCount;
          if (canFailover) {
            failedProviderIds.add(provider.providerId);
            options.logger?.warn(
              {
                vaultId: stream.vaultId,
                streamKind: stream.streamKind,
                targetContractId: stream.targetContractId,
                failedProviderId: provider.providerId,
                err: err instanceof Error ? err.message : String(err),
              },
              'Provider getEvents failed after healthy getHealth; failing over to next RPC provider',
            );
            failedOverToNextProvider = true;
            break;
          }

          // No remaining fallback provider -> abort tick WITHOUT advancing checkpoint!
          throw err;
        }

        // Pre-decode & validate ALL events strictly outside DB transaction (zero silent skips)
        let decoded: DecodedChainEvent[];
        let rawPayloadsByEventId: Map<string, unknown>;
        try {
          const res = decodePageOrThrow(stream, rpcResp.events);
          decoded = res.decoded;
          rawPayloadsByEventId = res.rawPayloadsByEventId;
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          const halted = await haltStreamFailClosed(lockClient, {
            stream,
            nextStatus: 'ERROR_HALTED',
            errorMessage: `DECODE_ERROR: ${errMsg}`,
            auditAction: 'STREAM_HALTED_DECODE_ERROR',
            auditDetails: {
              providerId: provider.providerId,
              lastProcessedLedger: checkpoint.lastProcessedLedger.toString(10),
              pageIndex: page,
              error: errMsg,
            },
          });
          options.logger?.error(
            {
              vaultId: stream.vaultId,
              streamKind: stream.streamKind,
              targetContractId: stream.targetContractId,
              error: errMsg,
            },
            'Event decoding failed; aborted page and halted stream without advancing checkpoint',
          );
          return {
            outcome: 'HALTED_DECODE_ERROR' as const,
            providerId: provider.providerId,
            pagesProcessed,
            insertedEvents,
            duplicateEvents,
            insertedDeposits,
            checkpoint: halted,
          };
        }

        const pagePlan = planPageIngestion({
          events: decoded,
          seenEventIds: new Set(),
          previousCheckpoint: {
            lastCursor: activeCursor,
            lastProcessedLedger: checkpoint.lastProcessedLedger,
            lastEventId: checkpoint.lastEventId,
          },
          responseCursor: rpcResp.cursor,
          responseLatestLedger: rpcResp.latestLedger,
          endLedger: chunkEndLedger,
        });

        const commitRes = await commitIndexedPage(lockClient, {
          stream,
          expectedCheckpoint: checkpoint,
          rpcProviderId: provider.providerId,
          events: pagePlan.accepted,
          rawPayloadsByEventId,
          nextCursor: pagePlan.nextCheckpoint.lastCursor,
          nextProcessedLedger: pagePlan.nextCheckpoint.lastProcessedLedger,
          nextEventId: pagePlan.nextCheckpoint.lastEventId,
          observedChainLedger: rpcResp.latestLedger,
          allowedCheckpointStatuses: ['RUNNING'],
          ...(options.beforeCommitHook ? { beforeCommitHook: options.beforeCommitHook } : {}),
        });

        const prevCursor = activeCursor;
        checkpoint = commitRes.updatedCheckpoint;
        activeCursor = checkpoint.lastCursor;
        pagesProcessed += 1;
        insertedEvents += commitRes.insertedEventCount;
        duplicateEvents += commitRes.duplicateEventCount + pagePlan.duplicates.length;
        insertedDeposits += commitRes.insertedDepositCount;

        if (
          pagePlan.truncatedByEndLedger ||
          rpcResp.events.length === 0 ||
          rpcResp.events.length < options.pageLimit ||
          activeCursor === null ||
          activeCursor === prevCursor
        ) {
          break;
        }
      }

      if (failedOverToNextProvider) {
        continue;
      }

      const lagLedgers =
        health.latestLedger > checkpoint.lastProcessedLedger
          ? health.latestLedger - checkpoint.lastProcessedLedger
          : 0n;
      if (lagLedgers > LAG_WARN_THRESHOLD_LEDGERS) {
        options.logger?.warn(
          {
            vaultId: stream.vaultId,
            streamKind: stream.streamKind,
            targetContractId: stream.targetContractId,
            lagLedgers: lagLedgers.toString(10),
            lastProcessedLedger: checkpoint.lastProcessedLedger.toString(10),
            latestLedger: health.latestLedger.toString(10),
          },
          'Indexer stream lag exceeds warning threshold',
        );
      }

      return {
        outcome: 'POLLED' as const,
        providerId: provider.providerId,
        pagesProcessed,
        insertedEvents,
        duplicateEvents,
        insertedDeposits,
        checkpoint,
      };
    }
  });

  if (!lockResult.acquired || !lockResult.result) {
    return {
      outcome: 'LOCK_CONTENDED',
      pagesProcessed: 0,
      insertedEvents: 0,
      duplicateEvents: 0,
      insertedDeposits: 0,
    };
  }
  return lockResult.result;
}

export interface BackfillStreamParams {
  readonly stream: MonitoredStreamDescriptor;
  readonly fromLedger: LedgerSeq;
  readonly toLedger: LedgerSeq;
  readonly chunkLedgers: bigint;
  readonly pageLimit: number;
  readonly maxPagesPerChunk: number;
  readonly filterResetAuth?: {
    readonly operatorId: string;
    readonly reason: string;
  };
  readonly logger?: Logger;
}

export interface IncompleteBackfillChunkInfo {
  readonly chunkStart: LedgerSeq;
  readonly chunkEndInclusive: LedgerSeq;
  readonly pagesProcessedInChunk: number;
  readonly reason: string;
}

export interface BackfillStreamResult {
  readonly completed: boolean;
  readonly chunksProcessed: number;
  readonly pagesProcessed: number;
  readonly insertedEvents: number;
  readonly duplicateEvents: number;
  readonly insertedDeposits: number;
  readonly incompleteChunk?: IncompleteBackfillChunkInfo;
  readonly finalCheckpoint: PersistedCheckpoint;
}

/**
 * Replay an explicit bounded ledger range [fromLedger, toLedger] (inclusive) in configurable
 * chunk sizes using the EXACT same atomic ingestion path, optionally authorizing an audited
 * filter-fingerprint reset first.
 *
 * F-01 Guarantees:
 * - Strictly validates chunkLedgers (1..10000), pageLimit (1..1000), maxPagesPerChunk (1..500).
 * - Never advances chunkStart unless RPC positively confirms chunk exhaustion.
 * - If maxPagesPerChunk is reached before exhaustion, preserves the checkpoint, keeps status
 *   in BACKFILLING (NEVER transitions to RUNNING), and returns { completed: false, incompleteChunk }.
 */
export async function backfillStreamRange(
  pool: Pool,
  rpcManager: FailoverRpcManager,
  params: BackfillStreamParams,
): Promise<BackfillStreamResult> {
  if (params.toLedger < params.fromLedger) {
    throw new InvariantViolationError('toLedger must be >= fromLedger');
  }
  if (params.chunkLedgers <= 0n || params.chunkLedgers > 10_000n) {
    throw new InvariantViolationError('chunkLedgers must be within [1, 10000]');
  }
  const pageLimit = parseStrictSafeInt(params.pageLimit, 'pageLimit', 1, 1_000);
  const maxPagesPerChunk = parseStrictSafeInt(
    params.maxPagesPerChunk,
    'maxPagesPerChunk',
    1,
    500,
  );

  const lockKey = deriveStreamLockKey(
    params.stream.vaultId,
    params.stream.streamKind,
    params.stream.targetContractId,
  );
  const filter = buildFilterForStream(params.stream);

  const lockRes = await withTryAdvisoryLock(pool, lockKey, async (lockClient) => {
    let checkpoint = await ensureStreamCheckpoint(
      lockClient,
      params.stream,
      rpcManager.defaultProviderId,
    );

    if (params.filterResetAuth) {
      checkpoint = await authorizeAuditedFilterReset(lockClient, {
        stream: params.stream,
        operatorId: params.filterResetAuth.operatorId,
        reason: params.filterResetAuth.reason,
        fromLedger: params.fromLedger,
        toLedger: params.toLedger,
      });
    } else {
      if (checkpoint.filterFingerprint !== params.stream.expectedFilterFingerprint) {
        throw new InvariantViolationError(
          'Filter fingerprint mismatch during backfill; pass explicit audited --allow-filter-reset authorization',
        );
      }
      if (checkpoint.status !== 'BACKFILLING') {
        checkpoint = await transitionCheckpointStatus(
          lockClient,
          params.stream,
          checkpoint.status,
          'BACKFILLING',
        );
      }
    }

    const { provider, health } = await rpcManager.selectHealthyProvider();
    if (params.fromLedger < health.oldestLedger) {
      throw new RpcHistoryUnavailableError(
        provider.providerId,
        `Backfill fromLedger (${params.fromLedger.toString(10)}) < provider oldestLedger (${health.oldestLedger.toString(10)}); use an archival RPC provider`,
      );
    }

    let chunksProcessed = 0;
    let pagesProcessed = 0;
    let insertedEvents = 0;
    let duplicateEvents = 0;
    let insertedDeposits = 0;

    let chunkStart: bigint = params.fromLedger;
    const inclusiveEnd: bigint = params.toLedger;

    while (chunkStart <= inclusiveEnd) {
      const chunkEndInclusive =
        chunkStart + params.chunkLedgers - 1n < inclusiveEnd
          ? chunkStart + params.chunkLedgers - 1n
          : inclusiveEnd;
      const chunkEndExclusive = parseLedgerSeq(chunkEndInclusive + 1n);

      let pageCursor: string | null = null;
      let chunkExhausted = false;
      let pagesInChunk = 0;

      for (let page = 0; page < maxPagesPerChunk; page += 1) {
        const request: GetEventsRequest =
          pageCursor !== null
            ? { filters: [filter], cursor: pageCursor, limit: pageLimit }
            : {
                filters: [filter],
                startLedger: parseLedgerSeq(chunkStart),
                endLedger: chunkEndExclusive,
                limit: pageLimit,
              };

        const rpcResp = await rpcManager.getEventsFromProvider(provider, request);
        const { decoded, rawPayloadsByEventId } = decodePageOrThrow(params.stream, rpcResp.events);

        const pagePlan: PageIngestionPlan<DecodedChainEvent> = planPageIngestion({
          events: decoded,
          seenEventIds: new Set(),
          previousCheckpoint: {
            lastCursor: pageCursor,
            lastProcessedLedger: checkpoint.lastProcessedLedger,
            lastEventId: checkpoint.lastEventId,
          },
          responseCursor: rpcResp.cursor,
          responseLatestLedger: rpcResp.latestLedger,
          endLedger: chunkEndExclusive,
        });

        // Never regress persisted lastProcessedLedger or lastEventId while backfilling earlier ledgers (F-09)
        const nextLedger =
          pagePlan.nextCheckpoint.lastProcessedLedger > checkpoint.lastProcessedLedger
            ? pagePlan.nextCheckpoint.lastProcessedLedger
            : checkpoint.lastProcessedLedger;
        const tailEvent = pagePlan.accepted[pagePlan.accepted.length - 1] ?? null;
        const tailAdvancesCheckpointEvent =
          tailEvent !== null &&
          (tailEvent.ledger > checkpoint.lastProcessedLedger ||
            (tailEvent.ledger === checkpoint.lastProcessedLedger &&
              (checkpoint.lastEventId === null || tailEvent.eventId > checkpoint.lastEventId)));
        const nextEventId = tailAdvancesCheckpointEvent
          ? tailEvent.eventId
          : checkpoint.lastEventId;

        // Clear persisted cursor during backfill so live polling resumes cleanly from startLedger
        const commitRes = await commitIndexedPage(lockClient, {
          stream: params.stream,
          expectedCheckpoint: checkpoint,
          rpcProviderId: provider.providerId,
          events: pagePlan.accepted,
          rawPayloadsByEventId,
          nextCursor: null,
          nextProcessedLedger: nextLedger,
          nextEventId,
          observedChainLedger: rpcResp.latestLedger,
          allowedCheckpointStatuses: ['BACKFILLING'],
        });

        checkpoint = commitRes.updatedCheckpoint;
        pagesProcessed += 1;
        pagesInChunk += 1;
        insertedEvents += commitRes.insertedEventCount;
        duplicateEvents += commitRes.duplicateEventCount + pagePlan.duplicates.length;
        insertedDeposits += commitRes.insertedDepositCount;

        // F-01: Positively confirm chunk exhaustion before ever allowing chunkStart to advance.
        // An exact page-boundary full page (events.length === pageLimit && !truncatedByEndLedger)
        // does NOT confirm exhaustion until a subsequent page returns < pageLimit or hits endLedger.
        if (
          pagePlan.truncatedByEndLedger ||
          rpcResp.events.length === 0 ||
          rpcResp.events.length < pageLimit
        ) {
          chunkExhausted = true;
          break;
        }

        const nextPageCursor: string | null = pagePlan.nextCheckpoint.lastCursor;
        if (nextPageCursor === null || nextPageCursor === pageCursor) {
          throw new RpcProtocolError(
            provider.providerId,
            `Backfill RPC returned non-advancing cursor on full page in chunk [${chunkStart.toString(10)}, ${chunkEndInclusive.toString(10)}]`,
          );
        }
        pageCursor = nextPageCursor;
      }

      if (!chunkExhausted) {
        // F-01: Do NOT advance chunkStart and do NOT transition stream to RUNNING.
        const reason = `Reached maxPagesPerChunk (${maxPagesPerChunk}) before RPC confirmed exhaustion for chunk [${chunkStart.toString(10)}, ${chunkEndInclusive.toString(10)}]; re-run backfill with smaller --chunk-ledgers or larger --max-pages`;
        params.logger?.error(
          {
            vaultId: params.stream.vaultId,
            streamKind: params.stream.streamKind,
            targetContractId: params.stream.targetContractId,
            chunkStart: chunkStart.toString(10),
            chunkEndInclusive: chunkEndInclusive.toString(10),
            pagesInChunk,
            maxPagesPerChunk,
          },
          reason,
        );
        return {
          completed: false,
          chunksProcessed,
          pagesProcessed,
          insertedEvents,
          duplicateEvents,
          insertedDeposits,
          incompleteChunk: {
            chunkStart: parseLedgerSeq(chunkStart),
            chunkEndInclusive: parseLedgerSeq(chunkEndInclusive),
            pagesProcessedInChunk: pagesInChunk,
            reason,
          },
          finalCheckpoint: checkpoint,
        };
      }

      chunksProcessed += 1;
      chunkStart = chunkEndInclusive + 1n;
    }

    // Transition cleanly back to RUNNING ONLY after every chunk positively confirmed exhaustion
    checkpoint = await transitionCheckpointStatus(
      lockClient,
      params.stream,
      'BACKFILLING',
      'RUNNING',
    );

    return {
      completed: true,
      chunksProcessed,
      pagesProcessed,
      insertedEvents,
      duplicateEvents,
      insertedDeposits,
      finalCheckpoint: checkpoint,
    };
  });

  if (!lockRes.acquired || !lockRes.result) {
    throw new InvariantViolationError(
      'Unable to acquire stream advisory lock for backfill; stop live indexer or retry',
    );
  }
  return lockRes.result;
}
