import assert from 'node:assert/strict';
import * as StellarSdk from '@stellar/stellar-sdk';

const {
  Address,
  Asset,
  Contract,
  Keypair,
  Memo,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} = StellarSdk;

console.log('Node runtime:', process.version);
console.log('SDK StrKey muxed methods:', Object.getOwnPropertyNames(StrKey).filter((k) => k.toLowerCase().includes('muxed')));
console.log('SDK Address methods:', Object.getOwnPropertyNames(Address).filter((k) => k.toLowerCase().includes('muxed') || k.toLowerCase().includes('contract')));
console.log('SDK Address prototype methods:', Object.getOwnPropertyNames(Address.prototype));

// 1. Verify official Testnet native XLM SAC ID derivation
const testnetXlmSac = Asset.native().contractId(Networks.TESTNET);
assert.equal(
  testnetXlmSac,
  'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
  'Derived Testnet native XLM SAC ID must match official Stellar Testnet ID',
);
console.log('Verified Testnet native XLM SAC:', testnetXlmSac);

// 2. Verify XDR SCAddressType includes SC_ADDRESS_TYPE_MUXED_CONTRACT (CAP-84)
const muxedContractType = typeof xdr.ScAddressType.scAddressTypeMuxedContract === 'function'
  ? xdr.ScAddressType.scAddressTypeMuxedContract()
  : xdr.ScAddressType.scAddressTypeMuxedContract;
assert.ok(muxedContractType, 'xdr.ScAddressType.scAddressTypeMuxedContract must exist in Protocol 30 SDK');
assert.equal(muxedContractType.value, 5);
console.log('Verified XDR ScAddressType.scAddressTypeMuxedContract.value =', muxedContractType.value);

// 3. Verify W-address StrKey encode / validate / decode round-trip with u64 > 2^53
const testCustomerId = 9007199254740993n; // Number.MAX_SAFE_INTEGER + 2
const rawContractId = StrKey.decodeContract(testnetXlmSac);
const idBuf = Buffer.alloc(8);
idBuf.writeBigUInt64BE(testCustomerId, 0);
const muxedPayload = Buffer.concat([rawContractId, idBuf]);

const wAddress = StrKey.encodeMuxedContract(muxedPayload);
assert.ok(wAddress.startsWith('W'), 'Encoded muxed contract must start with W');
assert.equal(wAddress.length, 69, 'Encoded W-address must be 69 characters');
assert.equal(StrKey.isValidMuxedContract(wAddress), true, 'StrKey.isValidMuxedContract must return true');

const decodedPayload = StrKey.decodeMuxedContract(wAddress);
assert.equal(decodedPayload.length, 40, 'Decoded muxed contract payload must be 40 bytes');
const decodedContract = StrKey.encodeContract(decodedPayload.subarray(0, 32));
const decodedCustomerId = new DataView(
  decodedPayload.buffer,
  decodedPayload.byteOffset,
  decodedPayload.byteLength,
).getBigUint64(32, false);
assert.equal(decodedContract, testnetXlmSac);
assert.equal(decodedCustomerId, testCustomerId);
console.log('Verified StrKey W-address round-trip:', {
  wAddress,
  decodedContract,
  decodedCustomerId: decodedCustomerId.toString(),
  decodedType: decodedPayload.constructor.name,
});

// 4. Verify Address -> ScVal -> XDR -> Address round-trip for W-address
const addrObj = Address.fromString(wAddress);
const scVal = addrObj.toScVal();
const roundTripXdr = xdr.ScVal.fromXDR(scVal.toXDR('base64'), 'base64');
const roundTripAddr = Address.fromScVal(roundTripXdr);
assert.equal(roundTripAddr.toString(), wAddress);
assert.equal(scValToNative(roundTripXdr), wAddress);
console.log('Verified Address/ScVal/XDR round-trip:', roundTripAddr.toString());

// 5. Verify core transaction & RPC primitives exist
assert.equal(typeof Contract, 'function');
assert.equal(typeof Keypair.random, 'function');
assert.equal(typeof Memo.none, 'function');
assert.equal(typeof Operation.createStellarAssetContract, 'function');
assert.equal(typeof TransactionBuilder, 'function');
assert.equal(typeof nativeToScVal, 'function');
const server = new rpc.Server('https://soroban-testnet.stellar.org');
assert.equal(typeof server.getHealth, 'function');
assert.equal(typeof server.getEvents, 'function');
console.log('Verified rpc.Server and transaction builder exports.');

console.log('SMOKE TEST PASSED');
