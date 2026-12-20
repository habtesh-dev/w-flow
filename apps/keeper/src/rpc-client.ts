import {
  Account,
  Address,
  Contract,
  Memo,
  TransactionBuilder,
  rpc,
  scValToBigInt,
  xdr,
} from '@stellar/stellar-sdk';
import {
  type AccountAddress,
  type ContractId,
  type HexSha256,
  type I128,
  type LedgerSeq,
  type NonNegativeI128,
  type WFlowVaultInfo,
  decodeVaultInfoScVal,
  extractExecutableWasmHashHex,
  parseI128,
  parseNonNegativeI128,
  parseRpcLedgerSeq,
} from '../../../packages/core/src/index.js';
import { redactKeeperRpcUrl } from './config.js';

export class KeeperRpcTransientError extends Error {
  readonly providerId: string;
  readonly httpStatus: number | undefined;

  constructor(providerId: string, message: string, httpStatus?: number) {
    super(`[${providerId}] Transient RPC error: ${message}`);
    this.name = 'KeeperRpcTransientError';
    this.providerId = providerId;
    this.httpStatus = httpStatus;
  }
}

export class KeeperRpcProtocolError extends Error {
  readonly providerId: string;

  constructor(providerId: string, message: string) {
    super(`[${providerId}] RPC protocol error: ${message}`);
    this.name = 'KeeperRpcProtocolError';
    this.providerId = providerId;
  }
}

export class KeeperRpcArchivalError extends Error {
  readonly providerId: string;
  readonly restoreLedgerKeys: readonly string[];

  constructor(
    providerId: string,
    message: string,
    restoreLedgerKeys: readonly string[] = [],
  ) {
    super(`[${providerId}] Archival/restoration required: ${message}`);
    this.name = 'KeeperRpcArchivalError';
    this.providerId = providerId;
    this.restoreLedgerKeys = restoreLedgerKeys;
  }
}

export class KeeperRpcDisagreementError extends Error {
  readonly providerA: string;
  readonly providerB: string;
  readonly detail: string;

  constructor(providerA: string, providerB: string, detail: string) {
    super(`RPC provider disagreement between ${providerA} and ${providerB}: ${detail}`);
    this.name = 'KeeperRpcDisagreementError';
    this.providerA = providerA;
    this.providerB = providerB;
    this.detail = detail;
  }
}

export interface KeeperRpcHealth {
  readonly providerId: string;
  readonly status: string;
  readonly oldestLedger: LedgerSeq;
  readonly latestLedger: LedgerSeq;
}

export interface KeeperTokenOnChainState {
  readonly sacContractId: ContractId;
  readonly balanceStroops: I128;
  readonly totalSweptStroops: NonNegativeI128;
  readonly totalRescuedStroops: NonNegativeI128;
  readonly minObservedLedger: LedgerSeq;
}

export interface KeeperVaultProviderObservation {
  readonly providerId: string;
  readonly health: KeeperRpcHealth;
  readonly wasmHash: HexSha256;
  readonly vaultInfo: WFlowVaultInfo;
  readonly tokenStates: ReadonlyMap<ContractId, KeeperTokenOnChainState>;
  readonly minObservedLedger: LedgerSeq;
}

export interface KeeperConsensusProbeResult {
  readonly authoritative: KeeperVaultProviderObservation;
  readonly observations: readonly KeeperVaultProviderObservation[];
  readonly degradedProviders: readonly { readonly providerId: string; readonly error: string }[];
  readonly allProvidersResponded: boolean;
}

/**
 * Strictly read-only RPC provider boundary for apps/keeper.
 * Intentionally exposes ZERO transaction submission or signing methods.
 */
export interface KeeperRpcProvider {
  readonly providerId: string;
  getHealth(): Promise<KeeperRpcHealth>;
  getContractWasmHash(contractId: ContractId): Promise<{
    readonly wasmHash: HexSha256;
    readonly latestLedger: LedgerSeq;
  }>;
  readVaultInfo(params: {
    readonly sourceAccount: AccountAddress;
    readonly networkPassphrase: string;
    readonly vaultContractId: ContractId;
  }): Promise<{ readonly vaultInfo: WFlowVaultInfo; readonly latestLedger: LedgerSeq }>;
  readVaultTokenState(params: {
    readonly sourceAccount: AccountAddress;
    readonly networkPassphrase: string;
    readonly vaultContractId: ContractId;
    readonly sacContractId: ContractId;
  }): Promise<KeeperTokenOnChainState>;
}

interface JsonRpcEnvelope {
  readonly jsonrpc?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code?: unknown; readonly message?: unknown };
}

function minLedger(a: LedgerSeq, b: LedgerSeq): LedgerSeq {
  return a <= b ? a : b;
}

function buildUnsignedReadOnlyTxXdr(params: {
  readonly sourceAccount: AccountAddress;
  readonly networkPassphrase: string;
  readonly operation: xdr.Operation;
}): string {
  // Soroban simulateTransaction only requires a syntactically valid G... source public key;
  // zero private key or signature is ever used.
  const dummyAccount = new Account(params.sourceAccount, '0');
  return new TransactionBuilder(dummyAccount, {
    fee: '100',
    networkPassphrase: params.networkPassphrase,
  })
    .addMemo(Memo.none())
    .addOperation(params.operation)
    .setTimeout(30)
    .build()
    .toXDR();
}

export class JsonRpcKeeperProvider implements KeeperRpcProvider {
  readonly providerId: string;
  private readonly url: string;
  private readonly redactedOrigin: string;
  private readonly timeoutMs: number;
  private nextId = 1;

  constructor(params: {
    readonly providerId: string;
    readonly url: string;
    readonly timeoutMs: number;
  }) {
    this.providerId = params.providerId;
    this.url = params.url;
    this.redactedOrigin = redactKeeperRpcUrl(params.url);
    this.timeoutMs = params.timeoutMs;
  }

  private async callRpc(method: string, params?: unknown): Promise<Record<string, unknown>> {
    const id = this.nextId;
    this.nextId += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let res: Response;
    try {
      res = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          params === undefined ? { jsonrpc: '2.0', id, method } : { jsonrpc: '2.0', id, method, params },
        ),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const msg = err instanceof Error ? err.message : String(err);
      throw new KeeperRpcTransientError(
        this.providerId,
        `${method} to ${this.redactedOrigin} failed: ${msg}`,
      );
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 429 || res.status >= 500) {
      throw new KeeperRpcTransientError(
        this.providerId,
        `${method} to ${this.redactedOrigin} returned HTTP ${res.status}`,
        res.status,
      );
    }
    if (!res.ok) {
      throw new KeeperRpcProtocolError(
        this.providerId,
        `${method} to ${this.redactedOrigin} returned non-retryable HTTP ${res.status}`,
      );
    }

    let payload: JsonRpcEnvelope;
    try {
      payload = (await res.json()) as JsonRpcEnvelope;
    } catch (err) {
      throw new KeeperRpcProtocolError(
        this.providerId,
        `${method} returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (payload.error) {
      const code = String(payload.error.code ?? 'unknown');
      const msg = String(payload.error.message ?? 'unknown RPC error');
      if (Number(code) === -32000 || /timeout|try again|overloaded/i.test(msg)) {
        throw new KeeperRpcTransientError(this.providerId, `${method} RPC error ${code}: ${msg}`);
      }
      throw new KeeperRpcProtocolError(this.providerId, `${method} RPC error ${code}: ${msg}`);
    }

    if (!payload.result || typeof payload.result !== 'object' || Array.isArray(payload.result)) {
      throw new KeeperRpcProtocolError(this.providerId, `${method} returned missing/malformed result`);
    }
    return payload.result as Record<string, unknown>;
  }

  async getHealth(): Promise<KeeperRpcHealth> {
    const result = await this.callRpc('getHealth');
    const status = typeof result['status'] === 'string' ? result['status'] : '';
    const latestRaw = result['latestLedger'];
    const oldestRaw = result['oldestLedger'];
    if (status !== 'healthy' || typeof latestRaw !== 'number' || typeof oldestRaw !== 'number') {
      throw new KeeperRpcProtocolError(
        this.providerId,
        `Unhealthy or malformed getHealth response (status=${status})`,
      );
    }
    return {
      providerId: this.providerId,
      status,
      oldestLedger: parseRpcLedgerSeq(oldestRaw),
      latestLedger: parseRpcLedgerSeq(latestRaw),
    };
  }

  async getContractWasmHash(contractId: ContractId): Promise<{
    readonly wasmHash: HexSha256;
    readonly latestLedger: LedgerSeq;
  }> {
    const contract = new Contract(contractId);
    const keyXdr = contract.getFootprint().toXDR('base64');
    const result = await this.callRpc('getLedgerEntries', { keys: [keyXdr] });

    const latestRaw = result['latestLedger'];
    if (typeof latestRaw !== 'number') {
      throw new KeeperRpcProtocolError(this.providerId, 'getLedgerEntries missing latestLedger');
    }
    const latestLedger = parseRpcLedgerSeq(latestRaw);

    const entries = result['entries'];
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new KeeperRpcArchivalError(
        this.providerId,
        `Contract instance entry for ${contractId} missing or archived`,
        [keyXdr],
      );
    }

    const first = entries[0] as { xdr?: unknown };
    if (typeof first?.xdr !== 'string') {
      throw new KeeperRpcProtocolError(this.providerId, 'getLedgerEntries entry missing xdr');
    }

    const ledgerData = xdr.LedgerEntryData.fromXDR(first.xdr, 'base64');
    if (ledgerData.type !== 'contractData') {
      throw new KeeperRpcProtocolError(
        this.providerId,
        `Expected contractData ledger entry, got ${ledgerData.type}`,
      );
    }
    const scVal = ledgerData.contractData.val;
    if (scVal.type !== 'scvContractInstance') {
      throw new KeeperRpcProtocolError(
        this.providerId,
        `Expected scvContractInstance ScVal, got ${scVal.type}`,
      );
    }
    const wasmHash = extractExecutableWasmHashHex(scVal.instance);
    return { wasmHash, latestLedger };
  }

  private async simulateReadOnlyScVal(params: {
    readonly sourceAccount: AccountAddress;
    readonly networkPassphrase: string;
    readonly operation: xdr.Operation;
    readonly label: string;
  }): Promise<{ readonly retval: xdr.ScVal; readonly latestLedger: LedgerSeq }> {
    const txXdr = buildUnsignedReadOnlyTxXdr(params);
    const raw = await this.callRpc('simulateTransaction', { transaction: txXdr });
    const parsed = rpc.parseRawSimulation(
      raw as unknown as rpc.Api.RawSimulateTransactionResponse,
    );
    const latestLedger = parseRpcLedgerSeq(parsed.latestLedger);

    // CRITICAL SDK ORDER: check isSimulationError -> isSimulationRestore -> isSimulationSuccess
    if (rpc.Api.isSimulationError(parsed)) {
      if (/archived|restore/i.test(parsed.error)) {
        throw new KeeperRpcArchivalError(this.providerId, `${params.label}: ${parsed.error}`);
      }
      throw new KeeperRpcProtocolError(this.providerId, `${params.label} simulation error: ${parsed.error}`);
    }

    if (rpc.Api.isSimulationRestore(parsed)) {
      const restoreKeys = parsed.restorePreamble.transactionData
        .getReadWrite()
        .map((k) => k.toXDR('base64'));
      throw new KeeperRpcArchivalError(
        this.providerId,
        `${params.label} requires Hot Archive restoration (restorePreamble)`,
        restoreKeys,
      );
    }

    if (!rpc.Api.isSimulationSuccess(parsed) || !parsed.result) {
      throw new KeeperRpcProtocolError(this.providerId, `${params.label} returned empty simulation result`);
    }

    return { retval: parsed.result.retval, latestLedger };
  }

  async readVaultInfo(params: {
    readonly sourceAccount: AccountAddress;
    readonly networkPassphrase: string;
    readonly vaultContractId: ContractId;
  }): Promise<{ readonly vaultInfo: WFlowVaultInfo; readonly latestLedger: LedgerSeq }> {
    const contract = new Contract(params.vaultContractId);
    const { retval, latestLedger } = await this.simulateReadOnlyScVal({
      sourceAccount: params.sourceAccount,
      networkPassphrase: params.networkPassphrase,
      operation: contract.call('vault_info'),
      label: 'vault_info',
    });
    return { vaultInfo: decodeVaultInfoScVal(retval), latestLedger };
  }

  async readVaultTokenState(params: {
    readonly sourceAccount: AccountAddress;
    readonly networkPassphrase: string;
    readonly vaultContractId: ContractId;
    readonly sacContractId: ContractId;
  }): Promise<KeeperTokenOnChainState> {
    const contract = new Contract(params.vaultContractId);
    const tokenScVal = Address.fromString(params.sacContractId).toScVal();

    const [balRes, sweptRes, rescuedRes] = await Promise.all([
      this.simulateReadOnlyScVal({
        sourceAccount: params.sourceAccount,
        networkPassphrase: params.networkPassphrase,
        operation: contract.call('vault_balance', tokenScVal),
        label: 'vault_balance',
      }),
      this.simulateReadOnlyScVal({
        sourceAccount: params.sourceAccount,
        networkPassphrase: params.networkPassphrase,
        operation: contract.call('total_swept', tokenScVal),
        label: 'total_swept',
      }),
      this.simulateReadOnlyScVal({
        sourceAccount: params.sourceAccount,
        networkPassphrase: params.networkPassphrase,
        operation: contract.call('total_rescued', tokenScVal),
        label: 'total_rescued',
      }),
    ]);

    const minObs = minLedger(
      balRes.latestLedger,
      minLedger(sweptRes.latestLedger, rescuedRes.latestLedger),
    );
    return {
      sacContractId: params.sacContractId,
      balanceStroops: parseI128(scValToBigInt(balRes.retval)),
      totalSweptStroops: parseNonNegativeI128(scValToBigInt(sweptRes.retval)),
      totalRescuedStroops: parseNonNegativeI128(scValToBigInt(rescuedRes.retval)),
      minObservedLedger: minObs,
    };
  }
}

/**
 * Multi-provider read-only consensus client for apps/keeper.
 *
 * Fail-closed guarantees:
 * - ANY provider returning KeeperRpcArchivalError immediately fails closed (never hidden behind another node).
 * - Multi-provider disagreements on Wasm hash, network_id, roles, metadata, non-monotonic counters,
 *   excessive ledger skew, or same-ledger balance/pause divergence throw KeeperRpcDisagreementError.
 * - Transient failures on a single provider when a secondary is healthy are reported transparently
 *   via `degradedProviders`; if ALL providers fail, throws the underlying error.
 */
export class ConsensusKeeperRpcClient {
  private readonly providers: readonly KeeperRpcProvider[];
  private readonly maxProviderLedgerSkew: bigint;

  constructor(
    providers: readonly KeeperRpcProvider[],
    options: { readonly maxProviderLedgerSkew?: bigint } = {},
  ) {
    if (providers.length === 0) {
      throw new Error('ConsensusKeeperRpcClient requires at least one KeeperRpcProvider');
    }
    this.providers = providers;
    this.maxProviderLedgerSkew = options.maxProviderLedgerSkew ?? 10n;
  }

  get providerIds(): readonly string[] {
    return this.providers.map((p) => p.providerId);
  }

  private async probeSingleProvider(
    provider: KeeperRpcProvider,
    params: {
      readonly sourceAccount: AccountAddress;
      readonly networkPassphrase: string;
      readonly vaultContractId: ContractId;
      readonly tokenContractIds: readonly ContractId[];
    },
  ): Promise<KeeperVaultProviderObservation> {
    const [health, wasmRes, infoRes] = await Promise.all([
      provider.getHealth(),
      provider.getContractWasmHash(params.vaultContractId),
      provider.readVaultInfo({
        sourceAccount: params.sourceAccount,
        networkPassphrase: params.networkPassphrase,
        vaultContractId: params.vaultContractId,
      }),
    ]);

    let minObs = minLedger(
      health.latestLedger,
      minLedger(wasmRes.latestLedger, infoRes.latestLedger),
    );
    const tokenStates = new Map<ContractId, KeeperTokenOnChainState>();

    for (const sacContractId of params.tokenContractIds) {
      const tokState = await provider.readVaultTokenState({
        sourceAccount: params.sourceAccount,
        networkPassphrase: params.networkPassphrase,
        vaultContractId: params.vaultContractId,
        sacContractId,
      });
      tokenStates.set(sacContractId, tokState);
      minObs = minLedger(minObs, tokState.minObservedLedger);
    }

    return {
      providerId: provider.providerId,
      health,
      wasmHash: wasmRes.wasmHash,
      vaultInfo: infoRes.vaultInfo,
      tokenStates,
      minObservedLedger: minObs,
    };
  }

  private assertPairwiseConsensus(
    a: KeeperVaultProviderObservation,
    b: KeeperVaultProviderObservation,
  ): void {
    // 1. Immutable / identity fields MUST NEVER disagree across providers at any ledger
    if (a.wasmHash !== b.wasmHash) {
      throw new KeeperRpcDisagreementError(
        a.providerId,
        b.providerId,
        `wasmHash mismatch (${a.wasmHash} vs ${b.wasmHash})`,
      );
    }
    if (a.vaultInfo.networkIdHex !== b.vaultInfo.networkIdHex) {
      throw new KeeperRpcDisagreementError(
        a.providerId,
        b.providerId,
        `networkId mismatch (${a.vaultInfo.networkIdHex} vs ${b.vaultInfo.networkIdHex})`,
      );
    }
    if (
      a.vaultInfo.protocolTag !== b.vaultInfo.protocolTag ||
      a.vaultInfo.version !== b.vaultInfo.version
    ) {
      throw new KeeperRpcDisagreementError(
        a.providerId,
        b.providerId,
        `vault metadata mismatch (${a.vaultInfo.protocolTag}v${a.vaultInfo.version} vs ${b.vaultInfo.protocolTag}v${b.vaultInfo.version})`,
      );
    }
    if (
      a.vaultInfo.admin !== b.vaultInfo.admin ||
      a.vaultInfo.sweeper !== b.vaultInfo.sweeper ||
      a.vaultInfo.pauser !== b.vaultInfo.pauser
    ) {
      throw new KeeperRpcDisagreementError(
        a.providerId,
        b.providerId,
        'authoritative vault role address mismatch',
      );
    }

    // 2. Check provider ledger skew
    const skew =
      a.minObservedLedger >= b.minObservedLedger
        ? a.minObservedLedger - b.minObservedLedger
        : b.minObservedLedger - a.minObservedLedger;
    if (skew > this.maxProviderLedgerSkew) {
      throw new KeeperRpcDisagreementError(
        a.providerId,
        b.providerId,
        `ledger skew ${skew.toString(10)} exceeds maxProviderLedgerSkew ${this.maxProviderLedgerSkew.toString(10)} (${a.minObservedLedger.toString(10)} vs ${b.minObservedLedger.toString(10)})`,
      );
    }

    // 3. Monotonicity & same-ledger consistency checks
    const newer = a.minObservedLedger >= b.minObservedLedger ? a : b;
    const older = newer === a ? b : a;
    const sameLedger = a.minObservedLedger === b.minObservedLedger;

    if (newer.vaultInfo.sweepNonce < older.vaultInfo.sweepNonce) {
      throw new KeeperRpcDisagreementError(
        newer.providerId,
        older.providerId,
        `non-monotonic sweep_nonce (${newer.vaultInfo.sweepNonce.toString(10)} at ledger ${newer.minObservedLedger.toString(10)} < ${older.vaultInfo.sweepNonce.toString(10)} at ledger ${older.minObservedLedger.toString(10)})`,
      );
    }
    if (sameLedger && a.vaultInfo.sweepNonce !== b.vaultInfo.sweepNonce) {
      throw new KeeperRpcDisagreementError(
        a.providerId,
        b.providerId,
        `same-ledger sweep_nonce mismatch (${a.vaultInfo.sweepNonce.toString(10)} vs ${b.vaultInfo.sweepNonce.toString(10)})`,
      );
    }
    if (sameLedger && a.vaultInfo.paused !== b.vaultInfo.paused) {
      throw new KeeperRpcDisagreementError(
        a.providerId,
        b.providerId,
        `same-ledger paused mismatch (${String(a.vaultInfo.paused)} vs ${String(b.vaultInfo.paused)})`,
      );
    }

    for (const [sacId, newerTok] of newer.tokenStates.entries()) {
      const olderTok = older.tokenStates.get(sacId);
      if (!olderTok) {
        continue;
      }
      if (newerTok.totalSweptStroops < olderTok.totalSweptStroops) {
        throw new KeeperRpcDisagreementError(
          newer.providerId,
          older.providerId,
          `non-monotonic total_swept for ${sacId}`,
        );
      }
      if (newerTok.totalRescuedStroops < olderTok.totalRescuedStroops) {
        throw new KeeperRpcDisagreementError(
          newer.providerId,
          older.providerId,
          `non-monotonic total_rescued for ${sacId}`,
        );
      }
      if (
        sameLedger &&
        (newerTok.balanceStroops !== olderTok.balanceStroops ||
          newerTok.totalSweptStroops !== olderTok.totalSweptStroops ||
          newerTok.totalRescuedStroops !== olderTok.totalRescuedStroops)
      ) {
        throw new KeeperRpcDisagreementError(
          a.providerId,
          b.providerId,
          `same-ledger accounting mismatch for ${sacId}`,
        );
      }
    }
  }

  async probeVaultAuthoritativeState(params: {
    readonly sourceAccount: AccountAddress;
    readonly networkPassphrase: string;
    readonly vaultContractId: ContractId;
    readonly tokenContractIds: readonly ContractId[];
  }): Promise<KeeperConsensusProbeResult> {
    const observations: KeeperVaultProviderObservation[] = [];
    const degradedProviders: Array<{ readonly providerId: string; readonly error: string }> = [];
    let lastError: unknown = null;

    const settled = await Promise.allSettled(
      this.providers.map((p) => this.probeSingleProvider(p, params)),
    );

    for (let i = 0; i < settled.length; i += 1) {
      const provider = this.providers[i]!;
      const res = settled[i]!;
      if (res.status === 'fulfilled') {
        observations.push(res.value);
      } else {
        const err = res.reason;
        // Archival uncertainty on ANY provider fails closed immediately!
        if (err instanceof KeeperRpcArchivalError) {
          throw err;
        }
        lastError = err;
        degradedProviders.push({
          providerId: provider.providerId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (observations.length === 0) {
      if (lastError instanceof Error) {
        throw lastError;
      }
      throw new KeeperRpcTransientError('all', 'All configured Keeper RPC providers failed');
    }

    for (let i = 0; i < observations.length; i += 1) {
      for (let j = i + 1; j < observations.length; j += 1) {
        this.assertPairwiseConsensus(observations[i]!, observations[j]!);
      }
    }

    // Pick the freshest consistent observation
    let authoritative = observations[0]!;
    for (let i = 1; i < observations.length; i += 1) {
      const candidate = observations[i]!;
      if (
        candidate.minObservedLedger > authoritative.minObservedLedger ||
        (candidate.minObservedLedger === authoritative.minObservedLedger &&
          candidate.vaultInfo.sweepNonce > authoritative.vaultInfo.sweepNonce)
      ) {
        authoritative = candidate;
      }
    }

    return {
      authoritative,
      observations,
      degradedProviders,
      allProvidersResponded: degradedProviders.length === 0,
    };
  }
}
