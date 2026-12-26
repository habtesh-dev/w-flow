import type { OpsConsoleMode } from './config.js';

export type ConsoleRoute = '/' | '/deposits' | '/security';

export const OPS_CONSOLE_CSS = `:root {
  --bg-canvas: #09111E;
  --bg-surface: #101B2D;
  --bg-elevated: #15243C;
  --bg-hover: #1B2E4C;
  --border-subtle: #203454;
  --border-strong: #2E4A75;
  --text-primary: #F1F5F9;
  --text-secondary: #A3B8D4;
  --text-muted: #768FAE;
  --accent-teal: #16C7B0;
  --accent-teal-soft: rgba(22, 199, 176, 0.14);
  --accent-green: #65D9B2;
  --accent-green-soft: rgba(101, 217, 178, 0.14);
  --accent-amber: #E7B65C;
  --accent-amber-soft: rgba(231, 182, 92, 0.16);
  --accent-red: #EF4444;
  --accent-red-soft: rgba(239, 68, 68, 0.16);
  --accent-blue: #38BDF8;
  --accent-blue-soft: rgba(56, 189, 248, 0.14);
  --radius-sm: 6px;
  --radius-md: 10px;
  --radius-lg: 14px;
  --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
}

*, *::before, *::after {
  box-sizing: border-box;
}

html, body {
  margin: 0;
  padding: 0;
  background-color: var(--bg-canvas);
  color: var(--text-primary);
  font-family: var(--font-sans);
  font-size: 15px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}

a {
  color: var(--accent-teal);
  text-decoration: none;
}

a:hover {
  text-decoration: underline;
}

a:focus-visible, button:focus-visible, select:focus-visible {
  outline: 2px solid var(--accent-teal);
  outline-offset: 2px;
}

.topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  background: rgba(7, 16, 30, 0.94);
  backdrop-filter: blur(8px);
  border-bottom: 1px solid var(--border-subtle);
}

.topbar-inner {
  max-width: 1280px;
  margin: 0 auto;
  padding: 14px 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.brand {
  display: flex;
  align-items: center;
  gap: 12px;
}

.brand-mark {
  width: 36px;
  height: 36px;
  border-radius: 8px;
  display: inline-block;
  flex-shrink: 0;
}

.brand-title {
  font-size: 16px;
  font-weight: 700;
  color: var(--text-primary);
  margin: 0;
}

.brand-subtitle {
  font-size: 12px;
  color: var(--text-secondary);
  margin: 0;
}

.nav-links {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.nav-link {
  padding: 7px 14px;
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  font-size: 14px;
  font-weight: 500;
  border: 1px solid transparent;
}

.nav-link:hover {
  color: var(--text-primary);
  background: var(--bg-elevated);
  text-decoration: none;
}

.nav-link.active {
  color: var(--text-primary);
  background: var(--accent-teal-soft);
  border-color: rgba(20, 184, 166, 0.35);
}

.topbar-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
  white-space: nowrap;
}

.badge-teal {
  background: var(--accent-teal-soft);
  color: #5eead4;
  border: 1px solid rgba(20, 184, 166, 0.35);
}

.badge-green {
  background: var(--accent-green-soft);
  color: #86efac;
  border: 1px solid rgba(34, 197, 94, 0.35);
}

.badge-amber {
  background: var(--accent-amber-soft);
  color: #fcd34d;
  border: 1px solid rgba(245, 158, 11, 0.35);
}

.badge-red {
  background: var(--accent-red-soft);
  color: #fca5a5;
  border: 1px solid rgba(239, 68, 68, 0.35);
}

.badge-blue {
  background: var(--accent-blue-soft);
  color: #7dd3fc;
  border: 1px solid rgba(56, 189, 248, 0.35);
}

.badge-neutral {
  background: rgba(148, 163, 184, 0.14);
  color: var(--text-secondary);
  border: 1px solid var(--border-subtle);
}

.btn {
  appearance: none;
  border: 1px solid var(--border-strong);
  background: var(--bg-elevated);
  color: var(--text-primary);
  padding: 7px 13px;
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}

.btn:hover {
  background: var(--bg-hover);
}

.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.container {
  max-width: 1280px;
  margin: 0 auto;
  padding: 24px;
}

.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  margin-bottom: 20px;
}

.page-title {
  margin: 0 0 6px 0;
  font-size: 24px;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.page-subtitle {
  margin: 0;
  color: var(--text-secondary);
  font-size: 14px;
  max-width: 760px;
}

.banner {
  border-radius: var(--radius-md);
  padding: 14px 16px;
  margin-bottom: 18px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}

.banner-info {
  border-color: rgba(56, 189, 248, 0.35);
  background: rgba(14, 34, 58, 0.85);
}

.banner-warn {
  border-color: rgba(245, 158, 11, 0.4);
  background: rgba(45, 31, 12, 0.7);
}

.banner-error {
  border-color: rgba(239, 68, 68, 0.45);
  background: rgba(48, 16, 22, 0.75);
}

.banner-title {
  font-weight: 600;
  font-size: 14px;
  margin: 0 0 4px 0;
}

.banner-text {
  margin: 0;
  font-size: 13px;
  color: var(--text-secondary);
}

.kpi-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
  margin-bottom: 22px;
}

.card {
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  padding: 18px;
  min-width: 0;
}

.card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 12px;
  flex-wrap: wrap;
}

.card-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}

.kpi-label {
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-secondary);
  margin: 0 0 8px 0;
}

.kpi-value {
  font-size: 24px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  margin: 0 0 6px 0;
  color: var(--text-primary);
}

.kpi-sub {
  font-size: 12px;
  color: var(--text-muted);
  margin: 0;
  font-variant-numeric: tabular-nums;
}

.grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 18px;
  margin-bottom: 22px;
}

.section-gap {
  margin-bottom: 22px;
}

.mono {
  font-family: var(--font-mono);
  font-size: 12.5px;
}

.kv-list dd.mono {
  word-break: break-all;
}

td.mono {
  white-space: nowrap;
}

.num {
  font-variant-numeric: tabular-nums;
}

.table-wrap {
  width: 100%;
  max-width: 100%;
  overflow-x: auto;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
}

table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13.5px;
}

thead th {
  text-align: left;
  padding: 11px 14px;
  font-size: 11.5px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-secondary);
  background: var(--bg-elevated);
  border-bottom: 1px solid var(--border-subtle);
  white-space: nowrap;
}

tbody td {
  padding: 12px 14px;
  border-bottom: 1px solid var(--border-subtle);
  vertical-align: top;
}

tbody tr:last-child td {
  border-bottom: none;
}

tbody tr.clickable:hover {
  background: var(--bg-hover);
  cursor: pointer;
}

.filter-bar {
  display: flex;
  align-items: flex-end;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 16px;
  padding: 14px 16px;
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
}

.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 160px;
}

.field label {
  font-size: 12px;
  color: var(--text-secondary);
  font-weight: 500;
}

.field select {
  background: var(--bg-elevated);
  color: var(--text-primary);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  padding: 7px 10px;
  font-size: 13px;
}

.pagination-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 14px;
  flex-wrap: wrap;
}

.kv-list {
  display: grid;
  grid-template-columns: 180px 1fr;
  gap: 10px 14px;
  margin: 0;
  font-size: 13.5px;
}

.kv-list dt {
  color: var(--text-secondary);
  font-weight: 500;
}

.kv-list dd {
  margin: 0;
  color: var(--text-primary);
  word-break: break-word;
}

.drawer-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(3, 8, 16, 0.72);
  z-index: 40;
  display: none;
  justify-content: flex-end;
}

.drawer-backdrop.open {
  display: flex;
}

.drawer {
  width: 100%;
  max-width: 560px;
  height: 100%;
  background: var(--bg-surface);
  border-left: 1px solid var(--border-strong);
  padding: 22px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.drawer-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  border-bottom: 1px solid var(--border-subtle);
  padding-bottom: 12px;
}

.glossary-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.glossary-item {
  padding: 12px;
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
}

.glossary-item h4 {
  margin: 0 0 6px 0;
  font-size: 13px;
}

.glossary-item p {
  margin: 0;
  font-size: 12.5px;
  color: var(--text-secondary);
}

.empty-state {
  padding: 28px 18px;
  text-align: center;
  color: var(--text-secondary);
  font-size: 14px;
}

.footer {
  max-width: 1280px;
  margin: 28px auto 0 auto;
  padding: 18px 24px 36px 24px;
  border-top: 1px solid var(--border-subtle);
  color: var(--text-muted);
  font-size: 12.5px;
  display: flex;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}

@media (max-width: 1024px) {
  .kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .grid-2 {
    grid-template-columns: 1fr;
  }
  .glossary-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 640px) {
  .topbar-inner, .container, .footer {
    padding-left: 14px;
    padding-right: 14px;
  }
  .nav-link {
    padding: 6px 10px;
    font-size: 13px;
  }
  .field {
    min-width: 0;
    width: 100%;
  }
  .kpi-grid, .glossary-grid {
    grid-template-columns: 1fr;
  }
  .kv-list {
    grid-template-columns: 1fr;
    gap: 4px;
  }
  .page-title {
    font-size: 20px;
  }
}
`;

export const OPS_CONSOLE_JS = `(function () {
  'use strict';

  const root = document.getElementById('app-root');
  const drawerBackdrop = document.getElementById('drawer-backdrop');
  const drawerTitle = document.getElementById('drawer-title');
  const drawerBody = document.getElementById('drawer-body');
  const drawerClose = document.getElementById('drawer-close');
  const refreshBtn = document.getElementById('refresh-btn');
  const route = document.body.getAttribute('data-route') || '/';

  const state = {
    depositsCursorStack: [],
    depositsCursor: null,
    depositsLimit: 20,
    depositsStatus: '',
    depositsClassification: '',
  };

  function esc(val) {
    return String(val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatXlm(stroops) {
    if (stroops === null || stroops === undefined || stroops === '') return 'Unavailable';
    try {
      const s = BigInt(String(stroops));
      const neg = s < 0n;
      const abs = neg ? -s : s;
      const whole = abs / 10000000n;
      const frac = abs % 10000000n;
      const fracStr = frac === 0n ? '' : '.' + frac.toString().padStart(7, '0').replace(/0+$/, '');
      return (neg ? '-' : '') + whole.toString() + fracStr + ' XLM';
    } catch {
      return String(stroops) + ' stroops';
    }
  }

  function shortHash(h) {
    if (!h) return 'Not recorded';
    if (h.length <= 18) return h;
    return h.slice(0, 8) + '...' + h.slice(-8);
  }

  function formatTs(iso) {
    if (!iso) return 'Not recorded';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toISOString().replace('T', ' ').replace('.000Z', ' UTC').replace('Z', ' UTC');
  }

  function badgeClassForStatus(status) {
    const s = String(status || '').toUpperCase();
    if (['VERIFIED', 'MATCH', 'HEALTHY', 'CONFIRMED', 'SWEPT', 'ATTRIBUTED'].includes(s)) return 'badge-green';
    if (['HISTORICAL_RECORD', 'HISTORICAL_TESTNET_EVIDENCE', 'LIVE_CONTROL_PLANE'].includes(s)) return 'badge-blue';
    if (['QUARANTINED', 'DEGRADED', 'UNAVAILABLE', 'STALE', 'SWEEP_QUEUED', 'SUBMITTED', 'DISABLED'].includes(s)) return 'badge-amber';
    if (['HALTED', 'FAILED', 'DRIFT_HALTED', 'WASM_MISMATCH_HALTED', 'FAILED_TERMINAL', 'RECONCILIATION_REQUIRED'].includes(s)) return 'badge-red';
    return 'badge-neutral';
  }

  function badge(text, cls) {
    return '<span class="badge ' + (cls || badgeClassForStatus(text)) + '">' + esc(text) + '</span>';
  }

  function openDrawer(title, html) {
    if (!drawerBackdrop || !drawerTitle || !drawerBody) return;
    drawerTitle.textContent = title;
    drawerBody.innerHTML = html;
    drawerBackdrop.classList.add('open');
  }

  function closeDrawer() {
    if (!drawerBackdrop) return;
    drawerBackdrop.classList.remove('open');
  }

  if (drawerClose) {
    drawerClose.addEventListener('click', closeDrawer);
  }
  if (drawerBackdrop) {
    drawerBackdrop.addEventListener('click', function (ev) {
      if (ev.target === drawerBackdrop) closeDrawer();
    });
  }
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape') closeDrawer();
  });

  async function apiGet(path) {
    const res = await fetch(path, { method: 'GET', headers: { Accept: 'application/json' } });
    const data = await res.json();
    if (!res.ok) {
      const msg = (data && data.error && data.error.message) ? data.error.message : ('HTTP ' + res.status);
      throw new Error(msg);
    }
    return data;
  }

  function renderDataSourceBanners(data) {
    let html = '';
    if (data.evidenceClass === 'HISTORICAL_TESTNET_EVIDENCE') {
      html += '<div class="banner banner-info">' +
        '<div>' +
          '<p class="banner-title">Sanitized Proof Mode — Historical Stellar Testnet Evidence</p>' +
          '<p class="banner-text">Displaying verified clean-clone Stellar Testnet demonstration records (Contract <span class="mono">CAZLB4LG...NXABUYOY</span>). Historical figures are never presented as live production customer volume. Snapshot fetched: ' + esc(formatTs(data.fetchedAt)) + '.</p>' +
        '</div>' +
        '<div>' + badge('HISTORICAL TESTNET EVIDENCE', 'badge-blue') + '</div>' +
      '</div>';
    } else {
      html += '<div class="banner banner-info">' +
        '<div>' +
          '<p class="banner-title">Live Control-Plane BFF Mode (Read-Only)</p>' +
          '<p class="banner-text">Connected server-side via reader-scoped API key. Snapshot fetched: ' + esc(formatTs(data.fetchedAt)) + '.</p>' +
        '</div>' +
        '<div>' + badge('LIVE CONTROL PLANE', 'badge-teal') + '</div>' +
      '</div>';
    }

    if (data.upstreamAvailable === false) {
      html += '<div class="banner banner-error">' +
        '<div>' +
          '<p class="banner-title">Upstream Service Unavailable</p>' +
          '<p class="banner-text">' + esc(data.upstreamError || 'Control-Plane upstream is unreachable. Metrics are marked Unavailable rather than zero or PASS.') + '</p>' +
        '</div>' +
        '<div>' + badge('UNAVAILABLE', 'badge-red') + '</div>' +
      '</div>';
    } else if (data.stale) {
      html += '<div class="banner banner-warn">' +
        '<div>' +
          '<p class="banner-title">Stale Health Snapshot Detected</p>' +
          '<p class="banner-text">The latest Keeper health check exceeds the configured freshness threshold. Verify Keeper liveness before relying on operational posture.</p>' +
        '</div>' +
        '<div>' + badge('STALE DATA', 'badge-amber') + '</div>' +
      '</div>';
    }

    if (data.liveChainVerification) {
      const lv = data.liveChainVerification;
      const bannerCls = lv.status === 'VERIFIED' ? 'banner-info' : (lv.status === 'FAILED' ? 'banner-error' : 'banner-warn');
      html += '<div class="banner ' + bannerCls + '">' +
        '<div>' +
          '<p class="banner-title">Live Stellar Testnet On-Chain Verification (Read-Only RPC &amp; Horizon)</p>' +
          '<p class="banner-text">' + esc(lv.note) + ' Checked: ' + esc(formatTs(lv.checkedAt)) + ' (' + esc(lv.transactionsVerified) + '/' + esc(lv.transactionsChecked) + ' historical txs confirmed on Horizon).</p>' +
        '</div>' +
        '<div>' + badge('LIVE ON-CHAIN: ' + lv.status, badgeClassForStatus(lv.status)) + '</div>' +
      '</div>';
    }
    return html;
  }

  async function inspectDeposit(depositId) {
    openDrawer('Deposit Record', '<div class="empty-state">Loading deposit details...</div>');
    try {
      const res = await apiGet('/api/deposits/' + encodeURIComponent(depositId));
      const d = res.deposit;
      const html =
        '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
          badge(d.status) + badge(d.classification) + badge(d.dataSource === 'HISTORICAL_TESTNET_EVIDENCE' ? 'HISTORICAL EVIDENCE' : 'LIVE RECORD', 'badge-blue') +
        '</div>' +
        (d.note ? '<p class="banner-text">' + esc(d.note) + '</p>' : '') +
        '<dl class="kv-list">' +
          '<dt>Deposit ID</dt><dd class="mono">' + esc(d.depositId) + '</dd>' +
          '<dt>Amount</dt><dd class="num"><strong>' + esc(formatXlm(d.amountStroops)) + '</strong> (' + esc(d.amountStroops) + ' stroops)</dd>' +
          '<dt>Asset</dt><dd>' + esc(d.assetLabel) + '<br/><span class="mono">' + esc(d.sacContractId) + '</span></dd>' +
          '<dt>Customer Ref</dt><dd>' + (d.customerRef ? esc(d.customerRef) : '<span class="text-muted">Not recorded / Unattributed</span>') + '</dd>' +
          '<dt>CAP-84 W-Address</dt><dd class="mono">' + (d.wAddress ? esc(d.wAddress) : (d.classification === 'UNATTRIBUTED_NO_MUXED_ID' ? 'None (bare C-address transfer)' : 'Not recorded in historical summary')) + '</dd>' +
          '<dt>Muxed ID (u64)</dt><dd class="mono">' + (d.toMuxedId ? esc(d.toMuxedId) : 'None / Not recorded') + '</dd>' +
          '<dt>Vault Contract</dt><dd class="mono">' + esc(d.vaultContractId) + '</dd>' +
          '<dt>Ledger Sequence</dt><dd class="num">' + esc(d.ledger) + '</dd>' +
          '<dt>Transaction Hash</dt><dd class="mono"><a href="' + esc(d.stellarExpertUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(d.txHash) + '</a></dd>' +
          '<dt>Settlement Batch</dt><dd class="mono">' + (d.sweepBatchId ? esc(d.sweepBatchId) : 'Not swept (quarantined or pending)') + '</dd>' +
          '<dt>Created At</dt><dd>' + esc(formatTs(d.createdAt)) + '</dd>' +
          '<dt>Updated At</dt><dd>' + esc(formatTs(d.updatedAt)) + '</dd>' +
        '</dl>';
      openDrawer('Deposit Detail', html);
    } catch (err) {
      openDrawer('Deposit Detail', '<div class="banner banner-error"><p class="banner-text">' + esc(err.message) + '</p></div>');
    }
  }

  async function inspectSettlement(sweepBatchId) {
    openDrawer('Settlement Batch', '<div class="empty-state">Loading settlement batch details...</div>');
    try {
      const res = await apiGet('/api/settlements/' + encodeURIComponent(sweepBatchId));
      const s = res.settlement;
      const depositsHtml = (s.deposits && s.deposits.length > 0)
        ? s.deposits.map(function (dep) {
            return '<tr><td class="mono">' + esc(dep.depositId) + '</td><td class="num">' + esc(formatXlm(dep.amountStroops)) + '</td></tr>';
          }).join('')
        : '<tr><td colspan="2" class="empty-state">No deposit membership rows available.</td></tr>';

      const attemptsHtml = (s.attempts && s.attempts.length > 0)
        ? s.attempts.map(function (a) {
            return '<tr>' +
              '<td>' + esc(a.phase) + '</td>' +
              '<td>' + badge(a.outcome) + '</td>' +
              '<td class="num">' + esc(a.observedOnChainNonce ?? 'N/A') + '</td>' +
              '<td class="num">' + esc(a.observedChainLedger ?? 'N/A') + '</td>' +
              '<td>' + esc(formatTs(a.createdAt)) + '</td>' +
            '</tr>';
          }).join('')
        : '<tr><td colspan="5" class="empty-state">Individual RPC submission attempt rows are not stored in the historical proof summary (available in live Control-Plane mode).</td></tr>';

      const html =
        '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
          badge(s.state) + (s.isRescue ? badge('RESCUE', 'badge-amber') : badge('AUTHORIZED SWEEP', 'badge-teal')) +
        '</div>' +
        (s.note ? '<p class="banner-text">' + esc(s.note) + '</p>' : '') +
        '<dl class="kv-list">' +
          '<dt>Batch ID</dt><dd class="mono">' + esc(s.sweepBatchId) + '</dd>' +
          '<dt>Sweep Nonce</dt><dd class="num">' + esc(s.expectedNonce ?? 'Unavailable') + '</dd>' +
          '<dt>Amount Swept</dt><dd class="num"><strong>' + esc(formatXlm(s.amountStroops)) + '</strong> (' + esc(s.amountStroops) + ' stroops)</dd>' +
          '<dt>Asset</dt><dd>' + esc(s.assetLabel) + '</dd>' +
          '<dt>Vault Contract</dt><dd class="mono">' + esc(s.vaultContractId) + '</dd>' +
          '<dt>Treasury Destination</dt><dd class="mono">' + esc(s.destinationAddress ?? 'Allowlisted Testnet Treasury (disposable E2E run)') + '</dd>' +
          '<dt>Confirmed Ledger</dt><dd class="num">' + esc(s.confirmedLedger ?? 'Not recorded') + '</dd>' +
          '<dt>Transaction Hash</dt><dd class="mono">' + (s.txHash && s.stellarExpertUrl ? '<a href="' + esc(s.stellarExpertUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(s.txHash) + '</a>' : 'Pending / Not recorded') + '</dd>' +
          '<dt>Fee Charged</dt><dd class="num">' + (s.feeStroops ? esc(s.feeStroops) + ' stroops' : 'Not recorded') + '</dd>' +
          '<dt>Error Code</dt><dd>' + esc(s.errorCode ?? 'None') + '</dd>' +
        '</dl>' +
        '<h4 style="margin:8px 0 0 0;font-size:13px;">Included Deposits</h4>' +
        '<div class="table-wrap"><table><thead><tr><th>Deposit ID</th><th>Amount</th></tr></thead><tbody>' + depositsHtml + '</tbody></table></div>' +
        '<h4 style="margin:8px 0 0 0;font-size:13px;">Settlement Attempts</h4>' +
        '<div class="table-wrap"><table><thead><tr><th>Phase</th><th>Outcome</th><th>Nonce</th><th>Ledger</th><th>Timestamp</th></tr></thead><tbody>' + attemptsHtml + '</tbody></table></div>';
      openDrawer('Settlement Batch Detail', html);
    } catch (err) {
      openDrawer('Settlement Batch Detail', '<div class="banner banner-error"><p class="banner-text">' + esc(err.message) + '</p></div>');
    }
  }

  async function renderOverview() {
    root.innerHTML = '<div class="empty-state">Loading W-Flow operational overview...</div>';
    try {
      const data = await apiGet('/api/overview');
      const m = data.metrics;
      const vh = data.vaultHealth;
      const rec = data.reconciliation;

      const recentDepRows = data.recentDeposits.length
        ? data.recentDeposits.map(function (d) {
            return '<tr class="clickable" data-deposit-id="' + esc(d.depositId) + '">' +
              '<td class="num"><strong>' + esc(formatXlm(d.amountStroops)) + '</strong></td>' +
              '<td>' + badge(d.classification) + '</td>' +
              '<td>' + badge(d.status) + '</td>' +
              '<td class="num">' + esc(d.ledger) + '</td>' +
              '<td class="mono"><a href="' + esc(d.stellarExpertUrl) + '" target="_blank" rel="noopener noreferrer" data-stop-row="1">' + esc(shortHash(d.txHash)) + '</a></td>' +
            '</tr>';
          }).join('')
        : '<tr><td colspan="5" class="empty-state">No deposit records available.</td></tr>';

      const recentSetRows = data.recentSettlements.length
        ? data.recentSettlements.map(function (s) {
            return '<tr class="clickable" data-settlement-id="' + esc(s.sweepBatchId) + '">' +
              '<td class="num">#' + esc(s.expectedNonce ?? '?') + '</td>' +
              '<td class="num"><strong>' + esc(formatXlm(s.amountStroops)) + '</strong></td>' +
              '<td>' + badge(s.state) + '</td>' +
              '<td class="num">' + esc(s.confirmedLedger ?? 'N/A') + '</td>' +
              '<td class="mono">' + (s.txHash && s.stellarExpertUrl ? '<a href="' + esc(s.stellarExpertUrl) + '" target="_blank" rel="noopener noreferrer" data-stop-row="1">' + esc(shortHash(s.txHash)) + '</a>' : 'N/A') + '</td>' +
            '</tr>';
          }).join('')
        : '<tr><td colspan="5" class="empty-state">No settlement batches available.</td></tr>';

      const assetBreakdownHtml = (data.assetAggregates && data.assetAggregates.length > 1)
        ? '<div class="card section-gap">' +
            '<div class="card-header"><h2 class="card-title">Per-Asset Operational Totals (Never Mixed Across Assets)</h2>' + badge(data.assetAggregates.length + ' ASSETS', 'badge-teal') + '</div>' +
            '<div class="table-wrap"><table><thead><tr><th>Asset</th><th>Attributed</th><th>Quarantined</th><th>Pending Sweep</th><th>Confirmed Settled</th></tr></thead><tbody>' +
            data.assetAggregates.map(function (a) {
              return '<tr>' +
                '<td><strong>' + esc(a.assetLabel) + '</strong><br/><span class="mono">' + esc(shortHash(a.sacContractId)) + '</span></td>' +
                '<td class="num">' + esc(a.attributedDepositCount) + ' (' + esc(a.attributedAmountStroops) + ' stroops)</td>' +
                '<td class="num">' + esc(a.quarantinedDepositCount) + ' (' + esc(a.quarantinedAmountStroops) + ' stroops)</td>' +
                '<td class="num">' + esc(a.pendingSweepDepositCount) + ' (' + esc(a.pendingSweepAmountStroops) + ' stroops)</td>' +
                '<td class="num">' + esc(a.confirmedSettlementBatchCount) + ' batches (' + esc(a.confirmedSettlementAmountStroops) + ' stroops)</td>' +
              '</tr>';
            }).join('') +
            '</tbody></table></div></div>'
        : '';

      root.innerHTML =
        '<div class="page-header">' +
          '<div>' +
            '<h1 class="page-title">Operations Overview</h1>' +
            '<p class="page-subtitle">Read-only visibility into CAP-84 deposit attribution, quarantine isolation, authorized settlement, and reconciliation posture.</p>' +
          '</div>' +
        '</div>' +
        renderDataSourceBanners(data) +
        '<div class="kpi-grid">' +
          '<div class="card">' +
            '<p class="kpi-label">Attributed Deposits</p>' +
            '<p class="kpi-value">' + (m.attributedDepositCount !== null ? esc(m.attributedDepositCount) : 'Unavailable') + '</p>' +
            '<p class="kpi-sub">' + (m.totalDepositedStroops !== null ? esc(formatXlm(m.totalDepositedStroops)) + ' (' + esc(m.totalDepositedStroops) + ' stroops)' : 'See per-asset breakdown') + '</p>' +
          '</div>' +
          '<div class="card">' +
            '<p class="kpi-label">Quarantined Deposits</p>' +
            '<p class="kpi-value">' + (m.quarantinedDepositCount !== null ? esc(m.quarantinedDepositCount) : 'Unavailable') + '</p>' +
            '<p class="kpi-sub">' + (m.quarantinedAmountStroops !== null ? esc(formatXlm(m.quarantinedAmountStroops)) + ' held out of sweeps' : 'See per-asset breakdown') + '</p>' +
          '</div>' +
          '<div class="card">' +
            '<p class="kpi-label">Settled Volume</p>' +
            '<p class="kpi-value">' + (m.settledAmountStroops !== null ? esc(formatXlm(m.settledAmountStroops)) : (data.assetAggregates && data.assetAggregates.length > 1 ? 'Multi-Asset' : 'Unavailable')) + '</p>' +
            '<p class="kpi-sub">' + (m.settledBatchCount !== null ? esc(m.settledBatchCount) + ' confirmed sweep batches' : 'Summary unavailable') + '</p>' +
          '</div>' +
          '<div class="card">' +
            '<p class="kpi-label">Vault Health</p>' +
            '<p class="kpi-value">' + badge(vh.operationalStatus) + '</p>' +
            '<p class="kpi-sub mono">' + esc(vh.contractId ? shortHash(vh.contractId) : 'No vault configured') + ' &middot; Paused: ' + esc(vh.pausedOnChain === null ? 'Unknown' : String(vh.pausedOnChain)) + '</p>' +
          '</div>' +
          '<div class="card">' +
            '<p class="kpi-label">Reconciliation</p>' +
            '<p class="kpi-value">' + badge(rec.status) + '</p>' +
            '<p class="kpi-sub">Delta: ' + (rec.deltaStroops !== null ? esc(rec.deltaStroops) + ' stroops' : 'Unavailable') + '</p>' +
          '</div>' +
          '<div class="card">' +
            '<p class="kpi-label">Pinned WFlowVault v1 Wasm</p>' +
            '<p class="kpi-value" style="font-size:15px;">' + badge(data.liveChainVerification.contractCheck.status) + '</p>' +
            '<p class="kpi-sub mono">' + esc(shortHash(vh.pinnedWasmSha256)) + ' (16,524 bytes)</p>' +
          '</div>' +
        '</div>' +
        assetBreakdownHtml +
        '<div class="card section-gap">' +
          '<div class="card-header"><h2 class="card-title">How W-Flow Works on Stellar CAP-84</h2>' + badge('Testnet Demonstration — Not Audited / Not Mainnet-Ready', 'badge-amber') + '</div>' +
          '<p style="margin:0 0 8px 0;font-size:13.5px;color:var(--text-secondary);">Stellar Protocol 30 / <strong>CAP-84</strong> natively specifies muxed contract addresses (<code>W</code>-addresses) and emits <code>to_muxed_id</code> in Stellar Asset Contract (SAC) transfer events. <strong>W-Flow builds operational custody infrastructure on top of native CAP-84</strong> (it did not invent CAP-84): an immutable Soroban <code>WFlowVault</code> contract, a zero-key event Indexer that attributes <code>W</code>-address deposits and quarantines bare transfers, a Sweeper-only Settler with restart recovery, a strictly read-only Keeper monitor, and a tenant-isolated Control-Plane API.</p>' +
          '<p style="margin:0;font-size:12.5px;color:var(--text-muted);">' + esc(data.metricsScopeNote) + '</p>' +
        '</div>' +
        '<div class="grid-2">' +
          '<div class="card">' +
            '<div class="card-header"><h2 class="card-title">Recent Deposits</h2><a href="/deposits">View all deposits &rarr;</a></div>' +
            '<div class="table-wrap"><table><thead><tr><th>Amount</th><th>Classification</th><th>Status</th><th>Ledger</th><th>Tx</th></tr></thead><tbody>' + recentDepRows + '</tbody></table></div>' +
          '</div>' +
          '<div class="card">' +
            '<div class="card-header"><h2 class="card-title">Recent Settlement Batches</h2><a href="/security">Settlement &amp; security &rarr;</a></div>' +
            '<div class="table-wrap"><table><thead><tr><th>Nonce</th><th>Amount</th><th>State</th><th>Ledger</th><th>Tx</th></tr></thead><tbody>' + recentSetRows + '</tbody></table></div>' +
          '</div>' +
        '</div>';

      bindRowClicks();
    } catch (err) {
      root.innerHTML = '<div class="banner banner-error"><div><p class="banner-title">Failed to Load Overview</p><p class="banner-text">' + esc(err.message) + '</p></div></div>';
    }
  }

  async function renderDeposits() {
    root.innerHTML = '<div class="empty-state">Loading deposit records...</div>';
    try {
      const qs = new URLSearchParams();
      qs.set('limit', String(state.depositsLimit));
      if (state.depositsCursor) qs.set('cursor', state.depositsCursor);
      if (state.depositsStatus) qs.set('status', state.depositsStatus);
      if (state.depositsClassification) qs.set('classification', state.depositsClassification);

      const data = await apiGet('/api/deposits?' + qs.toString());

      const rows = data.items.length
        ? data.items.map(function (d) {
            return '<tr class="clickable" data-deposit-id="' + esc(d.depositId) + '">' +
              '<td class="mono">' + esc(shortHash(d.depositId)) + '</td>' +
              '<td>' + (d.customerRef ? esc(d.customerRef) : '<span style="color:var(--text-muted);">Not recorded</span>') + '</td>' +
              '<td class="mono">' + (d.wAddress ? esc(shortHash(d.wAddress)) : (d.classification === 'UNATTRIBUTED_NO_MUXED_ID' ? 'Bare C-address' : '<span style="color:var(--text-muted);">Not recorded</span>')) + '</td>' +
              '<td class="num"><strong>' + esc(formatXlm(d.amountStroops)) + '</strong><br/><span style="font-size:11.5px;color:var(--text-muted);">' + esc(d.assetLabel) + '</span></td>' +
              '<td>' + badge(d.classification) + '</td>' +
              '<td>' + badge(d.status) + '</td>' +
              '<td class="num">' + esc(d.ledger) + '</td>' +
              '<td class="mono"><a href="' + esc(d.stellarExpertUrl) + '" target="_blank" rel="noopener noreferrer" data-stop-row="1">' + esc(shortHash(d.txHash)) + '</a></td>' +
              '<td>' + esc(formatTs(d.createdAt)) + '</td>' +
            '</tr>';
          }).join('')
        : '<tr><td colspan="9" class="empty-state">No deposits match the selected filters.</td></tr>';

      root.innerHTML =
        '<div class="page-header">' +
          '<div>' +
            '<h1 class="page-title">Deposit Explorer</h1>' +
            '<p class="page-subtitle">Inspect attributed CAP-84 deposits and quarantined bare transfers. Click any row to open the complete record and Stellar Expert evidence.</p>' +
          '</div>' +
        '</div>' +
        renderDataSourceBanners(data) +
        '<div class="filter-bar">' +
          '<div class="field"><label for="filter-status">Deposit Status</label><select id="filter-status">' +
            '<option value="">All statuses</option>' +
            '<option value="CONFIRMED"' + (state.depositsStatus === 'CONFIRMED' ? ' selected' : '') + '>CONFIRMED</option>' +
            '<option value="QUARANTINED"' + (state.depositsStatus === 'QUARANTINED' ? ' selected' : '') + '>QUARANTINED</option>' +
            '<option value="SWEEP_QUEUED"' + (state.depositsStatus === 'SWEEP_QUEUED' ? ' selected' : '') + '>SWEEP_QUEUED</option>' +
            '<option value="SWEPT"' + (state.depositsStatus === 'SWEPT' ? ' selected' : '') + '>SWEPT</option>' +
            '<option value="MANUALLY_RESOLVED"' + (state.depositsStatus === 'MANUALLY_RESOLVED' ? ' selected' : '') + '>MANUALLY_RESOLVED</option>' +
          '</select></div>' +
          '<div class="field"><label for="filter-class">Classification</label><select id="filter-class">' +
            '<option value="">All classifications</option>' +
            '<option value="ATTRIBUTED"' + (state.depositsClassification === 'ATTRIBUTED' ? ' selected' : '') + '>ATTRIBUTED</option>' +
            '<option value="UNATTRIBUTED_NO_MUXED_ID"' + (state.depositsClassification === 'UNATTRIBUTED_NO_MUXED_ID' ? ' selected' : '') + '>UNATTRIBUTED_NO_MUXED_ID</option>' +
            '<option value="UNATTRIBUTED_UNKNOWN_ID"' + (state.depositsClassification === 'UNATTRIBUTED_UNKNOWN_ID' ? ' selected' : '') + '>UNATTRIBUTED_UNKNOWN_ID</option>' +
            '<option value="DISABLED_ADDRESS_DEPOSIT"' + (state.depositsClassification === 'DISABLED_ADDRESS_DEPOSIT' ? ' selected' : '') + '>DISABLED_ADDRESS_DEPOSIT</option>' +
            '<option value="OTHER_INCOMING_CREDIT"' + (state.depositsClassification === 'OTHER_INCOMING_CREDIT' ? ' selected' : '') + '>OTHER_INCOMING_CREDIT</option>' +
          '</select></div>' +
          '<div class="field"><label for="filter-limit">Page Size</label><select id="filter-limit">' +
            '<option value="10"' + (state.depositsLimit === 10 ? ' selected' : '') + '>10</option>' +
            '<option value="20"' + (state.depositsLimit === 20 ? ' selected' : '') + '>20</option>' +
            '<option value="50"' + (state.depositsLimit === 50 ? ' selected' : '') + '>50</option>' +
          '</select></div>' +
          '<button type="button" class="btn" id="filter-reset">Reset Filters</button>' +
        '</div>' +
        '<div class="table-wrap"><table><thead><tr>' +
          '<th>Deposit ID</th><th>Customer Ref</th><th>W-Address</th><th>Amount &amp; Asset</th><th>Classification</th><th>Status</th><th>Ledger</th><th>Tx Hash</th><th>Timestamp</th>' +
        '</tr></thead><tbody>' + rows + '</tbody></table></div>' +
        '<div class="pagination-bar">' +
          '<span style="font-size:13px;color:var(--text-secondary);">Showing ' + esc(data.items.length) + ' record(s) &middot; Bounded limit: ' + esc(data.limit) + '</span>' +
          '<div style="display:flex;gap:8px;">' +
            '<button type="button" class="btn" id="page-prev"' + (state.depositsCursorStack.length === 0 ? ' disabled' : '') + '>&larr; Previous</button>' +
            '<button type="button" class="btn" id="page-next"' + (!data.nextCursor ? ' disabled' : '') + '>Next &rarr;</button>' +
          '</div>' +
        '</div>';

      const statusEl = document.getElementById('filter-status');
      const classEl = document.getElementById('filter-class');
      const limitEl = document.getElementById('filter-limit');
      const resetEl = document.getElementById('filter-reset');
      const prevEl = document.getElementById('page-prev');
      const nextEl = document.getElementById('page-next');

      if (statusEl) statusEl.addEventListener('change', function () {
        state.depositsStatus = statusEl.value;
        state.depositsCursor = null;
        state.depositsCursorStack = [];
        void renderDeposits();
      });
      if (classEl) classEl.addEventListener('change', function () {
        state.depositsClassification = classEl.value;
        state.depositsCursor = null;
        state.depositsCursorStack = [];
        void renderDeposits();
      });
      if (limitEl) limitEl.addEventListener('change', function () {
        state.depositsLimit = Number(limitEl.value) || 20;
        state.depositsCursor = null;
        state.depositsCursorStack = [];
        void renderDeposits();
      });
      if (resetEl) resetEl.addEventListener('click', function () {
        state.depositsStatus = '';
        state.depositsClassification = '';
        state.depositsLimit = 20;
        state.depositsCursor = null;
        state.depositsCursorStack = [];
        void renderDeposits();
      });
      if (prevEl) prevEl.addEventListener('click', function () {
        state.depositsCursor = state.depositsCursorStack.pop() || null;
        void renderDeposits();
      });
      if (nextEl && data.nextCursor) nextEl.addEventListener('click', function () {
        state.depositsCursorStack.push(state.depositsCursor);
        state.depositsCursor = data.nextCursor;
        void renderDeposits();
      });

      bindRowClicks();
    } catch (err) {
      root.innerHTML = '<div class="banner banner-error"><div><p class="banner-title">Failed to Load Deposits</p><p class="banner-text">' + esc(err.message) + '</p></div></div>';
    }
  }

  async function renderSecurity() {
    root.innerHTML = '<div class="empty-state">Loading settlement and security posture...</div>';
    try {
      const data = await apiGet('/api/security');
      const vh = data.vaultHealth;
      const rec = data.reconciliation;

      const batchRows = data.settlements.length
        ? data.settlements.map(function (s) {
            return '<tr class="clickable" data-settlement-id="' + esc(s.sweepBatchId) + '">' +
              '<td class="mono">' + esc(shortHash(s.sweepBatchId)) + '</td>' +
              '<td class="num">Nonce ' + esc(s.expectedNonce ?? '?') + '</td>' +
              '<td class="num"><strong>' + esc(formatXlm(s.amountStroops)) + '</strong></td>' +
              '<td>' + badge(s.state) + '</td>' +
              '<td class="num">' + esc(s.confirmedLedger ?? 'N/A') + '</td>' +
              '<td class="mono">' + (s.txHash && s.stellarExpertUrl ? '<a href="' + esc(s.stellarExpertUrl) + '" target="_blank" rel="noopener noreferrer" data-stop-row="1">' + esc(shortHash(s.txHash)) + '</a>' : 'N/A') + '</td>' +
              '<td>' + (s.isRescue ? badge('RESCUE', 'badge-amber') : badge('SWEEP', 'badge-teal')) + '</td>' +
            '</tr>';
          }).join('')
        : '<tr><td colspan="7" class="empty-state">No settlement batches available.</td></tr>';

      const quarantineRows = data.quarantinedDeposits.length
        ? data.quarantinedDeposits.map(function (d) {
            return '<tr class="clickable" data-deposit-id="' + esc(d.depositId) + '">' +
              '<td class="mono">' + esc(shortHash(d.depositId)) + '</td>' +
              '<td class="num"><strong>' + esc(formatXlm(d.amountStroops)) + '</strong></td>' +
              '<td>' + badge(d.classification) + '</td>' +
              '<td>' + badge(d.status) + '</td>' +
              '<td class="num">' + esc(d.ledger) + '</td>' +
              '<td class="mono"><a href="' + esc(d.stellarExpertUrl) + '" target="_blank" rel="noopener noreferrer" data-stop-row="1">' + esc(shortHash(d.txHash)) + '</a></td>' +
            '</tr>';
          }).join('')
        : '<tr><td colspan="6" class="empty-state">No quarantined deposits recorded.</td></tr>';

      const boundaryRows = data.securityBoundaries.map(function (b) {
        return '<tr>' +
          '<td class="mono"><strong>' + esc(b.component) + '</strong></td>' +
          '<td>' + esc(b.role) + '</td>' +
          '<td>' + esc(b.signingAuthority) + '</td>' +
          '<td style="color:var(--text-secondary);">' + esc(b.boundaryNote) + '</td>' +
        '</tr>';
      }).join('');

      const histRows = data.historicalDeployments.map(function (h) {
        return '<tr>' +
          '<td><strong>' + esc(h.label) + '</strong></td>' +
          '<td class="mono"><a href="' + esc(h.stellarExpertUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(h.contractId) + '</a></td>' +
          '<td style="color:var(--text-secondary);">' + esc(h.note) + '</td>' +
        '</tr>';
      }).join('');

      root.innerHTML =
        '<div class="page-header">' +
          '<div>' +
            '<h1 class="page-title">Settlement &amp; Security</h1>' +
            '<p class="page-subtitle">Strictly read-only audit of settlement batches, sweep nonce progression, reconciliation integrity, quarantined deposits, and signing boundaries.</p>' +
          '</div>' +
          '<div>' + badge('READ-ONLY — NO SIGNING OR MUTATION CONTROLS', 'badge-teal') + '</div>' +
        '</div>' +
        renderDataSourceBanners(data) +
        '<div class="kpi-grid">' +
          '<div class="card">' +
            '<p class="kpi-label">Vault Operational Status</p>' +
            '<p class="kpi-value">' + badge(vh.operationalStatus) + '</p>' +
            '<p class="kpi-sub">On-chain paused: ' + esc(vh.pausedOnChain === null ? 'Unknown' : String(vh.pausedOnChain)) + ' &middot; Halt reason: ' + esc(vh.haltReason ?? 'None') + '</p>' +
          '</div>' +
          '<div class="card">' +
            '<p class="kpi-label">Reconciliation Status</p>' +
            '<p class="kpi-value">' + badge(rec.status) + '</p>' +
            '<p class="kpi-sub">Delta: ' + (rec.deltaStroops !== null ? esc(rec.deltaStroops) + ' stroops' : 'Unavailable') + ' &middot; ' + esc(rec.note) + '</p>' +
          '</div>' +
          '<div class="card">' +
            '<p class="kpi-label">Keeper On-Chain Authority</p>' +
            '<p class="kpi-value">' + badge('ZERO SIGNING KEYS', 'badge-blue') + '</p>' +
            '<p class="kpi-sub">Keeper halts PostgreSQL processing only. On-chain pause(), unpause(), rescue_token(), and TTL bumps remain separate out-of-band governance actions.</p>' +
          '</div>' +
        '</div>' +
        '<div class="card section-gap">' +
          '<div class="card-header"><h2 class="card-title">Settlement Batches &amp; Sweep Nonce Progression</h2><span style="font-size:12.5px;color:var(--text-secondary);">Click any batch to inspect deposit membership and attempt history</span></div>' +
          '<div class="table-wrap"><table><thead><tr><th>Batch ID</th><th>Nonce</th><th>Amount</th><th>State</th><th>Confirmed Ledger</th><th>Treasury Transfer Tx</th><th>Type</th></tr></thead><tbody>' + batchRows + '</tbody></table></div>' +
        '</div>' +
        '<div class="card section-gap">' +
          '<div class="card-header"><h2 class="card-title">Quarantined Deposits</h2>' + badge('EXCLUDED FROM AUTOMATED SWEEPS', 'badge-amber') + '</div>' +
          '<p style="margin:0 0 12px 0;font-size:13px;color:var(--text-secondary);">Bare transfers sent directly to the vault C-address (without a CAP-84 muxed ID) or to unknown/disabled IDs are quarantined fail-closed by the Indexer so unattributed funds are never swept into treasury batches.</p>' +
          '<div class="table-wrap"><table><thead><tr><th>Deposit ID</th><th>Amount</th><th>Classification</th><th>Status</th><th>Ledger</th><th>Tx Hash</th></tr></thead><tbody>' + quarantineRows + '</tbody></table></div>' +
        '</div>' +
        '<div class="card section-gap">' +
          '<div class="card-header"><h2 class="card-title">Security Boundaries &amp; Key Isolation</h2></div>' +
          '<div class="table-wrap"><table><thead><tr><th>Component</th><th>Role</th><th>Signing Authority</th><th>Boundary Guarantee</th></tr></thead><tbody>' + boundaryRows + '</tbody></table></div>' +
        '</div>' +
        '<div class="card section-gap">' +
          '<div class="card-header"><h2 class="card-title">Verified Testnet Contract Deployments (Pinned WFlowVault v1 Wasm)</h2></div>' +
          '<div class="table-wrap"><table><thead><tr><th>Deployment</th><th>Contract ID (Stellar Expert)</th><th>Notes</th></tr></thead><tbody>' + histRows + '</tbody></table></div>' +
        '</div>' +
        '<div class="card">' +
          '<div class="card-header"><h2 class="card-title">Status &amp; Terminology Guide</h2></div>' +
          '<div class="glossary-grid">' +
            '<div class="glossary-item"><h4>ATTRIBUTED / SWEPT</h4><p>A CAP-84 deposit matched to an active W-address muxed ID and swept to the allowlisted treasury by the Sweeper-only Settler.</p></div>' +
            '<div class="glossary-item"><h4>QUARANTINED</h4><p>A bare or unattributed deposit isolated by the Indexer. Quarantined funds remain in the vault and are never auto-swept.</p></div>' +
            '<div class="glossary-item"><h4>CONFIRMED (Batch)</h4><p>A settlement sweep transaction finalized on Stellar Testnet and matched to its on-chain <code>wflow_sweep</code> event and nonce.</p></div>' +
            '<div class="glossary-item"><h4>MATCH (Delta 0)</h4><p>Keeper reconciliation confirmed on-chain vault balance equals expected indexed deposits minus swept and rescued totals.</p></div>' +
            '<div class="glossary-item"><h4>HALTED (Off-Chain)</h4><p>PostgreSQL operational halt triggered by Keeper on drift, Wasm mismatch, or out-of-band rescue. Distinct from on-chain <code>pause()</code>.</p></div>' +
            '<div class="glossary-item"><h4>UNAVAILABLE</h4><p>Live RPC, Horizon, or Control-Plane could not be reached. W-Flow fails closed and never displays PASS when verification is unavailable.</p></div>' +
          '</div>' +
        '</div>';

      bindRowClicks();
    } catch (err) {
      root.innerHTML = '<div class="banner banner-error"><div><p class="banner-title">Failed to Load Settlement &amp; Security</p><p class="banner-text">' + esc(err.message) + '</p></div></div>';
    }
  }

  function bindRowClicks() {
    document.querySelectorAll('tr[data-deposit-id]').forEach(function (tr) {
      tr.addEventListener('click', function (ev) {
        if (ev.target && ev.target.closest && ev.target.closest('[data-stop-row]')) return;
        const id = tr.getAttribute('data-deposit-id');
        if (id) void inspectDeposit(id);
      });
    });
    document.querySelectorAll('tr[data-settlement-id]').forEach(function (tr) {
      tr.addEventListener('click', function (ev) {
        if (ev.target && ev.target.closest && ev.target.closest('[data-stop-row]')) return;
        const id = tr.getAttribute('data-settlement-id');
        if (id) void inspectSettlement(id);
      });
    });
  }

  function loadCurrentRoute() {
    if (route === '/deposits') return renderDeposits();
    if (route === '/security') return renderSecurity();
    return renderOverview();
  }

  if (refreshBtn) {
    refreshBtn.addEventListener('click', function () {
      void loadCurrentRoute();
    });
  }

  void loadCurrentRoute();
})();
`;

export function renderOpsConsoleHtml(activeRoute: ConsoleRoute, mode: OpsConsoleMode): string {
  const modeBadge =
    mode === 'proof'
      ? '<span class="badge badge-blue">TESTNET PROOF MODE</span>'
      : '<span class="badge badge-teal">LIVE READ-ONLY BFF</span>';

  const navClass = (r: ConsoleRoute): string => (r === activeRoute ? 'nav-link active' : 'nav-link');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>W-Flow Operations Console — Stellar Smart-Account Deposit Infrastructure</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="stylesheet" href="/assets/styles.css" />
</head>
<body data-route="${activeRoute}" data-mode="${mode}">
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand">
        <img class="brand-mark" src="/assets/logo-symbol.svg" alt="W-Flow logo" width="36" height="36" />
        <div>
          <p class="brand-title">W-Flow Operations Console</p>
          <p class="brand-subtitle">Deposit infrastructure for Stellar smart accounts</p>
        </div>
      </div>
      <nav class="nav-links" aria-label="Primary navigation">
        <a class="${navClass('/')}" href="/">Overview</a>
        <a class="${navClass('/deposits')}" href="/deposits">Deposit Explorer</a>
        <a class="${navClass('/security')}" href="/security">Settlement &amp; Security</a>
      </nav>
      <div class="topbar-meta">
        ${modeBadge}
        <span class="badge badge-neutral">READ-ONLY</span>
        <button type="button" class="btn" id="refresh-btn">Refresh</button>
      </div>
    </div>
  </header>

  <main class="container" id="app-root">
    <div class="empty-state">Initializing W-Flow Operations Console...</div>
  </main>

  <div class="drawer-backdrop" id="drawer-backdrop" role="dialog" aria-modal="true" aria-labelledby="drawer-title">
    <aside class="drawer">
      <div class="drawer-header">
        <h3 class="card-title" id="drawer-title">Record Detail</h3>
        <button type="button" class="btn" id="drawer-close">Close</button>
      </div>
      <div id="drawer-body"></div>
    </aside>
  </div>

  <footer class="footer">
    <span>W-Flow — Deposit infrastructure for Stellar smart accounts (Apache-2.0). Stellar provides native CAP-84; W-Flow adds custody, indexing, quarantine, settlement, reconciliation, and monitoring.</span>
    <span>Testnet demonstration only &middot; Not independently audited &middot; Not Mainnet-ready</span>
  </footer>

  <script src="/assets/app.js" defer></script>
</body>
</html>
`;
}
