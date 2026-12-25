import assert from 'node:assert/strict';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import {
  APPROVED_PINNED_WASM_SHA256,
  APPROVED_SANDBOX_TREASURY_ADDRESS,
  APPROVED_SANDBOX_VAULT_CONTRACT_ID,
  APPROVED_TESTNET_HORIZON_URL,
  APPROVED_TESTNET_PASSPHRASE,
  APPROVED_TESTNET_RPC_URL,
  APPROVED_TESTNET_XLM_SAC_CONTRACT_ID,
  DemoJobManager,
  type DemoScenarioRunners,
  HISTORICAL_TESTNET_EVIDENCE,
  type PreDepositDbQueryLike,
  SandboxConfigError,
  SandboxExecutionGuard,
  SandboxPreDepositStateError,
  type ServerSideJobErrorDiagnostic,
  assertSandboxVaultReadyForNewDeposit,
  buildSchemaScopedDatabaseUrl,
  createDemoWebServer,
  extractDatabaseUrlSecrets,
  loadDemoSandboxRuntime,
  loadDemoWebServerEnvConfig,
  redactSecretsFromString,
  resolveClientIp,
} from '../src/index.js';

function createTestServerFixture(overrides?: {
  readonly runners?: Partial<DemoScenarioRunners>;
  readonly ipRateLimitMax?: number;
  readonly cooldownMs?: number;
  readonly killSwitchEnabled?: boolean;
  readonly nowFn?: () => number;
  readonly allowedOrigins?: readonly string[];
  readonly trustProxy?: boolean;
  readonly trustedProxyHops?: number;
  readonly trustedProxyIps?: readonly string[];
  readonly extraKnownSecrets?: readonly string[];
  readonly onServerError?: (diag: ServerSideJobErrorDiagnostic) => void;
}) {
  const sweeper = Keypair.random();
  const depositor = Keypair.random();
  const runtime = loadDemoSandboxRuntime({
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
    DEMO_MAX_DAILY_VOLUME_STROOPS: '500000000',
    DEMO_MAX_FEE_STROOPS: '30000000',
    DEMO_IP_RATE_LIMIT_MAX: String(overrides?.ipRateLimitMax ?? 10),
    DEMO_COOLDOWN_MS: String(overrides?.cooldownMs ?? 0),
    DEMO_KILL_SWITCH: overrides?.killSwitchEnabled ? 'true' : 'false',
  });

  const knownSecrets = [
    sweeper.secret(),
    depositor.secret(),
    ...(overrides?.extraKnownSecrets ?? []),
  ];
  const guard = new SandboxExecutionGuard({
    ipRateLimitMax: runtime.config.ipRateLimitMax,
    ipRateLimitWindowMs: 60_000,
    globalDailyMaxExecutions: 20,
    maxSingleAmountStroops: runtime.config.fixedDepositAmountStroops,
    maxDailyVolumeStroops: runtime.config.maxDailyVolumeStroops,
    cooldownMs: runtime.config.cooldownMs,
    maxConcurrentExecutions: 1,
    duplicateRequestTtlMs: 60_000,
    killSwitchEnabled: runtime.config.killSwitchEnabled,
    ...(overrides?.nowFn ? { nowFn: overrides.nowFn } : {}),
  });

  const defaultRunners: DemoScenarioRunners = {
    async runDepositAndSettle({ onStep }) {
      onStep('deposit_submit', 'DONE', 'Mock deposit submitted');
      onStep('deposit_confirm', 'DONE', 'Mock deposit confirmed');
      onStep('indexer_attribute', 'DONE', 'Mock attributed');
      onStep('settler_sweep', 'DONE', 'Mock settled');
      onStep('keeper_reconcile', 'DONE', 'MATCH delta=0');
      return {
        kind: 'CAP84_DEPOSIT_AND_SETTLE',
        depositTxHash: 'a'.repeat(64),
        depositLedger: 6391000,
        depositStellarExpertUrl: `https://stellar.expert/explorer/testnet/tx/${'a'.repeat(64)}`,
        amountStroops: '10000000',
        wAddress: HISTORICAL_TESTNET_EVIDENCE.vault.wAddress,
        muxedId: HISTORICAL_TESTNET_EVIDENCE.vault.muxedId,
        depositId: 'dep-mock-1',
        depositClassification: 'ATTRIBUTED',
        depositStatus: 'SWEPT',
        settlementTxHash: 'b'.repeat(64),
        settlementLedger: 6391005,
        settlementStellarExpertUrl: `https://stellar.expert/explorer/testnet/tx/${'b'.repeat(64)}`,
        sweepBatchId: 'batch-mock-1',
        sweepState: 'CONFIRMED',
        sweepNonceBefore: '1',
        sweepNonceAfter: '2',
        vaultBalanceAfterStroops: '0',
        treasuryDeltaStroops: '10000000',
        reconciliationStatus: 'MATCH',
        reconciliationDeltaStroops: '0',
        keeperOverallHealth: 'HEALTHY',
      };
    },
    async runNegativeAuthTest({ onStep }) {
      onStep('preflight', 'DONE', 'Verified zero-write footprint');
      onStep('submit_unauthorized', 'DONE', 'Finalized FAILED');
      onStep('verify_refusal', 'DONE', 'Error(Auth, InvalidAction)');
      return {
        kind: 'NEGATIVE_UNAUTHORIZED_SWEEP',
        txHash: 'c'.repeat(64),
        ledger: 6391010,
        stellarExpertUrl: `https://stellar.expert/explorer/testnet/tx/${'c'.repeat(64)}`,
        onChainStatus: 'FAILED',
        diagnosticSummary: 'Error(Auth, InvalidAction) [sceAuth / scecInvalidAction]',
        feeChargedStroops: '9750',
        vaultBalanceBeforeStroops: '0',
        vaultBalanceAfterStroops: '0',
        sweepNonceBefore: '1',
        sweepNonceAfter: '1',
        treasuryTransferOccurred: false,
        feeNote: 'Failed submitted Testnet tx incurs small network fee.',
      };
    },
    ...overrides?.runners,
  };

  const jobManager = new DemoJobManager({
    config: runtime.config,
    guard,
    runners: defaultRunners,
    knownSecrets,
    ...(overrides?.onServerError ? { onServerError: overrides.onServerError } : {}),
  });

  const server = createDemoWebServer({
    config: runtime.config,
    jobManager,
    knownSecrets,
    ...(overrides?.allowedOrigins ? { allowedOrigins: overrides.allowedOrigins } : {}),
    ...(overrides?.trustProxy !== undefined ? { trustProxy: overrides.trustProxy } : {}),
    ...(overrides?.trustedProxyHops !== undefined ? { trustedProxyHops: overrides.trustedProxyHops } : {}),
    ...(overrides?.trustedProxyIps ? { trustedProxyIps: overrides.trustedProxyIps } : {}),
  });

  return { server, jobManager, knownSecrets, sweeper, depositor };
}

async function startEphemeral(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

async function stopServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test('Serves /, /proof, static assets, /healthz with strict security headers and zero secret leakage', async () => {
  const { server, knownSecrets } = createTestServerFixture();
  const baseUrl = await startEphemeral(server);
  try {
    const resHome = await fetch(`${baseUrl}/`);
    assert.equal(resHome.status, 200);
    assert.match(resHome.headers.get('content-security-policy') ?? '', /script-src 'self'/);
    assert.equal(resHome.headers.get('x-frame-options'), 'DENY');
    assert.equal(resHome.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(resHome.headers.get('access-control-allow-origin'), null);
    const homeHtml = await resHome.text();
    assert.match(homeHtml, /TESTNET SANDBOX/);
    assert.match(homeHtml, /CB6EUZCDT6W3WUD7ELVFMD2I5NPNKGEWVA7YV7IYGG4V5IFTY66YR3R2/);
    assert.match(homeHtml, /WB6EUZCDT6W3WUD7ELVFMD2I5NPNKGEWVA7YV7IYGG4V5IFTY66YQABAAAAAAAAAB567O/);
    assert.match(homeHtml, /CAP84_DEPOSIT_AND_SETTLE/);
    assert.match(homeHtml, /NEGATIVE_UNAUTHORIZED_SWEEP/);

    const resProof = await fetch(`${baseUrl}/proof`);
    assert.equal(resProof.status, 200);
    const proofHtml = await resProof.text();
    assert.match(proofHtml, /HISTORICAL TESTNET EVIDENCE/);
    assert.match(proofHtml, /LIVE DEMO EXECUTION/);
    assert.match(proofHtml, new RegExp(APPROVED_PINNED_WASM_SHA256));
    assert.match(proofHtml, /16,524 bytes/);
    assert.match(proofHtml, /0c848ef7dc61ec2674e07ff45160a8f3c47d6a49578fb2fd3673e64f6d9e9b3b/);
    assert.match(proofHtml, /a464a9faf5831d77ad2320b1dac3e2b103751c31f9805fdbdb50b356ce61d20f/);
    assert.match(proofHtml, /1c6eb56143a902f62b79d2efbeda0cd8359ef43305babc22442028a461aab853/);
    assert.match(proofHtml, /write_entry=0/);
    assert.match(proofHtml, /MATCH/);

    const resCss = await fetch(`${baseUrl}/assets/demo.css`);
    assert.equal(resCss.status, 200);
    assert.match(resCss.headers.get('content-type') ?? '', /text\/css/);
    const cssText = await resCss.text();

    const resJs = await fetch(`${baseUrl}/assets/demo.js`);
    assert.equal(resJs.status, 200);
    assert.match(resJs.headers.get('content-type') ?? '', /application\/javascript/);
    const jsText = await resJs.text();

    const resHealth = await fetch(`${baseUrl}/healthz`);
    assert.equal(resHealth.status, 200);
    const healthJson = (await resHealth.json()) as { status: string; deploymentTopology: string };
    assert.equal(healthJson.status, 'ok');
    assert.equal(healthJson.deploymentTopology, 'single-instance');

    const resProofApi = await fetch(`${baseUrl}/api/proof`);
    assert.equal(resProofApi.status, 200);
    assert.equal(resProofApi.headers.get('cache-control'), 'no-store');
    const proofJsonText = await resProofApi.text();

    // Ensure no secrets ever leak across any route or asset
    for (const body of [homeHtml, proofHtml, cssText, jsText, proofJsonText]) {
      for (const secret of knownSecrets) {
        assert.equal(body.includes(secret), false);
      }
      assert.equal(/\bS[A-Z2-7]{55}\b/.test(body), false);
    }

    // /proof and /api/proof are strictly read-only
    const postProof = await fetch(`${baseUrl}/proof`, { method: 'POST' });
    assert.equal(postProof.status, 405);
    const postProofApi = await fetch(`${baseUrl}/api/proof`, { method: 'POST' });
    assert.equal(postProofApi.status, 405);
  } finally {
    await stopServer(server);
  }
});

test('CSRF, CORS, content-type, body-size, and arbitrary payload protections reject unsafe requests', async () => {
  const { server } = createTestServerFixture();
  const baseUrl = await startEphemeral(server);
  try {
    // Missing Content-Type: application/json -> 415
    const noCt = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'X-WFlow-Demo-Action': '1', 'Content-Type': 'text/plain' },
      body: '{"scenario":"CAP84_DEPOSIT_AND_SETTLE"}',
    });
    assert.equal(noCt.status, 415);

    // Missing anti-CSRF header -> 403
    const noCsrf = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenario: 'CAP84_DEPOSIT_AND_SETTLE' }),
    });
    assert.equal(noCsrf.status, 403);

    // Cross-origin Origin header -> 403
    const badOrigin = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-WFlow-Demo-Action': '1',
        Origin: 'https://attacker.example',
      },
      body: JSON.stringify({ scenario: 'CAP84_DEPOSIT_AND_SETTLE' }),
    });
    assert.equal(badOrigin.status, 403);

    // Cross-site Sec-Fetch-Site -> 403
    const badFetchSite = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-WFlow-Demo-Action': '1',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ scenario: 'CAP84_DEPOSIT_AND_SETTLE' }),
    });
    assert.equal(badFetchSite.status, 403);

    // CORS preflight denied -> 403
    const preflight = await fetch(`${baseUrl}/api/jobs`, { method: 'OPTIONS' });
    assert.equal(preflight.status, 403);

    // Arbitrary XDR, contractId, assetId, destination, amount, functionName -> 400
    for (const payload of [
      { scenario: 'CAP84_DEPOSIT_AND_SETTLE', xdr: 'AAAAAg==' },
      { scenario: 'CAP84_DEPOSIT_AND_SETTLE', contractId: APPROVED_SANDBOX_VAULT_CONTRACT_ID },
      { scenario: 'CAP84_DEPOSIT_AND_SETTLE', assetId: APPROVED_TESTNET_XLM_SAC_CONTRACT_ID },
      { scenario: 'CAP84_DEPOSIT_AND_SETTLE', destination: Keypair.random().publicKey() },
      { scenario: 'CAP84_DEPOSIT_AND_SETTLE', amount: '100' },
      { scenario: 'CAP84_DEPOSIT_AND_SETTLE', functionName: 'rescue_token' },
    ]) {
      const res = await fetch(`${baseUrl}/api/jobs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-WFlow-Demo-Action': '1',
        },
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 400);
      const data = (await res.json()) as { error: { code: string } };
      assert.equal(data.error.code, 'ARBITRARY_INPUT_FORBIDDEN');
    }

    // Oversized body -> 413
    const bigRes = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-WFlow-Demo-Action': '1',
      },
      body: JSON.stringify({ scenario: 'CAP84_DEPOSIT_AND_SETTLE', pad: 'x'.repeat(5_000) }),
    });
    assert.equal(bigRes.status, 413);
  } finally {
    await stopServer(server);
  }
});

test('Async job creation, polling, honest failed state, secret redaction, and separation from historical proof work end-to-end', async () => {
  let releasePending!: () => void;
  const holdPromise = new Promise<void>((resolve) => {
    releasePending = resolve;
  });

  let depositExecCount = 0;
  let negFailSecret = '';
  const serverErrors: ServerSideJobErrorDiagnostic[] = [];
  const fixture = createTestServerFixture({
    onServerError: (diag) => serverErrors.push(diag),
    runners: {
      async runDepositAndSettle({ onStep }) {
        depositExecCount += 1;
        onStep('deposit_submit', 'IN_PROGRESS', 'Waiting for mock confirmation');
        await holdPromise;
        onStep('deposit_submit', 'DONE', 'Confirmed mock tx');
        onStep('keeper_reconcile', 'DONE', 'MATCH delta=0');
        return {
          kind: 'CAP84_DEPOSIT_AND_SETTLE',
          depositTxHash: '1'.repeat(64),
          depositLedger: 6392000,
          depositStellarExpertUrl: `https://stellar.expert/explorer/testnet/tx/${'1'.repeat(64)}`,
          amountStroops: '10000000',
          wAddress: HISTORICAL_TESTNET_EVIDENCE.vault.wAddress,
          muxedId: HISTORICAL_TESTNET_EVIDENCE.vault.muxedId,
          depositId: 'dep-live-1',
          depositClassification: 'ATTRIBUTED',
          depositStatus: 'SWEPT',
          settlementTxHash: '2'.repeat(64),
          settlementLedger: 6392005,
          settlementStellarExpertUrl: `https://stellar.expert/explorer/testnet/tx/${'2'.repeat(64)}`,
          sweepBatchId: 'batch-live-1',
          sweepState: 'CONFIRMED',
          sweepNonceBefore: '1',
          sweepNonceAfter: '2',
          vaultBalanceAfterStroops: '0',
          treasuryDeltaStroops: '10000000',
          reconciliationStatus: 'MATCH',
          reconciliationDeltaStroops: '0',
          keeperOverallHealth: 'HEALTHY',
        };
      },
      async runNegativeAuthTest({ onStep }) {
        onStep('submit_unauthorized', 'IN_PROGRESS', 'Simulating RPC error');
        throw new Error(`RPC timeout mentioning secret ${negFailSecret}`);
      },
    },
  });
  negFailSecret = fixture.sweeper.secret();

  const baseUrl = await startEphemeral(fixture.server);
  try {
    // 1. Create job -> 202 with RUNNING state
    const createRes = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
      body: JSON.stringify({ scenario: 'CAP84_DEPOSIT_AND_SETTLE', requestId: 'idem-001' }),
    });
    assert.equal(createRes.status, 202);
    const created = (await createRes.json()) as { job: { jobId: string; status: string; evidenceClass: string } };
    assert.equal(created.job.evidenceClass, 'LIVE_DEMO_EXECUTION');
    assert.equal(created.job.status, 'RUNNING');

    // 2. Duplicate in-flight requestId -> 409; distinct concurrent request -> 429
    const dupInFlight = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
      body: JSON.stringify({ scenario: 'CAP84_DEPOSIT_AND_SETTLE', requestId: 'idem-001' }),
    });
    assert.equal(dupInFlight.status, 409);

    const concurrentOther = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
      body: JSON.stringify({ scenario: 'NEGATIVE_UNAUTHORIZED_SWEEP', requestId: 'other-002' }),
    });
    assert.equal(concurrentOther.status, 429);

    // 3. Release mocked runner and poll until COMPLETED
    releasePending();
    await fixture.jobManager.waitForActiveJob();

    const pollRes = await fetch(`${baseUrl}/api/jobs/${created.job.jobId}`);
    assert.equal(pollRes.status, 200);
    const polled = (await pollRes.json()) as { job: { status: string; outcome: { depositTxHash: string } } };
    assert.equal(polled.job.status, 'COMPLETED');
    assert.equal(polled.job.outcome.depositTxHash, '1'.repeat(64));

    // 4. Completed duplicate requestId replays cached outcome (200) without re-running
    const replayRes = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
      body: JSON.stringify({ scenario: 'CAP84_DEPOSIT_AND_SETTLE', requestId: 'idem-001' }),
    });
    assert.equal(replayRes.status, 200);
    const replayed = (await replayRes.json()) as { replayed: boolean; job: { jobId: string } };
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.job.jobId, created.job.jobId);
    assert.equal(depositExecCount, 1);

    // 5. Honest FAILED job state with safe public error message, sanitized server diagnostic,
    //    and strict 409 blocking if the failed requestId is retried!
    const failCreate = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
      body: JSON.stringify({ scenario: 'NEGATIVE_UNAUTHORIZED_SWEEP', requestId: 'fail-003' }),
    });
    assert.equal(failCreate.status, 202);
    const failCreated = (await failCreate.json()) as { job: { jobId: string } };
    await fixture.jobManager.waitForActiveJob();

    const failPoll = await fetch(`${baseUrl}/api/jobs/${failCreated.job.jobId}`);
    assert.equal(failPoll.status, 200);
    const failPollText = await failPoll.text();
    assert.equal(failPollText.includes(fixture.sweeper.secret()), false);
    assert.equal(failPollText.includes('RPC timeout mentioning secret'), false);
    const failPollJson = JSON.parse(failPollText) as { job: { status: string; outcome: null; error: { code: string; message: string } } };
    assert.equal(failPollJson.job.status, 'FAILED');
    assert.equal(failPollJson.job.outcome, null);
    assert.equal(failPollJson.job.error.code, 'EXECUTION_FAILED');
    assert.equal(serverErrors.length, 1);
    assert.equal(serverErrors[0]!.sanitizedMessage.includes(fixture.sweeper.secret()), false);
    assert.match(serverErrors[0]!.sanitizedMessage, /REDACTED_STELLAR_SECRET/);

    // Retrying the FAILED requestId MUST return 409 PRIOR_REQUEST_FAILED (never re-submit!)
    const retryFailed = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
      body: JSON.stringify({ scenario: 'NEGATIVE_UNAUTHORIZED_SWEEP', requestId: 'fail-003' }),
    });
    assert.equal(retryFailed.status, 409);
    const retryFailedJson = (await retryFailed.json()) as { error: { code: string } };
    assert.equal(retryFailedJson.error.code, 'PRIOR_REQUEST_FAILED');

    // 6. /api/proof strictly separates historicalEvidence from liveExecutions
    const proofRes = await fetch(`${baseUrl}/api/proof`);
    const proofData = (await proofRes.json()) as {
      historicalEvidence: { evidenceClass: string; task3DepositAndSettlement: { depositTx: { txHash: string } } };
      liveExecutions: Array<{ evidenceClass: string; jobId: string }>;
    };
    assert.equal(proofData.historicalEvidence.evidenceClass, 'HISTORICAL_TESTNET_EVIDENCE');
    assert.equal(
      proofData.historicalEvidence.task3DepositAndSettlement.depositTx.txHash,
      '0c848ef7dc61ec2674e07ff45160a8f3c47d6a49578fb2fd3673e64f6d9e9b3b',
    );
    assert.equal(proofData.liveExecutions.length, 2);
    assert.equal(proofData.liveExecutions.every((j) => j.evidenceClass === 'LIVE_DEMO_EXECUTION'), true);
  } finally {
    await stopServer(fixture.server);
  }
});

test('Rate limiting, cooldown, and visible emergency kill switch block excess executions cleanly', async () => {
  let nowMs = 1_750_000_000_000;
  const { server, jobManager } = createTestServerFixture({
    ipRateLimitMax: 1,
    cooldownMs: 10_000,
    nowFn: () => nowMs,
  });
  const baseUrl = await startEphemeral(server);
  try {
    // 1st request succeeds
    const r1 = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
      body: JSON.stringify({ scenario: 'NEGATIVE_UNAUTHORIZED_SWEEP', requestId: 'rl-1' }),
    });
    assert.equal(r1.status, 202);
    await jobManager.waitForActiveJob();

    // Immediate 2nd request blocked by cooldown -> 429 COOLDOWN_ACTIVE
    const r2 = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
      body: JSON.stringify({ scenario: 'NEGATIVE_UNAUTHORIZED_SWEEP', requestId: 'rl-2' }),
    });
    assert.equal(r2.status, 429);
    const r2Json = (await r2.json()) as { error: { code: string } };
    assert.equal(r2Json.error.code, 'COOLDOWN_ACTIVE');

    // After cooldown expires, IP rate limit blocks -> 429 IP_RATE_LIMITED
    nowMs += 15_000;
    const r3 = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
      body: JSON.stringify({ scenario: 'NEGATIVE_UNAUTHORIZED_SWEEP', requestId: 'rl-3' }),
    });
    assert.equal(r3.status, 429);
    const r3Json = (await r3.json()) as { error: { code: string } };
    assert.equal(r3Json.error.code, 'IP_RATE_LIMITED');

    // Enable kill switch -> 503 KILL_SWITCH_ACTIVE and visible KILL SWITCH ACTIVE badge on /
    jobManager.setKillSwitch(true);
    const rKill = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
      body: JSON.stringify({ scenario: 'NEGATIVE_UNAUTHORIZED_SWEEP', requestId: 'rl-kill' }),
    });
    assert.equal(rKill.status, 503);
    const rKillJson = (await rKill.json()) as { error: { code: string } };
    assert.equal(rKillJson.error.code, 'KILL_SWITCH_ACTIVE');

    const homeKilled = await (await fetch(`${baseUrl}/`)).text();
    assert.match(homeKilled, /KILL SWITCH ACTIVE/);
    // /proof remains read-only and accessible even under kill switch
    const proofKilled = await fetch(`${baseUrl}/proof`);
    assert.equal(proofKilled.status, 200);
  } finally {
    await stopServer(server);
  }
});

test('Task 5.1 Area 1: Pre-deposit PostgreSQL state guard blocks active batches, unsettled deposits, unresolved intents, and DB failures, while allowing clean runs', async () => {
  const makeMockDb = (state: {
    vaults?: Array<{ status: string; halt_reason: string | null }>;
    batches?: Array<{ sweep_batch_id: string; state: string }>;
    deposits?: Array<{ deposit_id: string; tx_hash: string }>;
    intents?: Array<{ execution_id: string; request_id: string; state: string; tx_hash: string | null }>;
    throwOnQuery?: boolean;
  }): PreDepositDbQueryLike => ({
    async query<T>(sql: string) {
      if (state.throwOnQuery) {
        throw new Error('connection refused');
      }
      if (sql.includes('FROM vaults')) {
        return { rows: (state.vaults ?? [{ status: 'ACTIVE', halt_reason: null }]) as unknown as T[] };
      }
      if (sql.includes('FROM sweep_batches')) {
        return { rows: (state.batches ?? []) as unknown as T[] };
      }
      if (sql.includes('FROM sandbox_execution_intents')) {
        return { rows: (state.intents ?? []) as unknown as T[] };
      }
      return { rows: (state.deposits ?? []) as unknown as T[] };
    },
  });

  // Clean confirmed & reconciled vault allows new deposit
  await assert.doesNotReject(() => assertSandboxVaultReadyForNewDeposit(makeMockDb({}), 'vault-1'));

  // Unresolved sandbox execution intent blocks new deposit
  await assert.rejects(
    () =>
      assertSandboxVaultReadyForNewDeposit(
        makeMockDb({
          intents: [{ execution_id: 'exec-1', request_id: 'req-1', state: 'SUBMISSION_PENDING', tx_hash: 'b'.repeat(64) }],
        }),
        'vault-1',
      ),
    (err: unknown) => err instanceof SandboxPreDepositStateError && err.code === 'PRE_DEPOSIT_STATE_BLOCKED',
  );

  // Active / ambiguous batch blocks new deposit
  await assert.rejects(
    () =>
      assertSandboxVaultReadyForNewDeposit(
        makeMockDb({ batches: [{ sweep_batch_id: 'b-1', state: 'SUBMITTED' }] }),
        'vault-1',
      ),
    (err: unknown) => err instanceof SandboxPreDepositStateError && err.code === 'PRE_DEPOSIT_STATE_BLOCKED',
  );

  // Confirmed but unsettled deposit blocks new deposit
  await assert.rejects(
    () =>
      assertSandboxVaultReadyForNewDeposit(
        makeMockDb({ deposits: [{ deposit_id: 'd-1', tx_hash: 'a'.repeat(64) }] }),
        'vault-1',
      ),
    (err: unknown) => err instanceof SandboxPreDepositStateError && err.code === 'PRE_DEPOSIT_STATE_BLOCKED',
  );

  // Halted vault blocks new deposit
  await assert.rejects(
    () =>
      assertSandboxVaultReadyForNewDeposit(
        makeMockDb({ vaults: [{ status: 'HALTED', halt_reason: 'RESCUE_DETECTED' }] }),
        'vault-1',
      ),
    (err: unknown) => err instanceof SandboxPreDepositStateError && err.code === 'PRE_DEPOSIT_STATE_BLOCKED',
  );

  // Unreachable PostgreSQL fails closed
  await assert.rejects(
    () => assertSandboxVaultReadyForNewDeposit(makeMockDb({ throwOnQuery: true }), 'vault-1'),
    (err: unknown) => err instanceof SandboxPreDepositStateError && err.code === 'PRE_DEPOSIT_DB_CHECK_FAILED',
  );
});

test('Task 5.1 Area 2: Concurrent rejection does NOT clobber activeJobPromise, and shutdown drain reports timeout honestly', async () => {
  let releaseJob!: () => void;
  const holdJob = new Promise<void>((resolve) => {
    releaseJob = resolve;
  });

  const { server, jobManager } = createTestServerFixture({
    runners: {
      async runNegativeAuthTest({ onStep }) {
        onStep('submit_unauthorized', 'IN_PROGRESS', 'Running live negative test');
        await holdJob;
        onStep('submit_unauthorized', 'DONE', 'Done');
        return {
          kind: 'NEGATIVE_UNAUTHORIZED_SWEEP',
          txHash: 'd'.repeat(64),
          ledger: 6393000,
          stellarExpertUrl: `https://stellar.expert/explorer/testnet/tx/${'d'.repeat(64)}`,
          onChainStatus: 'FAILED',
          diagnosticSummary: 'Error(Auth, InvalidAction)',
          feeChargedStroops: '9750',
          vaultBalanceBeforeStroops: '0',
          vaultBalanceAfterStroops: '0',
          sweepNonceBefore: '1',
          sweepNonceAfter: '1',
          treasuryTransferOccurred: false,
          feeNote: 'Fee disclosed.',
        };
      },
    },
  });

  const baseUrl = await startEphemeral(server);
  try {
    // Start active job A
    const r1 = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
      body: JSON.stringify({ scenario: 'NEGATIVE_UNAUTHORIZED_SWEEP', requestId: 'drain-A' }),
    });
    assert.equal(r1.status, 202);
    const { job: jobA } = (await r1.json()) as { job: { jobId: string } };

    // Fire rejected concurrent request B -> MUST NOT overwrite activeJobPromise!
    const r2 = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
      body: JSON.stringify({ scenario: 'NEGATIVE_UNAUTHORIZED_SWEEP', requestId: 'drain-B' }),
    });
    assert.equal(r2.status, 429);

    // Short drain timeout MUST honestly report timedOut=true, drainedCleanly=false with jobA's ID!
    const shortDrain = await jobManager.waitForActiveJob(25);
    assert.equal(shortDrain.drainedCleanly, false);
    assert.equal(shortDrain.timedOut, true);
    assert.equal(shortDrain.activeJobId, jobA.jobId);

    // Now start graceful drain waiting for jobA, then release jobA -> drains cleanly!
    const cleanDrainPromise = jobManager.waitForActiveJob(5_000);
    setTimeout(() => releaseJob(), 20);
    const cleanDrain = await cleanDrainPromise;
    assert.equal(cleanDrain.drainedCleanly, true);
    assert.equal(cleanDrain.timedOut, false);
    assert.equal(cleanDrain.activeJobId, jobA.jobId);
  } finally {
    await stopServer(server);
  }
});

test('Task 5.1 Area 3: DATABASE_URL preserves sslmode/TLS params and scrubs PostgreSQL credentials from all error surfaces', async () => {
  const sslUrl =
    'postgresql://sandbox_user:SuperSecretPgPass99!@db.managed.example:5432/wflow?sslmode=require&sslrootcert=%2Fetc%2Fssl%2Fca.pem&connect_timeout=10';
  const scoped = buildSchemaScopedDatabaseUrl(sslUrl, 'sandbox_demo');
  const parsed = new URL(scoped);
  assert.equal(parsed.searchParams.get('sslmode'), 'require');
  assert.equal(parsed.searchParams.get('sslrootcert'), '/etc/ssl/ca.pem');
  assert.equal(parsed.searchParams.get('connect_timeout'), '10');
  assert.equal(parsed.searchParams.get('options'), '-c search_path=sandbox_demo');

  // Also appends cleanly when options already exists
  const withOpts = buildSchemaScopedDatabaseUrl(
    'postgres://u:p@host:5432/db?sslmode=verify-full&options=-c%20statement_timeout%3D5000',
    'sandbox_demo',
  );
  const parsedOpts = new URL(withOpts);
  assert.equal(parsedOpts.searchParams.get('sslmode'), 'verify-full');
  assert.equal(
    parsedOpts.searchParams.get('options'),
    '-c statement_timeout=5000 -c search_path=sandbox_demo',
  );

  // Credential redaction strips PostgreSQL URI and password everywhere
  const dbSecrets = extractDatabaseUrlSecrets(sslUrl);
  const scrubbed = redactSecretsFromString(
    `pg connect failed for ${sslUrl} with password SuperSecretPgPass99!`,
    dbSecrets,
  );
  assert.equal(scrubbed.includes('SuperSecretPgPass99!'), false);
  assert.equal(scrubbed.includes('sandbox_user'), false);
  assert.match(scrubbed, /REDACTED_DB_CREDENTIALS/);

  // Verify job error API response NEVER exposes DB credentials or raw connection errors
  const serverErrors: ServerSideJobErrorDiagnostic[] = [];
  const { server, jobManager } = createTestServerFixture({
    extraKnownSecrets: dbSecrets,
    onServerError: (d) => serverErrors.push(d),
    runners: {
      async runNegativeAuthTest() {
        throw new Error(`DB error on ${sslUrl} (pwd SuperSecretPgPass99!)`);
      },
    },
  });
  const baseUrl = await startEphemeral(server);
  try {
    const r = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
      body: JSON.stringify({ scenario: 'NEGATIVE_UNAUTHORIZED_SWEEP', requestId: 'db-leak-1' }),
    });
    const { job } = (await r.json()) as { job: { jobId: string } };
    await jobManager.waitForActiveJob();
    const polledText = await (await fetch(`${baseUrl}/api/jobs/${job.jobId}`)).text();
    assert.equal(polledText.includes('SuperSecretPgPass99!'), false);
    assert.equal(polledText.includes('db.managed.example'), false);
    assert.equal(serverErrors[0]!.sanitizedMessage.includes('SuperSecretPgPass99!'), false);
  } finally {
    await stopServer(server);
  }
});

test('Task 5.1 Area 4: Reverse-proxy config, spoofed/malformed X-Forwarded-For, and explicit HTTPS origin enforcement', async () => {
  // Startup config validation fails closed on invalid proxy, port, or origin settings
  assert.throws(
    () => loadDemoWebServerEnvConfig({ DEMO_TRUST_PROXY: 'true' }),
    (e: unknown) => e instanceof SandboxConfigError && e.code === 'MISSING_TRUSTED_PROXY_IPS',
  );
  assert.throws(
    () =>
      loadDemoWebServerEnvConfig({
        DEMO_TRUST_PROXY: 'true',
        DEMO_TRUSTED_PROXY_IPS: '10.0.0.0/24',
      }),
    (e: unknown) => e instanceof SandboxConfigError && e.code === 'INVALID_TRUSTED_PROXY_IP',
  );
  assert.throws(
    () =>
      loadDemoWebServerEnvConfig({
        DEMO_TRUST_PROXY: 'true',
        DEMO_TRUSTED_PROXY_IPS: '127.0.0.1',
        DEMO_TRUSTED_PROXY_HOPS: 'NaN',
      }),
    (e: unknown) => e instanceof SandboxConfigError && e.code === 'INVALID_TRUSTED_PROXY_HOPS',
  );
  assert.throws(
    () =>
      loadDemoWebServerEnvConfig({
        DEMO_TRUST_PROXY: 'false',
        DEMO_TRUSTED_PROXY_IPS: '127.0.0.1',
      }),
    (e: unknown) => e instanceof SandboxConfigError && e.code === 'UNEXPECTED_TRUSTED_PROXY_IPS',
  );
  assert.throws(
    () => loadDemoWebServerEnvConfig({ DEMO_WEB_PORT: '99999' }),
    (e: unknown) => e instanceof SandboxConfigError && e.code === 'INVALID_PORT',
  );
  assert.throws(
    () => loadDemoWebServerEnvConfig({ DEMO_WEB_HOST: '0.0.0.0' }),
    (e: unknown) => e instanceof SandboxConfigError && e.code === 'MISSING_ALLOWED_ORIGINS',
  );
  assert.throws(
    () =>
      loadDemoWebServerEnvConfig({
        DEMO_WEB_HOST: '0.0.0.0',
        DEMO_ALLOWED_ORIGINS: 'http://demo.wflow.example',
      }),
    (e: unknown) => e instanceof SandboxConfigError && e.code === 'INSECURE_ALLOWED_ORIGIN',
  );
  assert.throws(
    () => loadDemoWebServerEnvConfig({ DEMO_ALLOWED_ORIGINS: '*' }),
    (e: unknown) => e instanceof SandboxConfigError && e.code === 'INVALID_ORIGIN',
  );

  // Direct unit checks of resolveClientIp() for trusted proxy, spoofed peer, and malformed XFF
  const fakeReq = (remoteAddress: string, xff?: string) =>
    ({
      socket: { remoteAddress },
      headers: xff !== undefined ? { 'x-forwarded-for': xff } : {},
    }) as unknown as http.IncomingMessage;

  const baseFixture = createTestServerFixture();
  const baseOpts = {
    config: baseFixture.jobManager.getHealthSnapshot() as unknown as never,
    jobManager: baseFixture.jobManager,
  };

  // Untrusted peer spoofing X-Forwarded-For is ignored -> directIp used
  assert.equal(
    resolveClientIp(fakeReq('198.51.100.9', '203.0.113.77'), {
      ...baseOpts,
      trustProxy: true,
      trustedProxyIps: ['10.0.0.1'],
      trustedProxyHops: 1,
    }),
    '198.51.100.9',
  );

  // Trusted proxy peer with valid right-indexed chain extracts actual client IP
  assert.equal(
    resolveClientIp(fakeReq('10.0.0.1', '1.2.3.4, 203.0.113.55'), {
      ...baseOpts,
      trustProxy: true,
      trustedProxyIps: ['10.0.0.1'],
      trustedProxyHops: 1,
    }),
    '203.0.113.55',
  );

  // Malformed entry in X-Forwarded-For fails closed to directIp (no filtering/index shifting!)
  assert.equal(
    resolveClientIp(fakeReq('10.0.0.1', 'not-an-ip, 203.0.113.55'), {
      ...baseOpts,
      trustProxy: true,
      trustedProxyIps: ['10.0.0.1'],
      trustedProxyHops: 1,
    }),
    '10.0.0.1',
  );
  assert.equal(
    resolveClientIp(fakeReq('10.0.0.1', '203.0.113.55, , 198.51.100.4'), {
      ...baseOpts,
      trustProxy: true,
      trustedProxyIps: ['10.0.0.1'],
      trustedProxyHops: 1,
    }),
    '10.0.0.1',
  );

  // HTTP server test: explicit HTTPS allowedOrigins rejects HTTP Host-matching origin!
  const { server, jobManager } = createTestServerFixture({
    allowedOrigins: ['https://demo.wflow.example'],
    trustProxy: true,
    trustedProxyIps: ['127.0.0.1'],
    trustedProxyHops: 1,
    ipRateLimitMax: 1,
  });
  const baseUrl = await startEphemeral(server);
  try {
    // HTTP origin matching Host header MUST be rejected when explicit HTTPS allowedOrigins is set!
    const httpOriginRes = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-WFlow-Demo-Action': '1',
        Origin: baseUrl, // http://127.0.0.1:<port>
      },
      body: JSON.stringify({ scenario: 'NEGATIVE_UNAUTHORIZED_SWEEP', requestId: 'orig-http' }),
    });
    assert.equal(httpOriginRes.status, 403);
    const httpOriginJson = (await httpOriginRes.json()) as { error: { code: string } };
    assert.equal(httpOriginJson.error.code, 'ORIGIN_NOT_ALLOWED');

    // Explicit HTTPS origin with valid trusted proxy XFF succeeds for client A,
    // and client B (different XFF IP behind trusted proxy) gets its own IP bucket!
    const clientA = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-WFlow-Demo-Action': '1',
        Origin: 'https://demo.wflow.example',
        'X-Forwarded-For': '203.0.113.10',
      },
      body: JSON.stringify({ scenario: 'NEGATIVE_UNAUTHORIZED_SWEEP', requestId: 'xff-A' }),
    });
    assert.equal(clientA.status, 202);
    await jobManager.waitForActiveJob();

    const clientB = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-WFlow-Demo-Action': '1',
        Origin: 'https://demo.wflow.example',
        'X-Forwarded-For': '203.0.113.11',
      },
      body: JSON.stringify({ scenario: 'NEGATIVE_UNAUTHORIZED_SWEEP', requestId: 'xff-B' }),
    });
    assert.equal(clientB.status, 202);
    await jobManager.waitForActiveJob();
  } finally {
    await stopServer(server);
  }
});

test('Task 5.1 Area 5: Partial failure during settlement preserves confirmed deposit steps as DONE and marks only settlement FAILED', async () => {
  const { server, jobManager } = createTestServerFixture({
    runners: {
      async runDepositAndSettle({ onStep }) {
        onStep('deposit_submit', 'IN_PROGRESS', 'Submitting');
        onStep('deposit_submit', 'DONE', 'Submitted deposit tx aaaa...');
        onStep('deposit_confirm', 'IN_PROGRESS', 'Polling');
        onStep('deposit_confirm', 'DONE', 'Confirmed at ledger 6395000');
        onStep('indexer_attribute', 'IN_PROGRESS', 'Indexing');
        onStep('indexer_attribute', 'DONE', 'Attributed deposit dep-123');
        onStep('settler_sweep', 'IN_PROGRESS', 'Executing Sweeper sweep');
        const err = new Error('Simulated fee exceeded cap') as Error & { code: string };
        err.code = 'FEE_EXCEEDS_CAP';
        throw err;
      },
    },
  });

  const baseUrl = await startEphemeral(server);
  try {
    const r = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WFlow-Demo-Action': '1' },
      body: JSON.stringify({ scenario: 'CAP84_DEPOSIT_AND_SETTLE', requestId: 'partial-1' }),
    });
    assert.equal(r.status, 202);
    const { job } = (await r.json()) as { job: { jobId: string } };
    await jobManager.waitForActiveJob();

    const polled = (await (await fetch(`${baseUrl}/api/jobs/${job.jobId}`)).json()) as {
      job: {
        status: string;
        error: { code: string };
        steps: Array<{ key: string; status: string }>;
      };
    };

    assert.equal(polled.job.status, 'FAILED');
    assert.equal(polled.job.error.code, 'FEE_EXCEEDS_CAP');
    const byKey = new Map(polled.job.steps.map((s) => [s.key, s.status]));
    assert.equal(byKey.get('deposit_submit'), 'DONE');
    assert.equal(byKey.get('deposit_confirm'), 'DONE');
    assert.equal(byKey.get('indexer_attribute'), 'DONE');
    assert.equal(byKey.get('settler_sweep'), 'FAILED');
    assert.equal(byKey.get('keeper_reconcile'), 'PENDING');
  } finally {
    await stopServer(server);
  }
});
