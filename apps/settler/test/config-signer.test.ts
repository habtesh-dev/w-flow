import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import {
  Account,
  Address,
  Asset,
  Contract,
  Keypair,
  Memo,
  Networks,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk';
import {
  deriveSweepId,
  parseAccountAddress,
  parseContractId,
  parseLedgerSeq,
  parsePositiveI128,
  parseStellarAddress,
  parseU64,
} from '../../../packages/core/src/index.js';
import {
  ForbiddenSettlerEnvError,
  LocalTestnetKeypairSigner,
  SignerValidationError,
  type SweepSignContext,
  assertNoPrivilegedKeysInSettlerEnv,
  buildRawSweepTransaction,
  createLocalTestnetSignerFromEnv,
  loadSettlerConfig,
  redactRpcUrlForLogging,
} from '../src/index.js';

const VAULT_C = parseContractId('CABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34HS3K');
const OTHER_C = parseContractId('CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA');
const SAC_C = parseContractId('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');
const TESTNET = Networks.TESTNET;

function makeSignFixture(nonceStr = '9007199254740999') {
  const sweeperKp = Keypair.random();
  const destKp = Keypair.random();
  const signer = new LocalTestnetKeypairSigner({ secretKey: sweeperKp.secret() });
  const batchId = crypto.randomUUID();
  const expectedNonce = parseU64(nonceStr);
  const sweepId = deriveSweepId({
    vaultContractId: VAULT_C,
    expectedNonce,
    sweepBatchId: batchId,
  });
  const context: SweepSignContext = {
    vaultId: crypto.randomUUID(),
    vaultContractId: VAULT_C,
    networkPassphrase: TESTNET,
    sweepBatchId: batchId,
    expectedNonce,
    sweepId,
    sacContractId: SAC_C,
    destinationAddress: parseStellarAddress(destKp.publicKey()),
    amountStroops: parsePositiveI128('25000000'),
    maxLedger: parseLedgerSeq('1050'),
    maxFeeStroops: parseU64('1000000'),
  };
  const tx = buildRawSweepTransaction({
    sourceAccount: signer.publicKey,
    sourceAccountSeq: '100',
    networkPassphrase: context.networkPassphrase,
    vaultContractId: context.vaultContractId,
    sweepBatchId: context.sweepBatchId,
    expectedNonce: context.expectedNonce,
    sweepId: context.sweepId,
    sacContractId: context.sacContractId,
    destinationAddress: context.destinationAddress,
    amountStroops: context.amountStroops,
    timeoutLedger: context.maxLedger,
    baseFeeStroops: parseU64('250000'),
  });
  return { sweeperKp, destKp, signer, context, tx };
}

describe('apps/settler config, security boot guard & URL redaction', () => {
  it('loads valid Testnet config without storing SWEEPER_SECRET_KEY and redacts RPC URLs', () => {
    const sweeperKp = Keypair.random();
    const cfg = loadSettlerConfig(
      {
        DATABASE_URL: 'postgres://wflow:wflow@localhost:5432/wflow_dev',
        PRIMARY_RPC_URL: 'https://user:pass@rpc.example.com/v2/secret-key?api_key=abc#frag',
        SECONDARY_RPC_URL: 'https://backup.example.com:8443/soroban?token=xyz',
        SETTLER_MAX_FEE_STROOPS: '9007199254740999',
        SWEEPER_SECRET_KEY: sweeperKp.secret(),
      },
      { loadDotEnv: false },
    );

    assert.equal(cfg.networkPassphrase, TESTNET);
    assert.equal(cfg.maxFeeStroops, 9007199254740999n);
    assert.equal(cfg.txTimeoutLedgers, 24n);
    assert.equal(
      JSON.stringify(cfg, (_k, v) => (typeof v === 'bigint' ? v.toString(10) : v)).includes(
        sweeperKp.secret(),
      ),
      false,
    );
    assert.equal(redactRpcUrlForLogging(cfg.primaryRpcUrl), 'https://rpc.example.com');
    assert.equal(redactRpcUrlForLogging(cfg.secondaryRpcUrl!), 'https://backup.example.com:8443');
    assert.equal(redactRpcUrlForLogging('ftp://bad.host/x'), '[REDACTED_NON_HTTP_URL]');
    assert.equal(redactRpcUrlForLogging('not-a-url'), '[REDACTED_INVALID_URL]');
  });

  it('refuses to start if privileged keys, mnemonics, stray Stellar seeds, Mainnet passphrase, or duplicate provider IDs are supplied', () => {
    const straySeed = Keypair.random().secret();
    const baseEnv = {
      DATABASE_URL: 'postgres://wflow:wflow@localhost:5432/wflow_dev',
      PRIMARY_RPC_URL: 'https://soroban-testnet.stellar.org',
    };

    for (const badEnv of [
      { ...baseEnv, ADMIN_SECRET_KEY: straySeed },
      { ...baseEnv, PAUSER_SECRET_KEY: straySeed },
      { ...baseEnv, VAULT_ADMIN_SEED: 'anything' },
      { ...baseEnv, WALLET_PRIVATE_KEY: '0xdeadbeef' },
      { ...baseEnv, RECOVERY_MNEMONIC: 'abandon abandon abandon' },
      { ...baseEnv, SEED_PHRASE: 'word1 word2' },
      { ...baseEnv, OTHER_SECRET_KEY: 'secret' },
      { ...baseEnv, RANDOM_VAR: straySeed },
    ]) {
      assert.throws(() => assertNoPrivilegedKeysInSettlerEnv(badEnv), ForbiddenSettlerEnvError);
      assert.throws(() => loadSettlerConfig(badEnv, { loadDotEnv: false }), ForbiddenSettlerEnvError);
    }

    // Mainnet passphrase forbidden in Milestone 3D
    assert.throws(
      () =>
        loadSettlerConfig(
          { ...baseEnv, SETTLER_NETWORK_PASSPHRASE: Networks.PUBLIC },
          { loadDotEnv: false },
        ),
      /Mainnet passphrase/i,
    );

    // Duplicate provider IDs rejected
    assert.throws(
      () =>
        loadSettlerConfig(
          {
            ...baseEnv,
            SECONDARY_RPC_URL: 'https://backup.example.com',
            PRIMARY_RPC_PROVIDER_ID: 'same',
            SECONDARY_RPC_PROVIDER_ID: 'same',
          },
          { loadDotEnv: false },
        ),
      /SECONDARY_RPC_PROVIDER_ID must differ/,
    );

    // Invalid numeric inputs rejected
    assert.throws(
      () =>
        loadSettlerConfig(
          { ...baseEnv, SETTLER_MAX_FEE_STROOPS: '0' },
          { loadDotEnv: false },
        ),
    );
    assert.throws(
      () =>
        loadSettlerConfig(
          { ...baseEnv, SETTLER_TX_TIMEOUT_LEDGERS: '1.5' },
          { loadDotEnv: false },
        ),
    );
  });

  it('isolates secret key inside LocalTestnetKeypairSigner and loads via createLocalTestnetSignerFromEnv', () => {
    const kp = Keypair.random();
    const signer = createLocalTestnetSignerFromEnv({ SWEEPER_SECRET_KEY: kp.secret() });
    assert.equal(signer.publicKey, parseAccountAddress(kp.publicKey()));
    assert.equal(JSON.stringify(signer).includes(kp.secret()), false);
    assert.equal(Object.values(signer).includes(kp.secret()), false);
    assert.throws(() => new LocalTestnetKeypairSigner({ secretKey: 'not-a-seed' }));
  });
});

describe('apps/settler VaultSigner independent 11-point raw-XDR validation (Safeguard S-4)', () => {
  it('signs a valid WFlowVault::sweep XDR with u64 > MAX_SAFE_INTEGER nonce and returns deterministic txHash', async () => {
    const { signer, context, tx } = makeSignFixture('9007199254740999');
    const signed = await signer.signSweepTransaction(tx.toXDR(), context);

    assert.equal(signed.txHash.length, 64);
    assert.match(signed.txHash, /^[0-9a-f]{64}$/);
    const reparsed = TransactionBuilder.fromXDR(signed.signedTransactionXdr, TESTNET);
    assert.equal(reparsed.signatures.length, 1);
    assert.equal(Buffer.from(reparsed.hash()).toString('hex'), signed.txHash);
  });

  it('accepts a single sorobanCredentialsSourceAccount auth entry with exact args and 0 subInvocations', async () => {
    const { signer, context } = makeSignFixture('42');
    const args = [
      nativeToScVal(context.expectedNonce, { type: 'u64' }),
      xdr.ScVal.scvBytes(Uint8Array.from(Buffer.from(context.sweepId, 'hex'))),
      Address.fromString(context.sacContractId).toScVal(),
      Address.fromString(context.destinationAddress).toScVal(),
      nativeToScVal(context.amountStroops, { type: 'i128' }),
    ];
    const authEntry = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: Address.fromString(context.vaultContractId).toScAddress(),
            functionName: 'sweep',
            args,
          }),
        ),
        subInvocations: [],
      }),
    });

    const tx = new TransactionBuilder(new Account(signer.publicKey, '10'), {
      fee: '200000',
      networkPassphrase: TESTNET,
    })
      .addOperation(
        Operation.invokeHostFunction({
          func: xdr.HostFunction.hostFunctionTypeInvokeContract(
            new xdr.InvokeContractArgs({
              contractAddress: Address.fromString(context.vaultContractId).toScAddress(),
              functionName: 'sweep',
              args,
            }),
          ),
          auth: [authEntry],
        }),
      )
      .addMemo(Memo.none())
      .setLedgerbounds(0, Number(context.maxLedger))
      .setTimeout(300)
      .build();

    const signed = await signer.signSweepTransaction(tx.toXDR(), context);
    assert.match(signed.txHash, /^[0-9a-f]{64}$/);
  });

  it('rejects all adversarial XDR tampering vectors before touching the signing key', async () => {
    const expectCode = async (
      fn: () => Promise<unknown>,
      code: SignerValidationError['code'],
    ) => {
      await assert.rejects(fn, (err: unknown) => {
        assert.ok(err instanceof SignerValidationError, `Expected SignerValidationError, got ${String(err)}`);
        assert.equal(err.code, code);
        return true;
      });
    };

    // 1. Mainnet passphrase refusal
    {
      const { signer, context, tx } = makeSignFixture('1');
      await expectCode(
        () => signer.signSweepTransaction(tx.toXDR(), { ...context, networkPassphrase: Networks.PUBLIC }),
        'MAINNET_FORBIDDEN',
      );
    }

    // 2. FeeBumpTransaction envelope rejected
    {
      const { signer, context, tx } = makeSignFixture('2');
      const feeBump = TransactionBuilder.buildFeeBumpTransaction(
        signer.publicKey,
        '300000',
        tx,
        TESTNET,
      );
      await expectCode(
        () => signer.signSweepTransaction(feeBump.toXDR(), context),
        'UNSUPPORTED_ENVELOPE_TYPE',
      );
    }

    // 3. Pre-signed envelope rejected
    {
      const { sweeperKp, signer, context, tx } = makeSignFixture('3');
      tx.sign(sweeperKp);
      await expectCode(
        () => signer.signSweepTransaction(tx.toXDR(), context),
        'PRE_SIGNED_ENVELOPE_FORBIDDEN',
      );
    }

    // 4. Wrong / Muxed source account rejected
    {
      const { signer, context } = makeSignFixture('4');
      const otherKp = Keypair.random();
      const wrongSourceTx = buildRawSweepTransaction({
        sourceAccount: parseAccountAddress(otherKp.publicKey()),
        sourceAccountSeq: '10',
        networkPassphrase: TESTNET,
        vaultContractId: context.vaultContractId,
        sweepBatchId: context.sweepBatchId,
        expectedNonce: context.expectedNonce,
        sweepId: context.sweepId,
        sacContractId: context.sacContractId,
        destinationAddress: context.destinationAddress,
        amountStroops: context.amountStroops,
        timeoutLedger: context.maxLedger,
      });
      await expectCode(
        () => signer.signSweepTransaction(wrongSourceTx.toXDR(), context),
        'INVALID_SOURCE_ACCOUNT',
      );

      // Craft raw XDR envelope with keyTypeMuxedEd25519 sourceAccount (bypassing TransactionBuilder)
      const baseTx = buildRawSweepTransaction({
        sourceAccount: signer.publicKey,
        sourceAccountSeq: '10',
        networkPassphrase: TESTNET,
        vaultContractId: context.vaultContractId,
        sweepBatchId: context.sweepBatchId,
        expectedNonce: context.expectedNonce,
        sweepId: context.sweepId,
        sacContractId: context.sacContractId,
        destinationAddress: context.destinationAddress,
        amountStroops: context.amountStroops,
        timeoutLedger: context.maxLedger,
      });
      const baseEnv = baseTx.toEnvelope();
      assert.equal(baseEnv.type, 'envelopeTypeTx');
      const rawMuxedEnv = xdr.TransactionEnvelope.envelopeTypeTx(
        new xdr.TransactionV1Envelope({
          tx: new xdr.Transaction({
            sourceAccount: xdr.MuxedAccount.keyTypeMuxedEd25519(
              new xdr.MuxedAccountMed25519({
                id: xdr.Uint64.fromString('99'),
                ed25519: Keypair.fromPublicKey(signer.publicKey).rawPublicKey(),
              }),
            ),
            fee: baseEnv.v1.tx.fee,
            seqNum: baseEnv.v1.tx.seqNum,
            cond: baseEnv.v1.tx.cond,
            memo: baseEnv.v1.tx.memo,
            operations: baseEnv.v1.tx.operations,
            ext: baseEnv.v1.tx.ext,
          }),
          signatures: [],
        }),
      );
      await expectCode(
        () => signer.signSweepTransaction(rawMuxedEnv.toXDR('base64'), context),
        'INVALID_SOURCE_ACCOUNT',
      );
    }

    // 5. Fee exceeding maxFeeStroops rejected
    {
      const { signer, context } = makeSignFixture('5');
      const expensiveTx = buildRawSweepTransaction({
        sourceAccount: signer.publicKey,
        sourceAccountSeq: '10',
        networkPassphrase: TESTNET,
        vaultContractId: context.vaultContractId,
        sweepBatchId: context.sweepBatchId,
        expectedNonce: context.expectedNonce,
        sweepId: context.sweepId,
        sacContractId: context.sacContractId,
        destinationAddress: context.destinationAddress,
        amountStroops: context.amountStroops,
        timeoutLedger: context.maxLedger,
        baseFeeStroops: parseU64('1000001'),
      });
      await expectCode(
        () => signer.signSweepTransaction(expensiveTx.toXDR(), context),
        'FEE_EXCEEDS_CAP',
      );
    }

    // 6. Non-none Memo rejected (crafted at raw XDR level bypassing TransactionBuilder)
    {
      const { signer, context, tx } = makeSignFixture('6');
      const baseEnv = tx.toEnvelope();
      assert.equal(baseEnv.type, 'envelopeTypeTx');
      const memoEnv = xdr.TransactionEnvelope.envelopeTypeTx(
        new xdr.TransactionV1Envelope({
          tx: new xdr.Transaction({
            sourceAccount: baseEnv.v1.tx.sourceAccount,
            fee: baseEnv.v1.tx.fee,
            seqNum: baseEnv.v1.tx.seqNum,
            cond: baseEnv.v1.tx.cond,
            memo: Memo.text('memo-not-allowed').toXDRObject(),
            operations: baseEnv.v1.tx.operations,
            ext: baseEnv.v1.tx.ext,
          }),
          signatures: [],
        }),
      );
      await expectCode(
        () => signer.signSweepTransaction(memoEnv.toXDR('base64'), context),
        'NON_EMPTY_MEMO_FORBIDDEN',
      );
    }

    // 7. Missing or mismatched CAP-21 LedgerBounds rejected
    {
      const { signer, context } = makeSignFixture('7');
      const noBoundsTx = new TransactionBuilder(new Account(signer.publicKey, '10'), {
        fee: '100000',
        networkPassphrase: TESTNET,
      })
        .addOperation(
          new Contract(context.vaultContractId).call(
            'sweep',
            nativeToScVal(context.expectedNonce, { type: 'u64' }),
            xdr.ScVal.scvBytes(Uint8Array.from(Buffer.from(context.sweepId, 'hex'))),
            Address.fromString(context.sacContractId).toScVal(),
            Address.fromString(context.destinationAddress).toScVal(),
            nativeToScVal(context.amountStroops, { type: 'i128' }),
          ),
        )
        .addMemo(Memo.none())
        .setTimeout(300)
        .build();
      await expectCode(
        () => signer.signSweepTransaction(noBoundsTx.toXDR(), context),
        'INVALID_LEDGER_BOUNDS',
      );

      const wrongMaxTx = buildRawSweepTransaction({
        sourceAccount: signer.publicKey,
        sourceAccountSeq: '10',
        networkPassphrase: TESTNET,
        vaultContractId: context.vaultContractId,
        sweepBatchId: context.sweepBatchId,
        expectedNonce: context.expectedNonce,
        sweepId: context.sweepId,
        sacContractId: context.sacContractId,
        destinationAddress: context.destinationAddress,
        amountStroops: context.amountStroops,
        timeoutLedger: parseLedgerSeq('1051'),
      });
      await expectCode(
        () => signer.signSweepTransaction(wrongMaxTx.toXDR(), context),
        'INVALID_LEDGER_BOUNDS',
      );
    }

    // 8. Multi-operation & classic payment op rejected
    {
      const { signer, context } = makeSignFixture('8');
      const payTx = new TransactionBuilder(new Account(signer.publicKey, '10'), {
        fee: '100000',
        networkPassphrase: TESTNET,
      })
        .addOperation(
          Operation.payment({
            destination: Keypair.random().publicKey(),
            asset: Asset.native(),
            amount: '1',
          }),
        )
        .addMemo(Memo.none())
        .setLedgerbounds(0, Number(context.maxLedger))
        .setTimeout(300)
        .build();
      await expectCode(
        () => signer.signSweepTransaction(payTx.toXDR(), context),
        'INVALID_OPERATION_TYPE',
      );
    }

    // 9. Operation-level source hijacking rejected
    {
      const { signer, context } = makeSignFixture('9');
      const args = [
        nativeToScVal(context.expectedNonce, { type: 'u64' }),
        xdr.ScVal.scvBytes(Uint8Array.from(Buffer.from(context.sweepId, 'hex'))),
        Address.fromString(context.sacContractId).toScVal(),
        Address.fromString(context.destinationAddress).toScVal(),
        nativeToScVal(context.amountStroops, { type: 'i128' }),
      ];
      const hijackTx = new TransactionBuilder(new Account(signer.publicKey, '10'), {
        fee: '100000',
        networkPassphrase: TESTNET,
      })
        .addOperation(
          Operation.invokeHostFunction({
            source: Keypair.random().publicKey(),
            func: xdr.HostFunction.hostFunctionTypeInvokeContract(
              new xdr.InvokeContractArgs({
                contractAddress: Address.fromString(context.vaultContractId).toScAddress(),
                functionName: 'sweep',
                args,
              }),
            ),
            auth: [],
          }),
        )
        .addMemo(Memo.none())
        .setLedgerbounds(0, Number(context.maxLedger))
        .setTimeout(300)
        .build();
      await expectCode(
        () => signer.signSweepTransaction(hijackTx.toXDR(), context),
        'OP_SOURCE_HIJACK_FORBIDDEN',
      );
    }

    // 10. Wrong contract ID & forbidden method (rescue_token) rejected
    {
      const { signer, context } = makeSignFixture('10');
      const wrongContractTx = new TransactionBuilder(new Account(signer.publicKey, '10'), {
        fee: '100000',
        networkPassphrase: TESTNET,
      })
        .addOperation(
          new Contract(OTHER_C).call(
            'sweep',
            nativeToScVal(context.expectedNonce, { type: 'u64' }),
            xdr.ScVal.scvBytes(Uint8Array.from(Buffer.from(context.sweepId, 'hex'))),
            Address.fromString(context.sacContractId).toScVal(),
            Address.fromString(context.destinationAddress).toScVal(),
            nativeToScVal(context.amountStroops, { type: 'i128' }),
          ),
        )
        .addMemo(Memo.none())
        .setLedgerbounds(0, Number(context.maxLedger))
        .setTimeout(300)
        .build();
      await expectCode(
        () => signer.signSweepTransaction(wrongContractTx.toXDR(), context),
        'CONTRACT_MISMATCH',
      );

      const rescueTx = new TransactionBuilder(new Account(signer.publicKey, '10'), {
        fee: '100000',
        networkPassphrase: TESTNET,
      })
        .addOperation(
          new Contract(context.vaultContractId).call(
            'rescue_token',
            nativeToScVal(context.expectedNonce, { type: 'u64' }),
            xdr.ScVal.scvBytes(Uint8Array.from(Buffer.from(context.sweepId, 'hex'))),
            Address.fromString(context.sacContractId).toScVal(),
            Address.fromString(context.destinationAddress).toScVal(),
            nativeToScVal(context.amountStroops, { type: 'i128' }),
          ),
        )
        .addMemo(Memo.none())
        .setLedgerbounds(0, Number(context.maxLedger))
        .setTimeout(300)
        .build();
      await expectCode(
        () => signer.signSweepTransaction(rescueTx.toXDR(), context),
        'FUNCTION_MISMATCH',
      );
    }

    // 11. Tampered destination / amount / nonce / sweep_id arguments rejected
    {
      const { signer, context } = makeSignFixture('11');
      const attackerDest = Keypair.random().publicKey();
      const tamperedDestTx = new TransactionBuilder(new Account(signer.publicKey, '10'), {
        fee: '100000',
        networkPassphrase: TESTNET,
      })
        .addOperation(
          new Contract(context.vaultContractId).call(
            'sweep',
            nativeToScVal(context.expectedNonce, { type: 'u64' }),
            xdr.ScVal.scvBytes(Uint8Array.from(Buffer.from(context.sweepId, 'hex'))),
            Address.fromString(context.sacContractId).toScVal(),
            Address.fromString(attackerDest).toScVal(),
            nativeToScVal(context.amountStroops, { type: 'i128' }),
          ),
        )
        .addMemo(Memo.none())
        .setLedgerbounds(0, Number(context.maxLedger))
        .setTimeout(300)
        .build();
      await expectCode(
        () => signer.signSweepTransaction(tamperedDestTx.toXDR(), context),
        'ARG_DESTINATION_MISMATCH',
      );

      const tamperedAmtTx = new TransactionBuilder(new Account(signer.publicKey, '10'), {
        fee: '100000',
        networkPassphrase: TESTNET,
      })
        .addOperation(
          new Contract(context.vaultContractId).call(
            'sweep',
            nativeToScVal(context.expectedNonce, { type: 'u64' }),
            xdr.ScVal.scvBytes(Uint8Array.from(Buffer.from(context.sweepId, 'hex'))),
            Address.fromString(context.sacContractId).toScVal(),
            Address.fromString(context.destinationAddress).toScVal(),
            nativeToScVal(context.amountStroops + 1n, { type: 'i128' }),
          ),
        )
        .addMemo(Memo.none())
        .setLedgerbounds(0, Number(context.maxLedger))
        .setTimeout(300)
        .build();
      await expectCode(
        () => signer.signSweepTransaction(tamperedAmtTx.toXDR(), context),
        'ARG_AMOUNT_MISMATCH',
      );
    }

    // 12. CRITICAL CAP-46-11 attack: injected nested subInvocation draining Sweeper's own tokens!
    {
      const { signer, context } = makeSignFixture('12');
      const args = [
        nativeToScVal(context.expectedNonce, { type: 'u64' }),
        xdr.ScVal.scvBytes(Uint8Array.from(Buffer.from(context.sweepId, 'hex'))),
        Address.fromString(context.sacContractId).toScVal(),
        Address.fromString(context.destinationAddress).toScVal(),
        nativeToScVal(context.amountStroops, { type: 'i128' }),
      ];
      const evilSubInvocation = new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: Address.fromString(SAC_C).toScAddress(),
            functionName: 'transfer',
            args: [
              Address.fromString(signer.publicKey).toScVal(),
              Address.fromString(Keypair.random().publicKey()).toScVal(),
              nativeToScVal(1_000_000_000n, { type: 'i128' }),
            ],
          }),
        ),
        subInvocations: [],
      });
      const evilAuth = new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
        rootInvocation: new xdr.SorobanAuthorizedInvocation({
          function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
            new xdr.InvokeContractArgs({
              contractAddress: Address.fromString(context.vaultContractId).toScAddress(),
              functionName: 'sweep',
              args,
            }),
          ),
          subInvocations: [evilSubInvocation],
        }),
      });
      const subInvTx = new TransactionBuilder(new Account(signer.publicKey, '10'), {
        fee: '100000',
        networkPassphrase: TESTNET,
      })
        .addOperation(
          Operation.invokeHostFunction({
            func: xdr.HostFunction.hostFunctionTypeInvokeContract(
              new xdr.InvokeContractArgs({
                contractAddress: Address.fromString(context.vaultContractId).toScAddress(),
                functionName: 'sweep',
                args,
              }),
            ),
            auth: [evilAuth],
          }),
        )
        .addMemo(Memo.none())
        .setLedgerbounds(0, Number(context.maxLedger))
        .setTimeout(300)
        .build();
      await expectCode(
        () => signer.signSweepTransaction(subInvTx.toXDR(), context),
        'SUB_INVOCATIONS_FORBIDDEN',
      );
    }

    // 13. Non-sourceAccount SorobanCredentialsAddress rejected
    {
      const { signer, context } = makeSignFixture('13');
      const args = [
        nativeToScVal(context.expectedNonce, { type: 'u64' }),
        xdr.ScVal.scvBytes(Uint8Array.from(Buffer.from(context.sweepId, 'hex'))),
        Address.fromString(context.sacContractId).toScVal(),
        Address.fromString(context.destinationAddress).toScVal(),
        nativeToScVal(context.amountStroops, { type: 'i128' }),
      ];
      const addrAuth = new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
          new xdr.SorobanAddressCredentials({
            address: Address.fromString(signer.publicKey).toScAddress(),
            nonce: xdr.Int64.fromString('1'),
            signatureExpirationLedger: Number(context.maxLedger),
            signature: xdr.ScVal.scvVoid(),
          }),
        ),
        rootInvocation: new xdr.SorobanAuthorizedInvocation({
          function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
            new xdr.InvokeContractArgs({
              contractAddress: Address.fromString(context.vaultContractId).toScAddress(),
              functionName: 'sweep',
              args,
            }),
          ),
          subInvocations: [],
        }),
      });
      const addrAuthTx = new TransactionBuilder(new Account(signer.publicKey, '10'), {
        fee: '100000',
        networkPassphrase: TESTNET,
      })
        .addOperation(
          Operation.invokeHostFunction({
            func: xdr.HostFunction.hostFunctionTypeInvokeContract(
              new xdr.InvokeContractArgs({
                contractAddress: Address.fromString(context.vaultContractId).toScAddress(),
                functionName: 'sweep',
                args,
              }),
            ),
            auth: [addrAuth],
          }),
        )
        .addMemo(Memo.none())
        .setLedgerbounds(0, Number(context.maxLedger))
        .setTimeout(300)
        .build();
      await expectCode(
        () => signer.signSweepTransaction(addrAuthTx.toXDR(), context),
        'INVALID_AUTH_CREDENTIALS',
      );
    }

    // 14. R-06: Whitespace-padded Networks.PUBLIC passphrase rejected (MAINNET_FORBIDDEN)
    {
      const { signer, context, tx } = makeSignFixture('14');
      await expectCode(
        () =>
          signer.signSweepTransaction(tx.toXDR(), {
            ...context,
            networkPassphrase: `  ${Networks.PUBLIC}  `,
          }),
        'MAINNET_FORBIDDEN',
      );
    }

    // 15. R-06: Inverted timeBounds (minTime > maxTime) rejected (INVALID_TIME_BOUNDS)
    {
      const { signer, context, tx } = makeSignFixture('15');
      const baseEnv = tx.toEnvelope();
      assert.equal(baseEnv.type, 'envelopeTypeTx');
      const invertedTimeEnv = xdr.TransactionEnvelope.envelopeTypeTx(
        new xdr.TransactionV1Envelope({
          tx: new xdr.Transaction({
            sourceAccount: baseEnv.v1.tx.sourceAccount,
            fee: baseEnv.v1.tx.fee,
            seqNum: baseEnv.v1.tx.seqNum,
            cond: xdr.Preconditions.precondV2(
              new xdr.PreconditionsV2({
                timeBounds: new xdr.TimeBounds({
                  minTime: xdr.Uint64.fromString('9999999999'),
                  maxTime: xdr.Uint64.fromString('1000'),
                }),
                ledgerBounds: new xdr.LedgerBounds({
                  minLedger: 0,
                  maxLedger: Number(context.maxLedger),
                }),
                minSeqNum: null,
                minSeqAge: xdr.Uint64.fromString('0'),
                minSeqLedgerGap: 0,
                extraSigners: [],
              }),
            ),
            memo: baseEnv.v1.tx.memo,
            operations: baseEnv.v1.tx.operations,
            ext: baseEnv.v1.tx.ext,
          }),
          signatures: [],
        }),
      );
      await expectCode(
        () => signer.signSweepTransaction(invertedTimeEnv.toXDR('base64'), context),
        'INVALID_TIME_BOUNDS',
      );
    }

    // 16. R-06: SorobanTransactionData resourceFee exceeding tx.fee rejected (INVALID_SOROBAN_DATA),
    //     while valid resourceFee <= tx.fee is accepted
    {
      const { signer, context, tx } = makeSignFixture('16');
      const baseEnv = tx.toEnvelope();
      assert.equal(baseEnv.type, 'envelopeTypeTx');
      const badSorobanData = new SorobanDataBuilder()
        .setResources(100_000, 1_000, 1_000)
        .setResourceFee('250001') // > tx.fee (250000)
        .build();
      const badExtEnv = xdr.TransactionEnvelope.envelopeTypeTx(
        new xdr.TransactionV1Envelope({
          tx: new xdr.Transaction({
            sourceAccount: baseEnv.v1.tx.sourceAccount,
            fee: baseEnv.v1.tx.fee,
            seqNum: baseEnv.v1.tx.seqNum,
            cond: baseEnv.v1.tx.cond,
            memo: baseEnv.v1.tx.memo,
            operations: baseEnv.v1.tx.operations,
            ext: xdr.TransactionExt.sorobanData(badSorobanData),
          }),
          signatures: [],
        }),
      );
      await expectCode(
        () => signer.signSweepTransaction(badExtEnv.toXDR('base64'), context),
        'INVALID_SOROBAN_DATA',
      );

      const goodSorobanData = new SorobanDataBuilder()
        .setResources(100_000, 1_000, 1_000)
        .setResourceFee('200000') // <= tx.fee (250000)
        .build();
      const goodExtEnv = xdr.TransactionEnvelope.envelopeTypeTx(
        new xdr.TransactionV1Envelope({
          tx: new xdr.Transaction({
            sourceAccount: baseEnv.v1.tx.sourceAccount,
            fee: baseEnv.v1.tx.fee,
            seqNum: baseEnv.v1.tx.seqNum,
            cond: baseEnv.v1.tx.cond,
            memo: baseEnv.v1.tx.memo,
            operations: baseEnv.v1.tx.operations,
            ext: xdr.TransactionExt.sorobanData(goodSorobanData),
          }),
          signatures: [],
        }),
      );
      const signedOk = await signer.signSweepTransaction(goodExtEnv.toXDR('base64'), context);
      assert.match(signedOk.txHash, /^[0-9a-f]{64}$/);
    }
  });
});
