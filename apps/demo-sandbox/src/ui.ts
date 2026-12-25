import { HISTORICAL_TESTNET_EVIDENCE } from './historical-evidence.js';

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export const DEMO_CSS = `:root {
  --bg: #0b0f17;
  --surface: #121826;
  --surface-alt: #171f31;
  --border: #243047;
  --text: #e8eef9;
  --muted: #93a4c3;
  --accent: #3b82f6;
  --accent-hover: #2563eb;
  --warn: #f59e0b;
  --warn-bg: rgba(245, 158, 11, 0.14);
  --ok: #10b981;
  --ok-bg: rgba(16, 185, 129, 0.14);
  --fail: #ef4444;
  --fail-bg: rgba(239, 68, 68, 0.14);
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
}

* { box-sizing: border-box; }

body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--sans);
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}

a { color: #7cb3ff; text-decoration: none; }
a:hover { text-decoration: underline; }

.shell {
  max-width: 1080px;
  margin: 0 auto;
  padding: 24px 20px 64px;
}

.topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 18px;
  border-bottom: 1px solid var(--border);
  margin-bottom: 24px;
}

.brand-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.brand-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.brand {
  font-size: 1.35rem;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--text);
}

.tagline {
  font-size: 0.92rem;
  color: var(--muted);
}

.nav {
  display: flex;
  gap: 8px;
  align-items: center;
}

.nav a {
  padding: 7px 14px;
  border-radius: 8px;
  border: 1px solid var(--border);
  color: var(--text);
  font-size: 0.9rem;
  font-weight: 500;
}

.nav a.active {
  background: var(--surface-alt);
  border-color: var(--accent);
}

.badge {
  display: inline-flex;
  align-items: center;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 0.72rem;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}

.badge-testnet { background: var(--warn-bg); color: var(--warn); border: 1px solid rgba(245, 158, 11, 0.35); }
.badge-ok { background: var(--ok-bg); color: var(--ok); border: 1px solid rgba(16, 185, 129, 0.35); }
.badge-fail { background: var(--fail-bg); color: var(--fail); border: 1px solid rgba(239, 68, 68, 0.35); }
.badge-hist { background: rgba(147, 164, 195, 0.16); color: #c7d5ec; border: 1px solid rgba(147, 164, 195, 0.35); }
.badge-live { background: rgba(59, 130, 246, 0.18); color: #93c5fd; border: 1px solid rgba(59, 130, 246, 0.4); }

.notice {
  background: var(--surface);
  border: 1px solid var(--border);
  border-left: 3px solid var(--warn);
  border-radius: 10px;
  padding: 14px 16px;
  margin-bottom: 20px;
  font-size: 0.9rem;
  color: var(--muted);
}

.notice strong { color: var(--text); }

.grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 18px;
}

@media (max-width: 820px) {
  .grid-2 { grid-template-columns: 1fr; }
}

.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 20px;
  margin-bottom: 18px;
}

.card h2 {
  margin: 0 0 8px;
  font-size: 1.08rem;
  letter-spacing: -0.01em;
}

.card h3 {
  margin: 16px 0 8px;
  font-size: 0.95rem;
  color: #cbd5e1;
}

.card p.lead {
  margin: 0 0 14px;
  font-size: 0.9rem;
  color: var(--muted);
}

.kv-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

@media (max-width: 720px) {
  .kv-grid { grid-template-columns: 1fr; }
}

.kv {
  background: var(--surface-alt);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
}

.kv-label {
  font-size: 0.74rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--muted);
  margin-bottom: 4px;
}

.kv-val {
  font-family: var(--mono);
  font-size: 0.82rem;
  word-break: break-all;
  color: var(--text);
}

.hash-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.btn {
  appearance: none;
  border: 1px solid transparent;
  border-radius: 8px;
  padding: 10px 16px;
  font-size: 0.9rem;
  font-weight: 600;
  cursor: pointer;
  color: #fff;
  background: var(--accent);
}

.btn:hover:not(:disabled) { background: var(--accent-hover); }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }

.btn-danger {
  background: #991b1b;
  border-color: rgba(239, 68, 68, 0.45);
}

.btn-danger:hover:not(:disabled) { background: #b91c1c; }

.btn-copy {
  padding: 3px 8px;
  font-size: 0.72rem;
  font-weight: 600;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--muted);
  cursor: pointer;
}

.btn-copy:hover { color: var(--text); border-color: var(--accent); }

.steps {
  list-style: none;
  margin: 14px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.step-item {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  background: var(--surface-alt);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 9px 12px;
  font-size: 0.84rem;
}

.step-detail {
  font-size: 0.78rem;
  color: var(--muted);
  margin-top: 3px;
  word-break: break-word;
}

.result-box {
  margin-top: 14px;
  background: var(--surface-alt);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 12px;
  font-size: 0.84rem;
}

.result-box.hidden { display: none; }

.table-wrap { overflow-x: auto; }

table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.84rem;
}

th, td {
  text-align: left;
  padding: 9px 10px;
  border-bottom: 1px solid var(--border);
  vertical-align: top;
}

th {
  color: var(--muted);
  font-size: 0.74rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

code {
  font-family: var(--mono);
  font-size: 0.82rem;
  word-break: break-all;
}

.section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
}

.footer {
  margin-top: 32px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
  font-size: 0.82rem;
  color: var(--muted);
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 10px;
}
`;

export const DEMO_JS = `(function () {
  'use strict';

  function bindCopyButtons(root) {
    var buttons = (root || document).querySelectorAll('[data-copy]');
    buttons.forEach(function (btn) {
      if (btn.dataset.copyBound) return;
      btn.dataset.copyBound = '1';
      btn.addEventListener('click', function () {
        var val = btn.getAttribute('data-copy') || '';
        if (!navigator.clipboard || !val) return;
        navigator.clipboard.writeText(val).then(function () {
          var prev = btn.textContent;
          btn.textContent = 'Copied';
          setTimeout(function () { btn.textContent = prev; }, 1400);
        }).catch(function () {});
      });
    });
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function makeHashNode(hash, url) {
    var wrap = el('span', 'hash-row');
    var code = el('code', '', hash);
    wrap.appendChild(code);
    if (url) {
      var a = el('a', '', 'Stellar Expert');
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      wrap.appendChild(a);
    }
    var copyBtn = el('button', 'btn-copy', 'Copy');
    copyBtn.type = 'button';
    copyBtn.setAttribute('data-copy', hash);
    wrap.appendChild(copyBtn);
    bindCopyButtons(wrap);
    return wrap;
  }

  function statusBadgeClass(status) {
    if (status === 'DONE' || status === 'COMPLETED' || status === 'SUCCESS' || status === 'MATCH' || status === 'CONFIRMED' || status === 'SWEPT') {
      return 'badge badge-ok';
    }
    if (status === 'FAILED') return 'badge badge-fail';
    if (status === 'IN_PROGRESS' || status === 'RUNNING') return 'badge badge-live';
    return 'badge badge-hist';
  }

  function renderJobInto(container, job) {
    container.classList.remove('hidden');
    container.innerHTML = '';

    var header = el('div', 'section-header');
    header.appendChild(el('strong', '', 'Execution ' + job.jobId));
    var badges = el('span', 'hash-row');
    badges.appendChild(el('span', 'badge badge-live', 'LIVE DEMO EXECUTION'));
    badges.appendChild(el('span', statusBadgeClass(job.status), job.status));
    header.appendChild(badges);
    container.appendChild(header);

    if (job.steps && job.steps.length > 0) {
      var ul = el('ul', 'steps');
      job.steps.forEach(function (step) {
        var li = el('li', 'step-item');
        var left = el('div');
        left.appendChild(el('div', '', step.label));
        if (step.detail) left.appendChild(el('div', 'step-detail', step.detail));
        li.appendChild(left);
        li.appendChild(el('span', statusBadgeClass(step.status), step.status));
        ul.appendChild(li);
      });
      container.appendChild(ul);
    }

    if (job.error) {
      var errP = el('p', 'step-detail', 'Error [' + job.error.code + ']: ' + job.error.message);
      container.appendChild(errP);
    }

    if (job.outcome && job.outcome.kind === 'CAP84_DEPOSIT_AND_SETTLE') {
      var o = job.outcome;
      var box = el('div', 'result-box');
      var rows = [
        ['Deposit Tx', o.depositTxHash, o.depositStellarExpertUrl],
        ['Settlement Tx', o.settlementTxHash, o.settlementStellarExpertUrl],
        ['Attribution', o.depositClassification + ' / ' + o.depositStatus + ' (deposit ' + o.depositId + ')'],
        ['Settlement Batch', o.sweepState + ' (nonce ' + o.sweepNonceBefore + ' -> ' + o.sweepNonceAfter + ', treasury +' + o.treasuryDeltaStroops + ' stroops)'],
        ['Reconciliation', o.reconciliationStatus + ' (delta=' + o.reconciliationDeltaStroops + ', Keeper=' + o.keeperOverallHealth + ')'],
      ];
      rows.forEach(function (r) {
        var line = el('div', 'step-detail');
        line.appendChild(el('strong', '', r[0] + ': '));
        if (r[2]) line.appendChild(makeHashNode(r[1], r[2]));
        else line.appendChild(el('span', '', r[1]));
        box.appendChild(line);
      });
      container.appendChild(box);
    }

    if (job.outcome && job.outcome.kind === 'NEGATIVE_UNAUTHORIZED_SWEEP') {
      var n = job.outcome;
      var nbox = el('div', 'result-box');
      var nrows = [
        ['Failed Tx', n.txHash, n.stellarExpertUrl],
        ['On-Chain Status', n.onChainStatus + ' (ledger ' + n.ledger + ')'],
        ['Soroban Diagnostic', n.diagnosticSummary],
        ['Actual Fee Charged', n.feeChargedStroops + ' stroops (Testnet fee)'],
        ['Vault Balance', n.vaultBalanceBeforeStroops + ' -> ' + n.vaultBalanceAfterStroops + ' stroops (unchanged)'],
        ['Sweep Nonce', n.sweepNonceBefore + ' -> ' + n.sweepNonceAfter + ' (unchanged)'],
      ];
      nrows.forEach(function (r) {
        var line = el('div', 'step-detail');
        line.appendChild(el('strong', '', r[0] + ': '));
        if (r[2]) line.appendChild(makeHashNode(r[1], r[2]));
        else line.appendChild(el('span', '', r[1]));
        nbox.appendChild(line);
      });
      nbox.appendChild(el('div', 'step-detail', n.feeNote));
      container.appendChild(nbox);
    }
  }

  function pollJob(jobId, container, buttons) {
    fetch('/api/jobs/' + encodeURIComponent(jobId), {
      method: 'GET',
      headers: { Accept: 'application/json' },
    })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, data: d }; }); })
      .then(function (res) {
        if (!res.ok) {
          container.textContent = (res.data && res.data.error && res.data.error.message) || 'Failed to poll job status';
          buttons.forEach(function (b) { b.disabled = false; });
          return;
        }
        var job = res.data.job;
        renderJobInto(container, job);
        if (job.status === 'PENDING' || job.status === 'RUNNING') {
          setTimeout(function () { pollJob(jobId, container, buttons); }, 2000);
        } else {
          buttons.forEach(function (b) { b.disabled = false; });
        }
      })
      .catch(function () {
        container.textContent = 'Network error while polling job status.';
        buttons.forEach(function (b) { b.disabled = false; });
      });
  }

  function triggerScenario(scenario, container, buttons) {
    buttons.forEach(function (b) { b.disabled = true; });
    container.classList.remove('hidden');
    container.textContent = 'Submitting execution request...';

    var requestId = 'ui_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    fetch('/api/jobs', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-WFlow-Demo-Action': '1',
      },
      body: JSON.stringify({ scenario: scenario, requestId: requestId }),
    })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, status: r.status, data: d }; }); })
      .then(function (res) {
        if (!res.ok) {
          var msg = (res.data && res.data.error && res.data.error.message) || ('Request rejected (HTTP ' + res.status + ')');
          var code = (res.data && res.data.error && res.data.error.code) || 'REJECTED';
          container.innerHTML = '';
          container.appendChild(el('span', 'badge badge-fail', code));
          container.appendChild(el('div', 'step-detail', msg));
          buttons.forEach(function (b) { b.disabled = false; });
          return;
        }
        var job = res.data.job;
        renderJobInto(container, job);
        if (job.status === 'PENDING' || job.status === 'RUNNING') {
          setTimeout(function () { pollJob(job.jobId, container, buttons); }, 1500);
        } else {
          buttons.forEach(function (b) { b.disabled = false; });
        }
      })
      .catch(function () {
        container.textContent = 'Network error while creating execution job.';
        buttons.forEach(function (b) { b.disabled = false; });
      });
  }

  function refreshLiveProofSection() {
    var host = document.getElementById('live-executions-list');
    if (!host) return;
    fetch('/api/proof', { headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        var list = (data && data.liveExecutions) || [];
        host.innerHTML = '';
        if (list.length === 0) {
          host.appendChild(el('p', 'lead', 'No live demo executions recorded in PostgreSQL yet. Historical Testnet evidence above remains separate and immutable.'));
          return;
        }
        list.forEach(function (job) {
          var card = el('div', 'result-box');
          renderJobInto(card, job);
          host.appendChild(card);
        });
      })
      .catch(function () {});
  }

  document.addEventListener('DOMContentLoaded', function () {
    bindCopyButtons(document);

    var btnDeposit = document.getElementById('btn-deposit-settle');
    var btnNegative = document.getElementById('btn-negative-auth');
    var boxDeposit = document.getElementById('result-deposit-settle');
    var boxNegative = document.getElementById('result-negative-auth');
    var allButtons = [btnDeposit, btnNegative].filter(Boolean);

    if (btnDeposit && boxDeposit) {
      btnDeposit.addEventListener('click', function () {
        triggerScenario('CAP84_DEPOSIT_AND_SETTLE', boxDeposit, allButtons);
      });
    }
    if (btnNegative && boxNegative) {
      btnNegative.addEventListener('click', function () {
        triggerScenario('NEGATIVE_UNAUTHORIZED_SWEEP', boxNegative, allButtons);
      });
    }

    refreshLiveProofSection();
  });
})();
`;

function renderPageShell(params: {
  readonly title: string;
  readonly activeRoute: '/' | '/proof';
  readonly killSwitchEnabled: boolean;
  readonly bodyHtml: string;
}): string {
  const killBadge = params.killSwitchEnabled
    ? '<span class="badge badge-fail">KILL SWITCH ACTIVE</span>'
    : '<span class="badge badge-ok">SANDBOX READY</span>';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(params.title)}</title>
  <link rel="stylesheet" href="/assets/demo.css">
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <div class="brand-wrap">
        <div class="brand-row">
          <span class="brand">W-Flow</span>
          <span class="badge badge-testnet">TESTNET SANDBOX</span>
          ${killBadge}
        </div>
        <div class="tagline">Deposit infrastructure for Stellar smart accounts</div>
      </div>
      <nav class="nav" aria-label="Primary">
        <a href="/" class="${params.activeRoute === '/' ? 'active' : ''}">Live Demo</a>
        <a href="/proof" class="${params.activeRoute === '/proof' ? 'active' : ''}">Proof</a>
      </nav>
    </header>
    ${params.bodyHtml}
    <footer class="footer">
      <span>Stellar Testnet demonstration only &mdash; not Mainnet-ready and not independently security-audited.</span>
      <span><a href="https://github.com/habtesh-dev/w-flow" target="_blank" rel="noopener noreferrer">GitHub Repository</a></span>
    </footer>
  </div>
  <script src="/assets/demo.js" defer></script>
</body>
</html>
`;
}

function renderCopyableHash(value: string, explorerUrl?: string): string {
  const safeVal = escapeHtml(value);
  const link = explorerUrl
    ? ` <a href="${escapeHtml(explorerUrl)}" target="_blank" rel="noopener noreferrer">Stellar Expert</a>`
    : '';
  return `<span class="hash-row"><code>${safeVal}</code>${link} <button type="button" class="btn-copy" data-copy="${safeVal}">Copy</button></span>`;
}

export function renderLiveDemoHtml(params: {
  readonly killSwitchEnabled: boolean;
  readonly fixedDepositXlm: string;
}): string {
  const v = HISTORICAL_TESTNET_EVIDENCE.vault;
  const disabledAttr = params.killSwitchEnabled ? ' disabled' : '';
  const killNotice = params.killSwitchEnabled
    ? `<div class="notice"><strong>Emergency Kill Switch Active:</strong> Live Testnet executions are currently paused by the operator. Read-only evidence remains available at <a href="/proof">/proof</a>.</div>`
    : '';

  const body = `
    ${killNotice}
    <div class="notice">
      <strong>Restricted Server-Side Sandbox Signers:</strong> This hackathon demonstration executes predefined Stellar Testnet transactions using isolated server-side sandbox keys (dedicated Sweeper + unprivileged Depositor only; no Admin/Pauser keys, no client XDR input, no wallet setup required). Single-instance rate limits, cooldowns, and concurrency locks apply.
    </div>

    <section class="card">
      <div class="section-header">
        <h2>Dedicated Sandbox Vault Identity</h2>
        <span class="badge badge-testnet">Stellar Testnet Only</span>
      </div>
      <div class="kv-grid">
        <div class="kv">
          <div class="kv-label">Vault Contract ID</div>
          <div class="kv-val">${renderCopyableHash(v.contractId, v.stellarExpertUrl)}</div>
        </div>
        <div class="kv">
          <div class="kv-label">CAP-84 W-Address (Muxed ID ${escapeHtml(v.muxedId)})</div>
          <div class="kv-val">${renderCopyableHash(v.wAddress)}</div>
        </div>
        <div class="kv">
          <div class="kv-label">Network &amp; Asset</div>
          <div class="kv-val">Stellar Testnet &middot; Native XLM SAC (${escapeHtml(v.xlmSacContractId)})</div>
        </div>
        <div class="kv">
          <div class="kv-label">Allowlisted Treasury &amp; Fixed Demo Amount</div>
          <div class="kv-val">${escapeHtml(params.fixedDepositXlm)} XLM &rarr; ${escapeHtml(v.treasuryAddress)}</div>
        </div>
      </div>
    </section>

    <div class="grid-2">
      <section class="card">
        <div class="section-header">
          <h2>A. CAP-84 Deposit &amp; Settlement</h2>
          <span class="badge badge-live">Predefined Scenario</span>
        </div>
        <p class="lead">
          Triggers <code>CAP84_DEPOSIT_AND_SETTLE</code>: submits a fixed ${escapeHtml(params.fixedDepositXlm)} XLM deposit with <code>Memo.none()</code> to the CAP-84 <code>W</code>-address, discovers &amp; attributes it via Indexer, sweeps to the allowlisted treasury via the authorized Sweeper, and verifies accounting via the read-only Keeper.
        </p>
        <button id="btn-deposit-settle" type="button" class="btn"${disabledAttr}>
          Run CAP-84 Deposit &amp; Settlement (${escapeHtml(params.fixedDepositXlm)} XLM)
        </button>
        <div id="result-deposit-settle" class="result-box hidden" aria-live="polite"></div>
      </section>

      <section class="card">
        <div class="section-header">
          <h2>B. Negative Authorization Test</h2>
          <span class="badge badge-fail">Deliberate Refusal</span>
        </div>
        <p class="lead">
          Triggers <code>NEGATIVE_UNAUTHORIZED_SWEEP</code>: the unprivileged Depositor deliberately calls <code>WFlowVault::sweep</code> with a read-only Soroban footprint (<code>write_entry = 0</code>) so Soroban traps on <code>Error(Auth, InvalidAction)</code>. Zero vault funds move and <code>sweep_nonce</code> stays unchanged. <strong>Fee disclosure:</strong> a failed submitted Testnet transaction still consumes a small Testnet network fee (~0.001 XLM) from the sandbox depositor account.
        </p>
        <button id="btn-negative-auth" type="button" class="btn btn-danger"${disabledAttr}>
          Run Unauthorized Sweep Refusal Test
        </button>
        <div id="result-negative-auth" class="result-box hidden" aria-live="polite"></div>
      </section>
    </div>
  `;

  return renderPageShell({
    title: 'W-Flow — Testnet Sandbox Live Demo',
    activeRoute: '/',
    killSwitchEnabled: params.killSwitchEnabled,
    bodyHtml: body,
  });
}

export function renderProofHtml(params: { readonly killSwitchEnabled: boolean }): string {
  const h = HISTORICAL_TESTNET_EVIDENCE;
  const t1Rows = h.task1DeploymentTransactions
    .map(
      (tx) => `<tr>
        <td>${escapeHtml(tx.label)}</td>
        <td>${tx.ledger}</td>
        <td><span class="badge badge-ok">${tx.status}</span></td>
        <td>${renderCopyableHash(tx.txHash, tx.stellarExpertUrl)}</td>
      </tr>`,
    )
    .join('\n');

  const t3 = h.task3DepositAndSettlement;
  const t4 = h.task4NegativeAuthorizationTest;

  const diagList = t4.diagnosticHighlights
    .map((d) => `<li><code>${escapeHtml(d)}</code></li>`)
    .join('\n');

  const body = `
    <div class="notice">
      <strong>Read-Only Proof Page:</strong> All previously verified transactions below are strictly labeled <strong>HISTORICAL TESTNET EVIDENCE</strong>. Any transactions created from <a href="/">Live Demo</a> are persisted in PostgreSQL and appear in the separate <strong>LIVE DEMO EXECUTION</strong> section at the bottom, never mixed with historical records.
    </div>

    <section class="card">
      <div class="section-header">
        <h2>1. Vault &amp; Pinned Wasm Identity</h2>
        <span class="badge badge-hist">HISTORICAL TESTNET EVIDENCE</span>
      </div>
      <div class="kv-grid">
        <div class="kv">
          <div class="kv-label">Network</div>
          <div class="kv-val">${escapeHtml(h.network)} (${escapeHtml(h.networkPassphrase)})</div>
        </div>
        <div class="kv">
          <div class="kv-label">Sandbox Vault Contract ID</div>
          <div class="kv-val">${renderCopyableHash(h.vault.contractId, h.vault.stellarExpertUrl)}</div>
        </div>
        <div class="kv">
          <div class="kv-label">Pinned WFlowVault v1 Wasm SHA-256 (${h.vault.pinnedWasmSizeBytes.toLocaleString('en-US')} bytes)</div>
          <div class="kv-val">${renderCopyableHash(h.vault.pinnedWasmSha256)}</div>
        </div>
        <div class="kv">
          <div class="kv-label">CAP-84 W-Address &amp; u64 Muxed ID (${escapeHtml(h.vault.muxedId)})</div>
          <div class="kv-val">${renderCopyableHash(h.vault.wAddress)}</div>
        </div>
      </div>
    </section>

    <section class="card">
      <div class="section-header">
        <h2>2. Task 1 Deployment &amp; Configuration Transactions</h2>
        <span class="badge badge-hist">HISTORICAL TESTNET EVIDENCE</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Operation</th><th>Ledger</th><th>Status</th><th>Transaction Hash</th></tr></thead>
          <tbody>${t1Rows}</tbody>
        </table>
      </div>
    </section>

    <section class="card">
      <div class="section-header">
        <h2>3. Historical Deposit, Settlement &amp; Keeper Reconciliation</h2>
        <span class="badge badge-hist">HISTORICAL TESTNET EVIDENCE</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Operation</th><th>Ledger</th><th>Fee (stroops)</th><th>Status</th><th>Transaction Hash</th></tr></thead>
          <tbody>
            <tr>
              <td>${escapeHtml(t3.depositTx.label)}</td>
              <td>${t3.depositTx.ledger}</td>
              <td>${escapeHtml(t3.depositTx.feeChargedStroops ?? '—')}</td>
              <td><span class="badge badge-ok">${t3.depositTx.status}</span></td>
              <td>${renderCopyableHash(t3.depositTx.txHash, t3.depositTx.stellarExpertUrl)}</td>
            </tr>
            <tr>
              <td>${escapeHtml(t3.settlementTx.label)}</td>
              <td>${t3.settlementTx.ledger}</td>
              <td>${escapeHtml(t3.settlementTx.feeChargedStroops ?? '—')}</td>
              <td><span class="badge badge-ok">${t3.settlementTx.status}</span></td>
              <td>${renderCopyableHash(t3.settlementTx.txHash, t3.settlementTx.stellarExpertUrl)}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h3>Actual Attribution, Settlement &amp; Keeper Reconciliation Records</h3>
      <div class="kv-grid">
        <div class="kv">
          <div class="kv-label">Attributed Deposit Record</div>
          <div class="kv-val">
            id=${escapeHtml(t3.attributionRecord.depositId)}<br>
            event=${escapeHtml(t3.attributionRecord.eventId)}<br>
            muxed_id=${escapeHtml(t3.attributionRecord.toMuxedId)} &middot; amount=${escapeHtml(t3.attributionRecord.amountStroops)} stroops<br>
            classification=${escapeHtml(t3.attributionRecord.classification)} &middot; status=${escapeHtml(t3.attributionRecord.status)}
          </div>
        </div>
        <div class="kv">
          <div class="kv-label">Settlement Record &amp; Sweep Nonce</div>
          <div class="kv-val">
            batch=${escapeHtml(t3.settlementRecord.sweepBatchId)} &middot; state=${escapeHtml(t3.settlementRecord.state)}<br>
            vault_event=${escapeHtml(t3.settlementRecord.vaultEventId)}<br>
            sweep_nonce=${escapeHtml(t3.settlementRecord.sweepNonceBefore)} &rarr; ${escapeHtml(t3.settlementRecord.sweepNonceAfter)}<br>
            vault_after=${escapeHtml(t3.settlementRecord.vaultBalanceAfterStroops)} &middot; treasury_delta=+${escapeHtml(t3.settlementRecord.treasuryDeltaStroops)} stroops
          </div>
        </div>
        <div class="kv">
          <div class="kv-label">Read-Only Keeper Reconciliation</div>
          <div class="kv-val">
            run=${escapeHtml(t3.keeperReconciliation.runId)}<br>
            status=${escapeHtml(t3.keeperReconciliation.status)} &middot; delta=${escapeHtml(t3.keeperReconciliation.deltaStroops)} &middot; health=${escapeHtml(t3.keeperReconciliation.overallHealth)}<br>
            expected=${escapeHtml(t3.keeperReconciliation.expectedBalanceStroops)} &middot; on_chain=${escapeHtml(t3.keeperReconciliation.onChainBalanceStroops)}
          </div>
        </div>
        <div class="kv">
          <div class="kv-label">Separate Historical Clean-Clone Baseline</div>
          <div class="kv-val">
            ${renderCopyableHash(h.separateCleanCloneBaseline.contractId, h.separateCleanCloneBaseline.stellarExpertUrl)}<br>
            ${escapeHtml(h.separateCleanCloneBaseline.note)}
          </div>
        </div>
      </div>
    </section>

    <section class="card">
      <div class="section-header">
        <h2>4. Historical Negative Authorization Test (On-Chain Refusal)</h2>
        <span class="badge badge-hist">HISTORICAL TESTNET EVIDENCE</span>
      </div>
      <div class="kv-grid">
        <div class="kv">
          <div class="kv-label">Failed Transaction (Ledger ${t4.transaction.ledger})</div>
          <div class="kv-val">${renderCopyableHash(t4.transaction.txHash, t4.transaction.stellarExpertUrl)}</div>
        </div>
        <div class="kv">
          <div class="kv-label">Status, Diagnostic &amp; Fee</div>
          <div class="kv-val">
            <span class="badge badge-fail">${t4.transaction.status}</span> ${escapeHtml(t4.sorobanErrorCode)}<br>
            result=${escapeHtml(t4.txResultSummary)}<br>
            fee_charged=${escapeHtml(t4.transaction.feeChargedStroops ?? '—')} stroops
          </div>
        </div>
        <div class="kv">
          <div class="kv-label">Zero-Write On-Chain Metrics</div>
          <div class="kv-val">
            write_entry=${t4.writeEntryMetric} &middot; ledger_write_byte=${t4.ledgerWriteByteMetric} &middot; emit_event=${t4.emitEventMetric}
          </div>
        </div>
        <div class="kv">
          <div class="kv-label">Unchanged Vault &amp; Treasury State</div>
          <div class="kv-val">
            vault_balance=${escapeHtml(t4.vaultBalanceBeforeStroops)} &rarr; ${escapeHtml(t4.vaultBalanceAfterStroops)} stroops<br>
            sweep_nonce=${escapeHtml(t4.sweepNonceBefore)} &rarr; ${escapeHtml(t4.sweepNonceAfter)} &middot; treasury_transfer=false
          </div>
        </div>
      </div>
      <h3>Decoded Soroban Diagnostic Events</h3>
      <ul>${diagList}</ul>
      <p class="lead">${escapeHtml(t4.feeDisclosure)}</p>
    </section>

    <section class="card">
      <div class="section-header">
        <h2>5. Live Demo Executions (Persisted History)</h2>
        <span class="badge badge-live">LIVE DEMO EXECUTION</span>
      </div>
      <div id="live-executions-list">
        <p class="lead">Loading live demo execution records...</p>
      </div>
    </section>
  `;

  return renderPageShell({
    title: 'W-Flow — Read-Only Testnet Proof',
    activeRoute: '/proof',
    killSwitchEnabled: params.killSwitchEnabled,
    bodyHtml: body,
  });
}
