import type { Logger } from 'pino';
import {
  type LedgerSeq,
  type RawRpcEventInput,
  type RpcEventFilterShape,
  parseRpcLedgerSeq,
} from '../../../packages/core/src/index.js';

export class RpcTransientError extends Error {
  readonly providerId: string;
  readonly httpStatus: number | undefined;

  constructor(providerId: string, message: string, httpStatus?: number) {
    super(`[${providerId}] ${message}`);
    this.name = 'RpcTransientError';
    this.providerId = providerId;
    this.httpStatus = httpStatus;
  }
}

export class RpcProtocolError extends Error {
  readonly providerId: string;
  readonly rpcCode: number | undefined;

  constructor(providerId: string, message: string, rpcCode?: number) {
    super(`[${providerId}] ${message}`);
    this.name = 'RpcProtocolError';
    this.providerId = providerId;
    this.rpcCode = rpcCode;
  }
}

export class RpcHistoryUnavailableError extends Error {
  readonly providerId: string;
  readonly rpcCode: number | undefined;

  constructor(providerId: string, message: string, rpcCode?: number) {
    super(`[${providerId}] ${message}`);
    this.name = 'RpcHistoryUnavailableError';
    this.providerId = providerId;
    this.rpcCode = rpcCode;
  }
}

export interface RpcHealthResult {
  readonly providerId: string;
  readonly status: 'healthy';
  readonly oldestLedger: LedgerSeq;
  readonly latestLedger: LedgerSeq;
  readonly ledgerRetentionWindow: number | undefined;
}

export type GetEventsRequest =
  | {
      readonly filters: readonly RpcEventFilterShape[];
      readonly cursor: string;
      readonly limit: number;
    }
  | {
      readonly filters: readonly RpcEventFilterShape[];
      readonly startLedger: LedgerSeq;
      readonly endLedger?: LedgerSeq;
      readonly limit: number;
    };

export interface RpcGetEventsResult {
  readonly providerId: string;
  readonly events: readonly RawRpcEventInput[];
  readonly latestLedger: LedgerSeq;
  readonly oldestLedger: LedgerSeq | undefined;
  readonly cursor: string | null;
}

export interface StellarRpcProvider {
  readonly providerId: string;
  getHealth(): Promise<RpcHealthResult>;
  getEvents(request: GetEventsRequest): Promise<RpcGetEventsResult>;
}

const HISTORY_UNAVAILABLE_PATTERNS: readonly RegExp[] = [
  /oldest\s*ledger/i,
  /retention/i,
  /before.*oldest/i,
  /startledger.*must be between/i,
  /cursor.*not found|cursor.*invalid|cursor.*expired|cursor.*older/i,
];

function isHistoryUnavailableMessage(code: number | undefined, message: string): boolean {
  if (code !== -32602) {
    return false;
  }
  return HISTORY_UNAVAILABLE_PATTERNS.some((re) => re.test(message));
}

function normalizeCursor(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Strict JSON-RPC 2.0 Stellar RPC client.
 * NEVER coerces malformed/incomplete/errored responses into empty event pages.
 */
export class JsonRpcStellarProvider implements StellarRpcProvider {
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
        throw new RpcTransientError(
          this.providerId,
          `RPC HTTP ${response.status} on ${method}`,
          response.status,
        );
      }
      if (!response.ok) {
        throw new RpcProtocolError(
          this.providerId,
          `Unexpected non-retryable HTTP ${response.status} on ${method}`,
          response.status,
        );
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch (err) {
        throw new RpcProtocolError(
          this.providerId,
          `Malformed or truncated JSON response on ${method}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (typeof body !== 'object' || body === null) {
        throw new RpcProtocolError(this.providerId, `Non-object JSON-RPC payload on ${method}`);
      }
      const envelope = body as Record<string, unknown>;
      if (envelope['error'] !== undefined && envelope['error'] !== null) {
        const errObj = envelope['error'] as Record<string, unknown>;
        const code = typeof errObj['code'] === 'number' ? errObj['code'] : undefined;
        const msg =
          typeof errObj['message'] === 'string'
            ? errObj['message']
            : JSON.stringify(envelope['error']);

        if (isHistoryUnavailableMessage(code, msg)) {
          throw new RpcHistoryUnavailableError(
            this.providerId,
            `RPC history unavailable on ${method}: ${msg}`,
            code,
          );
        }
        if (code === -32000 || code === -32603) {
          throw new RpcTransientError(this.providerId, `RPC server error (${code}): ${msg}`);
        }
        throw new RpcProtocolError(this.providerId, `JSON-RPC error on ${method}: ${msg}`, code);
      }

      if (!('result' in envelope) || typeof envelope['result'] !== 'object' || envelope['result'] === null) {
        throw new RpcProtocolError(
          this.providerId,
          `Incomplete JSON-RPC response on ${method}: missing result object`,
        );
      }

      return envelope['result'];
    } catch (err) {
      if (
        err instanceof RpcTransientError ||
        err instanceof RpcProtocolError ||
        err instanceof RpcHistoryUnavailableError
      ) {
        throw err;
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw new RpcTransientError(
          this.providerId,
          `RPC request timeout after ${this.timeoutMs}ms on ${method}`,
        );
      }
      throw new RpcTransientError(
        this.providerId,
        `RPC transport error on ${method}: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async getHealth(): Promise<RpcHealthResult> {
    const raw = (await this.callJsonRpc('getHealth')) as Record<string, unknown>;
    if (raw['status'] !== 'healthy') {
      throw new RpcTransientError(
        this.providerId,
        `RPC health status is not healthy: ${String(raw['status'])}`,
      );
    }
    if (typeof raw['oldestLedger'] !== 'number' || typeof raw['latestLedger'] !== 'number') {
      throw new RpcProtocolError(
        this.providerId,
        'Incomplete getHealth response: missing numeric oldestLedger or latestLedger',
      );
    }

    let oldestLedger: LedgerSeq;
    let latestLedger: LedgerSeq;
    try {
      oldestLedger = parseRpcLedgerSeq(raw['oldestLedger']);
      latestLedger = parseRpcLedgerSeq(raw['latestLedger']);
    } catch (err) {
      throw new RpcProtocolError(
        this.providerId,
        `Invalid getHealth ledger bounds: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (oldestLedger > latestLedger) {
      throw new RpcProtocolError(
        this.providerId,
        `Corrupt getHealth bounds: oldestLedger (${oldestLedger.toString(10)}) > latestLedger (${latestLedger.toString(10)})`,
      );
    }

    const retention =
      typeof raw['ledgerRetentionWindow'] === 'number' &&
      Number.isInteger(raw['ledgerRetentionWindow'])
        ? raw['ledgerRetentionWindow']
        : undefined;

    return {
      providerId: this.providerId,
      status: 'healthy',
      oldestLedger,
      latestLedger,
      ledgerRetentionWindow: retention,
    };
  }

  async getEvents(request: GetEventsRequest): Promise<RpcGetEventsResult> {
    const rpcParams: Record<string, unknown> = {
      filters: request.filters,
      pagination:
        'cursor' in request
          ? { cursor: request.cursor, limit: request.limit }
          : { limit: request.limit },
    };
    if (!('cursor' in request)) {
      rpcParams['startLedger'] = Number(request.startLedger);
      if (request.endLedger !== undefined) {
        rpcParams['endLedger'] = Number(request.endLedger);
      }
    }

    const raw = (await this.callJsonRpc('getEvents', rpcParams)) as Record<string, unknown>;
    // REQUIREMENT B: Strictly require Array.isArray(raw.events) and valid numeric latestLedger.
    // NEVER coerce missing/incomplete events field into [].
    if (!Array.isArray(raw['events'])) {
      throw new RpcProtocolError(
        this.providerId,
        'Incomplete getEvents response: missing events array (refusing to treat as empty page)',
      );
    }
    if (typeof raw['latestLedger'] !== 'number') {
      throw new RpcProtocolError(
        this.providerId,
        'Incomplete getEvents response: missing numeric latestLedger',
      );
    }

    let latestLedger: LedgerSeq;
    let oldestLedger: LedgerSeq | undefined;
    try {
      latestLedger = parseRpcLedgerSeq(raw['latestLedger']);
      if (typeof raw['oldestLedger'] === 'number') {
        oldestLedger = parseRpcLedgerSeq(raw['oldestLedger']);
      }
    } catch (err) {
      throw new RpcProtocolError(
        this.providerId,
        `Invalid getEvents ledger metadata: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const events = raw['events'] as RawRpcEventInput[];
    return {
      providerId: this.providerId,
      events,
      latestLedger,
      oldestLedger,
      cursor: normalizeCursor(raw['cursor']),
    };
  }
}

export interface FailoverRpcOptions {
  readonly maxTransientRetriesPerProvider?: number;
  readonly baseBackoffMs?: number;
  readonly logger?: Logger;
  readonly sleepFn?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Coordinates Primary + optional Secondary Stellar RPC providers with bounded exponential backoff.
 * Never swallows RpcProtocolError or RpcHistoryUnavailableError as empty pages.
 */
export class FailoverRpcManager {
  private readonly providers: readonly StellarRpcProvider[];
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly logger: Logger | undefined;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(providers: readonly StellarRpcProvider[], options: FailoverRpcOptions = {}) {
    if (providers.length === 0) {
      throw new Error('FailoverRpcManager requires at least one StellarRpcProvider');
    }
    this.providers = providers;
    this.maxRetries = options.maxTransientRetriesPerProvider ?? 2;
    this.baseBackoffMs = options.baseBackoffMs ?? 250;
    this.logger = options.logger;
    this.sleepFn = options.sleepFn ?? defaultSleep;
  }

  get defaultProviderId(): string {
    return this.providers[0]!.providerId;
  }

  get providerCount(): number {
    return this.providers.length;
  }

  getProviderById(providerId: string): StellarRpcProvider | undefined {
    return this.providers.find((p) => p.providerId === providerId);
  }

  private async runWithRetries<T>(
    provider: StellarRpcProvider,
    opName: string,
    fn: (p: StellarRpcProvider) => Promise<T>,
  ): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        return await fn(provider);
      } catch (err) {
        if (err instanceof RpcHistoryUnavailableError) {
          throw err;
        }
        // F-04: Retry ONLY transient failures (timeouts, 429, 5xx, transport errors).
        // Never waste retries on deterministic RpcProtocolError responses (e.g. 4xx / malformed schema).
        const retryable = err instanceof RpcTransientError;
        if (!retryable || attempt === this.maxRetries) {
          throw err;
        }
        lastErr = err;
        const delayMs = this.baseBackoffMs * 2 ** attempt;
        this.logger?.warn(
          {
            providerId: provider.providerId,
            opName,
            attempt: attempt + 1,
            delayMs,
            err: err instanceof Error ? err.message : String(err),
          },
          'Transient RPC failure; retrying with backoff',
        );
        await this.sleepFn(delayMs);
      }
    }
    throw lastErr;
  }

  /**
   * Select a healthy provider (trying Primary first, then Secondary on failure).
   * Supports excluding providers that already failed getEvents() during the current tick (F-04).
   */
  async selectHealthyProvider(options?: {
    readonly excludeProviderIds?: ReadonlySet<string>;
  }): Promise<{
    readonly provider: StellarRpcProvider;
    readonly health: RpcHealthResult;
  }> {
    const excluded = options?.excludeProviderIds;
    const candidates = excluded
      ? this.providers.filter((p) => !excluded.has(p.providerId))
      : this.providers;

    if (candidates.length === 0) {
      throw new RpcTransientError('failover', 'All configured RPC providers exhausted');
    }

    let lastErr: unknown;
    for (let idx = 0; idx < candidates.length; idx += 1) {
      const provider = candidates[idx]!;
      try {
        const health = await this.runWithRetries(provider, 'getHealth', (p) => p.getHealth());
        return { provider, health };
      } catch (err) {
        lastErr = err;
        if (idx + 1 < candidates.length) {
          this.logger?.warn(
            {
              failedProviderId: provider.providerId,
              nextProviderId: candidates[idx + 1]!.providerId,
              err: err instanceof Error ? err.message : String(err),
            },
            'RPC provider unavailable; failing over to next configured provider',
          );
        }
      }
    }
    throw lastErr;
  }

  async getEventsFromProvider(
    provider: StellarRpcProvider,
    request: GetEventsRequest,
  ): Promise<RpcGetEventsResult> {
    return this.runWithRetries(provider, 'getEvents', (p) => p.getEvents(request));
  }
}
