import type { HexSha256 } from './addresses.js';
import { IdempotencyConflictError, InvariantViolationError } from './errors.js';
import { type LedgerSeq, parseLedgerSeq } from './numeric.js';
import type { EventId } from './types.js';

export interface StoredIdempotencyRecord {
  readonly scope: string;
  readonly idempotencyKey: string;
  readonly requestHash: HexSha256;
  readonly responseStatus: number;
  readonly responseBody: unknown;
}

export type IdempotencyDecision =
  | { readonly kind: 'PROCEED_NEW' }
  | { readonly kind: 'REPLAY_CACHED'; readonly record: StoredIdempotencyRecord }
  | { readonly kind: 'CONFLICT'; readonly existingRequestHash: HexSha256 };

export function evaluateIdempotency(
  existing: StoredIdempotencyRecord | null,
  incomingRequestHash: HexSha256,
): IdempotencyDecision {
  if (existing === null) {
    return { kind: 'PROCEED_NEW' };
  }
  if (existing.requestHash === incomingRequestHash) {
    return { kind: 'REPLAY_CACHED', record: existing };
  }
  return { kind: 'CONFLICT', existingRequestHash: existing.requestHash };
}

export function assertIdempotencyOrReplay(
  existing: StoredIdempotencyRecord | null,
  incomingRequestHash: HexSha256,
): StoredIdempotencyRecord | null {
  const decision = evaluateIdempotency(existing, incomingRequestHash);
  if (decision.kind === 'PROCEED_NEW') {
    return null;
  }
  if (decision.kind === 'REPLAY_CACHED') {
    return decision.record;
  }
  throw new IdempotencyConflictError(
    `Idempotency-Key reused with different request payload hash (expected ${decision.existingRequestHash}, got ${incomingRequestHash})`,
    {
      existingRequestHash: decision.existingRequestHash,
      incomingRequestHash,
    },
  );
}

export interface PageEventSummary {
  readonly eventId: EventId;
  readonly pagingToken: string;
  readonly ledger: LedgerSeq;
}

export interface CheckpointSnapshot {
  readonly lastCursor: string | null;
  readonly lastProcessedLedger: LedgerSeq;
  readonly lastEventId: EventId | null;
}

export interface PageIngestionPlan<T extends PageEventSummary> {
  readonly accepted: readonly T[];
  readonly duplicates: readonly T[];
  readonly truncatedByEndLedger: boolean;
  readonly nextCheckpoint: CheckpointSnapshot;
}

/**
 * Pure deterministic page-level deduplication and cursor advancement planner.
 * Implements Architecture Section 3.3 Cases A, B, and C:
 *   - Case A (non-empty page, not truncated): advances lastProcessedLedger to max(prev, lastEvent.ledger)
 *     (NEVER jumps to responseLatestLedger when events exist, avoiding skipping remaining events in that ledger).
 *   - Case B (empty page at tip): advances lastProcessedLedger to max(prev, min(responseLatestLedger, endLedger - 1)).
 *   - Case C (truncated mid-page by client-side endLedger): commits ONLY events < endLedger and keeps
 *     lastCommittedEvent.pagingToken (NEVER responseCursor which points past endLedger).
 */
export function planPageIngestion<T extends PageEventSummary>(params: {
  readonly events: readonly T[];
  readonly seenEventIds: ReadonlySet<string>;
  readonly previousCheckpoint: CheckpointSnapshot;
  readonly responseCursor: string | null;
  readonly responseLatestLedger: LedgerSeq;
  readonly endLedger?: LedgerSeq | null;
}): PageIngestionPlan<T> {
  const {
    events,
    seenEventIds,
    previousCheckpoint,
    responseCursor,
    responseLatestLedger,
    endLedger = null,
  } = params;

  if (endLedger !== null && endLedger === 0n) {
    throw new InvariantViolationError('endLedger cutoff must be >= 1 when specified');
  }

  const accepted: T[] = [];
  const duplicates: T[] = [];
  const localSeen = new Set<string>(seenEventIds);

  let truncatedByEndLedger = false;
  let lastCommittedEvent: T | null = null;

  for (const event of events) {
    if (endLedger !== null && event.ledger >= endLedger) {
      truncatedByEndLedger = true;
      break;
    }

    if (localSeen.has(event.eventId)) {
      duplicates.push(event);
    } else {
      localSeen.add(event.eventId);
      accepted.push(event);
    }
    lastCommittedEvent = event;
  }

  // Case C: mid-page client-side endLedger truncation
  if (truncatedByEndLedger) {
    const cutoffLedger = parseLedgerSeq(endLedger! - 1n);
    const nextLedger =
      cutoffLedger > previousCheckpoint.lastProcessedLedger
        ? cutoffLedger
        : previousCheckpoint.lastProcessedLedger;

    return {
      accepted,
      duplicates,
      truncatedByEndLedger: true,
      nextCheckpoint: {
        lastCursor: lastCommittedEvent?.pagingToken ?? previousCheckpoint.lastCursor,
        lastProcessedLedger: nextLedger,
        lastEventId: lastCommittedEvent?.eventId ?? previousCheckpoint.lastEventId,
      },
    };
  }

  // Case B: empty page (caught up to tip or empty bounded range)
  if (events.length === 0) {
    const boundedLatest =
      endLedger !== null && endLedger - 1n < responseLatestLedger
        ? parseLedgerSeq(endLedger - 1n)
        : responseLatestLedger;
    const nextLedger =
      boundedLatest > previousCheckpoint.lastProcessedLedger
        ? boundedLatest
        : previousCheckpoint.lastProcessedLedger;

    return {
      accepted,
      duplicates,
      truncatedByEndLedger: false,
      nextCheckpoint: {
        lastCursor: responseCursor ?? previousCheckpoint.lastCursor,
        lastProcessedLedger: nextLedger,
        lastEventId: previousCheckpoint.lastEventId,
      },
    };
  }

  // Case A: non-empty page, not truncated
  const tailEvent = lastCommittedEvent!;
  const nextLedger =
    tailEvent.ledger > previousCheckpoint.lastProcessedLedger
      ? tailEvent.ledger
      : previousCheckpoint.lastProcessedLedger;

  return {
    accepted,
    duplicates,
    truncatedByEndLedger: false,
    nextCheckpoint: {
      lastCursor: responseCursor ?? tailEvent.pagingToken,
      lastProcessedLedger: nextLedger,
      lastEventId: tailEvent.eventId,
    },
  };
}
