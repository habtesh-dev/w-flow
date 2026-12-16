import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type DecodedSacMintEvent,
  type DecodedSacTransferEvent,
  attributeIncomingSacEvent,
  parseAccountAddress,
  parseContractId,
  parseHexSha256,
  parseLedgerSeq,
  parsePositiveI128,
  parseU64,
  toDepositDto,
  validateEventId,
} from '../src/index.js';

const VAULT_C = parseContractId('CABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34HS3K');
const SAC_C = parseContractId('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');
const SENDER_G = parseAccountAddress('GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7');
const TX_HASH = parseHexSha256('6cbcb04825107370c8e8b0a123456789abcdef0123456789abcdef01dea52672');
const TESTNET = 'Test SDF Network ; September 2015';
const VAULT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function makeTransfer(overrides: Partial<DecodedSacTransferEvent> = {}): DecodedSacTransferEvent {
  return {
    streamKind: 'SAC_TOKEN',
    eventType: 'transfer',
    eventId: validateEventId('0026885649164509184-0000000000'),
    pagingToken: '0026885649164509184-0000000000',
    ledger: parseLedgerSeq('6259803'),
    ledgerClosedAt: '2026-12-16T08:00:00Z',
    txHash: TX_HASH,
    contractId: SAC_C,
    from: SENDER_G,
    to: VAULT_C,
    assetDescriptor: 'native',
    amount: parsePositiveI128('10000000'),
    toMuxedId: parseU64('9007199254740999'),
    isMuxed: true,
    isSelfTransfer: false,
    ...overrides,
  };
}

describe('packages/core deposit attribution & quarantine routing', () => {
  const activeLookup = (id: bigint) =>
    id === 9007199254740999n
      ? { id: 'addr-active', customerId: 'cust-1', status: 'ACTIVE' as const }
      : id === 42n
        ? { id: 'addr-disabled', customerId: 'cust-2', status: 'DISABLED' as const }
        : null;

  it('attributes ACTIVE muxed transfer to ATTRIBUTED / CONFIRMED and serializes DTO with decimal strings', () => {
    const out = attributeIncomingSacEvent({
      event: makeTransfer(),
      networkPassphrase: TESTNET,
      vaultId: VAULT_ID,
      lookupDepositAddress: activeLookup,
    });
    assert.equal(out.kind, 'DEPOSIT');
    assert.equal(out.deposit.classification, 'ATTRIBUTED');
    assert.equal(out.deposit.status, 'CONFIRMED');
    assert.equal(out.deposit.customerId, 'cust-1');
    assert.equal(out.deposit.depositAddressId, 'addr-active');

    const dto = toDepositDto(out.deposit);
    assert.equal(dto.toMuxedId, '9007199254740999');
    assert.equal(dto.amountStroops, '10000000');
    assert.equal(dto.ledger, '6259803');
  });

  it('quarantines disabled-address, bare-i128, unknown-ID (including 0n), and CAP-67 mint transfers', () => {
    const disabled = attributeIncomingSacEvent({
      event: makeTransfer({ toMuxedId: parseU64('42') }),
      networkPassphrase: TESTNET,
      vaultId: VAULT_ID,
      lookupDepositAddress: activeLookup,
    });
    assert.equal(disabled.kind, 'DEPOSIT');
    assert.equal(disabled.deposit.classification, 'DISABLED_ADDRESS_DEPOSIT');
    assert.equal(disabled.deposit.status, 'QUARANTINED');
    assert.equal(disabled.deposit.customerId, 'cust-2');

    const bare = attributeIncomingSacEvent({
      event: makeTransfer({ toMuxedId: null, isMuxed: false }),
      networkPassphrase: TESTNET,
      vaultId: VAULT_ID,
      lookupDepositAddress: activeLookup,
    });
    assert.equal(bare.kind, 'DEPOSIT');
    assert.equal(bare.deposit.classification, 'UNATTRIBUTED_NO_MUXED_ID');
    assert.equal(bare.deposit.status, 'QUARANTINED');

    const unknownZero = attributeIncomingSacEvent({
      event: makeTransfer({ toMuxedId: parseU64('0') }),
      networkPassphrase: TESTNET,
      vaultId: VAULT_ID,
      lookupDepositAddress: activeLookup,
    });
    assert.equal(unknownZero.kind, 'DEPOSIT');
    assert.equal(unknownZero.deposit.classification, 'UNATTRIBUTED_UNKNOWN_ID');
    assert.equal(unknownZero.deposit.status, 'QUARANTINED');
    assert.equal(unknownZero.deposit.toMuxedId, 0n);

    const mintEvent: DecodedSacMintEvent = {
      streamKind: 'SAC_TOKEN',
      eventType: 'mint',
      eventId: validateEventId('0026885649164509185-0000000000'),
      pagingToken: '0026885649164509185-0000000000',
      ledger: parseLedgerSeq('6259804'),
      ledgerClosedAt: '2026-12-16T08:00:05Z',
      txHash: TX_HASH,
      contractId: SAC_C,
      to: VAULT_C,
      assetDescriptor: 'native',
      amount: parsePositiveI128('5000000'),
      toMuxedId: parseU64('9007199254740999'),
      isMuxed: true,
    };
    const mintOut = attributeIncomingSacEvent({
      event: mintEvent,
      networkPassphrase: TESTNET,
      vaultId: VAULT_ID,
      lookupDepositAddress: activeLookup,
    });
    assert.equal(mintOut.kind, 'DEPOSIT');
    assert.equal(mintOut.deposit.classification, 'OTHER_INCOMING_CREDIT');
    assert.equal(mintOut.deposit.status, 'QUARANTINED');
    assert.equal(mintOut.deposit.toMuxedId, 9007199254740999n);
  });

  it('ignores vault self-transfers instead of creating a customer deposit', () => {
    const out = attributeIncomingSacEvent({
      event: makeTransfer({ from: VAULT_C, isSelfTransfer: true }),
      networkPassphrase: TESTNET,
      vaultId: VAULT_ID,
      lookupDepositAddress: activeLookup,
    });
    assert.equal(out.kind, 'SELF_TRANSFER_IGNORED');
  });
});
