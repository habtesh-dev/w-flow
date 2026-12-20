import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import type { Pool } from 'pg';
import {
  type AccountAddress,
  type ContractId,
  type HexSha256,
  type WFlowVaultInfo,
  deriveVaultKeeperLockKey,
  deriveVaultSettlerLockKey,
  parseAccountAddress,
  parseContractId,
  parseHexSha256,
  parseI128,
  parseLedgerSeq,
  parseNonNegativeI128,
  parseU64,
} from '../../../packages/core/src/index.js';
import { type SettlementVaultRecord, createDbLogger } from '../../../packages/db/src/index.js';
import {
  ConsensusKeeperRpcClient,
  ForbiddenKeeperEnvError,
  KEEPER_PINNED_WASM_SHA256,
  type KeeperConfig,
  KeeperRpcArchivalError,
  KeeperRpcDisagreementError,
  type KeeperRpcProvider,
  KeeperRpcTransientError,
  KeeperScheduler,
  KeeperStartupError,
  type VaultKeeperReport,
  assertNoSigningKeysInKeeperEnv,
  classifyKeeperDiscoveryError,
  loadKeeperConfig,
  redactKeeperRpcUrl,
  startKeeperService,
} from '../src/index.js';

const TESTNET = Networks.TESTNET;
const VAULT_C = parseContractId('CABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34HS3K');
const SAC_C = parseContractId('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');
const NET_ID_HEX = parseHexSha256(crypto.createHash('sha256').update(TESTNET, 'utf8').digest('hex'));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function makeVaultInfo(overrides: Partial<WFlowVaultInfo> = {}): WFlowVaultInfo {
  const g = parseAccountAddress(Keypair.random().publicKey());
  return {
    protocolTag: 'WFLOWVLT',
    version: 1,
    networkIdHex: NET_ID_HEX,
    admin: g,
    pendingAdmin: null,
    sweeper: g,
    pauser: g,
    paused: false,
    sweepNonce: parseU64('0'),
    tokenCount: 1,
    destinationCount: 1,
    maxAllowedTokens: 16,
    maxAllowedDestinations: 16,
    ...overrides,
  };
}

function makeMockProvider(params: {
  readonly providerId: string;
  readonly ledger: bigint;
  readonly wasmHash?: HexSha256;
  readonly vaultInfo: WFlowVaultInfo;
  readonly balance?: bigint;
  readonly totalSwept?: bigint;
  readonly totalRescued?: bigint;
  readonly failWith?: Error;
}): KeeperRpcProvider {
  const l = parseLedgerSeq(params.ledger);
  return {
    providerId: params.providerId,
    getHealth: async () => {
      if (params.failWith) throw params.failWith;
      return {
        providerId: params.providerId,
        status: 'healthy',
        oldestLedger: parseLedgerSeq('900'),
        latestLedger: l,
      };
    },
    getContractWasmHash: async () => {
      if (params.failWith) throw params.failWith;
      return { wasmHash: params.wasmHash ?? KEEPER_PINNED_WASM_SHA256, latestLedger: l };
    },
    readVaultInfo: async () => {
      if (params.failWith) throw params.failWith;
      return { vaultInfo: params.vaultInfo, latestLedger: l };
    },
    readVaultTokenState: async ({ sacContractId }) => {
      if (params.failWith) throw params.failWith;
      return {
        sacContractId,
        balanceStroops: parseI128(params.balance ?? 20_000_000n),
        totalSweptStroops: parseNonNegativeI128(params.totalSwept ?? 0n),
        totalRescuedStroops: parseNonNegativeI128(params.totalRescued ?? 0n),
        minObservedLedger: l,
      };
    },
  };
}

function makeVaultRecord(id: string): SettlementVaultRecord {
  const g = parseAccountAddress(Keypair.random().publicKey());
  return {
    vaultId: id,
    networkPassphrase: TESTNET,
    contractId: VAULT_C,
    expectedWasmHash: KEEPER_PINNED_WASM_SHA256,
    lastVerifiedWasmHash: KEEPER_PINNED_WASM_SHA256,
    status: 'ACTIVE',
    pausedOnChain: false,
    haltReason: null,
    adminAddress: g,
    sweeperAddress: g,
    pauserAddress: g,
    openingLedger: parseLedgerSeq('1000'),
    lastHealthCheckAt: new Date(),
  };
}

function makeConfig(overrides: Partial<KeeperConfig> = {}): KeeperConfig {
  return {
    databaseUrl: 'postgres://wflow:wflow@127.0.0.1:5432/wflow_dev',
    networkPassphrase: TESTNET,
    primaryRpcUrl: 'https://soroban-testnet.stellar.org',
    primaryRpcProviderId: 'primary',
    secondaryRpcUrl: undefined,
    secondaryRpcProviderId: 'secondary',
    rpcTimeoutMs: 5_000,
    pollIntervalMs: 250,
    maxConcurrentVaults: 2,
    shutdownTimeoutMs: 1_000,
    maxIndexerLagLedgers: 10n,
    maxIndexerStaleSeconds: 120,
    maxInFlightBatchAgeSeconds: 300,
    maxSweepBacklogAgeSeconds: 600,
    maxHealthAgeSeconds: 120,
    maxReconAgeSeconds: 300,
    maxProviderLedgerSkew: 10n,
    logLevel: 'silent',
    ...overrides,
  };
}

describe('apps/keeper config, security boundary, consensus RPC & scheduler unit tests (Phase 3E)', () => {
  it('enforces zero-signing-key boundary, Mainnet refusal, RPC URL redaction, and domain-separated lock key', () => {
    const baseEnv: NodeJS.ProcessEnv = {
      DATABASE_URL: 'postgres://wflow:wflow@127.0.0.1:5432/wflow_dev',
      PRIMARY_RPC_URL: 'https://user:pass@rpc.example.com/v2/secret?api_key=123#frag',
    };
    const cfg = loadKeeperConfig(baseEnv, { loadDotEnv: false });
    assert.equal(cfg.networkPassphrase, TESTNET);
    assert.equal(redactKeeperRpcUrl(cfg.primaryRpcUrl), 'https://rpc.example.com');
    assert.equal(redactKeeperRpcUrl('ftp://bad.host/x'), '[REDACTED_NON_HTTP_URL]');

    // Keeper MUST reject ALL signing keys — Admin, Pauser, Sweeper, Mnemonic, or stray Stellar S... seed
    const seed = Keypair.random().secret();
    for (const badEnv of [
      { ...baseEnv, SWEEPER_SECRET_KEY: seed },
      { ...baseEnv, ADMIN_SECRET_KEY: seed },
      { ...baseEnv, PAUSER_SECRET_KEY: seed },
      { ...baseEnv, SOME_PRIVATE_KEY: 'abc' },
      { ...baseEnv, MNEMONIC: 'word1 word2' },
      { ...baseEnv, RANDOM_VAR: seed },
    ]) {
      assert.throws(() => assertNoSigningKeysInKeeperEnv(badEnv), ForbiddenKeeperEnvError);
    }

    // Mainnet passphrase strictly refused
    assert.throws(
      () =>
        loadKeeperConfig(
          { ...baseEnv, KEEPER_NETWORK_PASSPHRASE: Networks.PUBLIC },
          { loadDotEnv: false },
        ),
      /Mainnet/i,
    );

    // Keeper lock key is domain-separated from Settler lock key
    const vid = crypto.randomUUID();
    assert.notEqual(deriveVaultKeeperLockKey(vid), deriveVaultSettlerLockKey(vid));
  });

  it('enforces conservative multi-provider RPC consensus, archival fail-closed, and disagreement detection', async () => {
    const info = makeVaultInfo();
    const src = info.sweeper as AccountAddress;

    // 1. Clean dual-provider agreement (slight 1-ledger skew within tolerance)
    const p1 = makeMockProvider({ providerId: 'primary', ledger: 1010n, vaultInfo: info });
    const p2 = makeMockProvider({ providerId: 'secondary', ledger: 1011n, vaultInfo: info });
    const consensusClient = new ConsensusKeeperRpcClient([p1, p2], { maxProviderLedgerSkew: 5n });
    const ok = await consensusClient.probeVaultAuthoritativeState({
      sourceAccount: src,
      networkPassphrase: TESTNET,
      vaultContractId: VAULT_C,
      tokenContractIds: [SAC_C],
    });
    assert.equal(ok.allProvidersResponded, true);
    assert.equal(ok.authoritative.providerId, 'secondary');
    assert.equal(ok.degradedProviders.length, 0);

    // 2. Wasm hash disagreement -> KeeperRpcDisagreementError
    const pBadWasm = makeMockProvider({
      providerId: 'secondary',
      ledger: 1010n,
      vaultInfo: info,
      wasmHash: parseHexSha256('99'.repeat(32)),
    });
    await assert.rejects(
      () =>
        new ConsensusKeeperRpcClient([p1, pBadWasm]).probeVaultAuthoritativeState({
          sourceAccount: src,
          networkPassphrase: TESTNET,
          vaultContractId: VAULT_C,
          tokenContractIds: [SAC_C],
        }),
      KeeperRpcDisagreementError,
    );

    // 3. Same-ledger balance disagreement -> KeeperRpcDisagreementError
    const pBadBal = makeMockProvider({
      providerId: 'secondary',
      ledger: 1010n,
      vaultInfo: info,
      balance: 19_999_999n,
    });
    await assert.rejects(
      () =>
        new ConsensusKeeperRpcClient([p1, pBadBal]).probeVaultAuthoritativeState({
          sourceAccount: src,
          networkPassphrase: TESTNET,
          vaultContractId: VAULT_C,
          tokenContractIds: [SAC_C],
        }),
      KeeperRpcDisagreementError,
    );

    // 4. Non-monotonic sweep_nonce regression at higher ledger -> KeeperRpcDisagreementError
    const pHigherOldNonce = makeMockProvider({
      providerId: 'secondary',
      ledger: 1012n,
      vaultInfo: { ...info, sweepNonce: parseU64('0') },
    });
    const pLowerNewNonce = makeMockProvider({
      providerId: 'primary',
      ledger: 1010n,
      vaultInfo: { ...info, sweepNonce: parseU64('1') },
    });
    await assert.rejects(
      () =>
        new ConsensusKeeperRpcClient([pLowerNewNonce, pHigherOldNonce]).probeVaultAuthoritativeState({
          sourceAccount: src,
          networkPassphrase: TESTNET,
          vaultContractId: VAULT_C,
          tokenContractIds: [SAC_C],
        }),
      KeeperRpcDisagreementError,
    );

    // 5. Archival error on Secondary NEVER masked by healthy Primary!
    const pArchival = makeMockProvider({
      providerId: 'secondary',
      ledger: 1010n,
      vaultInfo: info,
      failWith: new KeeperRpcArchivalError('secondary', 'restorePreamble required'),
    });
    await assert.rejects(
      () =>
        new ConsensusKeeperRpcClient([p1, pArchival]).probeVaultAuthoritativeState({
          sourceAccount: src,
          networkPassphrase: TESTNET,
          vaultContractId: VAULT_C,
          tokenContractIds: [SAC_C],
        }),
      KeeperRpcArchivalError,
    );

    // 6. Single-provider transient failure degrades gracefully with explicit degradedProviders
    const pDown = makeMockProvider({
      providerId: 'secondary',
      ledger: 1010n,
      vaultInfo: info,
      failWith: new KeeperRpcTransientError('secondary', 'HTTP 503'),
    });
    const degraded = await new ConsensusKeeperRpcClient([p1, pDown]).probeVaultAuthoritativeState({
      sourceAccount: src,
      networkPassphrase: TESTNET,
      vaultContractId: VAULT_C,
      tokenContractIds: [SAC_C],
    });
    assert.equal(degraded.allProvidersResponded, false);
    assert.equal(degraded.degradedProviders.length, 1);
    assert.equal(degraded.degradedProviders[0]?.providerId, 'secondary');
  });

  it('runs KeeperScheduler with bounded concurrency, overlap protection, failure isolation, graceful drain & startKeeperService lifecycle', async () => {
    const stubPool = {
      query: async () => ({ rows: [] }),
      end: async () => undefined,
    } as unknown as Pool;
    const stubRpc = new ConsensusKeeperRpcClient([
      makeMockProvider({ providerId: 'primary', ledger: 1010n, vaultInfo: makeVaultInfo() }),
    ]);
    const logger = createDbLogger('silent');

    assert.equal(
      classifyKeeperDiscoveryError(Object.assign(new Error('down'), { code: 'ECONNREFUSED' })),
      'TRANSIENT_DB_ERROR',
    );
    assert.equal(classifyKeeperDiscoveryError(new Error('other')), 'UNEXPECTED_DISCOVERY_ERROR');

    const vaults = Array.from({ length: 4 }, (_, i) => makeVaultRecord(`kv-${i + 1}`));
    let active = 0;
    let peak = 0;
    let discoveryCall = 0;

    const makeOkReport = (vaultId: string, contractId: ContractId): VaultKeeperReport => ({
      outcome: 'INSPECTED',
      vaultId,
      contractId,
      overallHealth: 'HEALTHY',
      vaultStatus: 'ACTIVE',
      pausedOnChain: false,
      haltReason: null,
      observedWasmHash: KEEPER_PINNED_WASM_SHA256,
      observedChainLedger: '1010',
      onChainSweepNonce: '0',
      reconciliationStatus: 'MATCH',
      tokenReconciliations: [],
      indexerActivity: null,
      settlerActivity: null,
      eligibility: null,
      alerts: [],
      checkedAt: new Date().toISOString(),
    });

    const scheduler = new KeeperScheduler({
      pool: stubPool,
      rpcClient: stubRpc,
      config: makeConfig({ maxConcurrentVaults: 2 }),
      logger,
      listVaultsFn: async () => {
        discoveryCall += 1;
        if (discoveryCall === 1) {
          throw Object.assign(new Error('PG timeout'), { code: '57P01' });
        }
        return vaults;
      },
      inspectVaultFn: async ({ vault }) => {
        if (vault.vaultId === 'kv-2') {
          throw new Error('Isolated unexpected inspection error');
        }
        active += 1;
        peak = Math.max(peak, active);
        await sleep(30);
        active -= 1;
        return makeOkReport(vault.vaultId, vault.contractId);
      },
    });

    // Tick 1: transient DB error caught cleanly
    const t1 = await scheduler.runTick();
    assert.equal(t1.discoveryErrorKind, 'TRANSIENT_DB_ERROR');
    assert.equal(scheduler.consecutiveDiscoveryFailures, 1);

    // Tick 2: recovers, enforces bounded concurrency === 2, isolates kv-2 failure
    const t2 = await scheduler.runTick();
    assert.equal(scheduler.consecutiveDiscoveryFailures, 0);
    assert.equal(t2.reports.length, 3);
    assert.equal(t2.errors.length, 1);
    assert.equal(t2.errors[0]?.vaultId, 'kv-2');
    assert.equal(peak, 2);

    const snap = scheduler.getOperationalSnapshot();
    assert.equal(snap.vaults.length, 3);
    assert.equal(snap.totalInspectionErrors, 1);

    // Graceful shutdown stops further ticks
    const drain = await scheduler.stop();
    assert.equal(drain.drainedCleanly, true);
    assert.equal((await scheduler.runTick()).skippedBecauseDraining, true);

    // startKeeperService rejects forbidden signing key and unmigrated DB, and cleans up SIGTERM handlers
    const baseEnv: NodeJS.ProcessEnv = {
      DATABASE_URL: 'postgres://wflow:wflow@127.0.0.1:5432/wflow_dev',
      PRIMARY_RPC_URL: 'https://soroban-testnet.stellar.org',
      LOG_LEVEL: 'silent',
    };
    await assert.rejects(
      () =>
        startKeeperService({
          env: { ...baseEnv, SWEEPER_SECRET_KEY: Keypair.random().secret() },
          loadDotEnv: false,
        }),
      ForbiddenKeeperEnvError,
    );
    const unmigratedPool = {
      query: async (sql: string) =>
        sql.includes('schema_migrations') ? { rows: [] } : { rows: [{ '?column?': 1 }] },
      end: async () => undefined,
    } as unknown as Pool;
    await assert.rejects(
      () =>
        startKeeperService({
          env: baseEnv,
          loadDotEnv: false,
          pool: unmigratedPool,
          registerSignalHandlers: false,
        }),
      KeeperStartupError,
    );

    const migratedPool = {
      query: async (sql: string) =>
        sql.includes('schema_migrations')
          ? { rows: [{ version: '0003_settler_audit.sql' }] }
          : { rows: [{ '?column?': 1 }] },
      end: async () => undefined,
    } as unknown as Pool;
    const sigTermBefore = process.listenerCount('SIGTERM');
    const handle = await startKeeperService({
      env: baseEnv,
      loadDotEnv: false,
      pool: migratedPool,
      listVaultsFn: async () => [],
      registerSignalHandlers: true,
    });
    assert.equal(process.listenerCount('SIGTERM'), sigTermBefore + 1);
    const shut = await handle.shutdown('SIGTERM');
    assert.equal(shut.exitCode, 0);
    assert.equal(shut.drain.drainedCleanly, true);
    assert.equal(process.listenerCount('SIGTERM'), sigTermBefore);
  });
});
