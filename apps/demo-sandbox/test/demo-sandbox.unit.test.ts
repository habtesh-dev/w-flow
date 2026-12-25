import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  Account,
  Address,
  Contract,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk';
import {
  type LedgerSeq,
  type PositiveI128,
  type U64,
  deriveSweepId,
  encodeWAddress,
  parseAccountAddress,
  parseContractId,
  parseHexSha256,
  parseLedgerSeq,
  parseU64,
} from '../../../packages/core/src/index.js';
import {
  APPROVED_SANDBOX_TREASURY_ADDRESS,
  APPROVED_SANDBOX_VAULT_CONTRACT_ID,
  APPROVED_TESTNET_HORIZON_URL,
  APPROVED_TESTNET_PASSPHRASE,
  APPROVED_TESTNET_RPC_URL,
  APPROVED_TESTNET_XLM_SAC_CONTRACT_ID,
  HISTORICAL_VAULT_CONTRACT_IDS,
  RestrictedSandboxSigner,
  SandboxConfigError,
  SandboxExecutionError,
  SandboxExecutionGuard,
  SandboxGuardError,
  SandboxSignerError,
  type SandboxStellarClient,
  executeNegativeUnauthorizedSweep,
  loadDemoSandboxRuntime,
  loadSandboxEnvFromFile,
  parseClientScenarioTrigger,
  redactSecretsDeep,
  redactSecretsFromString,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..', '..', '..');

function makeTestEnv(overrides: Record<string, string | undefined> = {}) {
  const sweeper = Keypair.random();
  const depositor = Keypair.random();
  const base: NodeJS.ProcessEnv = {
    DEMO_NETWORK_PASSPHRASE: APPROVED_TESTNET_PASSPHRASE,
    DEMO_RPC_URL: APPROVED_TESTNET_RPC_URL,
    DEMO_HORIZON_URL: APPROVED_TESTNET_HORIZON_URL,
    DEMO_VAULT_CONTRACT_ID: APPROVED_SANDBOX_VAULT_CONTRACT_ID,
    DEMO_XLM_SAC_CONTRACT_ID: APPROVED_TESTNET_XLM_SAC_CONTRACT_ID,
    DEMO_TREASURY_ADDRESS: APPROVED_SANDBOX_TREASURY_ADDRESS,
    DEMO_SWEEPER_PUBLIC_KEY: sweeper.publicKey(),
    DEMO_SWEEPER_SECRET_KEY: sweeper.secret(),
    DEMO_DEPOSITOR_PUBLIC_KEY: depositor.publicKey(),
    DEMO_DEPOSITOR_SECRET_KEY: depositor.secret(),
    DEMO_FIXED_DEPOSIT_STROOPS: '10000000',
    DEMO_MAX_DAILY_VOLUME_STROOPS: '50000000',
    DEMO_MAX_FEE_STROOPS: '500000',
    DEMO_TX_TIMEOUT_LEDGERS: '12',
    DEMO_IP_RATE_LIMIT_MAX: '3',
    DEMO_IP_RATE_LIMIT_WINDOW_MS: '60000',
    DEMO_GLOBAL_DAILY_MAX_EXECUTIONS: '10',
    DEMO_COOLDOWN_MS: '5000',
    DEMO_MAX_CONCURRENT_EXECUTIONS: '1',
    DEMO_KILL_SWITCH: 'false',
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) {
      delete base[k];
    } else {
      base[k] = v;
    }
  }
  return { env: base, sweeper, depositor };
}

test('Mainnet passphrase, RPC, and Horizon endpoints are strictly rejected', () => {
  const { env: e1 } = makeTestEnv({ DEMO_NETWORK_PASSPHRASE: Networks.PUBLIC });
  assert.throws(() => loadDemoSandboxRuntime(e1), (err: unknown) => {
    return err instanceof SandboxConfigError && err.code === 'MAINNET_FORBIDDEN';
  });

  const { env: e2 } = makeTestEnv({ DEMO_RPC_URL: 'https://soroban-mainnet.stellar.org' });
  assert.throws(() => loadDemoSandboxRuntime(e2), (err: unknown) => {
    return err instanceof SandboxConfigError && err.code === 'MAINNET_FORBIDDEN';
  });

  const { env: e3 } = makeTestEnv({ DEMO_HORIZON_URL: 'https://horizon.stellar.org' });
  assert.throws(() => loadDemoSandboxRuntime(e3), (err: unknown) => {
    return err instanceof SandboxConfigError && err.code === 'MAINNET_FORBIDDEN';
  });

  const { env: e4 } = makeTestEnv({ DEMO_RPC_URL: 'http://soroban-testnet.stellar.org' });
  assert.throws(() => loadDemoSandboxRuntime(e4), (err: unknown) => {
    return err instanceof SandboxConfigError && err.code === 'INSECURE_ENDPOINT_URL';
  });
});

test('Missing or inconsistent configuration and multi-instance without shared store fail closed', () => {
  const { env: missingVault } = makeTestEnv({ DEMO_VAULT_CONTRACT_ID: undefined });
  assert.throws(() => loadDemoSandboxRuntime(missingVault), /INVALID_ENV/);

  const { env: badPassphrase } = makeTestEnv({ DEMO_NETWORK_PASSPHRASE: 'Custom Network ; 2026' });
  assert.throws(() => loadDemoSandboxRuntime(badPassphrase), /INVALID_NETWORK_PASSPHRASE/);

  for (const histVault of HISTORICAL_VAULT_CONTRACT_IDS) {
    const { env: histEnv } = makeTestEnv({ DEMO_VAULT_CONTRACT_ID: histVault });
    assert.throws(() => loadDemoSandboxRuntime(histEnv), /HISTORICAL_VAULT_FORBIDDEN/);
  }

  const { env: badAsset } = makeTestEnv({
    DEMO_XLM_SAC_CONTRACT_ID: APPROVED_SANDBOX_VAULT_CONTRACT_ID,
  });
  assert.throws(() => loadDemoSandboxRuntime(badAsset), /UNAPPROVED_ASSET_CONTRACT/);

  const randomTreasury = Keypair.random().publicKey();
  const { env: badDest } = makeTestEnv({ DEMO_TREASURY_ADDRESS: randomTreasury });
  assert.throws(() => loadDemoSandboxRuntime(badDest), /UNAPPROVED_TREASURY_DESTINATION/);

  const { env: excessiveAmt } = makeTestEnv({ DEMO_FIXED_DEPOSIT_STROOPS: '60000000' });
  assert.throws(() => loadDemoSandboxRuntime(excessiveAmt), /AMOUNT_EXCEEDS_HARD_CAP/);

  const { env: multiInstance } = makeTestEnv({ DEMO_MULTI_INSTANCE: 'true' });
  assert.throws(() => loadDemoSandboxRuntime(multiInstance), /MULTI_INSTANCE_UNSUPPORTED/);
});

test('Secret-role separation rejects Admin/Pauser keys, governance env files, and duplicate role keys', () => {
  const adminKey = Keypair.random().secret();
  const pauserKey = Keypair.random().secret();

  const { env: withAdmin } = makeTestEnv({ DEMO_ADMIN_SECRET_KEY: adminKey });
  assert.throws(() => loadDemoSandboxRuntime(withAdmin), /PRIVILEGED_KEY_FORBIDDEN/);

  const { env: withPauser } = makeTestEnv({ DEMO_PAUSER_SECRET_KEY: pauserKey });
  assert.throws(() => loadDemoSandboxRuntime(withPauser), /PRIVILEGED_KEY_FORBIDDEN/);

  const { env: withLegacyAdmin } = makeTestEnv({ ADMIN_SECRET_KEY: adminKey });
  assert.throws(() => loadDemoSandboxRuntime(withLegacyAdmin), /PRIVILEGED_KEY_FORBIDDEN/);

  assert.throws(
    () => loadSandboxEnvFromFile(path.join(ROOT_DIR, '.env.demo-governance.local')),
    /GOVERNANCE_ENV_FILE_FORBIDDEN/,
  );

  const shared = Keypair.random();
  const { env: sameKey } = makeTestEnv({
    DEMO_SWEEPER_PUBLIC_KEY: shared.publicKey(),
    DEMO_SWEEPER_SECRET_KEY: shared.secret(),
    DEMO_DEPOSITOR_PUBLIC_KEY: shared.publicKey(),
    DEMO_DEPOSITOR_SECRET_KEY: shared.secret(),
  });
  assert.throws(() => loadDemoSandboxRuntime(sameKey), /ROLE_SEPARATION_VIOLATION/);

  // If the Task 1 gitignored local sandbox env file exists on disk, verify it loads cleanly
  // without leaking secrets or touching governance keys.
  const localSandboxEnvPath = path.join(ROOT_DIR, '.env.demo-sandbox.local');
  if (fs.existsSync(localSandboxEnvPath)) {
    const fileEnv = loadSandboxEnvFromFile(localSandboxEnvPath);
    const loaded = loadDemoSandboxRuntime(fileEnv);
    assert.equal(loaded.config.vaultContractId, APPROVED_SANDBOX_VAULT_CONTRACT_ID);
    assert.equal(loaded.config.treasuryAddress, APPROVED_SANDBOX_TREASURY_ADDRESS);
    assert.notEqual(loaded.config.sweeperPublicKey, loaded.config.depositorPublicKey);
  }
});

test('Arbitrary client XDR, contract IDs, assets, destinations, amounts, and function names are rejected', async () => {
  assert.deepEqual(
    parseClientScenarioTrigger({ scenario: 'CAP84_DEPOSIT_AND_SETTLE', requestId: 'req-001' }),
    { scenario: 'CAP84_DEPOSIT_AND_SETTLE', requestId: 'req-001' },
  );

  for (const malicious of [
    { scenario: 'CAP84_DEPOSIT_AND_SETTLE', xdr: 'AAAAAg==' },
    { scenario: 'CAP84_DEPOSIT_AND_SETTLE', contractId: APPROVED_SANDBOX_VAULT_CONTRACT_ID },
    { scenario: 'CAP84_DEPOSIT_AND_SETTLE', assetId: APPROVED_TESTNET_XLM_SAC_CONTRACT_ID },
    { scenario: 'CAP84_DEPOSIT_AND_SETTLE', destination: Keypair.random().publicKey() },
    { scenario: 'CAP84_DEPOSIT_AND_SETTLE', amount: '999999999' },
    { scenario: 'CAP84_DEPOSIT_AND_SETTLE', functionName: 'rescue_token' },
    { scenario: 'ARBITRARY_CALL' },
  ]) {
    assert.throws(() => parseClientScenarioTrigger(malicious), (err: unknown) => {
      return err instanceof SandboxSignerError && err.code === 'ARBITRARY_INPUT_FORBIDDEN';
    });
  }

  const { env } = makeTestEnv();
  const runtime = loadDemoSandboxRuntime(env);
  const signer = new RestrictedSandboxSigner(runtime.config, runtime.secrets);

  const depositorAcct = new Account(runtime.config.depositorPublicKey, '100');
  const currentLedger = parseLedgerSeq(6390600n);
  const muxedId = parseU64('9007199254741007');
  const builtDeposit = signer.buildUnsignedCap84DepositTx({
    depositorAccount: depositorAcct,
    muxedId,
    currentLedger,
  });

  // Valid fixed-template CAP-84 deposit signs cleanly
  const signedDeposit = signer.signPreparedCap84Deposit(builtDeposit.unsignedXdr, {
    muxedId,
    maxLedger: builtDeposit.maxLedger,
  });
  assert.match(signedDeposit.txHash, /^[0-9a-f]{64}$/);

  // Arbitrary contract or non-allowlisted destination in deposit XDR MUST be rejected
  const rogueContract = parseContractId('CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY');
  const rogueDepositTx = new TransactionBuilder(new Account(runtime.config.depositorPublicKey, '101'), {
    fee: '100000',
    networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
  })
    .addMemo(Memo.none())
    .addOperation(
      new Contract(rogueContract).call(
        'transfer',
        Address.fromString(runtime.config.depositorPublicKey).toScVal(),
        Address.fromString(encodeWAddress(rogueContract, muxedId)).toScVal(),
        nativeToScVal(runtime.config.fixedDepositAmountStroops, { type: 'i128' }),
      ),
    )
    .setLedgerbounds(0, Number(builtDeposit.maxLedger))
    .setTimeout(0)
    .build();

  assert.throws(
    () =>
      signer.signPreparedCap84Deposit(rogueDepositTx.toXDR(), {
        muxedId,
        maxLedger: builtDeposit.maxLedger,
      }),
    /CONTRACT_MISMATCH/,
  );

  // Tampered sweep context targeting rogue destination MUST be rejected before signing
  const sweepBatchId = crypto.randomUUID();
  const sweepId = deriveSweepId({
    vaultContractId: runtime.config.vaultContractId,
    sweepBatchId,
    expectedNonce: parseU64(0n),
  });

  await assert.rejects(
    () =>
      signer.signPreparedAuthorizedSweep(builtDeposit.unsignedXdr, {
        vaultId: 'sandbox-vault-1',
        vaultContractId: runtime.config.vaultContractId,
        networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
        sweepBatchId,
        expectedNonce: parseU64(0n),
        sweepId,
        sacContractId: runtime.config.xlmSacContractId,
        destinationAddress: parseAccountAddress(Keypair.random().publicKey()),
        amountStroops: runtime.config.fixedDepositAmountStroops,
        maxLedger: builtDeposit.maxLedger,
        maxFeeStroops: runtime.config.maxFeeStroops,
      }),
    /ARG_MISMATCH/,
  );

  // Tampered negative-test XDR with writable footprint MUST be rejected
  const vaultContract = new Contract(runtime.config.vaultContractId);
  const negSweepId = parseHexSha256('1'.repeat(64));
  const writableSorobanData = new xdr.SorobanTransactionData({
    ext: xdr.SorobanTransactionDataExt.v0(),
    resources: new xdr.SorobanResources({
      footprint: new xdr.LedgerFootprint({
        readOnly: [],
        readWrite: [vaultContract.getFootprint()],
      }),
      instructions: 500_000,
      diskReadBytes: 4_096,
      writeBytes: 128,
    }),
    resourceFee: xdr.Int64.fromString('50000'),
  });
  const badNegTx = new TransactionBuilder(new Account(runtime.config.depositorPublicKey, '102'), {
    fee: '100000',
    networkPassphrase: APPROVED_TESTNET_PASSPHRASE,
  })
    .addMemo(Memo.none())
    .addOperation(
      Operation.invokeHostFunction({
        func: xdr.HostFunction.hostFunctionTypeInvokeContract(
          new xdr.InvokeContractArgs({
            contractAddress: vaultContract.address().toScAddress(),
            functionName: 'sweep',
            args: [
              xdr.ScVal.scvU64(xdr.Uint64.fromString('0')),
              xdr.ScVal.scvBytes(Buffer.from(negSweepId, 'hex')),
              Address.fromString(runtime.config.xlmSacContractId).toScVal(),
              Address.fromString(runtime.config.depositorPublicKey).toScVal(),
              nativeToScVal(1n as PositiveI128, { type: 'i128' }),
            ],
          }),
        ),
        auth: [],
      }),
    )
    .setSorobanData(writableSorobanData)
    .setLedgerbounds(0, Number(builtDeposit.maxLedger))
    .setTimeout(0)
    .build();

  assert.throws(
    () =>
      signer.validateNegativeUnauthorizedSweepXdr(
        badNegTx.toXDR(),
        builtDeposit.maxLedger,
        negSweepId,
        parseU64(0n),
      ),
    /WRITABLE_FOOTPRINT_FORBIDDEN/,
  );
});

test('Rate limiting, daily volume cap, cooldown, concurrency, kill switch, and duplicate request protection enforce strict bounds', async () => {
  let nowMs = 1_700_000_000_000;
  const guard = new SandboxExecutionGuard({
    ipRateLimitMax: 2,
    ipRateLimitWindowMs: 60_000,
    globalDailyMaxExecutions: 3,
    maxSingleAmountStroops: 10_000_000n,
    maxDailyVolumeStroops: 20_000_000n,
    cooldownMs: 5_000,
    maxConcurrentExecutions: 1,
    duplicateRequestTtlMs: 60_000,
    killSwitchEnabled: false,
    nowFn: () => nowMs,
  });

  // 1. Concurrency + in-flight duplicate protection
  let releaseFirst!: () => void;
  const firstHold = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const firstRun = guard.runGuarded(
    { clientIp: '198.51.100.10', requestId: 'req-dup-1', amountStroops: 10_000_000n },
    async () => {
      await firstHold;
      return { ok: true, id: 'first' };
    },
  );

  await assert.rejects(
    () =>
      guard.runGuarded(
        { clientIp: '198.51.100.10', requestId: 'req-dup-1', amountStroops: 10_000_000n },
        async () => ({ ok: true }),
      ),
    (err: unknown) => err instanceof SandboxGuardError && err.code === 'DUPLICATE_REQUEST_IN_FLIGHT',
  );

  await assert.rejects(
    () =>
      guard.runGuarded(
        { clientIp: '198.51.100.11', requestId: 'req-concurrent', amountStroops: 10_000_000n },
        async () => ({ ok: true }),
      ),
    (err: unknown) => err instanceof SandboxGuardError && err.code === 'CONCURRENCY_LIMIT_EXCEEDED',
  );

  releaseFirst();
  const firstOut = await firstRun;
  assert.equal(firstOut.replayed, false);

  // Completed duplicate request replays without executing fn again
  let executedAgain = false;
  const replayOut = await guard.runGuarded(
    { clientIp: '198.51.100.10', requestId: 'req-dup-1', amountStroops: 10_000_000n },
    async () => {
      executedAgain = true;
      return { ok: true, id: 'should-not-run' };
    },
  );
  assert.equal(replayOut.replayed, true);
  assert.equal(executedAgain, false);
  assert.deepEqual(replayOut.result, { ok: true, id: 'first' });

  // 2. Cooldown blocks immediate subsequent run
  await assert.rejects(
    () =>
      guard.runGuarded(
        { clientIp: '198.51.100.10', amountStroops: 10_000_000n },
        async () => ({ ok: true }),
      ),
    (err: unknown) => err instanceof SandboxGuardError && err.code === 'COOLDOWN_ACTIVE',
  );

  // Advance past cooldown -> 2nd run from same IP succeeds (20 XLM daily volume now used)
  nowMs += 6_000;
  await guard.runGuarded(
    { clientIp: '198.51.100.10', amountStroops: 10_000_000n },
    async () => ({ ok: true }),
  );

  // 3. Per-IP rate limit blocks 3rd run from same IP (even with 0 amount)
  nowMs += 6_000;
  await assert.rejects(
    () =>
      guard.runGuarded(
        { clientIp: '198.51.100.10', amountStroops: 0n },
        async () => ({ ok: true }),
      ),
    (err: unknown) => err instanceof SandboxGuardError && err.code === 'IP_RATE_LIMITED',
  );

  // 4. Daily volume cap blocks funded run from a fresh IP
  await assert.rejects(
    () =>
      guard.runGuarded(
        { clientIp: '198.51.100.20', amountStroops: 10_000_000n },
        async () => ({ ok: true }),
      ),
    (err: unknown) => err instanceof SandboxGuardError && err.code === 'DAILY_VOLUME_CAP_EXCEEDED',
  );

  // 5. Global daily execution cap (3rd total execution succeeds with 0 amount, 4th blocked)
  await guard.runGuarded(
    { clientIp: '198.51.100.20', amountStroops: 0n },
    async () => ({ ok: true }),
  );
  nowMs += 6_000;
  await assert.rejects(
    () =>
      guard.runGuarded(
        { clientIp: '198.51.100.21', amountStroops: 0n },
        async () => ({ ok: true }),
      ),
    (err: unknown) => err instanceof SandboxGuardError && err.code === 'GLOBAL_RATE_LIMITED',
  );

  // 6. Emergency kill switch blocks immediately
  guard.setKillSwitch(true);
  await assert.rejects(
    () =>
      guard.runGuarded(
        { clientIp: '198.51.100.99', amountStroops: 0n },
        async () => ({ ok: true }),
      ),
    (err: unknown) => err instanceof SandboxGuardError && err.code === 'KILL_SWITCH_ACTIVE',
  );
});

test('Secret redaction strips Stellar secret seeds and secret fields from strings, objects, and toJSON()', () => {
  const { env, sweeper, depositor } = makeTestEnv();
  const runtime = loadDemoSandboxRuntime(env);
  const signer = new RestrictedSandboxSigner(runtime.config, runtime.secrets);

  const jsonView = JSON.stringify(signer);
  assert.equal(jsonView.includes(sweeper.secret()), false);
  assert.equal(jsonView.includes(depositor.secret()), false);

  const redactedMsg = redactSecretsFromString(
    `RPC error referencing ${sweeper.secret()} and ${depositor.secret()}`,
    [sweeper.secret(), depositor.secret()],
  );
  assert.equal(redactedMsg.includes(sweeper.secret()), false);
  assert.equal(redactedMsg.includes(depositor.secret()), false);
  assert.match(redactedMsg, /REDACTED_STELLAR_SECRET/);

  const redactedObj = redactSecretsDeep(
    {
      safe: 'ok',
      nested: {
        sweeperSecretKey: sweeper.secret(),
        note: `leaked ${depositor.secret()}`,
      },
    },
    [sweeper.secret(), depositor.secret()],
  );
  const serialized = JSON.stringify(redactedObj);
  assert.equal(serialized.includes(sweeper.secret()), false);
  assert.equal(serialized.includes(depositor.secret()), false);
});

test('Negative-test executor verifies real FAILED status, Soroban auth refusal diagnostic, unchanged balance/nonce, and duplicate replay (mocked RPC)', async () => {
  const { env, sweeper, depositor } = makeTestEnv({ DEMO_COOLDOWN_MS: '0' });
  const runtime = loadDemoSandboxRuntime(env);
  const signer = new RestrictedSandboxSigner(runtime.config, runtime.secrets);
  const guard = new SandboxExecutionGuard({
    ipRateLimitMax: 10,
    ipRateLimitWindowMs: 60_000,
    globalDailyMaxExecutions: 20,
    maxSingleAmountStroops: runtime.config.fixedDepositAmountStroops,
    maxDailyVolumeStroops: runtime.config.maxDailyVolumeStroops,
    cooldownMs: 0,
    maxConcurrentExecutions: 1,
    duplicateRequestTtlMs: 60_000,
    killSwitchEnabled: false,
  });

  let sendCount = 0;
  let capturedSignedXdr = '';
  const mockClient: SandboxStellarClient = {
    async getAccount(pub) {
      return new Account(pub, '500');
    },
    async getVaultStateSnapshot() {
      return {
        vaultBalanceStroops: 0n,
        sweepNonce: parseU64(0n) as U64,
        latestLedger: parseLedgerSeq(6390650n) as LedgerSeq,
      };
    },
    async sendSignedTransaction(signedXdr) {
      sendCount += 1;
      capturedSignedXdr = signedXdr;
      const parsed = TransactionBuilder.fromXDR(signedXdr, APPROVED_TESTNET_PASSPHRASE);
      return {
        status: 'PENDING',
        hash: parseHexSha256(Buffer.from(parsed.hash()).toString('hex')),
      };
    },
    async getTransactionStatus() {
      return {
        status: 'FAILED',
        ledger: 6390652,
        diagnosticSummary: 'HostError: Error(Auth, InvalidAction) — Missing authorization for Sweeper',
      };
    },
  };

  const first = await executeNegativeUnauthorizedSweep({
    signer,
    guard,
    client: mockClient,
    clientIp: '203.0.113.5',
    requestId: 'neg-run-1',
    knownSecretsForRedaction: [sweeper.secret(), depositor.secret()],
    sleepFn: async () => {},
  });

  assert.equal(first.replayed, false);
  assert.equal(sendCount, 1);
  assert.equal(first.result.onChainStatus, 'FAILED');
  assert.equal(first.result.expectedRefusalVerified, true);
  assert.equal(first.result.balanceUnchanged, true);
  assert.equal(first.result.nonceUnchanged, true);
  assert.match(first.result.diagnosticSummary, /Error\(Auth, InvalidAction\)/);
  assert.match(first.result.feeNote, /Testnet XLM network fee/i);
  assert.ok(capturedSignedXdr.length > 0);

  // Duplicate requestId replays without submitting a second tx
  const replay = await executeNegativeUnauthorizedSweep({
    signer,
    guard,
    client: mockClient,
    clientIp: '203.0.113.5',
    requestId: 'neg-run-1',
    knownSecretsForRedaction: [sweeper.secret(), depositor.secret()],
    sleepFn: async () => {},
  });
  assert.equal(replay.replayed, true);
  assert.equal(sendCount, 1);
  assert.equal(replay.result.txHash, first.result.txHash);

  // If a mocked chain ever returned SUCCESS for an unauthorized sweep, executor MUST fail closed
  const bypassClient: SandboxStellarClient = {
    ...mockClient,
    async getTransactionStatus() {
      return { status: 'SUCCESS', ledger: 6390655 };
    },
  };
  await assert.rejects(
    () =>
      executeNegativeUnauthorizedSweep({
        signer,
        guard,
        client: bypassClient,
        clientIp: '203.0.113.5',
        requestId: 'neg-run-bypass-check',
        sleepFn: async () => {},
      }),
    (err: unknown) => err instanceof SandboxExecutionError && err.code === 'UNEXPECTED_AUTH_BYPASS',
  );

  // If balance unexpectedly changed after negative tx, executor MUST fail closed
  let snapshotCall = 0;
  const mutatedBalanceClient: SandboxStellarClient = {
    ...mockClient,
    async getVaultStateSnapshot() {
      snapshotCall += 1;
      return {
        vaultBalanceStroops: snapshotCall === 1 ? 10_000_000n : 0n,
        sweepNonce: parseU64(0n) as U64,
        latestLedger: parseLedgerSeq(6390660n) as LedgerSeq,
      };
    },
  };
  await assert.rejects(
    () =>
      executeNegativeUnauthorizedSweep({
        signer,
        guard,
        client: mutatedBalanceClient,
        clientIp: '203.0.113.5',
        requestId: 'neg-run-balance-check',
        sleepFn: async () => {},
      }),
    (err: unknown) => err instanceof SandboxExecutionError && err.code === 'UNEXPECTED_BALANCE_CHANGE',
  );
});
