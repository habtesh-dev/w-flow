import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  buildVercelProofEnv,
  createVercelOpsConsoleHandler,
} from '../../../api/index.js';
import {
  ForbiddenOpsConsoleEnvError,
  assertNoSigningKeysInOpsConsoleEnv,
  loadOpsConsoleConfig,
  redactSecretsFromString,
} from '../src/config.js';
import { createOpsConsoleServer } from '../src/server.js';
import { OpsConsoleDataProvider } from '../src/upstream-client.js';

async function startTestServer(server: http.Server): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

test('config boot guard rejects signing keys, DB URLs, peppers, and Mainnet endpoints fail-closed', () => {
  const fakeSeed = `S${'A'.repeat(55)}`;

  assert.throws(
    () => assertNoSigningKeysInOpsConsoleEnv({ SWEEPER_SECRET_KEY: 'anything' }),
    ForbiddenOpsConsoleEnvError,
  );
  assert.throws(
    () => assertNoSigningKeysInOpsConsoleEnv({ DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/db' }),
    ForbiddenOpsConsoleEnvError,
  );
  assert.throws(
    () => assertNoSigningKeysInOpsConsoleEnv({ CONTROL_PLANE_API_KEY_PEPPER: 'secret-pepper-value' }),
    ForbiddenOpsConsoleEnvError,
  );
  assert.throws(
    () => assertNoSigningKeysInOpsConsoleEnv({ RANDOM_VAR: fakeSeed }),
    ForbiddenOpsConsoleEnvError,
  );

  // Proof mode boots with zero env vars
  const proofRuntime = loadOpsConsoleConfig({});
  assert.equal(proofRuntime.config.mode, 'proof');
  assert.equal(proofRuntime.serverApiKey, null);
  assert.equal(proofRuntime.config.controlPlaneUrl, null);

  // Mainnet endpoints rejected
  assert.throws(
    () => loadOpsConsoleConfig({ OPS_CONSOLE_HORIZON_URL: 'https://horizon.stellar.org' }),
    /Mainnet Horizon endpoints are forbidden/i,
  );
  assert.throws(
    () => loadOpsConsoleConfig({ OPS_CONSOLE_SOROBAN_RPC_URL: 'https://soroban-mainnet.stellar.org' }),
    /Mainnet Soroban RPC endpoints are forbidden/i,
  );

  // Live mode requires valid URL and reader API key format
  assert.throws(
    () => loadOpsConsoleConfig({ OPS_CONSOLE_MODE: 'live' }),
    /OPS_CONSOLE_CONTROL_PLANE_URL is required/i,
  );
  assert.throws(
    () =>
      loadOpsConsoleConfig({
        OPS_CONSOLE_MODE: 'live',
        OPS_CONSOLE_CONTROL_PLANE_URL: 'http://127.0.0.1:3000',
        OPS_CONSOLE_API_KEY: 'invalid-key',
      }),
    /OPS_CONSOLE_API_KEY must be a valid/i,
  );

  const redacted = redactSecretsFromString(
    `seed=${fakeSeed} key=wflow_k_0123456789ab_${'x'.repeat(40)} db=postgres://u:p@host:5432/db`,
  );
  assert.doesNotMatch(redacted, /S[A-Z2-7]{55}/);
  assert.doesNotMatch(redacted, /wflow_k_/);
  assert.doesNotMatch(redacted, /u:p@/);
});

test('Sanitized Proof Mode serves verified historical evidence, enforces GET/HEAD-only + CSP, and reports UNAVAILABLE on RPC failure', async () => {
  const { config, serverApiKey } = loadOpsConsoleConfig({
    OPS_CONSOLE_MODE: 'proof',
    OPS_CONSOLE_ENABLE_LIVE_CHAIN_VERIFY: 'true',
  });

  const provider = new OpsConsoleDataProvider({
    config,
    serverApiKey,
    fetchFn: async () => {
      throw new TypeError('network unreachable');
    },
  });
  const server = createOpsConsoleServer({ config, provider });
  const { baseUrl, close } = await startTestServer(server);

  try {
    // 1. Strict GET/HEAD-only enforcement (mutations rejected with 405)
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await fetch(`${baseUrl}/api/overview`, { method });
      assert.equal(res.status, 405);
      assert.equal(res.headers.get('allow'), 'GET, HEAD');
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, 'METHOD_NOT_ALLOWED');
    }

    // 2. Security headers on HTML and API
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(htmlRes.headers.get('referrer-policy'), 'no-referrer');

    const headRes = await fetch(`${baseUrl}/healthz`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('cache-control'), 'no-store');

    // 3. Overview in proof mode: historical totals accurate, live RPC failure -> UNAVAILABLE (never PASS/VERIFIED)
    const overviewRes = await fetch(`${baseUrl}/api/overview`);
    assert.equal(overviewRes.status, 200);
    const overview = (await overviewRes.json()) as {
      mode: string;
      evidenceClass: string;
      metrics: {
        attributedDepositCount: number;
        totalDepositedStroops: string;
        quarantinedDepositCount: number;
        settledAmountStroops: string;
      };
      reconciliation: { status: string; deltaStroops: string };
      liveChainVerification: { status: string; contractCheck: { status: string } };
      recentDeposits: Array<{ customerRef: string | null }>;
    };
    assert.equal(overview.mode, 'proof');
    assert.equal(overview.evidenceClass, 'HISTORICAL_TESTNET_EVIDENCE');
    assert.equal(overview.metrics.attributedDepositCount, 2);
    assert.equal(overview.metrics.totalDepositedStroops, '400000000');
    assert.equal(overview.metrics.quarantinedDepositCount, 1);
    assert.equal(overview.metrics.settledAmountStroops, '400000000');
    assert.equal(overview.reconciliation.status, 'MATCH');
    assert.equal(overview.reconciliation.deltaStroops, '0');
    assert.equal(overview.liveChainVerification.status, 'UNAVAILABLE');
    assert.equal(overview.liveChainVerification.contractCheck.status, 'UNAVAILABLE');
    assert.ok(overview.recentDeposits.every((d) => d.customerRef === null));

    // 4. Deposit filtering & bounded validation
    const qRes = await fetch(`${baseUrl}/api/deposits?status=QUARANTINED&limit=10`);
    assert.equal(qRes.status, 200);
    const qBody = (await qRes.json()) as { items: Array<{ depositId: string; status: string }> };
    assert.equal(qBody.items.length, 1);
    assert.equal(qBody.items[0]?.status, 'QUARANTINED');

    const badLimit = await fetch(`${baseUrl}/api/deposits?limit=999`);
    assert.equal(badLimit.status, 400);
    const badStatus = await fetch(`${baseUrl}/api/deposits?status=DROP_TABLE`);
    assert.equal(badStatus.status, 400);

    // 5. Detail routes & security route
    const depDetail = await fetch(`${baseUrl}/api/deposits/proof-e2e-deposit-1`);
    assert.equal(depDetail.status, 200);
    const setDetail = await fetch(`${baseUrl}/api/settlements/proof-e2e-settlement-2`);
    assert.equal(setDetail.status, 200);
    const secRes = await fetch(`${baseUrl}/api/security`);
    assert.equal(secRes.status, 200);
  } finally {
    await close();
  }
});

test('Live Control-Plane BFF Mode keeps reader API key server-side, detects stale/unavailable states, and never sums paginated samples', async () => {
  const testApiKey = `wflow_k_a1b2c3d4e5f6_${'Z'.repeat(40)}`;
  const vaultId = '11111111-1111-4111-8111-111111111111';
  const seenAuthHeaders: string[] = [];

  const { config, serverApiKey } = loadOpsConsoleConfig({
    OPS_CONSOLE_MODE: 'live',
    OPS_CONSOLE_CONTROL_PLANE_URL: 'http://control-plane.internal:3000',
    OPS_CONSOLE_API_KEY: testApiKey,
    OPS_CONSOLE_VAULT_ID: vaultId,
    OPS_CONSOLE_ENABLE_LIVE_CHAIN_VERIFY: 'false',
    OPS_CONSOLE_STALE_THRESHOLD_SECONDS: '60',
  });

  const nowMs = Date.parse('2026-12-26T00:10:00.000Z');
  const staleHealthIso = '2026-12-26T00:00:00.000Z'; // 10 minutes old -> stale!

  const provider = new OpsConsoleDataProvider({
    config,
    serverApiKey,
    nowFn: () => nowMs,
    fetchFn: async (input, init) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.['Authorization'] ?? '';
      seenAuthHeaders.push(auth);

      if (input.includes('/v1/summary')) {
        return new Response(
          JSON.stringify({
            summary: {
              tenantId: '00000000-0000-4000-8000-000000000001',
              generatedAt: '2026-12-26T00:10:00.000Z',
              vaults: [
                {
                  vaultId,
                  contractId: 'CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY',
                  networkPassphrase: 'Test SDF Network ; September 2015',
                  status: 'ACTIVE',
                  pausedOnChain: false,
                  haltReason: null,
                  lastHealthCheckAt: staleHealthIso,
                },
              ],
              assets: [
                {
                  sacContractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
                  assetDescriptor: 'XLM (native)',
                  attributedDepositCount: '2',
                  attributedAmountStroops: '400000000',
                  quarantinedDepositCount: '1',
                  quarantinedAmountStroops: '50000000',
                  pendingSweepDepositCount: '0',
                  pendingSweepAmountStroops: '0',
                  confirmedSettlementBatchCount: '2',
                  confirmedSettlementAmountStroops: '400000000',
                  latestDepositAt: '2026-12-26T00:05:00.000Z',
                  latestSettlementAt: '2026-12-26T00:06:00.000Z',
                },
                {
                  sacContractId: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
                  assetDescriptor: 'USDC:TESTNET',
                  attributedDepositCount: '1',
                  attributedAmountStroops: '75000000',
                  quarantinedDepositCount: '0',
                  quarantinedAmountStroops: '0',
                  pendingSweepDepositCount: '1',
                  pendingSweepAmountStroops: '75000000',
                  confirmedSettlementBatchCount: '0',
                  confirmedSettlementAmountStroops: '0',
                  latestDepositAt: '2026-12-26T00:07:00.000Z',
                  latestSettlementAt: null,
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (input.includes('/v1/deposits')) {
        return new Response(
          JSON.stringify({ items: [], nextCursor: null, limit: 10 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (input.includes('/v1/settlements')) {
        return new Response(
          JSON.stringify({ items: [], nextCursor: null, limit: 10 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (input.includes(`/v1/vaults/${vaultId}/health`)) {
        return new Response(
          JSON.stringify({
            vault: {
              vaultId,
              contractId: 'CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY',
              expectedWasmHash: '528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003',
              status: 'ACTIVE',
              pausedOnChain: false,
              haltReason: null,
              lastHealthCheckAt: staleHealthIso,
              operationalStatus: 'DEGRADED',
              settler: {
                eligibleDepositCount: 0,
                eligibleTotalStroops: '0',
                quarantinedDepositCount: 1,
              },
              tokens: [
                {
                  sacContractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
                  assetDescriptor: 'XLM (native)',
                  latestReconciliation: {
                    runId: '22222222-2222-4222-8222-222222222222',
                    status: 'MATCH',
                    ledger: '6400000',
                    deltaStroops: '0',
                    checkedAt: staleHealthIso,
                  },
                },
              ],
              checkedAt: '2026-12-26T00:10:00.000Z',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    },
  });

  const server = createOpsConsoleServer({ config, provider });
  const { baseUrl, close } = await startTestServer(server);

  try {
    const res = await fetch(`${baseUrl}/api/overview`);
    assert.equal(res.status, 200);
    const rawText = await res.text();
    // API key must NEVER appear in any response
    assert.equal(rawText.includes(testApiKey), false);
    assert.equal(rawText.includes('wflow_k_'), false);

    const overview = JSON.parse(rawText) as {
      mode: string;
      stale: boolean;
      upstreamAvailable: boolean;
      assetAggregates: Array<{ sacContractId: string; attributedAmountStroops: string }>;
      metrics: { attributedDepositCount: number | null; totalDepositedStroops: string | null; quarantinedDepositCount: number | null };
      vaultHealth: { operationalStatus: string };
    };
    assert.equal(overview.mode, 'live');
    assert.equal(overview.upstreamAvailable, true);
    assert.equal(overview.stale, true);
    assert.equal(overview.assetAggregates.length, 2);
    assert.equal(overview.metrics.attributedDepositCount, 3);
    assert.equal(overview.metrics.totalDepositedStroops, null); // Never mixes distinct assets
    assert.equal(overview.metrics.quarantinedDepositCount, 1);
    assert.equal(overview.vaultHealth.operationalStatus, 'DEGRADED');
    assert.ok(seenAuthHeaders.every((h) => h === `Bearer ${testApiKey}`));
  } finally {
    await close();
  }

  // Verify upstream error redacts any leaked key and never reports PASS/HEALTHY
  const failingProvider = new OpsConsoleDataProvider({
    config,
    serverApiKey,
    fetchFn: async () => {
      throw new Error(`upstream rejected token ${testApiKey}`);
    },
  });
  const failOverview = await failingProvider.getOverview();
  assert.equal(failOverview.upstreamAvailable, false);
  assert.equal(failOverview.vaultHealth.operationalStatus, 'UNAVAILABLE');
  assert.equal(failOverview.reconciliation.status, 'UNAVAILABLE');
  assert.equal(failOverview.upstreamError?.includes(testApiKey), false);
  assert.match(failOverview.upstreamError ?? '', /\[REDACTED/);
});

test('UI routes, static assets, responsive CSS, read-only boundaries, and historical evidence integrity', async () => {
  const { config, serverApiKey } = loadOpsConsoleConfig({
    OPS_CONSOLE_MODE: 'proof',
    OPS_CONSOLE_ENABLE_LIVE_CHAIN_VERIFY: 'false',
  });
  const provider = new OpsConsoleDataProvider({ config, serverApiKey });
  const server = createOpsConsoleServer({ config, provider });
  const { baseUrl, close } = await startTestServer(server);

  try {
    // 1. All 3 screens render cleanly with strict CSP and no inline scripts
    for (const route of ['/', '/deposits', '/security']) {
      const res = await fetch(`${baseUrl}${route}`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /text\/html/);
      assert.match(res.headers.get('content-security-policy') ?? '', /script-src 'self'/);
      const html = await res.text();
      assert.match(html, new RegExp(`data-route="${route}"`));
      assert.doesNotMatch(html, /<script>(?!$)/i);
      assert.doesNotMatch(html, /\sstyle="/i);
      assert.match(html, /W-Flow Operations Console/);
      assert.match(html, /READ-ONLY/);
    }

    // 2. Brand SVG assets and CSS (light institutional palette + tablet/mobile responsive breakpoints)
    for (const svgRoute of ['/favicon.svg', '/assets/logo-symbol.svg', '/assets/logo-horizontal.svg']) {
      const svgRes = await fetch(`${baseUrl}${svgRoute}`);
      assert.equal(svgRes.status, 200);
      assert.match(svgRes.headers.get('content-type') ?? '', /image\/svg\+xml/);
      const svg = await svgRes.text();
      assert.match(svg, /<svg\b/);
      assert.match(svg, /#0F1B2D/i);
      assert.match(svg, /#(0D827A|17A697)/i);
      assert.doesNotMatch(svg, /linearGradient/i);
    }

    const cssRes = await fetch(`${baseUrl}/assets/styles.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type') ?? '', /text\/css/);
    const css = await cssRes.text();
    assert.match(css, /#F6F5F1/i);
    assert.match(css, /#FFFFFF/i);
    assert.match(css, /#0F1B2D/i);
    assert.match(css, /#0D827A/i);
    assert.match(css, /@media \(max-width: 1024px\)/);
    assert.match(css, /@media \(max-width: 640px\)/);

    // 3. Client JS is strictly read-only, CSP-clean (zero inline style attributes), and contains zero signing/mutation/secret patterns
    const jsRes = await fetch(`${baseUrl}/assets/app.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') ?? '', /application\/javascript/);
    const js = await jsRes.text();
    assert.doesNotMatch(js, /\b(POST|PUT|PATCH|DELETE)\b/);
    assert.doesNotMatch(js, /signTransaction|sendTransaction|SWEEPER_SECRET_KEY|wflow_k_/);
    assert.doesNotMatch(js, /\bstyle="/i);
    assert.doesNotMatch(js, /\x08/);
    assert.match(js, /Keeper halts PostgreSQL processing only/);
    assert.match(js, /UNAVAILABLE/);
    assert.match(js, /alloc-bar-svg/);
    assert.match(js, /tabindex="0"/);

    // 4. All 6 verified historical Testnet tx hashes are present across proof API endpoints
    const secRes = await fetch(`${baseUrl}/api/security`);
    const sec = (await secRes.json()) as {
      deployment: { deploymentTxHash: string; contractId: string };
      settlements: Array<{ txHash: string; amountStroops: string; expectedNonce: string }>;
      quarantinedDeposits: Array<{ txHash: string; amountStroops: string }>;
    };
    const depRes = await fetch(`${baseUrl}/api/deposits?limit=50`);
    const dep = (await depRes.json()) as {
      items: Array<{ txHash: string; amountStroops: string; status: string }>;
    };

    const allHashes = new Set([
      sec.deployment.deploymentTxHash,
      ...sec.settlements.map((s) => s.txHash),
      ...dep.items.map((d) => d.txHash),
    ]);
    for (const expectedHash of [
      '9f4c8243fa09342dfde06b7c5da060670469ec768c3475988d703b6c29768a27',
      '62c1cc57dc5487bbc7dd7a92d2e8875cbd184221de6dedc8d247715c49acf31f',
      '5ebce357bafa3748035908d90f58edd22b941e43b0275571186d65e9ac4d913f',
      '1bf28863a1552aa1d9a32154c7697787e5834c4f57cb4554bb00cfac66749c83',
      'abafc13ae554552f251f7fdfedbb189a4c313a182e0f68bc6c685bbef05a3005',
      '33a350a3f9d7d1b42423f7d4d3fff9eda41524f26b995224cbf9e5f5dcd9123b',
    ]) {
      assert.ok(allHashes.has(expectedHash), `Missing verified historical tx hash: ${expectedHash}`);
    }
    assert.equal(sec.settlements.length, 2);
    assert.equal(sec.quarantinedDeposits.length, 1);
    assert.equal(sec.quarantinedDeposits[0]?.amountStroops, '50000000');
  } finally {
    await close();
  }
});

test('Vercel adapter forces Sanitized Proof Mode, ignores live credentials, serves all routes/assets, rejects mutations, and avoids routing loops', async () => {
  const hostileEnv: NodeJS.ProcessEnv = {
    OPS_CONSOLE_MODE: 'live',
    OPS_CONSOLE_CONTROL_PLANE_URL: 'http://internal.control-plane:3000',
    OPS_CONSOLE_API_KEY: `wflow_k_a1b2c3d4e5f6_${'Z'.repeat(40)}`,
    OPS_CONSOLE_VAULT_ID: '11111111-1111-4111-8111-111111111111',
    DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/db',
    SWEEPER_SECRET_KEY: `S${'B'.repeat(55)}`,
    OPS_CONSOLE_ENABLE_LIVE_CHAIN_VERIFY: 'false',
  };

  const sanitizedEnv = buildVercelProofEnv(hostileEnv);
  assert.equal(sanitizedEnv['OPS_CONSOLE_MODE'], 'proof');
  assert.equal(sanitizedEnv['OPS_CONSOLE_CONTROL_PLANE_URL'], undefined);
  assert.equal(sanitizedEnv['OPS_CONSOLE_API_KEY'], undefined);
  assert.equal(sanitizedEnv['DATABASE_URL'], undefined);
  assert.equal(sanitizedEnv['SWEEPER_SECRET_KEY'], undefined);

  const vercelHandler = createVercelOpsConsoleHandler(hostileEnv);
  const server = http.createServer((req, res) => {
    void vercelHandler(req, res);
  });
  const { baseUrl, close } = await startTestServer(server);

  try {
    for (const route of [
      '/',
      '/deposits',
      '/security',
      '/favicon.svg',
      '/assets/logo-symbol.svg',
      '/assets/logo-horizontal.svg',
      '/assets/styles.css',
      '/assets/app.js',
      '/healthz',
      '/api/overview',
      '/api/deposits',
      '/api/security',
    ]) {
      const res = await fetch(`${baseUrl}${route}`);
      assert.equal(res.status, 200, `Expected 200 on ${route}`);
      assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    }

    // Overview MUST remain in proof mode despite hostile env vars
    const ov = (await (await fetch(`${baseUrl}/api/overview`)).json()) as {
      mode: string;
      evidenceClass: string;
    };
    assert.equal(ov.mode, 'proof');
    assert.equal(ov.evidenceClass, 'HISTORICAL_TESTNET_EVIDENCE');

    // HEAD supported with empty body
    const headHealth = await fetch(`${baseUrl}/healthz`, { method: 'HEAD' });
    assert.equal(headHealth.status, 200);
    assert.equal((await headHealth.text()).length, 0);

    // Mutations rejected with 405
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await fetch(`${baseUrl}/api/overview`, { method });
      assert.equal(res.status, 405);
    }

    // Direct /api/index request returns 404 (no routing loop)
    const directIndex = await fetch(`${baseUrl}/api/index`);
    assert.equal(directIndex.status, 404);
  } finally {
    await close();
  }
});
