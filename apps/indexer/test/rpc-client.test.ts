import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { parseLedgerSeq } from '../../../packages/core/src/index.js';
import {
  FailoverRpcManager,
  JsonRpcStellarProvider,
  RpcHistoryUnavailableError,
  RpcProtocolError,
  RpcTransientError,
} from '../src/rpc-client.js';

interface MockServerHandle {
  url: string;
  close: () => Promise<void>;
  setHandler: (fn: (body: Record<string, unknown>, res: http.ServerResponse) => void) => void;
}

async function startMockRpcServer(): Promise<MockServerHandle> {
  let handler: (body: Record<string, unknown>, res: http.ServerResponse) => void = (_b, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { status: 'healthy', oldestLedger: 1, latestLedger: 100 } }));
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      handler(parsed, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral mock RPC port');
  }

  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
    setHandler: (fn) => {
      handler = fn;
    },
  };
}

describe('apps/indexer strict JSON-RPC client & Primary/Secondary failover (Requirement B)', () => {
  let primarySrv: MockServerHandle;
  let secondarySrv: MockServerHandle;

  before(async () => {
    primarySrv = await startMockRpcServer();
    secondarySrv = await startMockRpcServer();
  });

  after(async () => {
    await primarySrv.close();
    await secondarySrv.close();
  });

  it('retries HTTP 429/503 and fails over from Primary to Secondary cleanly', async () => {
    let primaryHits = 0;
    primarySrv.setHandler((_body, res) => {
      primaryHits += 1;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('Service Unavailable');
    });
    secondarySrv.setHandler((_body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { status: 'healthy', oldestLedger: 100, latestLedger: 500 },
        }),
      );
    });

    const mgr = new FailoverRpcManager(
      [
        new JsonRpcStellarProvider({ providerId: 'primary', url: primarySrv.url, timeoutMs: 2_000 }),
        new JsonRpcStellarProvider({ providerId: 'secondary', url: secondarySrv.url, timeoutMs: 2_000 }),
      ],
      { maxTransientRetriesPerProvider: 1, baseBackoffMs: 5, sleepFn: async () => {} },
    );

    const selected = await mgr.selectHealthyProvider();
    assert.equal(primaryHits, 2); // 1 initial + 1 retry
    assert.equal(selected.provider.providerId, 'secondary');
    assert.equal(selected.health.oldestLedger, 100n);
    assert.equal(selected.health.latestLedger, 500n);
  });

  it('NEVER interprets malformed, truncated, or incomplete getEvents responses as empty pages', async () => {
    const provider = new JsonRpcStellarProvider({
      providerId: 'primary',
      url: primarySrv.url,
      timeoutMs: 1_500,
    });

    // Missing `events` array -> RpcProtocolError
    primarySrv.setHandler((_body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { latestLedger: 500 } }));
    });
    await assert.rejects(
      () =>
        provider.getEvents({
          filters: [],
          startLedger: parseLedgerSeq('100'),
          limit: 10,
        }),
      RpcProtocolError,
    );

    // Truncated/invalid JSON -> RpcProtocolError
    primarySrv.setHandler((_body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"jsonrpc":"2.0","result":{"events":[');
    });
    await assert.rejects(
      () =>
        provider.getEvents({
          filters: [],
          startLedger: parseLedgerSeq('100'),
          limit: 10,
        }),
      RpcProtocolError,
    );

    // JSON-RPC -32602 retention/history unavailable -> RpcHistoryUnavailableError
    primarySrv.setHandler((_body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32602, message: 'startLedger must be between oldestLedger and latestLedger' },
        }),
      );
    });
    await assert.rejects(
      () =>
        provider.getEvents({
          filters: [],
          startLedger: parseLedgerSeq('10'),
          limit: 10,
        }),
      RpcHistoryUnavailableError,
    );

    // Valid empty page normalizes empty cursor "" -> null
    primarySrv.setHandler((_body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { events: [], latestLedger: 500, cursor: '' },
        }),
      );
    });
    const ok = await provider.getEvents({
      filters: [],
      startLedger: parseLedgerSeq('499'),
      limit: 10,
    });
    assert.deepEqual(ok.events, []);
    assert.equal(ok.cursor, null);
    assert.equal(ok.latestLedger, 500n);
  });

  it('aborts hung RPC requests with RpcTransientError on timeout', async () => {
    const provider = new JsonRpcStellarProvider({
      providerId: 'primary',
      url: primarySrv.url,
      timeoutMs: 80,
    });
    primarySrv.setHandler((_body, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('{}');
        }
      }, 300);
    });
    await assert.rejects(() => provider.getHealth(), RpcTransientError);
  });

  it('does NOT retry deterministic RpcProtocolError responses and supports excluding failed providers (F-04)', async () => {
    let primaryHits = 0;
    primarySrv.setHandler((_body, res) => {
      primaryHits += 1;
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('Bad Request');
    });
    secondarySrv.setHandler((_body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { status: 'healthy', oldestLedger: 100, latestLedger: 500 },
        }),
      );
    });

    const primary = new JsonRpcStellarProvider({ providerId: 'primary', url: primarySrv.url, timeoutMs: 2_000 });
    const secondary = new JsonRpcStellarProvider({ providerId: 'secondary', url: secondarySrv.url, timeoutMs: 2_000 });
    const mgr = new FailoverRpcManager([primary, secondary], {
      maxTransientRetriesPerProvider: 3,
      baseBackoffMs: 5,
      sleepFn: async () => {},
    });

    await assert.rejects(
      () => mgr.getEventsFromProvider(primary, { filters: [], startLedger: parseLedgerSeq('100'), limit: 10 }),
      RpcProtocolError,
    );
    // Must execute ONLY 1 attempt — zero wasted retries on deterministic HTTP 400 RpcProtocolError!
    assert.equal(primaryHits, 1);

    const excluded = await mgr.selectHealthyProvider({ excludeProviderIds: new Set(['primary']) });
    assert.equal(excluded.provider.providerId, 'secondary');

    await assert.rejects(
      () => mgr.selectHealthyProvider({ excludeProviderIds: new Set(['primary', 'secondary']) }),
      RpcTransientError,
    );
  });
});
