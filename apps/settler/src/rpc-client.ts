import type { Logger } from 'pino';
import {
  Account,
  Address,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToBigInt,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import {
  type AccountAddress,
  type ContractId,
  type HexSha256,
  type I128,
  type LedgerSeq,
  type NonNegativeI128,
  type StellarAddress,
  type U64,
  type VaultErrorCode,
  type WFlowSweepRecord,
  type WFlowTokenConfig,
  type WFlowVaultInfo,
  decodeSweepRecordScVal,
  decodeTokenConfigScVal,
  decodeVaultInfoScVal,
  extractExecutableWasmHashHex,
  parseHexSha256,
  parseI128,
  parseNonNegativeI128,
  parseRpcLedgerSeq,
  parseU64,
  parseVaultErrorCode,
} from '../../../packages/core/src/index.js';

export class SettlerRpcTransientError extends Error {
  readonly providerId: string;
  readonly httpStatus: number | undefined;

  constructor(providerId: string, message: string, httpStatus?: number) {
    super(`[${providerId}] ${message}`);
    this.name = 'SettlerRpcTransientError';
    this.providerId = providerId;
    this.httpStatus = httpStatus;
  }
}

export class SettlerRpcProtocolError extends Error {
  readonly providerId: string;
  readonly rpcCode: number | undefined;

  constructor(providerId: string, message: string, rpcCode?: number) {
    super(`[${providerId}] ${message}`);
    this.name = 'SettlerRpcProtocolError';
    this.providerId = providerId;
    this.rpcCode = rpcCode;
  }
}

export class SettlerRpcArchivalError extends Error {
  readonly providerId: string;
  readonly restoreLedgerKeys: readonly string[];

  constructor(providerId: string, message: string, restoreLedgerKeys: readonly string[] = []) {
    super(`[${providerId}] ${message}`);
    this.name = 'SettlerRpcArchivalError';
    this.providerId = providerId;
    this.restoreLedgerKeys = restoreLedgerKeys;
  }
}

export interface SettlerRpcHealth {
  readonly providerId: string;
  readonly status: 'healthy';
  readonly oldestLedger: LedgerSeq;
  readonly latestLedger: LedgerSeq;
  readonly ledgerRetentionWindow: number | undefined;
}

export interface SettlerAccountSnapshot {
  readonly providerId: string;
  readonly accountId: AccountAddress;
  readonly sequence: string;
  readonly latestLedger: LedgerSeq;
}

export interface ContractWasmHashSnapshot {
  readonly providerId: string;
  readonly wasmHash: HexSha256;
  readonly latestLedger: LedgerSeq;
}

export type SimulationOutcome =
  | {
      readonly kind: 'SUCCESS';
      readonly providerId: string;
      readonly rawResponse: rpc.Api.SimulateTransactionSuccessResponse;
      readonly minResourceFeeStroops: U64;
      readonly latestLedger: LedgerSeq;
      readonly returnValueXdr: string | null;
    }
  | {
      readonly kind: 'RESTORE_REQUIRED';
      readonly providerId: string;
      readonly latestLedger: LedgerSeq;
      readonly minRestoreFeeStroops: U64 | null;
      readonly restoreLedgerKeys: readonly string[];
      readonly detail: string;
    }
  | {
      readonly kind: 'ERROR';
      readonly providerId: string;
      readonly latestLedger: LedgerSeq;
      readonly errorMessage: string;
      readonly vaultErrorCode: VaultErrorCode | null;
    };

export type SendTransactionOutcome =
  | {
      readonly status: 'PENDING' | 'DUPLICATE';
      readonly providerId: string;
      readonly txHash: HexSha256;
      readonly latestLedger: LedgerSeq;
    }
  | {
      readonly status: 'TRY_AGAIN_LATER';
      readonly providerId: string;
      readonly txHash: HexSha256;
      readonly latestLedger: LedgerSeq;
    }
  | {
      readonly status: 'ERROR';
      readonly providerId: string;
      readonly txHash: HexSha256;
      readonly latestLedger: LedgerSeq;
      readonly errorResultXdr: string | null;
      readonly errorSummary: string;
    };

export type GetTransactionOutcome =
  | {
      readonly status: 'SUCCESS';
      readonly providerId: string;
      readonly ledger: LedgerSeq;
      readonly latestLedger: LedgerSeq;
      readonly oldestLedger: LedgerSeq | null;
      readonly returnValueXdr: string | null;
    }
  | {
      readonly status: 'FAILED';
      readonly providerId: string;
      readonly ledger: LedgerSeq;
      readonly latestLedger: LedgerSeq;
      readonly oldestLedger: LedgerSeq | null;
      readonly resultXdr: string | null;
      readonly vaultErrorCode: VaultErrorCode | null;
    }
  | {
      readonly status: 'NOT_FOUND';
      readonly providerId: string;
      readonly latestLedger: LedgerSeq;
      readonly oldestLedger: LedgerSeq | null;
    };

export type SweepRecordProbeResult =
  | { readonly state: 'CLEAN_NONE'; readonly providerId: string; readonly latestLedger: LedgerSeq }
  | {
      readonly state: 'FOUND';
      readonly providerId: string;
      readonly latestLedger: LedgerSeq;
      readonly record: WFlowSweepRecord;
    };

export interface SettlerRpcProvider {
  readonly providerId: string;
  getHealth(): Promise<SettlerRpcHealth>;
  getAccount(accountId: AccountAddress): Promise<SettlerAccountSnapshot>;
  getContractWasmHash(contractId: ContractId): Promise<ContractWasmHashSnapshot>;
  simulateTransaction(transactionXdr: string): Promise<SimulationOutcome>;
  sendTransaction(signedTransactionXdr: string): Promise<SendTransactionOutcome>;
  getTransaction(txHash: HexSha256): Promise<GetTransactionOutcome>;
}

const CONTRACT_ERROR_RE = /Error\(Contract,\s*#(\d+)\)/i;

export function extractVaultErrorCodeFromMessage(message: string): VaultErrorCode | null {
  const m = CONTRACT_ERROR_RE.exec(message);
  if (!m || !m[1]) {
    return null;
  }
  const parsedNum = Number(m[1]);
  if (!Number.isSafeInteger(parsedNum)) {
    return null;
  }
  return parseVaultErrorCode(parsedNum);
}

export function extractVaultErrorCodeFromDiagnosticEvents(
  rawEvents: readonly string[] | undefined,
): VaultErrorCode | null {
  if (!rawEvents || rawEvents.length === 0) {
    return null;
  }
  for (const b64 of rawEvents) {
    try {
      const diag = xdr.DiagnosticEvent.fromXDR(b64, 'base64');
      const body = diag.event.body;
      if (body.type !== 'v0') {
        continue;
      }
      const topics = body.v0.topics;
      const firstTopic = topics[0];
      const secondTopic = topics[1];
      if (firstTopic && firstTopic.type === 'scvSymbol') {
        const sym = String(firstTopic.sym);
        if (sym === 'error' && secondTopic && secondTopic.type === 'scvError') {
          const scErr = secondTopic.error;
          if (scErr.type === 'sceContract') {
            const code = parseVaultErrorCode(Number(scErr.contractCode));
            if (code !== null) {
              return code;
            }
          }
        }
      }
      const dataVal = body.v0.data;
      if (dataVal.type === 'scvError' && dataVal.error.type === 'sceContract') {
        const code = parseVaultErrorCode(Number(dataVal.error.contractCode));
        if (code !== null) {
          return code;
        }
      }
    } catch {
      // Ignore unparseable diagnostic event while scanning others
    }
  }
  return null;
}

function extractRestoreKeysFromPreamble(
  restorePreamble: rpc.Api.SimulateTransactionRestoreResponse['restorePreamble'],
): string[] {
  try {
    const footprint = restorePreamble.transactionData.getFootprint();
    const rw = footprint.readWrite.map((k: xdr.LedgerKey) => k.toXDR('base64'));
    const ro = footprint.readOnly.map((k: xdr.LedgerKey) => k.toXDR('base64'));
    return [...rw, ...ro];
  } catch {
    return [];
  }
}

function extractTxReturnValueXdr(resultMetaXdr: string | undefined): string | null {
  if (!resultMetaXdr) {
    return null;
  }
  try {
    const meta = xdr.TransactionMeta.fromXDR(resultMetaXdr, 'base64');
    if (meta.type === 'v3') {
      const sorobanMeta = meta.v3.sorobanMeta;
      return sorobanMeta?.returnValue ? sorobanMeta.returnValue.toXDR('base64') : null;
    }
    if (meta.type === 'v4') {
      const sorobanMeta = meta.v4.sorobanMeta;
      return sorobanMeta?.returnValue ? sorobanMeta.returnValue.toXDR('base64') : null;
    }
  } catch {
    return null;
  }
  return null;
}

const ARCHIVAL_ERROR_RE = /archived|restore|expired.*ledger\s*entry|hot\s*archive/i;

/**
 * Strict JSON-RPC 2.0 Stellar RPC provider for apps/settler.
 * Never coerces malformed, truncated, archival, or errored responses into NOT_FOUND or CLEAN_NONE.
 */
export class JsonRpcSettlerProvider implements SettlerRpcProvider {
  readonly providerId: string;
  private readonly url: string;
  private readonly timeoutMs: number;
  private nextRequestId = 1;

  constructor(params: {
    readonly providerId: string;
    readonly url: string;
    readonly timeoutMs: number;
  }) {
    this.providerId = params.providerId;
    this.url = params.url;
    this.timeoutMs = params.timeoutMs;
  }

  private async callJsonRpc(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const id = this.nextRequestId;
    this.nextRequestId += 1;

    try {
      const response = await fetch(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(
          params !== undefined
            ? { jsonrpc: '2.0', id, method, params }
            : { jsonrpc: '2.0', id, method },
        ),
        signal: controller.signal,
      });

      if (response.status === 429 || response.status >= 500) {
        throw new SettlerRpcTransientError(
          this.providerId,
          `RPC HTTP ${response.status} on ${method}`,
          response.status,
        );
      }
      if (!response.ok) {
        throw new SettlerRpcProtocolError(
          this.providerId,
          `Non-retryable HTTP ${response.status} on ${method}`,
          response.status,
        );
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch (err) {
        throw new SettlerRpcProtocolError(
          this.providerId,
          `Invalid JSON response on ${method}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (typeof body !== 'object' || body === null) {
        throw new SettlerRpcProtocolError(this.providerId, `Non-object JSON-RPC body on ${method}`);
      }
      const rpcBody = body as {
        jsonrpc?: unknown;
        error?: { code?: unknown; message?: unknown };
        result?: unknown;
      };
      if (rpcBody.jsonrpc !== '2.0') {
        throw new SettlerRpcProtocolError(this.providerId, `Missing jsonrpc:"2.0" on ${method}`);
      }
      if (rpcBody.error !== undefined) {
        const code = typeof rpcBody.error.code === 'number' ? rpcBody.error.code : undefined;
        const msg =
          typeof rpcBody.error.message === 'string'
            ? rpcBody.error.message
            : JSON.stringify(rpcBody.error);
        if (ARCHIVAL_ERROR_RE.test(msg)) {
          throw new SettlerRpcArchivalError(
            this.providerId,
            `RPC archival error on ${method}: ${msg}`,
          );
        }
        if (code === -32000 || code === -32603) {
          throw new SettlerRpcTransientError(
            this.providerId,
            `Transient JSON-RPC error (${String(code)}) on ${method}: ${msg}`,
          );
        }
        throw new SettlerRpcProtocolError(
          this.providerId,
          `JSON-RPC error (${String(code)}) on ${method}: ${msg}`,
          code,
        );
      }
      if (rpcBody.result === undefined) {
        throw new SettlerRpcProtocolError(
          this.providerId,
          `JSON-RPC response on ${method} missing result field`,
        );
      }
      return rpcBody.result;
    } catch (err) {
      if (
        err instanceof SettlerRpcTransientError ||
        err instanceof SettlerRpcProtocolError ||
        err instanceof SettlerRpcArchivalError
      ) {
        throw err;
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw new SettlerRpcTransientError(
          this.providerId,
          `RPC request timed out after ${this.timeoutMs}ms on ${method}`,
        );
      }
      throw new SettlerRpcTransientError(
        this.providerId,
        `Network error on ${method}: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async getHealth(): Promise<SettlerRpcHealth> {
    const raw = await this.callJsonRpc('getHealth');
    if (typeof raw !== 'object' || raw === null) {
      throw new SettlerRpcProtocolError(this.providerId, 'getHealth returned non-object');
    }
    const obj = raw as Record<string, unknown>;
    if (obj['status'] !== 'healthy') {
      throw new SettlerRpcTransientError(
        this.providerId,
        `RPC provider unhealthy: status=${String(obj['status'])}`,
      );
    }
    if (typeof obj['latestLedger'] !== 'number' || typeof obj['oldestLedger'] !== 'number') {
      throw new SettlerRpcProtocolError(
        this.providerId,
        'getHealth missing numeric latestLedger or oldestLedger',
      );
    }
    return {
      providerId: this.providerId,
      status: 'healthy',
      oldestLedger: parseRpcLedgerSeq(obj['oldestLedger']),
      latestLedger: parseRpcLedgerSeq(obj['latestLedger']),
      ledgerRetentionWindow:
        typeof obj['ledgerRetentionWindow'] === 'number'
          ? obj['ledgerRetentionWindow']
          : undefined,
    };
  }

  async getAccount(accountId: AccountAddress): Promise<SettlerAccountSnapshot> {
    const acctKey = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({
        accountId: Keypair.fromPublicKey(accountId).xdrPublicKey(),
      }),
    ).toXDR('base64');

    const raw = await this.callJsonRpc('getLedgerEntries', { keys: [acctKey] });
    if (typeof raw !== 'object' || raw === null) {
      throw new SettlerRpcProtocolError(this.providerId, 'getLedgerEntries returned non-object');
    }
    const obj = raw as { latestLedger?: unknown; entries?: unknown };
    if (typeof obj.latestLedger !== 'number') {
      throw new SettlerRpcProtocolError(this.providerId, 'getLedgerEntries missing latestLedger');
    }
    const latestLedger = parseRpcLedgerSeq(obj.latestLedger);
    if (!Array.isArray(obj.entries) || obj.entries.length !== 1) {
      throw new SettlerRpcProtocolError(
        this.providerId,
        `Sweeper source account ${accountId} not found on chain`,
      );
    }
    const entry = obj.entries[0] as { xdr?: unknown };
    if (typeof entry?.xdr !== 'string') {
      throw new SettlerRpcProtocolError(this.providerId, 'Account ledger entry missing xdr');
    }
    let data: xdr.LedgerEntryData;
    try {
      data = xdr.LedgerEntryData.fromXDR(entry.xdr, 'base64');
    } catch (err) {
      throw new SettlerRpcProtocolError(
        this.providerId,
        `Malformed account LedgerEntryData XDR: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (data.type !== 'account') {
      throw new SettlerRpcProtocolError(
        this.providerId,
        `Expected account LedgerEntryData, got ${data.type}`,
      );
    }
    return {
      providerId: this.providerId,
      accountId,
      sequence: data.account.seqNum.toString(),
      latestLedger,
    };
  }

  async getContractWasmHash(contractId: ContractId): Promise<ContractWasmHashSnapshot> {
    const instanceKey = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: Address.fromString(contractId).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
      }),
    ).toXDR('base64');

    const raw = await this.callJsonRpc('getLedgerEntries', { keys: [instanceKey] });
    if (typeof raw !== 'object' || raw === null) {
      throw new SettlerRpcProtocolError(this.providerId, 'getLedgerEntries returned non-object');
    }
    const obj = raw as { latestLedger?: unknown; entries?: unknown };
    if (typeof obj.latestLedger !== 'number') {
      throw new SettlerRpcProtocolError(this.providerId, 'getLedgerEntries missing latestLedger');
    }
    const latestLedger = parseRpcLedgerSeq(obj.latestLedger);
    if (!Array.isArray(obj.entries) || obj.entries.length !== 1) {
      throw new SettlerRpcArchivalError(
        this.providerId,
        `ContractInstance ledger entry missing or archived for vault ${contractId}`,
        [instanceKey],
      );
    }
    const entry = obj.entries[0] as { xdr?: unknown };
    if (typeof entry?.xdr !== 'string') {
      throw new SettlerRpcProtocolError(this.providerId, 'ContractInstance entry missing xdr');
    }
    let data: xdr.LedgerEntryData;
    try {
      data = xdr.LedgerEntryData.fromXDR(entry.xdr, 'base64');
    } catch (err) {
      throw new SettlerRpcProtocolError(
        this.providerId,
        `Malformed ContractInstance XDR: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (data.type !== 'contractData') {
      throw new SettlerRpcProtocolError(
        this.providerId,
        `Expected contractData LedgerEntryData, got ${data.type}`,
      );
    }
    const val = data.contractData.val;
    if (val.type !== 'scvContractInstance') {
      throw new SettlerRpcProtocolError(
        this.providerId,
        `Expected scvContractInstance ScVal, got ${val.type}`,
      );
    }
    const wasmHash = extractExecutableWasmHashHex(val.instance);
    return {
      providerId: this.providerId,
      wasmHash,
      latestLedger,
    };
  }

  async simulateTransaction(transactionXdr: string): Promise<SimulationOutcome> {
    const raw = await this.callJsonRpc('simulateTransaction', { transaction: transactionXdr });
    if (typeof raw !== 'object' || raw === null) {
      throw new SettlerRpcProtocolError(this.providerId, 'simulateTransaction returned non-object');
    }
    const rawObj = raw as rpc.Api.RawSimulateTransactionResponse;
    if (typeof rawObj.latestLedger !== 'number') {
      throw new SettlerRpcProtocolError(
        this.providerId,
        'simulateTransaction response missing numeric latestLedger',
      );
    }
    const latestLedger = parseRpcLedgerSeq(rawObj.latestLedger);

    let parsed: rpc.Api.SimulateTransactionResponse;
    try {
      parsed = rpc.parseRawSimulation({
        ...rawObj,
        id: typeof rawObj.id === 'string' ? rawObj.id : '0',
      });
    } catch (err) {
      throw new SettlerRpcProtocolError(
        this.providerId,
        `Failed to parse simulateTransaction response: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // 1. Check ERROR first
    if (rpc.Api.isSimulationError(parsed)) {
      const errorMessage = String(parsed.error ?? 'Unknown simulation error');
      return {
        kind: 'ERROR',
        providerId: this.providerId,
        latestLedger,
        errorMessage,
        vaultErrorCode: extractVaultErrorCodeFromMessage(errorMessage),
      };
    }

    // 2. CRITICAL: Check RESTORE_REQUIRED strictly BEFORE isSimulationSuccess
    // because SimulateTransactionRestoreResponse extends SimulateTransactionSuccessResponse!
    if (rpc.Api.isSimulationRestore(parsed)) {
      const restoreKeys = extractRestoreKeysFromPreamble(parsed.restorePreamble);
      let minRestoreFeeStroops: U64 | null = null;
      try {
        minRestoreFeeStroops = parseU64(parsed.restorePreamble.minResourceFee);
      } catch {
        minRestoreFeeStroops = null;
      }
      return {
        kind: 'RESTORE_REQUIRED',
        providerId: this.providerId,
        latestLedger,
        minRestoreFeeStroops,
        restoreLedgerKeys: restoreKeys,
        detail: `Simulation requires archival restoration (${restoreKeys.length} footprint key(s))`,
      };
    }

    // 3. Clean SUCCESS without restorePreamble
    if (rpc.Api.isSimulationSuccess(parsed)) {
      let minResourceFeeStroops: U64;
      try {
        minResourceFeeStroops = parseU64(parsed.minResourceFee);
      } catch (err) {
        throw new SettlerRpcProtocolError(
          this.providerId,
          `Invalid minResourceFee in simulation success: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const returnValueXdr = parsed.result ? parsed.result.retval.toXDR('base64') : null;
      return {
        kind: 'SUCCESS',
        providerId: this.providerId,
        rawResponse: parsed,
        minResourceFeeStroops,
        latestLedger,
        returnValueXdr,
      };
    }

    throw new SettlerRpcProtocolError(
      this.providerId,
      'Unrecognized simulateTransaction response variant',
    );
  }

  async sendTransaction(signedTransactionXdr: string): Promise<SendTransactionOutcome> {
    const raw = await this.callJsonRpc('sendTransaction', { transaction: signedTransactionXdr });
    if (typeof raw !== 'object' || raw === null) {
      throw new SettlerRpcProtocolError(this.providerId, 'sendTransaction returned non-object');
    }
    const obj = raw as {
      status?: unknown;
      hash?: unknown;
      latestLedger?: unknown;
      errorResultXdr?: unknown;
    };
    if (typeof obj.latestLedger !== 'number' || typeof obj.hash !== 'string') {
      throw new SettlerRpcProtocolError(
        this.providerId,
        'sendTransaction response missing latestLedger or hash',
      );
    }
    const latestLedger = parseRpcLedgerSeq(obj.latestLedger);
    const txHash = parseHexSha256(obj.hash.trim(), 'sendTransaction.hash');

    if (obj.status === 'PENDING' || obj.status === 'DUPLICATE') {
      return {
        status: obj.status,
        providerId: this.providerId,
        txHash,
        latestLedger,
      };
    }
    if (obj.status === 'TRY_AGAIN_LATER') {
      return {
        status: 'TRY_AGAIN_LATER',
        providerId: this.providerId,
        txHash,
        latestLedger,
      };
    }
    if (obj.status === 'ERROR') {
      const errorResultXdr = typeof obj.errorResultXdr === 'string' ? obj.errorResultXdr : null;
      let errorSummary = 'ERROR';
      if (errorResultXdr) {
        try {
          const txRes = xdr.TransactionResult.fromXDR(errorResultXdr, 'base64');
          errorSummary = txRes.result.type;
        } catch {
          errorSummary = 'ERROR_UNPARSEABLE_XDR';
        }
      }
      return {
        status: 'ERROR',
        providerId: this.providerId,
        txHash,
        latestLedger,
        errorResultXdr,
        errorSummary,
      };
    }

    throw new SettlerRpcProtocolError(
      this.providerId,
      `Unknown sendTransaction status: ${String(obj.status)}`,
    );
  }

  async getTransaction(txHash: HexSha256): Promise<GetTransactionOutcome> {
    const raw = await this.callJsonRpc('getTransaction', { hash: txHash });
    if (typeof raw !== 'object' || raw === null) {
      throw new SettlerRpcProtocolError(this.providerId, 'getTransaction returned non-object');
    }
    const obj = raw as {
      status?: unknown;
      latestLedger?: unknown;
      oldestLedger?: unknown;
      ledger?: unknown;
      resultXdr?: unknown;
      resultMetaXdr?: unknown;
      diagnosticEventsXdr?: unknown;
    };
    if (typeof obj.latestLedger !== 'number') {
      throw new SettlerRpcProtocolError(
        this.providerId,
        'getTransaction response missing numeric latestLedger',
      );
    }
    const latestLedger = parseRpcLedgerSeq(obj.latestLedger);
    const oldestLedger =
      typeof obj.oldestLedger === 'number' ? parseRpcLedgerSeq(obj.oldestLedger) : null;

    if (obj.status === 'NOT_FOUND') {
      return {
        status: 'NOT_FOUND',
        providerId: this.providerId,
        latestLedger,
        oldestLedger,
      };
    }
    if (obj.status === 'SUCCESS') {
      if (typeof obj.ledger !== 'number') {
        throw new SettlerRpcProtocolError(
          this.providerId,
          'getTransaction SUCCESS response missing numeric ledger',
        );
      }
      return {
        status: 'SUCCESS',
        providerId: this.providerId,
        ledger: parseRpcLedgerSeq(obj.ledger),
        latestLedger,
        oldestLedger,
        returnValueXdr: extractTxReturnValueXdr(
          typeof obj.resultMetaXdr === 'string' ? obj.resultMetaXdr : undefined,
        ),
      };
    }
    if (obj.status === 'FAILED') {
      if (typeof obj.ledger !== 'number') {
        throw new SettlerRpcProtocolError(
          this.providerId,
          'getTransaction FAILED response missing numeric ledger',
        );
      }
      const diagEvents = Array.isArray(obj.diagnosticEventsXdr)
        ? obj.diagnosticEventsXdr.filter((e): e is string => typeof e === 'string')
        : undefined;
      return {
        status: 'FAILED',
        providerId: this.providerId,
        ledger: parseRpcLedgerSeq(obj.ledger),
        latestLedger,
        oldestLedger,
        resultXdr: typeof obj.resultXdr === 'string' ? obj.resultXdr : null,
        vaultErrorCode: extractVaultErrorCodeFromDiagnosticEvents(diagEvents),
      };
    }

    throw new SettlerRpcProtocolError(
      this.providerId,
      `Unknown getTransaction status: ${String(obj.status)}`,
    );
  }
}

export interface ProviderRecoveryObservation {
  readonly providerId: string;
  readonly txOutcome: GetTransactionOutcome;
  readonly onChainNonce: U64;
  readonly sweepRecord: SweepRecordProbeResult;
  readonly latestLedger: LedgerSeq;
}

export type ConsensusRecoveryProbeResult =
  | {
      readonly kind: 'AGREED';
      readonly primary: ProviderRecoveryObservation;
      readonly observations: readonly ProviderRecoveryObservation[];
      /** True iff every configured provider responded cleanly to the consensus probe (R-01). */
      readonly allProvidersResponded: boolean;
      /** Minimum observed ledger across all responding providers (R-01: safe lower bound for expiry). */
      readonly minObservedLedger: LedgerSeq;
    }
  | {
      readonly kind: 'PROVIDER_DISAGREEMENT';
      readonly reason: string;
      readonly observations: readonly ProviderRecoveryObservation[];
    };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildReadOnlyCallXdr(params: {
  readonly sourceAccount: AccountAddress;
  readonly networkPassphrase: string;
  readonly contractId: ContractId;
  readonly method: string;
  readonly args: readonly xdr.ScVal[];
}): string {
  const contract = new Contract(params.contractId);
  const tx = new TransactionBuilder(new Account(params.sourceAccount, '0'), {
    fee: '100',
    networkPassphrase: params.networkPassphrase,
  })
    .addOperation(contract.call(params.method, ...params.args))
    .setTimeout(30)
    .build();
  return tx.toXDR();
}

function sweepRecordFingerprint(rec: SweepRecordProbeResult): string {
  if (rec.state === 'CLEAN_NONE') {
    return 'CLEAN_NONE';
  }
  const r = rec.record;
  return `FOUND:${r.nonce.toString(10)}:${r.ledger.toString(10)}:${r.token}:${r.destination}:${r.amount.toString(10)}:${String(r.isRescue)}`;
}

/**
 * Multi-provider Stellar RPC manager for apps/settler.
 * - Retries transient errors with bounded backoff and fails over from Primary to Secondary.
 * - Never retries deterministic SettlerRpcProtocolError or SettlerRpcArchivalError.
 * - Provides authoritative direct-RPC getters for WFlowVault on-chain state and multi-provider
 *   disagreement checks during ambiguous settlement recovery.
 */
export class FailoverSettlerRpcManager {
  private readonly providers: readonly SettlerRpcProvider[];
  private readonly logger: Logger | undefined;
  private readonly maxTransientRetries: number;
  private readonly retryBaseMs: number;

  constructor(
    providers: readonly SettlerRpcProvider[],
    options: {
      readonly logger?: Logger;
      readonly maxTransientRetries?: number;
      readonly retryBaseMs?: number;
    } = {},
  ) {
    if (providers.length === 0) {
      throw new Error('FailoverSettlerRpcManager requires at least one RPC provider');
    }
    this.providers = providers;
    this.logger = options.logger;
    this.maxTransientRetries = options.maxTransientRetries ?? 2;
    this.retryBaseMs = options.retryBaseMs ?? 150;
  }

  get providerCount(): number {
    return this.providers.length;
  }

  getProviders(): readonly SettlerRpcProvider[] {
    return this.providers;
  }

  private async runWithFailover<T>(
    operationName: string,
    fn: (provider: SettlerRpcProvider) => Promise<T>,
  ): Promise<T> {
    let lastError: unknown = null;

    for (let pIdx = 0; pIdx < this.providers.length; pIdx += 1) {
      const provider = this.providers[pIdx]!;
      for (let attempt = 0; attempt <= this.maxTransientRetries; attempt += 1) {
        try {
          return await fn(provider);
        } catch (err) {
          lastError = err;
          if (err instanceof SettlerRpcArchivalError) {
            // Archival errors are fail-closed immediately; never treat as transient
            throw err;
          }
          if (err instanceof SettlerRpcProtocolError) {
            // Do not waste retries on deterministic protocol error; try Secondary if available
            this.logger?.warn(
              { providerId: provider.providerId, operationName, err: err.message },
              'Deterministic RPC protocol error; trying next provider if available',
            );
            break;
          }
          if (attempt < this.maxTransientRetries) {
            await sleep(this.retryBaseMs * (attempt + 1));
          }
        }
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new SettlerRpcTransientError('all', `${operationName} failed across all RPC providers`);
  }

  async getHealth(): Promise<SettlerRpcHealth> {
    return this.runWithFailover('getHealth', (p) => p.getHealth());
  }

  async getAccount(accountId: AccountAddress): Promise<SettlerAccountSnapshot> {
    return this.runWithFailover('getAccount', (p) => p.getAccount(accountId));
  }

  async getContractWasmHash(contractId: ContractId): Promise<ContractWasmHashSnapshot> {
    return this.runWithFailover('getContractWasmHash', (p) => p.getContractWasmHash(contractId));
  }

  async simulateTransaction(transactionXdr: string): Promise<SimulationOutcome> {
    return this.runWithFailover('simulateTransaction', (p) => p.simulateTransaction(transactionXdr));
  }

  /**
   * Single-provider sendTransaction attempt with ZERO hidden inner retry loop (R-02).
   * Callers (vault-settler.ts) explicitly control exact-envelope retry budget,
   * ledger-window checks (`latestLedger + 2n < timeoutLedger`), and sweep_attempts logging.
   */
  async sendTransactionOnProvider(
    providerIndex: number,
    signedTransactionXdr: string,
  ): Promise<SendTransactionOutcome> {
    const provider = this.providers[providerIndex % this.providers.length]!;
    return provider.sendTransaction(signedTransactionXdr);
  }

  /**
   * Single-pass sendTransaction on the primary provider (no hidden inner transient retries).
   */
  async sendTransaction(signedTransactionXdr: string): Promise<SendTransactionOutcome> {
    return this.sendTransactionOnProvider(0, signedTransactionXdr);
  }

  async getTransaction(txHash: HexSha256): Promise<GetTransactionOutcome> {
    return this.runWithFailover('getTransaction', (p) => p.getTransaction(txHash));
  }

  private async simulateReadOnProvider(
    provider: SettlerRpcProvider,
    params: {
      readonly sourceAccount: AccountAddress;
      readonly networkPassphrase: string;
      readonly contractId: ContractId;
      readonly method: string;
      readonly args: readonly xdr.ScVal[];
    },
  ): Promise<{ readonly retvalXdr: string; readonly latestLedger: LedgerSeq }> {
    const txXdr = buildReadOnlyCallXdr(params);
    const sim = await provider.simulateTransaction(txXdr);
    if (sim.kind === 'RESTORE_REQUIRED') {
      throw new SettlerRpcArchivalError(
        provider.providerId,
        `Read-only simulation of ${params.method} requires archival restoration: ${sim.detail}`,
        sim.restoreLedgerKeys,
      );
    }
    if (sim.kind === 'ERROR') {
      if (ARCHIVAL_ERROR_RE.test(sim.errorMessage)) {
        throw new SettlerRpcArchivalError(
          provider.providerId,
          `Read-only simulation of ${params.method} hit archival error: ${sim.errorMessage}`,
        );
      }
      throw new SettlerRpcProtocolError(
        provider.providerId,
        `Read-only simulation of ${params.method} failed: ${sim.errorMessage}`,
      );
    }
    if (sim.returnValueXdr === null) {
      throw new SettlerRpcProtocolError(
        provider.providerId,
        `Read-only simulation of ${params.method} returned no retval`,
      );
    }
    return { retvalXdr: sim.returnValueXdr, latestLedger: sim.latestLedger };
  }

  async readVaultInfo(params: {
    readonly sourceAccount: AccountAddress;
    readonly networkPassphrase: string;
    readonly vaultContractId: ContractId;
  }): Promise<{ readonly vaultInfo: WFlowVaultInfo; readonly latestLedger: LedgerSeq }> {
    return this.runWithFailover('readVaultInfo', async (p) => {
      const { retvalXdr, latestLedger } = await this.simulateReadOnProvider(p, {
        sourceAccount: params.sourceAccount,
        networkPassphrase: params.networkPassphrase,
        contractId: params.vaultContractId,
        method: 'vault_info',
        args: [],
      });
      return { vaultInfo: decodeVaultInfoScVal(retvalXdr), latestLedger };
    });
  }

  async readSweepNonce(params: {
    readonly sourceAccount: AccountAddress;
    readonly networkPassphrase: string;
    readonly vaultContractId: ContractId;
  }): Promise<{ readonly sweepNonce: U64; readonly latestLedger: LedgerSeq }> {
    return this.runWithFailover('readSweepNonce', async (p) => {
      const { retvalXdr, latestLedger } = await this.simulateReadOnProvider(p, {
        sourceAccount: params.sourceAccount,
        networkPassphrase: params.networkPassphrase,
        contractId: params.vaultContractId,
        method: 'sweep_nonce',
        args: [],
      });
      const val = xdr.ScVal.fromXDR(retvalXdr, 'base64');
      if (val.type !== 'scvU64') {
        throw new SettlerRpcProtocolError(
          p.providerId,
          `Expected scvU64 from sweep_nonce, got ${val.type}`,
        );
      }
      return { sweepNonce: parseU64(scValToBigInt(val)), latestLedger };
    });
  }

  async readVaultBalance(params: {
    readonly sourceAccount: AccountAddress;
    readonly networkPassphrase: string;
    readonly vaultContractId: ContractId;
    readonly sacContractId: ContractId;
  }): Promise<{ readonly balanceStroops: I128; readonly latestLedger: LedgerSeq }> {
    return this.runWithFailover('readVaultBalance', async (p) => {
      const { retvalXdr, latestLedger } = await this.simulateReadOnProvider(p, {
        sourceAccount: params.sourceAccount,
        networkPassphrase: params.networkPassphrase,
        contractId: params.vaultContractId,
        method: 'vault_balance',
        args: [Address.fromString(params.sacContractId).toScVal()],
      });
      const val = xdr.ScVal.fromXDR(retvalXdr, 'base64');
      if (val.type !== 'scvI128') {
        throw new SettlerRpcProtocolError(
          p.providerId,
          `Expected scvI128 from vault_balance, got ${val.type}`,
        );
      }
      return { balanceStroops: parseI128(scValToBigInt(val)), latestLedger };
    });
  }

  async readTokenConfig(params: {
    readonly sourceAccount: AccountAddress;
    readonly networkPassphrase: string;
    readonly vaultContractId: ContractId;
    readonly sacContractId: ContractId;
  }): Promise<{ readonly tokenConfig: WFlowTokenConfig | null; readonly latestLedger: LedgerSeq }> {
    return this.runWithFailover('readTokenConfig', async (p) => {
      const { retvalXdr, latestLedger } = await this.simulateReadOnProvider(p, {
        sourceAccount: params.sourceAccount,
        networkPassphrase: params.networkPassphrase,
        contractId: params.vaultContractId,
        method: 'token_config',
        args: [Address.fromString(params.sacContractId).toScVal()],
      });
      return { tokenConfig: decodeTokenConfigScVal(retvalXdr), latestLedger };
    });
  }

  async readIsDestinationAllowed(params: {
    readonly sourceAccount: AccountAddress;
    readonly networkPassphrase: string;
    readonly vaultContractId: ContractId;
    readonly destinationAddress: StellarAddress;
  }): Promise<{ readonly allowed: boolean; readonly latestLedger: LedgerSeq }> {
    return this.runWithFailover('readIsDestinationAllowed', async (p) => {
      const { retvalXdr, latestLedger } = await this.simulateReadOnProvider(p, {
        sourceAccount: params.sourceAccount,
        networkPassphrase: params.networkPassphrase,
        contractId: params.vaultContractId,
        method: 'is_destination_allowed',
        args: [Address.fromString(params.destinationAddress).toScVal()],
      });
      const native = scValToNative(xdr.ScVal.fromXDR(retvalXdr, 'base64'));
      if (typeof native !== 'boolean') {
        throw new SettlerRpcProtocolError(
          p.providerId,
          `Expected boolean from is_destination_allowed, got ${typeof native}`,
        );
      }
      return { allowed: native, latestLedger };
    });
  }

  async readWindowSpent(params: {
    readonly sourceAccount: AccountAddress;
    readonly networkPassphrase: string;
    readonly vaultContractId: ContractId;
    readonly sacContractId: ContractId;
    readonly windowBucket: U64;
  }): Promise<{ readonly windowSpent: NonNegativeI128; readonly latestLedger: LedgerSeq }> {
    return this.runWithFailover('readWindowSpent', async (p) => {
      const { retvalXdr, latestLedger } = await this.simulateReadOnProvider(p, {
        sourceAccount: params.sourceAccount,
        networkPassphrase: params.networkPassphrase,
        contractId: params.vaultContractId,
        method: 'window_spent',
        args: [
          Address.fromString(params.sacContractId).toScVal(),
          nativeToScVal(params.windowBucket, { type: 'u64' }),
        ],
      });
      const val = xdr.ScVal.fromXDR(retvalXdr, 'base64');
      if (val.type !== 'scvI128') {
        throw new SettlerRpcProtocolError(
          p.providerId,
          `Expected scvI128 from window_spent, got ${val.type}`,
        );
      }
      return { windowSpent: parseNonNegativeI128(scValToBigInt(val)), latestLedger };
    });
  }

  async readTotalSwept(params: {
    readonly sourceAccount: AccountAddress;
    readonly networkPassphrase: string;
    readonly vaultContractId: ContractId;
    readonly sacContractId: ContractId;
  }): Promise<{ readonly totalSwept: NonNegativeI128; readonly latestLedger: LedgerSeq }> {
    return this.runWithFailover('readTotalSwept', async (p) => {
      const { retvalXdr, latestLedger } = await this.simulateReadOnProvider(p, {
        sourceAccount: params.sourceAccount,
        networkPassphrase: params.networkPassphrase,
        contractId: params.vaultContractId,
        method: 'total_swept',
        args: [Address.fromString(params.sacContractId).toScVal()],
      });
      const val = xdr.ScVal.fromXDR(retvalXdr, 'base64');
      if (val.type !== 'scvI128') {
        throw new SettlerRpcProtocolError(
          p.providerId,
          `Expected scvI128 from total_swept, got ${val.type}`,
        );
      }
      return { totalSwept: parseNonNegativeI128(scValToBigInt(val)), latestLedger };
    });
  }

  async readTotalRescued(params: {
    readonly sourceAccount: AccountAddress;
    readonly networkPassphrase: string;
    readonly vaultContractId: ContractId;
    readonly sacContractId: ContractId;
  }): Promise<{ readonly totalRescued: NonNegativeI128; readonly latestLedger: LedgerSeq }> {
    return this.runWithFailover('readTotalRescued', async (p) => {
      const { retvalXdr, latestLedger } = await this.simulateReadOnProvider(p, {
        sourceAccount: params.sourceAccount,
        networkPassphrase: params.networkPassphrase,
        contractId: params.vaultContractId,
        method: 'total_rescued',
        args: [Address.fromString(params.sacContractId).toScVal()],
      });
      const val = xdr.ScVal.fromXDR(retvalXdr, 'base64');
      if (val.type !== 'scvI128') {
        throw new SettlerRpcProtocolError(
          p.providerId,
          `Expected scvI128 from total_rescued, got ${val.type}`,
        );
      }
      return { totalRescued: parseNonNegativeI128(scValToBigInt(val)), latestLedger };
    });
  }

  async readSweepRecordOnProvider(
    provider: SettlerRpcProvider,
    params: {
      readonly sourceAccount: AccountAddress;
      readonly networkPassphrase: string;
      readonly vaultContractId: ContractId;
      readonly sweepId: HexSha256;
    },
  ): Promise<SweepRecordProbeResult> {
    const { retvalXdr, latestLedger } = await this.simulateReadOnProvider(provider, {
      sourceAccount: params.sourceAccount,
      networkPassphrase: params.networkPassphrase,
      contractId: params.vaultContractId,
      method: 'sweep_record',
      args: [xdr.ScVal.scvBytes(Buffer.from(params.sweepId, 'hex'))],
    });
    const decoded = decodeSweepRecordScVal(retvalXdr);
    if (decoded === null) {
      return { state: 'CLEAN_NONE', providerId: provider.providerId, latestLedger };
    }
    return { state: 'FOUND', providerId: provider.providerId, latestLedger, record: decoded };
  }

  async readSweepRecord(params: {
    readonly sourceAccount: AccountAddress;
    readonly networkPassphrase: string;
    readonly vaultContractId: ContractId;
    readonly sweepId: HexSha256;
  }): Promise<SweepRecordProbeResult> {
    return this.runWithFailover('readSweepRecord', (p) =>
      this.readSweepRecordOnProvider(p, params),
    );
  }

  /**
   * Cross-provider recovery probe (Safeguard 3 / Scenario 9):
   * Queries all configured providers for tx status, authoritative on-chain sweep_nonce,
   * and authoritative sweep_record(sweep_id).
   * - Any archival error fails closed immediately (SettlerRpcArchivalError).
   * - If two providers disagree on finalized txStatus, onChainNonce, or sweepRecord
   *   once past timeoutLedger + 2 (or on finalized SUCCESS/FAILED), returns PROVIDER_DISAGREEMENT
   *   so recovery halts the vault fail-closed and NEVER unlinks deposits.
   */
  async queryConsensusRecoveryState(params: {
    readonly sourceAccount: AccountAddress;
    readonly networkPassphrase: string;
    readonly vaultContractId: ContractId;
    readonly txHash: HexSha256;
    readonly sweepId: HexSha256;
    readonly timeoutLedger: LedgerSeq | null;
  }): Promise<ConsensusRecoveryProbeResult> {
    const observations: ProviderRecoveryObservation[] = [];
    let lastError: unknown = null;

    for (const provider of this.providers) {
      try {
        const txOutcome = await provider.getTransaction(params.txHash);
        const nonceRes = await this.simulateReadOnProvider(provider, {
          sourceAccount: params.sourceAccount,
          networkPassphrase: params.networkPassphrase,
          contractId: params.vaultContractId,
          method: 'sweep_nonce',
          args: [],
        });
        const nonceVal = xdr.ScVal.fromXDR(nonceRes.retvalXdr, 'base64');
        if (nonceVal.type !== 'scvU64') {
          throw new SettlerRpcProtocolError(
            provider.providerId,
            `Expected scvU64 from sweep_nonce during recovery, got ${nonceVal.type}`,
          );
        }
        const onChainNonce = parseU64(scValToBigInt(nonceVal));
        const sweepRecord = await this.readSweepRecordOnProvider(provider, {
          sourceAccount: params.sourceAccount,
          networkPassphrase: params.networkPassphrase,
          vaultContractId: params.vaultContractId,
          sweepId: params.sweepId,
        });
        // R-01: Use the MINIMUM ledger across all 3 sub-queries on this provider so expiry
        // checks never trust a higher latestLedger from one call when another hit a lagging backend.
        let minProviderLedger = txOutcome.latestLedger;
        if (nonceRes.latestLedger < minProviderLedger) {
          minProviderLedger = nonceRes.latestLedger;
        }
        if (sweepRecord.latestLedger < minProviderLedger) {
          minProviderLedger = sweepRecord.latestLedger;
        }
        observations.push({
          providerId: provider.providerId,
          txOutcome,
          onChainNonce,
          sweepRecord,
          latestLedger: minProviderLedger,
        });
      } catch (err) {
        if (err instanceof SettlerRpcArchivalError) {
          throw err;
        }
        lastError = err;
        this.logger?.warn(
          {
            providerId: provider.providerId,
            err: err instanceof Error ? err.message : String(err),
          },
          'Provider failed during recovery consensus probe',
        );
      }
    }

    if (observations.length === 0) {
      throw lastError instanceof Error
        ? lastError
        : new SettlerRpcTransientError('all', 'All RPC providers failed during recovery probe');
    }

    const expiryThreshold =
      params.timeoutLedger !== null ? params.timeoutLedger + 2n : null;

    if (observations.length >= 2) {
      // Check ALL pairs of responding providers (not just index 0 vs i) at ANY ledger (R-01)
      for (let i = 0; i < observations.length; i += 1) {
        for (let j = i + 1; j < observations.length; j += 1) {
          const a = observations[i]!;
          const b = observations[j]!;

          // 1. Disagreement on finalized tx status (e.g. SUCCESS vs FAILED)
          if (
            a.txOutcome.status !== 'NOT_FOUND' &&
            b.txOutcome.status !== 'NOT_FOUND' &&
            a.txOutcome.status !== b.txOutcome.status
          ) {
            return {
              kind: 'PROVIDER_DISAGREEMENT',
              reason: `Providers ${a.providerId} (${a.txOutcome.status}) and ${b.providerId} (${b.txOutcome.status}) disagree on finalized tx status`,
              observations,
            };
          }

          // 2. Two FOUND sweep records with differing fields -> always disagreement
          if (
            a.sweepRecord.state === 'FOUND' &&
            b.sweepRecord.state === 'FOUND' &&
            sweepRecordFingerprint(a.sweepRecord) !== sweepRecordFingerprint(b.sweepRecord)
          ) {
            return {
              kind: 'PROVIDER_DISAGREEMENT',
              reason: `Providers ${a.providerId} and ${b.providerId} disagree on sweep_record(${params.sweepId}) contents`,
              observations,
            };
          }

          // 3. One provider observed sweepRecord=FOUND while the other claims CLEAN_NONE:
          //    NEVER allow CLEAN_NONE (whether FAILED, past expiry, or at/past found.ledger) to override FOUND!
          if (a.sweepRecord.state !== b.sweepRecord.state) {
            const foundObs = a.sweepRecord.state === 'FOUND' ? a : b;
            const cleanObs = a.sweepRecord.state === 'CLEAN_NONE' ? a : b;
            const foundLedger =
              foundObs.sweepRecord.state === 'FOUND' ? foundObs.sweepRecord.record.ledger : 0n;
            const cleanPastExpiry =
              expiryThreshold !== null && cleanObs.latestLedger > expiryThreshold;
            if (
              cleanObs.txOutcome.status === 'FAILED' ||
              cleanPastExpiry ||
              cleanObs.latestLedger >= foundLedger
            ) {
              return {
                kind: 'PROVIDER_DISAGREEMENT',
                reason: `Provider ${foundObs.providerId} observed sweep_record=FOUND (ledger=${foundLedger.toString(10)}) while ${cleanObs.providerId} reported CLEAN_NONE (status=${cleanObs.txOutcome.status}, ledger=${cleanObs.latestLedger.toString(10)})`,
                observations,
              };
            }
          }

          // 4. Nonce conflict: NEVER allow a lower-nonce FAILED or past-expiry NOT_FOUND observation
          //    to override a higher onChainNonce or SUCCESS from another provider!
          if (a.onChainNonce !== b.onChainNonce) {
            const lowerNonceObs = a.onChainNonce < b.onChainNonce ? a : b;
            const higherNonceObs = a.onChainNonce < b.onChainNonce ? b : a;
            const lowerPastExpiry =
              expiryThreshold !== null && lowerNonceObs.latestLedger > expiryThreshold;
            if (
              lowerNonceObs.txOutcome.status === 'FAILED' ||
              lowerPastExpiry ||
              lowerNonceObs.latestLedger >= higherNonceObs.latestLedger
            ) {
              return {
                kind: 'PROVIDER_DISAGREEMENT',
                reason: `Provider ${lowerNonceObs.providerId} (nonce=${lowerNonceObs.onChainNonce.toString(10)}, status=${lowerNonceObs.txOutcome.status}, ledger=${lowerNonceObs.latestLedger.toString(10)}) conflicts with ${higherNonceObs.providerId} (nonce=${higherNonceObs.onChainNonce.toString(10)}, ledger=${higherNonceObs.latestLedger.toString(10)})`,
                observations,
              };
            }
          }

          // 5. Past expiry window on both providers: exact equality required on all 3 dimensions
          const bothPastExpiry =
            expiryThreshold !== null &&
            a.latestLedger > expiryThreshold &&
            b.latestLedger > expiryThreshold;
          if (bothPastExpiry) {
            if (a.txOutcome.status !== b.txOutcome.status) {
              return {
                kind: 'PROVIDER_DISAGREEMENT',
                reason: `Past timeoutLedger+2, ${a.providerId} (${a.txOutcome.status}) disagrees with ${b.providerId} (${b.txOutcome.status})`,
                observations,
              };
            }
            if (a.onChainNonce !== b.onChainNonce) {
              return {
                kind: 'PROVIDER_DISAGREEMENT',
                reason: `Past timeoutLedger+2, ${a.providerId} (nonce=${a.onChainNonce.toString(10)}) disagrees with ${b.providerId} (nonce=${b.onChainNonce.toString(10)})`,
                observations,
              };
            }
            if (sweepRecordFingerprint(a.sweepRecord) !== sweepRecordFingerprint(b.sweepRecord)) {
              return {
                kind: 'PROVIDER_DISAGREEMENT',
                reason: `Past timeoutLedger+2, ${a.providerId} and ${b.providerId} disagree on sweep_record(${params.sweepId})`,
                observations,
              };
            }
          }
        }
      }
    }

    // Compute strict minimum ledger across all responding providers (safe lower bound for expiry)
    let minObservedLedger = observations[0]!.latestLedger;
    for (let i = 1; i < observations.length; i += 1) {
      if (observations[i]!.latestLedger < minObservedLedger) {
        minObservedLedger = observations[i]!.latestLedger;
      }
    }

    // Rank authoritative evidence highest: SUCCESS > sweepRecord FOUND > higher onChainNonce > FAILED > NOT_FOUND
    const sorted = [...observations].sort((a, b) => {
      const rank = (o: ProviderRecoveryObservation) => {
        if (o.txOutcome.status === 'SUCCESS') return 4;
        if (o.sweepRecord.state === 'FOUND') return 3;
        if (o.txOutcome.status === 'FAILED') return 2;
        return 1;
      };
      const rDiff = rank(b) - rank(a);
      if (rDiff !== 0) return rDiff;
      if (b.onChainNonce !== a.onChainNonce) {
        return b.onChainNonce > a.onChainNonce ? 1 : -1;
      }
      return b.latestLedger > a.latestLedger ? 1 : b.latestLedger < a.latestLedger ? -1 : 0;
    });

    return {
      kind: 'AGREED',
      primary: sorted[0]!,
      observations,
      allProvidersResponded: observations.length === this.providers.length,
      minObservedLedger,
    };
  }
}
