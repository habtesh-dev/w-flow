import assert from 'node:assert/strict';
import test from 'node:test';
import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import {
  DepositIngestionState,
  MAX_U64,
  buildSacTransferFilter,
  decodeSacTransferEvent,
  decodeWAddress,
  encodeWAddress,
  getOfficialTestnetSacIds,
  pollSacDeposits,
} from './lib/wflow-poc.mjs';

const { xlmSac, usdcSac } = getOfficialTestnetSacIds();

function makeTransferEvent({ id, ledger, contractId, from, to, asset, amount, toMuxedId = null }) {
  const topic = [
    xdr.ScVal.scvSymbol('transfer'),
    Address.fromString(from).toScVal(),
    Address.fromString(to).toScVal(),
  ];
  if (asset !== null) {
    topic.push(xdr.ScVal.scvString(asset));
  }

  const value =
    toMuxedId !== null
      ? xdr.ScVal.scvMap([
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol('amount'),
            val: nativeToScVal(amount, { type: 'i128' }),
          }),
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol('to_muxed_id'),
            val: nativeToScVal(toMuxedId, { type: 'u64' }),
          }),
        ])
      : nativeToScVal(amount, { type: 'i128' });

  return {
    id,
    pagingToken: id,
    ledger,
    ledgerClosedAt: '2026-12-15T08:00:00Z',
    txHash: 'a'.repeat(64),
    contractId,
    topic,
    value,
  };
}

test('official Testnet SAC contract IDs match deterministic Stellar derivation', () => {
  assert.equal(xlmSac, 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');
  assert.equal(usdcSac, 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA');
});

test('W-address encode/decode round-trip preserves u64 boundary values including > 2^53', () => {
  const customerIds = [0n, 1n, 42n, 9007199254740993n, MAX_U64];
  for (const id of customerIds) {
    const wAddr = encodeWAddress(usdcSac, id);
    assert.ok(wAddr.startsWith('W'));
    assert.equal(wAddr.length, 69);
    const decoded = decodeWAddress(wAddr);
    assert.equal(decoded.baseContractId, usdcSac);
    assert.equal(decoded.customerId, id);
  }
});

test('W-address encoding rejects unsafe JS numbers and invalid addresses', () => {
  assert.throws(() => encodeWAddress(usdcSac, Number.MAX_SAFE_INTEGER + 1), RangeError);
  assert.throws(() => encodeWAddress(usdcSac, -1n), RangeError);
  assert.throws(() => encodeWAddress(usdcSac, MAX_U64 + 1n), RangeError);
  assert.throws(() => encodeWAddress('NOT_A_CONTRACT', 1n), /Invalid base C-address/);
  assert.throws(() => decodeWAddress(usdcSac), /Invalid W-address/);
});

test('buildSacTransferFilter includes 4th-segment wildcard for SAC asset topic', () => {
  const filter = buildSacTransferFilter({
    sacContractId: xlmSac,
    targetBaseContractId: usdcSac,
  });
  assert.equal(filter.type, 'contract');
  assert.deepEqual(filter.contractIds, [xlmSac]);
  assert.equal(filter.topics[0].length, 4);
  assert.equal(filter.topics[0][1], '*');
  assert.equal(filter.topics[0][3], '**');
});

test('decodeSacTransferEvent decodes muxed ScMap, bare i128, and rejects spoofed contract IDs', () => {
  const sender = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
  const customerId = 9007199254740993n;

  const muxedEvent = makeTransferEvent({
    id: '0000100-0000000001',
    ledger: 100,
    contractId: xlmSac,
    from: sender,
    to: usdcSac,
    asset: 'native',
    amount: 10_000_000n,
    toMuxedId: customerId,
  });

  const decodedMuxed = decodeSacTransferEvent(muxedEvent, {
    allowedSacContractIds: new Set([xlmSac]),
    expectedBaseContractId: usdcSac,
  });
  assert.equal(decodedMuxed.isMuxed, true);
  assert.equal(decodedMuxed.toMuxedId, customerId);
  assert.equal(decodedMuxed.amount, 10_000_000n);
  assert.equal(decodedMuxed.asset, 'native');

  const plainEvent = makeTransferEvent({
    id: '0000101-0000000001',
    ledger: 101,
    contractId: xlmSac,
    from: sender,
    to: usdcSac,
    asset: 'native',
    amount: 5_000_000n,
    toMuxedId: null,
  });

  const decodedPlain = decodeSacTransferEvent(plainEvent, {
    allowedSacContractIds: new Set([xlmSac]),
    expectedBaseContractId: usdcSac,
  });
  assert.equal(decodedPlain.isMuxed, false);
  assert.equal(decodedPlain.toMuxedId, null);
  assert.equal(decodedPlain.amount, 5_000_000n);

  const spoofedEvent = makeTransferEvent({
    id: '0000102-0000000001',
    ledger: 102,
    contractId: usdcSac, // not in allowedSacContractIds ([xlmSac])
    from: sender,
    to: usdcSac,
    asset: 'native',
    amount: 999_000_000n,
    toMuxedId: customerId,
  });

  assert.throws(
    () =>
      decodeSacTransferEvent(spoofedEvent, {
        allowedSacContractIds: new Set([xlmSac]),
        expectedBaseContractId: usdcSac,
      }),
    /non-allowlisted contract/,
  );
});

test('DepositIngestionState suppresses duplicate event IDs and pollSacDeposits enforces retention guard + cursor recovery', async () => {
  const sender = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
  const ev1 = makeTransferEvent({
    id: '0001000-0000000001',
    ledger: 1000,
    contractId: xlmSac,
    from: sender,
    to: usdcSac,
    asset: 'native',
    amount: 10_000_000n,
    toMuxedId: 101n,
  });
  const ev2 = makeTransferEvent({
    id: '0001001-0000000001',
    ledger: 1001,
    contractId: xlmSac,
    from: sender,
    to: usdcSac,
    asset: 'native',
    amount: 20_000_000n,
    toMuxedId: 202n,
  });
  const ev3OutOfRange = makeTransferEvent({
    id: '0001005-0000000001',
    ledger: 1005,
    contractId: xlmSac,
    from: sender,
    to: usdcSac,
    asset: 'native',
    amount: 30_000_000n,
    toMuxedId: 303n,
  });

  const allEvents = [ev1, ev2, ev3OutOfRange];
  const requests = [];
  const inMemoryServer = {
    async getHealth() {
      return { status: 'healthy', oldestLedger: 900, latestLedger: 1010 };
    },
    async getEvents(req) {
      requests.push(req);
      let slice = allEvents;
      if (req.cursor) {
        assert.equal(req.startLedger, undefined, 'cursor and startLedger are mutually exclusive');
        assert.equal(req.endLedger, undefined, 'cursor and endLedger are mutually exclusive');
        const idx = allEvents.findIndex((e) => e.pagingToken === req.cursor);
        slice = idx >= 0 ? allEvents.slice(idx + 1) : [];
      } else {
        slice = allEvents.filter((e) => e.ledger >= req.startLedger);
      }
      const page = slice.slice(0, req.limit);
      return { events: page, cursor: page.at(-1)?.pagingToken ?? req.cursor };
    },
  };

  const state = new DepositIngestionState({
    allowedSacContractIds: [xlmSac],
    expectedBaseContractId: usdcSac,
  });
  const filter = buildSacTransferFilter({ sacContractId: xlmSac, targetBaseContractId: usdcSac });

  // Page 1 only (simulate worker crash after first event)
  await pollSacDeposits(inMemoryServer, {
    filter,
    state,
    startLedger: 1000,
    endLedger: 1005,
    limit: 1,
    maxPages: 1,
    useSavedCursor: false,
  });
  assert.equal(state.deposits.length, 1);
  assert.equal(state.lastCursor, ev1.id);

  // Duplicate delivery check (re-polling from startLedger=1000)
  await pollSacDeposits(inMemoryServer, {
    filter,
    state,
    startLedger: 1000,
    endLedger: 1005,
    limit: 1,
    maxPages: 1,
    useSavedCursor: false,
  });
  assert.equal(state.deposits.length, 1);
  assert.equal(state.duplicateEventIds.length, 1);

  // Cursor recovery check: resumes from ev1.id, ingests ev2, stops cleanly at endLedger=1005 (ignoring ev3)
  await pollSacDeposits(inMemoryServer, {
    filter,
    state,
    endLedger: 1005,
    limit: 1,
    maxPages: 5,
    useSavedCursor: true,
  });
  assert.equal(state.deposits.length, 2);
  assert.equal(state.deposits[1].toMuxedId, 202n);
  assert.equal(requests.some((r) => r.cursor === ev1.id), true);

  // Retention gap fail-closed check
  await assert.rejects(
    () =>
      pollSacDeposits(inMemoryServer, {
        filter,
        state,
        startLedger: 850,
        limit: 1,
        useSavedCursor: false,
      }),
    /Retention gap detected/,
  );
});
