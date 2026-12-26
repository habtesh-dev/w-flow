import { z } from 'zod';
import {
  HISTORICAL_TESTNET_TRANSACTIONS,
  verifyHorizonTransaction,
  verifyPrimaryTestnetContract,
  type FetchLike,
} from '../../../scripts/verify-testnet-lib.js';
import { type OpsConsoleConfig, redactSecretsFromString } from './config.js';
import {
  PINNED_WASM_SHA256,
  PRIMARY_PROOF_DEPLOYMENT,
  PRIMARY_PROOF_VAULT_CONTRACT_ID,
  PROOF_DEPOSITS,
  PROOF_HISTORICAL_DEPLOYMENTS,
  PROOF_SECURITY_BOUNDARIES,
  PROOF_SETTLEMENTS,
  stellarExpertTxUrl,
  type ConsoleDepositRecord,
  type ConsoleSettlementRecord,
} from './proof-data.js';

export type LiveVerificationStatus = 'VERIFIED' | 'FAILED' | 'UNAVAILABLE' | 'DISABLED';

export interface LiveChainVerificationSnapshot {
  readonly status: LiveVerificationStatus;
  readonly checkedAt: string | null;
  readonly stale: boolean;
  readonly contractCheck: {
    readonly status: LiveVerificationStatus;
    readonly detail: string;
  };
  readonly transactionsChecked: number;
  readonly transactionsVerified: number;
  readonly note: string;
}

export interface OverviewAssetAggregate {
  readonly sacContractId: string;
  readonly assetLabel: string;
  readonly attributedDepositCount: string;
  readonly attributedAmountStroops: string;
  readonly quarantinedDepositCount: string;
  readonly quarantinedAmountStroops: string;
  readonly pendingSweepDepositCount: string;
  readonly pendingSweepAmountStroops: string;
  readonly confirmedSettlementBatchCount: string;
  readonly confirmedSettlementAmountStroops: string;
}

export interface OverviewPayload {
  readonly mode: 'proof' | 'live';
  readonly dataSourceLabel: string;
  readonly evidenceClass: 'HISTORICAL_TESTNET_EVIDENCE' | 'LIVE_CONTROL_PLANE';
  readonly fetchedAt: string;
  readonly stale: boolean;
  readonly upstreamAvailable: boolean;
  readonly upstreamError: string | null;
  readonly metricsScopeNote: string;
  readonly assetAggregates: readonly OverviewAssetAggregate[];
  readonly metrics: {
    readonly attributedDepositCount: number | null;
    readonly totalDepositedStroops: string | null;
    readonly quarantinedDepositCount: number | null;
    readonly quarantinedAmountStroops: string | null;
    readonly settledBatchCount: number | null;
    readonly settledAmountStroops: string | null;
    readonly assetLabel: string;
  };
  readonly vaultHealth: {
    readonly contractId: string | null;
    readonly operationalStatus: 'HEALTHY' | 'DEGRADED' | 'HALTED' | 'HISTORICAL_RECORD' | 'UNAVAILABLE';
    readonly pausedOnChain: boolean | null;
    readonly haltReason: string | null;
    readonly lastHealthCheckAt: string | null;
    readonly pinnedWasmSha256: string;
  };
  readonly reconciliation: {
    readonly status: 'MATCH' | 'DRIFT_HALTED' | 'WASM_MISMATCH_HALTED' | 'UNAVAILABLE';
    readonly deltaStroops: string | null;
    readonly checkedAt: string | null;
    readonly note: string;
  };
  readonly liveChainVerification: LiveChainVerificationSnapshot;
  readonly recentDeposits: readonly ConsoleDepositRecord[];
  readonly recentSettlements: readonly ConsoleSettlementRecord[];
}

export interface DepositsListPayload {
  readonly mode: 'proof' | 'live';
  readonly evidenceClass: 'HISTORICAL_TESTNET_EVIDENCE' | 'LIVE_CONTROL_PLANE';
  readonly fetchedAt: string;
  readonly upstreamAvailable: boolean;
  readonly upstreamError: string | null;
  readonly items: readonly ConsoleDepositRecord[];
  readonly nextCursor: string | null;
  readonly limit: number;
}

export interface SettlementsAndSecurityPayload {
  readonly mode: 'proof' | 'live';
  readonly evidenceClass: 'HISTORICAL_TESTNET_EVIDENCE' | 'LIVE_CONTROL_PLANE';
  readonly fetchedAt: string;
  readonly stale: boolean;
  readonly upstreamAvailable: boolean;
  readonly upstreamError: string | null;
  readonly deployment: typeof PRIMARY_PROOF_DEPLOYMENT | null;
  readonly historicalDeployments: typeof PROOF_HISTORICAL_DEPLOYMENTS;
  readonly settlements: readonly ConsoleSettlementRecord[];
  readonly nextCursor: string | null;
  readonly quarantinedDeposits: readonly ConsoleDepositRecord[];
  readonly vaultHealth: OverviewPayload['vaultHealth'];
  readonly reconciliation: OverviewPayload['reconciliation'];
  readonly liveChainVerification: LiveChainVerificationSnapshot;
  readonly securityBoundaries: typeof PROOF_SECURITY_BOUNDARIES;
}

// --- Zod schemas validating live Control-Plane responses ---

const UpstreamDepositSchema = z.object({
  depositId: z.string(),
  eventId: z.string(),
  vaultId: z.string(),
  vaultContractId: z.string(),
  networkPassphrase: z.string(),
  sacContractId: z.string(),
  classification: z.string(),
  customerId: z.string().nullable(),
  depositAddressId: z.string().nullable(),
  toMuxedId: z.string().nullable(),
  amountStroops: z.string(),
  status: z.string(),
  sweepBatchId: z.string().nullable(),
  ledger: z.string(),
  txHash: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const UpstreamDepositListSchema = z.object({
  items: z.array(UpstreamDepositSchema),
  nextCursor: z.string().nullable(),
  limit: z.number().int(),
});

const UpstreamSettlementSchema = z.object({
  sweepBatchId: z.string(),
  vaultId: z.string(),
  vaultContractId: z.string(),
  networkPassphrase: z.string(),
  sacContractId: z.string(),
  destinationAddress: z.string(),
  expectedNonce: z.string(),
  sweepId: z.string(),
  amountStroops: z.string(),
  isRescue: z.boolean(),
  state: z.string(),
  txHash: z.string().nullable(),
  timeoutLedger: z.string().nullable(),
  confirmedLedger: z.string().nullable(),
  vaultEventId: z.string().nullable(),
  feeStroops: z.string().nullable(),
  errorCode: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const UpstreamSettlementDetailSchema = UpstreamSettlementSchema.extend({
  deposits: z.array(
    z.object({
      depositId: z.string(),
      amountStroops: z.string(),
    }),
  ),
  attempts: z.array(
    z.object({
      attemptId: z.string(),
      phase: z.string(),
      outcome: z.string(),
      rpcProviderId: z.string().nullable(),
      txHash: z.string().nullable(),
      observedChainLedger: z.string().nullable(),
      observedOnChainNonce: z.string().nullable(),
      vaultErrorCode: z.number().nullable(),
      createdAt: z.string(),
    }),
  ),
});

const UpstreamSettlementListSchema = z.object({
  items: z.array(UpstreamSettlementSchema),
  nextCursor: z.string().nullable(),
  limit: z.number().int(),
});

const UpstreamSummarySchema = z.object({
  summary: z.object({
    tenantId: z.string(),
    generatedAt: z.string(),
    vaults: z.array(
      z.object({
        vaultId: z.string(),
        contractId: z.string(),
        networkPassphrase: z.string(),
        status: z.string(),
        pausedOnChain: z.boolean(),
        haltReason: z.string().nullable(),
        lastHealthCheckAt: z.string().nullable(),
      }),
    ),
    assets: z.array(
      z.object({
        sacContractId: z.string(),
        assetDescriptor: z.string().nullable(),
        attributedDepositCount: z.string(),
        attributedAmountStroops: z.string(),
        quarantinedDepositCount: z.string(),
        quarantinedAmountStroops: z.string(),
        pendingSweepDepositCount: z.string(),
        pendingSweepAmountStroops: z.string(),
        confirmedSettlementBatchCount: z.string(),
        confirmedSettlementAmountStroops: z.string(),
        latestDepositAt: z.string().nullable(),
        latestSettlementAt: z.string().nullable(),
      }),
    ),
  }),
});

const UpstreamVaultHealthSchema = z.object({
  vault: z.object({
    vaultId: z.string(),
    contractId: z.string(),
    expectedWasmHash: z.string(),
    status: z.string(),
    pausedOnChain: z.boolean(),
    haltReason: z.string().nullable(),
    lastHealthCheckAt: z.string().nullable(),
    operationalStatus: z.enum(['HEALTHY', 'DEGRADED', 'HALTED']),
    settler: z.object({
      eligibleDepositCount: z.number().int(),
      eligibleTotalStroops: z.string(),
      quarantinedDepositCount: z.number().int(),
    }),
    tokens: z.array(
      z.object({
        sacContractId: z.string(),
        assetDescriptor: z.string(),
        latestReconciliation: z
          .object({
            runId: z.string(),
            status: z.enum(['MATCH', 'DRIFT_HALTED', 'WASM_MISMATCH_HALTED']),
            ledger: z.string(),
            deltaStroops: z.string(),
            checkedAt: z.string(),
          })
          .nullable(),
      }),
    ),
    checkedAt: z.string(),
  }),
});

export interface OpsConsoleDataProviderOptions {
  readonly config: OpsConsoleConfig;
  readonly serverApiKey: string | null;
  readonly fetchFn?: FetchLike;
  readonly nowFn?: () => number;
}

export class OpsConsoleDataProvider {
  private readonly config: OpsConsoleConfig;
  private readonly serverApiKey: string | null;
  private readonly fetchFn: FetchLike;
  private readonly nowFn: () => number;

  private cachedLiveVerify: { expiresAtMs: number; snapshot: LiveChainVerificationSnapshot } | null =
    null;

  constructor(options: OpsConsoleDataProviderOptions) {
    this.config = options.config;
    this.serverApiKey = options.serverApiKey;
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  private safeErrorMessage(err: unknown): string {
    const raw = err instanceof Error ? err.message : String(err);
    const extras = this.serverApiKey ? [this.serverApiKey] : [];
    return redactSecretsFromString(raw, extras);
  }

  private async getLiveChainVerification(): Promise<LiveChainVerificationSnapshot> {
    if (!this.config.enableLiveChainVerify) {
      return {
        status: 'DISABLED',
        checkedAt: null,
        stale: false,
        contractCheck: {
          status: 'DISABLED',
          detail: 'Live Stellar Testnet RPC/Horizon verification is disabled by configuration.',
        },
        transactionsChecked: 0,
        transactionsVerified: 0,
        note: 'Historical evidence is shown without live RPC/Horizon re-verification.',
      };
    }

    const nowMs = this.nowFn();
    if (this.cachedLiveVerify && nowMs < this.cachedLiveVerify.expiresAtMs) {
      return this.cachedLiveVerify.snapshot;
    }

    const checkedAt = new Date(nowMs).toISOString();
    try {
      const contractResult = await verifyPrimaryTestnetContract({
        contractId: PRIMARY_PROOF_VAULT_CONTRACT_ID,
        expectedWasmSha256: PINNED_WASM_SHA256,
        sorobanRpcUrl: this.config.sorobanRpcUrl,
        timeoutMs: this.config.requestTimeoutMs,
        fetchFn: this.fetchFn,
      });

      const txResults = await Promise.all(
        HISTORICAL_TESTNET_TRANSACTIONS.map((tx) =>
          verifyHorizonTransaction(tx, {
            horizonUrl: this.config.horizonUrl,
            timeoutMs: this.config.requestTimeoutMs,
            fetchFn: this.fetchFn,
          }),
        ),
      );

      const verifiedCount = txResults.filter((r) => r.status === 'PASS').length;
      const anyNetworkFailure =
        /request failed|timed out|HTTP 5\d\d/i.test(contractResult.detail) ||
        txResults.some((r) => /request failed|timed out|HTTP 5\d\d/i.test(r.detail));

      const contractStatus: LiveVerificationStatus =
        contractResult.status === 'PASS'
          ? 'VERIFIED'
          : /request failed|timed out|HTTP 5\d\d/i.test(contractResult.detail)
            ? 'UNAVAILABLE'
            : 'FAILED';

      let overallStatus: LiveVerificationStatus;
      if (contractStatus === 'VERIFIED' && verifiedCount === txResults.length) {
        overallStatus = 'VERIFIED';
      } else if (anyNetworkFailure) {
        overallStatus = 'UNAVAILABLE';
      } else {
        overallStatus = 'FAILED';
      }

      const snapshot: LiveChainVerificationSnapshot = {
        status: overallStatus,
        checkedAt,
        stale: false,
        contractCheck: {
          status: contractStatus,
          detail: contractResult.detail,
        },
        transactionsChecked: txResults.length,
        transactionsVerified: verifiedCount,
        note:
          overallStatus === 'VERIFIED'
            ? 'Live read-only Soroban RPC and Horizon checks confirmed the historical Testnet contract, on-chain ContractCode Wasm hash, and all 6 transactions.'
            : overallStatus === 'UNAVAILABLE'
              ? 'Live Stellar Testnet RPC or Horizon verification is currently unavailable. Historical evidence remains visible but is NOT marked live-verified.'
              : 'Live Stellar Testnet verification detected a mismatch or missing on-chain record.',
      };

      this.cachedLiveVerify = {
        expiresAtMs: nowMs + this.config.verifyCacheTtlMs,
        snapshot,
      };
      return snapshot;
    } catch (err) {
      const snapshot: LiveChainVerificationSnapshot = {
        status: 'UNAVAILABLE',
        checkedAt,
        stale: false,
        contractCheck: {
          status: 'UNAVAILABLE',
          detail: `Live Testnet verification unavailable: ${this.safeErrorMessage(err)}`,
        },
        transactionsChecked: HISTORICAL_TESTNET_TRANSACTIONS.length,
        transactionsVerified: 0,
        note: 'Live Stellar Testnet RPC/Horizon verification failed; never reporting PASS when verification is unavailable.',
      };
      this.cachedLiveVerify = {
        expiresAtMs: nowMs + Math.min(this.config.verifyCacheTtlMs, 15_000),
        snapshot,
      };
      return snapshot;
    }
  }

  private async fetchControlPlaneJson<T>(
    pathWithQuery: string,
    schema: z.ZodType<T>,
  ): Promise<T> {
    if (!this.config.controlPlaneUrl || !this.serverApiKey) {
      throw new Error('Live Control-Plane upstream is not configured');
    }
    if (!pathWithQuery.startsWith('/v1/') && !pathWithQuery.startsWith('/health/')) {
      throw new Error('Refusing non-allowlisted upstream path');
    }

    const url = `${this.config.controlPlaneUrl}${pathWithQuery}`;
    const res = await this.fetchFn(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${this.serverApiKey}`,
      },
      signal: AbortSignal.timeout(this.config.requestTimeoutMs),
    });

    if (res.status === 401 || res.status === 403) {
      throw new Error(`Upstream authentication or scope rejected (HTTP ${res.status})`);
    }
    if (res.status === 429) {
      throw new Error('Upstream Control-Plane rate limit reached (HTTP 429)');
    }
    if (!res.ok) {
      throw new Error(`Upstream Control-Plane returned HTTP ${res.status}`);
    }

    const raw = (await res.json()) as unknown;
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new Error('Upstream Control-Plane returned an unexpected response schema');
    }
    return parsed.data;
  }

  async getOverview(): Promise<OverviewPayload> {
    const fetchedAt = new Date(this.nowFn()).toISOString();
    const liveVerify = await this.getLiveChainVerification();

    if (this.config.mode === 'proof') {
      return {
        mode: 'proof',
        dataSourceLabel: 'Sanitized Proof Mode — Committed Clean-Clone Stellar Testnet E2E Evidence',
        evidenceClass: 'HISTORICAL_TESTNET_EVIDENCE',
        fetchedAt,
        stale: false,
        upstreamAvailable: true,
        upstreamError: null,
        metricsScopeNote:
          'Totals reflect the complete 6-transaction clean-clone Stellar Testnet demonstration (2 attributed deposits = 40 XLM, 1 quarantined bare deposit = 5 XLM, 2 settlement batches = 40 XLM). These are historical Testnet demonstration results, not live production metrics.',
        assetAggregates: [
          {
            sacContractId: PRIMARY_PROOF_DEPLOYMENT.xlmSacContractId,
            assetLabel: 'XLM (Testnet Native SAC)',
            attributedDepositCount: '2',
            attributedAmountStroops: '400000000',
            quarantinedDepositCount: '1',
            quarantinedAmountStroops: '50000000',
            pendingSweepDepositCount: '0',
            pendingSweepAmountStroops: '0',
            confirmedSettlementBatchCount: '2',
            confirmedSettlementAmountStroops: '400000000',
          },
        ],
        metrics: {
          attributedDepositCount: 2,
          totalDepositedStroops: '400000000',
          quarantinedDepositCount: 1,
          quarantinedAmountStroops: '50000000',
          settledBatchCount: 2,
          settledAmountStroops: '400000000',
          assetLabel: 'XLM (Testnet Native SAC)',
        },
        vaultHealth: {
          contractId: PRIMARY_PROOF_VAULT_CONTRACT_ID,
          operationalStatus: 'HISTORICAL_RECORD',
          pausedOnChain: false,
          haltReason: null,
          lastHealthCheckAt: null,
          pinnedWasmSha256: PINNED_WASM_SHA256,
        },
        reconciliation: {
          status: 'MATCH',
          deltaStroops: '0',
          checkedAt: null,
          note: 'Historical clean-clone demonstration final reconciliation: MATCH, delta 0 stroops.',
        },
        liveChainVerification: liveVerify,
        recentDeposits: PROOF_DEPOSITS,
        recentSettlements: PROOF_SETTLEMENTS,
      };
    }

    // Live Control-Plane BFF mode (reader-scoped API key, backed by GET /v1/summary — never summing paginated samples)
    try {
      const [summaryRes, depPage, setPage] = await Promise.all([
        this.fetchControlPlaneJson('/v1/summary', UpstreamSummarySchema),
        this.fetchControlPlaneJson('/v1/deposits?limit=10', UpstreamDepositListSchema),
        this.fetchControlPlaneJson('/v1/settlements?limit=10', UpstreamSettlementListSchema),
      ]);

      const resolvedVaultId =
        this.config.controlPlaneVaultId ?? summaryRes.summary.vaults[0]?.vaultId ?? null;
      const health = resolvedVaultId
        ? await this.fetchControlPlaneJson(
            `/v1/vaults/${resolvedVaultId}/health`,
            UpstreamVaultHealthSchema,
          )
        : null;

      const tokenAssetMap = new Map<string, string>();
      for (const a of summaryRes.summary.assets) {
        if (a.assetDescriptor) tokenAssetMap.set(a.sacContractId, a.assetDescriptor);
      }
      if (health) {
        for (const t of health.vault.tokens) {
          tokenAssetMap.set(t.sacContractId, t.assetDescriptor);
        }
      }

      const assetAggregates: OverviewAssetAggregate[] = summaryRes.summary.assets.map((a) => ({
        sacContractId: a.sacContractId,
        assetLabel: a.assetDescriptor ?? a.sacContractId,
        attributedDepositCount: a.attributedDepositCount,
        attributedAmountStroops: a.attributedAmountStroops,
        quarantinedDepositCount: a.quarantinedDepositCount,
        quarantinedAmountStroops: a.quarantinedAmountStroops,
        pendingSweepDepositCount: a.pendingSweepDepositCount,
        pendingSweepAmountStroops: a.pendingSweepAmountStroops,
        confirmedSettlementBatchCount: a.confirmedSettlementBatchCount,
        confirmedSettlementAmountStroops: a.confirmedSettlementAmountStroops,
      }));

      // Only show single-asset KPI amounts when tenant has 0 or 1 asset; never mix distinct assets
      const singleAsset = assetAggregates.length === 1 ? assetAggregates[0]! : null;
      const zeroAssets = assetAggregates.length === 0;
      const totalAttributedCount = assetAggregates.reduce(
        (acc, a) => acc + Number(a.attributedDepositCount),
        0,
      );
      const totalQuarantinedCount = assetAggregates.reduce(
        (acc, a) => acc + Number(a.quarantinedDepositCount),
        0,
      );
      const totalSettledBatches = assetAggregates.reduce(
        (acc, a) => acc + Number(a.confirmedSettlementBatchCount),
        0,
      );

      const recentDeposits: ConsoleDepositRecord[] = depPage.items.map((d) => ({
        depositId: d.depositId,
        dataSource: 'LIVE_CONTROL_PLANE',
        customerRef: null,
        customerId: d.customerId,
        wAddress: null,
        toMuxedId: d.toMuxedId,
        vaultId: d.vaultId,
        vaultContractId: d.vaultContractId,
        sacContractId: d.sacContractId,
        assetLabel: tokenAssetMap.get(d.sacContractId) ?? d.sacContractId,
        amountStroops: d.amountStroops,
        classification: d.classification,
        status: d.status,
        ledger: d.ledger,
        txHash: d.txHash,
        stellarExpertUrl: stellarExpertTxUrl(d.txHash),
        sweepBatchId: d.sweepBatchId,
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
        note: null,
      }));

      const recentSettlements: ConsoleSettlementRecord[] = setPage.items.map((s) => ({
        sweepBatchId: s.sweepBatchId,
        dataSource: 'LIVE_CONTROL_PLANE',
        vaultId: s.vaultId,
        vaultContractId: s.vaultContractId,
        sacContractId: s.sacContractId,
        assetLabel: tokenAssetMap.get(s.sacContractId) ?? s.sacContractId,
        destinationAddress: s.destinationAddress,
        expectedNonce: s.expectedNonce,
        sweepId: s.sweepId,
        amountStroops: s.amountStroops,
        isRescue: s.isRescue,
        state: s.state,
        txHash: s.txHash,
        stellarExpertUrl: s.txHash ? stellarExpertTxUrl(s.txHash) : null,
        confirmedLedger: s.confirmedLedger,
        feeStroops: s.feeStroops,
        errorCode: s.errorCode,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        note: null,
      }));

      const primaryRecon = health?.vault.tokens[0]?.latestReconciliation ?? null;
      const nowMs = this.nowFn();
      const healthAgeSec =
        health?.vault.lastHealthCheckAt != null
          ? Math.floor((nowMs - Date.parse(health.vault.lastHealthCheckAt)) / 1_000)
          : null;
      const stale =
        healthAgeSec !== null && healthAgeSec > this.config.staleThresholdSeconds;

      return {
        mode: 'live',
        dataSourceLabel: 'Live Control-Plane API (Server-Side Read-Only BFF)',
        evidenceClass: 'LIVE_CONTROL_PLANE',
        fetchedAt,
        stale,
        upstreamAvailable: true,
        upstreamError: null,
        metricsScopeNote:
          assetAggregates.length > 1
            ? `Aggregated from GET /v1/summary (${summaryRes.summary.generatedAt}) across ${assetAggregates.length} distinct assets. Distinct assets are never summed together; see the Per-Asset Breakdown table below.`
            : `Exact tenant-scoped all-time aggregates from GET /v1/summary (generated ${summaryRes.summary.generatedAt}).`,
        assetAggregates,
        metrics: {
          attributedDepositCount: totalAttributedCount,
          totalDepositedStroops: singleAsset
            ? singleAsset.attributedAmountStroops
            : zeroAssets
              ? '0'
              : null,
          quarantinedDepositCount: totalQuarantinedCount,
          quarantinedAmountStroops: singleAsset
            ? singleAsset.quarantinedAmountStroops
            : zeroAssets
              ? '0'
              : null,
          settledBatchCount: totalSettledBatches,
          settledAmountStroops: singleAsset
            ? singleAsset.confirmedSettlementAmountStroops
            : zeroAssets
              ? '0'
              : null,
          assetLabel: singleAsset
            ? singleAsset.assetLabel
            : assetAggregates.length > 1
              ? 'Multiple assets (see breakdown)'
              : 'No assets recorded',
        },
        vaultHealth: health
          ? {
              contractId: health.vault.contractId,
              operationalStatus: health.vault.operationalStatus,
              pausedOnChain: health.vault.pausedOnChain,
              haltReason: health.vault.haltReason,
              lastHealthCheckAt: health.vault.lastHealthCheckAt,
              pinnedWasmSha256: health.vault.expectedWasmHash,
            }
          : {
              contractId: null,
              operationalStatus: 'UNAVAILABLE',
              pausedOnChain: null,
              haltReason: null,
              lastHealthCheckAt: null,
              pinnedWasmSha256: PINNED_WASM_SHA256,
            },
        reconciliation: primaryRecon
          ? {
              status: primaryRecon.status,
              deltaStroops: primaryRecon.deltaStroops,
              checkedAt: primaryRecon.checkedAt,
              note: `Latest reconciliation run ${primaryRecon.runId} at ledger ${primaryRecon.ledger}.`,
            }
          : {
              status: 'UNAVAILABLE',
              deltaStroops: null,
              checkedAt: null,
              note: 'No reconciliation snapshot available from Control-Plane.',
            },
        liveChainVerification: liveVerify,
        recentDeposits,
        recentSettlements,
      };
    } catch (err) {
      return {
        mode: 'live',
        dataSourceLabel: 'Live Control-Plane API (Unavailable)',
        evidenceClass: 'LIVE_CONTROL_PLANE',
        fetchedAt,
        stale: true,
        upstreamAvailable: false,
        upstreamError: this.safeErrorMessage(err),
        metricsScopeNote:
          'Upstream Control-Plane is currently unavailable. Metrics are shown as unavailable rather than zero or PASS.',
        assetAggregates: [],
        metrics: {
          attributedDepositCount: null,
          totalDepositedStroops: null,
          quarantinedDepositCount: null,
          quarantinedAmountStroops: null,
          settledBatchCount: null,
          settledAmountStroops: null,
          assetLabel: 'Unavailable',
        },
        vaultHealth: {
          contractId: null,
          operationalStatus: 'UNAVAILABLE',
          pausedOnChain: null,
          haltReason: null,
          lastHealthCheckAt: null,
          pinnedWasmSha256: PINNED_WASM_SHA256,
        },
        reconciliation: {
          status: 'UNAVAILABLE',
          deltaStroops: null,
          checkedAt: null,
          note: 'Reconciliation unavailable while Control-Plane is unreachable.',
        },
        liveChainVerification: liveVerify,
        recentDeposits: [],
        recentSettlements: [],
      };
    }
  }

  async listDeposits(filters: {
    readonly limit?: number;
    readonly cursor?: string | null;
    readonly status?: string | null;
    readonly classification?: string | null;
  }): Promise<DepositsListPayload> {
    const fetchedAt = new Date(this.nowFn()).toISOString();
    const limit = Math.min(Math.max(1, filters.limit ?? 20), this.config.maxPageLimit);

    if (this.config.mode === 'proof') {
      let items = [...PROOF_DEPOSITS];
      if (filters.status) {
        items = items.filter((d) => d.status === filters.status);
      }
      if (filters.classification) {
        items = items.filter((d) => d.classification === filters.classification);
      }
      return {
        mode: 'proof',
        evidenceClass: 'HISTORICAL_TESTNET_EVIDENCE',
        fetchedAt,
        upstreamAvailable: true,
        upstreamError: null,
        items: items.slice(0, limit),
        nextCursor: null,
        limit,
      };
    }

    try {
      const qs = new URLSearchParams();
      qs.set('limit', String(limit));
      if (filters.cursor) qs.set('cursor', filters.cursor);
      if (filters.status) qs.set('status', filters.status);
      if (filters.classification) qs.set('classification', filters.classification);

      const page = await this.fetchControlPlaneJson(
        `/v1/deposits?${qs.toString()}`,
        UpstreamDepositListSchema,
      );
      return {
        mode: 'live',
        evidenceClass: 'LIVE_CONTROL_PLANE',
        fetchedAt,
        upstreamAvailable: true,
        upstreamError: null,
        items: page.items.map((d) => ({
          depositId: d.depositId,
          dataSource: 'LIVE_CONTROL_PLANE',
          customerRef: null,
          customerId: d.customerId,
          wAddress: null,
          toMuxedId: d.toMuxedId,
          vaultId: d.vaultId,
          vaultContractId: d.vaultContractId,
          sacContractId: d.sacContractId,
          assetLabel: d.sacContractId,
          amountStroops: d.amountStroops,
          classification: d.classification,
          status: d.status,
          ledger: d.ledger,
          txHash: d.txHash,
          stellarExpertUrl: stellarExpertTxUrl(d.txHash),
          sweepBatchId: d.sweepBatchId,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
          note: null,
        })),
        nextCursor: page.nextCursor,
        limit: page.limit,
      };
    } catch (err) {
      return {
        mode: 'live',
        evidenceClass: 'LIVE_CONTROL_PLANE',
        fetchedAt,
        upstreamAvailable: false,
        upstreamError: this.safeErrorMessage(err),
        items: [],
        nextCursor: null,
        limit,
      };
    }
  }

  async getDepositById(depositId: string): Promise<ConsoleDepositRecord | null> {
    if (this.config.mode === 'proof') {
      return PROOF_DEPOSITS.find((d) => d.depositId === depositId) ?? null;
    }
    const res = await this.fetchControlPlaneJson(
      `/v1/deposits/${encodeURIComponent(depositId)}`,
      z.object({ deposit: UpstreamDepositSchema }),
    );
    const d = res.deposit;
    return {
      depositId: d.depositId,
      dataSource: 'LIVE_CONTROL_PLANE',
      customerRef: null,
      customerId: d.customerId,
      wAddress: null,
      toMuxedId: d.toMuxedId,
      vaultId: d.vaultId,
      vaultContractId: d.vaultContractId,
      sacContractId: d.sacContractId,
      assetLabel: d.sacContractId,
      amountStroops: d.amountStroops,
      classification: d.classification,
      status: d.status,
      ledger: d.ledger,
      txHash: d.txHash,
      stellarExpertUrl: stellarExpertTxUrl(d.txHash),
      sweepBatchId: d.sweepBatchId,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      note: null,
    };
  }

  async getSettlementById(sweepBatchId: string): Promise<ConsoleSettlementRecord | null> {
    if (this.config.mode === 'proof') {
      return PROOF_SETTLEMENTS.find((s) => s.sweepBatchId === sweepBatchId) ?? null;
    }
    const res = await this.fetchControlPlaneJson(
      `/v1/settlements/${encodeURIComponent(sweepBatchId)}`,
      z.object({ settlement: UpstreamSettlementDetailSchema }),
    );
    const s = res.settlement;
    return {
      sweepBatchId: s.sweepBatchId,
      dataSource: 'LIVE_CONTROL_PLANE',
      vaultId: s.vaultId,
      vaultContractId: s.vaultContractId,
      sacContractId: s.sacContractId,
      assetLabel: s.sacContractId,
      destinationAddress: s.destinationAddress,
      expectedNonce: s.expectedNonce,
      sweepId: s.sweepId,
      amountStroops: s.amountStroops,
      isRescue: s.isRescue,
      state: s.state,
      txHash: s.txHash,
      stellarExpertUrl: s.txHash ? stellarExpertTxUrl(s.txHash) : null,
      confirmedLedger: s.confirmedLedger,
      feeStroops: s.feeStroops,
      errorCode: s.errorCode,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      deposits: s.deposits,
      attempts: s.attempts,
      note: null,
    };
  }

  async getSettlementsAndSecurity(): Promise<SettlementsAndSecurityPayload> {
    const overview = await this.getOverview();

    if (this.config.mode === 'proof') {
      return {
        mode: 'proof',
        evidenceClass: 'HISTORICAL_TESTNET_EVIDENCE',
        fetchedAt: overview.fetchedAt,
        stale: false,
        upstreamAvailable: true,
        upstreamError: null,
        deployment: PRIMARY_PROOF_DEPLOYMENT,
        historicalDeployments: PROOF_HISTORICAL_DEPLOYMENTS,
        settlements: PROOF_SETTLEMENTS,
        nextCursor: null,
        quarantinedDeposits: PROOF_DEPOSITS.filter((d) => d.status === 'QUARANTINED'),
        vaultHealth: overview.vaultHealth,
        reconciliation: overview.reconciliation,
        liveChainVerification: overview.liveChainVerification,
        securityBoundaries: PROOF_SECURITY_BOUNDARIES,
      };
    }

    const quarantined = await this.listDeposits({ status: 'QUARANTINED', limit: 25 });
    return {
      mode: 'live',
      evidenceClass: 'LIVE_CONTROL_PLANE',
      fetchedAt: overview.fetchedAt,
      stale: overview.stale,
      upstreamAvailable: overview.upstreamAvailable && quarantined.upstreamAvailable,
      upstreamError: overview.upstreamError ?? quarantined.upstreamError,
      deployment: null,
      historicalDeployments: PROOF_HISTORICAL_DEPLOYMENTS,
      settlements: overview.recentSettlements,
      nextCursor: null,
      quarantinedDeposits: quarantined.items,
      vaultHealth: overview.vaultHealth,
      reconciliation: overview.reconciliation,
      liveChainVerification: overview.liveChainVerification,
      securityBoundaries: PROOF_SECURITY_BOUNDARIES,
    };
  }
}
