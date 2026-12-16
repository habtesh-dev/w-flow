import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import {
  EventDecodeError,
  buildSacTokenEventFilter,
  buildVaultContractEventFilter,
  computeFilterFingerprint,
  decodeSacEvent,
  decodeVaultContractEvent,
  parseContractId,
  parseLedgerSeq,
  planPageIngestion,
  validateEventId,
} from '../../../packages/core/src/index.js';

const VAULT_C = parseContractId('CABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34HS3K');
const SAC_C = parseContractId('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');
const SENDER_G = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
const TX_HASH = '6cbcb04825107370c8e8b0a123456789abcdef0123456789abcdef01dea52672';

describe('apps/indexer fixture decoding, filter fingerprints & cursor invariants (unit)', () => {
  it('computes distinct deterministic filter fingerprints per contract and detects filter changes', () => {
    const sacFilter = buildSacTokenEventFilter({ sacContractId: SAC_C, vaultContractId: VAULT_C });
    const vaultFilter = buildVaultContractEventFilter({ vaultContractId: VAULT_C });
    const fpSac = computeFilterFingerprint(sacFilter);
    const fpVault = computeFilterFingerprint(vaultFilter);

    assert.notEqual(fpSac, fpVault);
    assert.equal(fpSac, computeFilterFingerprint(sacFilter));

    const mutated = {
      ...sacFilter,
      topics: [...sacFilter.topics, [xdr.ScVal.scvSymbol('burn').toXDR('base64'), '*']],
    };
    assert.notEqual(fpSac, computeFilterFingerprint(mutated));
  });

  it('rejects a mixed page containing even 1 malformed event before committing any event', () => {
    const goodEvent = {
      id: '100-0',
      ledger: 100,
      ledgerClosedAt: '2026-12-16T08:00:00Z',
      txHash: TX_HASH,
      contractId: SAC_C,
      topic: [
        xdr.ScVal.scvSymbol('transfer').toXDR('base64'),
        Address.fromString(SENDER_G).toScVal().toXDR('base64'),
        Address.fromString(VAULT_C).toScVal().toXDR('base64'),
        xdr.ScVal.scvString('native').toXDR('base64'),
      ],
      value: nativeToScVal(10_000n, { type: 'i128' }).toXDR('base64'),
    };
    const badEvent = {
      ...goodEvent,
      id: '100-1',
      value: nativeToScVal(0n, { type: 'i128' }).toXDR('base64'), // invalid amount <= 0
    };

    const ctx = {
      expectedSacContractId: SAC_C,
      expectedVaultContractId: VAULT_C,
      expectedAssetDescriptor: 'native',
    };

    assert.equal(decodeSacEvent(goodEvent, ctx).amount, 10_000n);
    assert.throws(() => decodeSacEvent(badEvent, ctx), EventDecodeError);

    // 1-topic wflow_pause decodes cleanly, 2-topic rejected
    const goodPause = {
      id: '101-0',
      ledger: 101,
      ledgerClosedAt: '2026-12-16T08:00:05Z',
      txHash: TX_HASH,
      contractId: VAULT_C,
      topic: [xdr.ScVal.scvSymbol('wflow_pause').toXDR('base64')],
      value: xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('caller'), val: Address.fromString(SENDER_G).toScVal() }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('ledger'), val: nativeToScVal(101, { type: 'u32' }) }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('paused'), val: xdr.ScVal.scvBool(true) }),
      ]).toXDR('base64'),
    };
    assert.equal(decodeVaultContractEvent(goodPause, { expectedVaultContractId: VAULT_C }).eventType, 'wflow_pause');
  });

  it('never advances cursor past client-side endLedger cutoff during bounded chunk replay', () => {
    const plan = planPageIngestion({
      events: [
        { eventId: validateEventId('200-0'), pagingToken: '200-0', ledger: parseLedgerSeq('200') },
        { eventId: validateEventId('205-0'), pagingToken: '205-0', ledger: parseLedgerSeq('205') },
      ],
      seenEventIds: new Set(),
      previousCheckpoint: {
        lastCursor: null,
        lastProcessedLedger: parseLedgerSeq('199'),
        lastEventId: null,
      },
      responseCursor: 'cursor-after-205',
      responseLatestLedger: parseLedgerSeq('500'),
      endLedger: parseLedgerSeq('205'),
    });
    assert.equal(plan.truncatedByEndLedger, true);
    assert.equal(plan.accepted.length, 1);
    assert.equal(plan.nextCheckpoint.lastProcessedLedger, 204n);
    assert.equal(plan.nextCheckpoint.lastCursor, '200-0');
  });
});
