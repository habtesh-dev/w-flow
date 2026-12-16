import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import {
  EventDecodeError,
  MAX_I128,
  MAX_U64,
  type RawRpcEventInput,
  buildSacTokenEventFilter,
  buildVaultContractEventFilter,
  decodeSacEvent,
  decodeVaultContractEvent,
  parseContractId,
} from '../src/index.js';

const VAULT_C = parseContractId('CABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34HS3K');
const SAC_C = parseContractId('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');
const OTHER_C = parseContractId('CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA');
const SENDER_G = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
const TX_HASH = '6cbcb04825107370c8e8b0a123456789abcdef0123456789abcdef01dea52672';
const SWEEP_ID_HEX = 'aa'.repeat(32);

function muxedMapScVal(amount: bigint, toMuxedId: bigint): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('amount'),
      val: nativeToScVal(amount, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('to_muxed_id'),
      val: nativeToScVal(toMuxedId, { type: 'u64' }),
    }),
  ]);
}

function baseRawEvent(contractId: string, topic: xdr.ScVal[], value: xdr.ScVal): RawRpcEventInput {
  return {
    id: '0026885649164509184-0000000000',
    pagingToken: '0026885649164509184-0000000000',
    ledger: 6259803,
    ledgerClosedAt: '2026-12-16T08:00:00Z',
    txHash: TX_HASH,
    contractId,
    topic: topic.map((t) => t.toXDR('base64')),
    value: value.toXDR('base64'),
  };
}

describe('packages/core Protocol 30 SAC & WFlowVault event filters and strict decoders', () => {
  it('builds exact Protocol 30 RPC filters respecting 5-filter/5-topic limits', () => {
    const sacFilter = buildSacTokenEventFilter({ sacContractId: SAC_C, vaultContractId: VAULT_C });
    assert.equal(sacFilter.contractIds.length, 1);
    assert.equal(sacFilter.topics.length, 3);
    assert.equal(sacFilter.topics[0]?.length, 4); // transfer
    assert.equal(sacFilter.topics[1]?.length, 3); // CAP-67 mint
    assert.equal(sacFilter.topics[2]?.length, 3); // CAP-67 clawback

    const vaultFilter = buildVaultContractEventFilter({ vaultContractId: VAULT_C });
    assert.equal(vaultFilter.contractIds.length, 1);
    assert.equal(vaultFilter.topics.length, 3);
    assert.equal(vaultFilter.topics[0]?.length, 3); // wflow_sweep
    assert.equal(vaultFilter.topics[1]?.length, 3); // wflow_rescue
    assert.equal(vaultFilter.topics[2]?.length, 1); // 1-topic wflow_pause!
  });

  it('decodes 4-topic muxed & bare SAC transfer events and flags self-transfers', () => {
    const muxedRaw = baseRawEvent(
      SAC_C,
      [
        xdr.ScVal.scvSymbol('transfer'),
        Address.fromString(SENDER_G).toScVal(),
        Address.fromString(VAULT_C).toScVal(),
        xdr.ScVal.scvString('native'),
      ],
      muxedMapScVal(25_000_000n, MAX_U64),
    );
    const muxed = decodeSacEvent(muxedRaw, {
      expectedSacContractId: SAC_C,
      expectedVaultContractId: VAULT_C,
      expectedAssetDescriptor: 'native',
    });
    assert.equal(muxed.eventType, 'transfer');
    assert.equal(muxed.amount, 25_000_000n);
    assert.equal(muxed.toMuxedId, MAX_U64);
    assert.equal(muxed.isMuxed, true);
    assert.equal(muxed.isSelfTransfer, false);

    const bareRaw = baseRawEvent(
      SAC_C,
      [
        xdr.ScVal.scvSymbol('transfer'),
        Address.fromString(VAULT_C).toScVal(),
        Address.fromString(VAULT_C).toScVal(),
        xdr.ScVal.scvString('native'),
      ],
      nativeToScVal(MAX_I128, { type: 'i128' }),
    );
    const selfTx = decodeSacEvent(bareRaw, {
      expectedSacContractId: SAC_C,
      expectedVaultContractId: VAULT_C,
      expectedAssetDescriptor: 'native',
    });
    assert.equal(selfTx.eventType, 'transfer');
    assert.equal(selfTx.isMuxed, false);
    assert.equal(selfTx.toMuxedId, null);
    assert.equal(selfTx.amount, MAX_I128);
    assert.equal(selfTx.isSelfTransfer, true);
  });

  it('decodes CAP-67 3-topic SAC mint (bare & muxed) and clawback events', () => {
    const mintMuxed = decodeSacEvent(
      baseRawEvent(
        SAC_C,
        [
          xdr.ScVal.scvSymbol('mint'),
          Address.fromString(VAULT_C).toScVal(),
          xdr.ScVal.scvString('native'),
        ],
        muxedMapScVal(10_000n, 9007199254740999n),
      ),
      {
        expectedSacContractId: SAC_C,
        expectedVaultContractId: VAULT_C,
        expectedAssetDescriptor: 'native',
      },
    );
    assert.equal(mintMuxed.eventType, 'mint');
    assert.equal(mintMuxed.amount, 10_000n);
    assert.equal(mintMuxed.toMuxedId, 9007199254740999n);
    assert.equal(mintMuxed.isMuxed, true);

    const clawback = decodeSacEvent(
      baseRawEvent(
        SAC_C,
        [
          xdr.ScVal.scvSymbol('clawback'),
          Address.fromString(VAULT_C).toScVal(),
          xdr.ScVal.scvString('native'),
        ],
        nativeToScVal(5_000n, { type: 'i128' }),
      ),
      {
        expectedSacContractId: SAC_C,
        expectedVaultContractId: VAULT_C,
        expectedAssetDescriptor: 'native',
      },
    );
    assert.equal(clawback.eventType, 'clawback');
    assert.equal(clawback.from, VAULT_C);
    assert.equal(clawback.amount, 5_000n);
  });

  it('decodes WFlowVault wflow_sweep, wflow_rescue, and 1-topic wflow_pause events', () => {
    const sweepVal = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('amount'), val: nativeToScVal(25_000_000n, { type: 'i128' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('ledger'), val: nativeToScVal(6259810, { type: 'u32' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('nonce'), val: nativeToScVal(9007199254740999n, { type: 'u64' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('sweep_id'), val: xdr.ScVal.scvBytes(Buffer.from(SWEEP_ID_HEX, 'hex')) }),
    ]);

    for (const evType of ['wflow_sweep', 'wflow_rescue'] as const) {
      const decoded = decodeVaultContractEvent(
        baseRawEvent(
          VAULT_C,
          [
            xdr.ScVal.scvSymbol(evType),
            Address.fromString(SAC_C).toScVal(),
            Address.fromString(SENDER_G).toScVal(),
          ],
          sweepVal,
        ),
        { expectedVaultContractId: VAULT_C },
      );
      assert.equal(decoded.eventType, evType);
      assert.equal(decoded.token, SAC_C);
      assert.equal(decoded.destination, SENDER_G);
      assert.equal(decoded.sweepId, SWEEP_ID_HEX);
      assert.equal(decoded.amount, 25_000_000n);
      assert.equal(decoded.nonce, 9007199254740999n);
      assert.equal(decoded.eventLedgerField, 6259810n);
    }

    const pauseVal = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('caller'), val: Address.fromString(SENDER_G).toScVal() }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('ledger'), val: nativeToScVal(6259812, { type: 'u32' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('paused'), val: xdr.ScVal.scvBool(true) }),
    ]);
    const pause = decodeVaultContractEvent(
      baseRawEvent(VAULT_C, [xdr.ScVal.scvSymbol('wflow_pause')], pauseVal),
      { expectedVaultContractId: VAULT_C },
    );
    assert.equal(pause.eventType, 'wflow_pause');
    assert.equal(pause.caller, SENDER_G);
    assert.equal(pause.paused, true);
    assert.equal(pause.eventLedgerField, 6259812n);
  });

  it('throws EventDecodeError on spoofed contract, wrong asset, bad topic count, zero amount, or corrupt XDR', () => {
    const ctx = {
      expectedSacContractId: SAC_C,
      expectedVaultContractId: VAULT_C,
      expectedAssetDescriptor: 'native',
    };

    // Spoofed SAC contract
    assert.throws(
      () =>
        decodeSacEvent(
          baseRawEvent(
            OTHER_C,
            [
              xdr.ScVal.scvSymbol('transfer'),
              Address.fromString(SENDER_G).toScVal(),
              Address.fromString(VAULT_C).toScVal(),
              xdr.ScVal.scvString('native'),
            ],
            nativeToScVal(100n, { type: 'i128' }),
          ),
          ctx,
        ),
      EventDecodeError,
    );

    // Wrong asset descriptor
    assert.throws(
      () =>
        decodeSacEvent(
          baseRawEvent(
            SAC_C,
            [
              xdr.ScVal.scvSymbol('transfer'),
              Address.fromString(SENDER_G).toScVal(),
              Address.fromString(VAULT_C).toScVal(),
              xdr.ScVal.scvString('USDC:FAKE'),
            ],
            nativeToScVal(100n, { type: 'i128' }),
          ),
          ctx,
        ),
      EventDecodeError,
    );

    // Zero amount rejected
    assert.throws(
      () =>
        decodeSacEvent(
          baseRawEvent(
            SAC_C,
            [
              xdr.ScVal.scvSymbol('transfer'),
              Address.fromString(SENDER_G).toScVal(),
              Address.fromString(VAULT_C).toScVal(),
              xdr.ScVal.scvString('native'),
            ],
            nativeToScVal(0n, { type: 'i128' }),
          ),
          ctx,
        ),
      EventDecodeError,
    );

    // 3-topic transfer rejected (must be 4)
    assert.throws(
      () =>
        decodeSacEvent(
          baseRawEvent(
            SAC_C,
            [
              xdr.ScVal.scvSymbol('transfer'),
              Address.fromString(SENDER_G).toScVal(),
              Address.fromString(VAULT_C).toScVal(),
            ],
            nativeToScVal(100n, { type: 'i128' }),
          ),
          ctx,
        ),
      EventDecodeError,
    );

    // 2-topic wflow_pause rejected (must be 1)
    assert.throws(
      () =>
        decodeVaultContractEvent(
          baseRawEvent(
            VAULT_C,
            [xdr.ScVal.scvSymbol('wflow_pause'), xdr.ScVal.scvSymbol('extra')],
            xdr.ScVal.scvVoid(),
          ),
          { expectedVaultContractId: VAULT_C },
        ),
      EventDecodeError,
    );

    // Corrupt base64 XDR rejected
    assert.throws(
      () =>
        decodeSacEvent(
          {
            id: '1-0',
            ledger: 100,
            ledgerClosedAt: '2026-12-16T08:00:00Z',
            txHash: TX_HASH,
            contractId: SAC_C,
            topic: ['!!!not-xdr!!!'],
            value: '!!!not-xdr!!!',
          },
          ctx,
        ),
      EventDecodeError,
    );
  });
});
