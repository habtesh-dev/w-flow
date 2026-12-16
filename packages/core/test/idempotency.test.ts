import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  IdempotencyConflictError,
  assertIdempotencyOrReplay,
  evaluateIdempotency,
  parseHexSha256,
  parseLedgerSeq,
  planPageIngestion,
  validateEventId,
} from '../src/index.js';

const HASH_A = parseHexSha256('aa'.repeat(32));
const HASH_B = parseHexSha256('bb'.repeat(32));

describe('packages/core idempotency & page-level cursor advancement', () => {
  it('distinguishes PROCEED_NEW, REPLAY_CACHED, and CONFLICT on Idempotency-Key reuse', () => {
    assert.equal(evaluateIdempotency(null, HASH_A).kind, 'PROCEED_NEW');
    assert.equal(assertIdempotencyOrReplay(null, HASH_A), null);

    const existing = {
      scope: 'POST:/v1/customers',
      idempotencyKey: 'idem-1',
      requestHash: HASH_A,
      responseStatus: 201,
      responseBody: { customerId: 'c1' },
    };

    const replay = evaluateIdempotency(existing, HASH_A);
    assert.equal(replay.kind, 'REPLAY_CACHED');
    assert.deepEqual(assertIdempotencyOrReplay(existing, HASH_A), existing);

    const conflict = evaluateIdempotency(existing, HASH_B);
    assert.equal(conflict.kind, 'CONFLICT');
    assert.throws(() => assertIdempotencyOrReplay(existing, HASH_B), IdempotencyConflictError);
  });

  it('implements Case A (non-empty page without jumping to latestLedger) & duplicate suppression', () => {
    const ev1 = { eventId: validateEventId('100-0'), pagingToken: '100-0', ledger: parseLedgerSeq('100') };
    const ev2 = { eventId: validateEventId('101-0'), pagingToken: '101-0', ledger: parseLedgerSeq('101') };

    const plan = planPageIngestion({
      events: [ev1, ev1, ev2],
      seenEventIds: new Set(['100-0']),
      previousCheckpoint: {
        lastCursor: '99-0',
        lastProcessedLedger: parseLedgerSeq('99'),
        lastEventId: validateEventId('99-0'),
      },
      responseCursor: 'cursor-101',
      responseLatestLedger: parseLedgerSeq('500'),
    });

    assert.equal(plan.accepted.length, 1);
    assert.equal(plan.accepted[0]?.eventId, '101-0');
    assert.equal(plan.duplicates.length, 2);
    assert.equal(plan.truncatedByEndLedger, false);
    // Crucial Case A invariant: lastProcessedLedger stops at 101 (tailEvent.ledger), NOT 500!
    assert.equal(plan.nextCheckpoint.lastProcessedLedger, 101n);
    assert.equal(plan.nextCheckpoint.lastCursor, 'cursor-101');
    assert.equal(plan.nextCheckpoint.lastEventId, '101-0');
  });

  it('implements Case B (empty page at tip) and Case C (client-side endLedger mid-page truncation)', () => {
    // Case B: empty page caught up to tip
    const emptyPlan = planPageIngestion({
      events: [],
      seenEventIds: new Set(),
      previousCheckpoint: {
        lastCursor: 'cursor-101',
        lastProcessedLedger: parseLedgerSeq('101'),
        lastEventId: validateEventId('101-0'),
      },
      responseCursor: 'cursor-500',
      responseLatestLedger: parseLedgerSeq('500'),
    });
    assert.equal(emptyPlan.accepted.length, 0);
    assert.equal(emptyPlan.nextCheckpoint.lastProcessedLedger, 500n);
    assert.equal(emptyPlan.nextCheckpoint.lastCursor, 'cursor-500');

    // Case C: mid-page truncation by endLedger=102 -> MUST NOT commit ledger 102 or responseCursor!
    const ev101 = { eventId: validateEventId('101-1'), pagingToken: '101-1', ledger: parseLedgerSeq('101') };
    const ev102 = { eventId: validateEventId('102-0'), pagingToken: '102-0', ledger: parseLedgerSeq('102') };

    const truncatedPlan = planPageIngestion({
      events: [ev101, ev102],
      seenEventIds: new Set(),
      previousCheckpoint: {
        lastCursor: '100-0',
        lastProcessedLedger: parseLedgerSeq('100'),
        lastEventId: validateEventId('100-0'),
      },
      responseCursor: 'cursor-past-102',
      responseLatestLedger: parseLedgerSeq('500'),
      endLedger: parseLedgerSeq('102'),
    });

    assert.equal(truncatedPlan.truncatedByEndLedger, true);
    assert.equal(truncatedPlan.accepted.length, 1);
    assert.equal(truncatedPlan.accepted[0]?.eventId, '101-1');
    assert.equal(truncatedPlan.nextCheckpoint.lastProcessedLedger, 101n);
    assert.equal(truncatedPlan.nextCheckpoint.lastCursor, '101-1');
  });
});
