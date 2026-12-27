import type { OpsConsoleMode } from './config.js';

export type ConsoleRoute = '/' | '/deposits' | '/security';

export const OPS_CONSOLE_CSS = `:root {
  /* Surface & Elevation Tokens — Warm Institutional Light */
  --bg-canvas: #F6F5F1;
  --bg-rail: #FBFAF7;
  --bg-surface: #FFFFFF;
  --bg-subtle: #F8F7F4;
  --bg-hover: #F2F4F7;
  --bg-active-nav: #EFECE5;
  --border-subtle: #E6E3DB;
  --border-strong: #D4D0C5;
  --shadow-card: 0 1px 2px rgba(15, 27, 45, 0.045), 0 1px 1px rgba(15, 27, 45, 0.02);
  --shadow-btn: 0 1px 2px rgba(15, 27, 45, 0.05);
  --shadow-drawer: -12px 0 36px rgba(15, 27, 45, 0.14);

  /* Brand & Typography Ink Tokens */
  --ink-primary: #0F1B2D;
  --ink-secondary: #435268;
  --ink-muted: #64748B;
  --accent-teal: #0D827A;
  --accent-teal-hover: #09635D;
  --accent-teal-soft: #ECF7F6;
  --accent-teal-border: #B8DFDB;

  /* Accessible Semantic Tokens */
  --status-success: #0E7466;
  --status-success-soft: #ECF8F5;
  --status-success-border: #B5E0D5;
  --status-warning: #8F520E;
  --status-warning-soft: #FEF7EA;
  --status-warning-border: #EBCFA0;
  --status-danger: #B42318;
  --status-danger-soft: #FEF2F2;
  --status-danger-border: #F2C4C2;
  --status-neutral: #475569;
  --status-neutral-soft: #F1F3F6;
  --status-neutral-border: #DCE1E8;

  /* Allocation Chart Fills */
  --bar-track: #EAE7DF;
  --bar-settled: #0D827A;
  --bar-pending: #5BA99E;
  --bar-quarantined: #CF8D24;

  /* Radii & Layout */
  --radius-xs: 4px;
  --radius-sm: 6px;
  --radius-md: 10px;
  --radius-lg: 12px;
  --sidebar-width: 248px;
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
  color: var(--ink-primary);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}

a {
  color: var(--accent-teal);
  text-decoration: none;
  transition: color 0.14s ease;
}

a:hover {
  color: var(--accent-teal-hover);
  text-decoration: underline;
}

a:focus-visible,
button:focus-visible,
select:focus-visible,
tr.clickable:focus-visible {
  outline: 2px solid var(--accent-teal);
  outline-offset: 2px;
}

code {
  font-family: var(--font-mono);
  font-size: 12px;
  background: var(--bg-subtle);
  border: 1px solid var(--border-subtle);
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  color: var(--ink-primary);
}

/* --- Application Shell --- */

.app-shell {
  min-height: 100vh;
  display: grid;
  grid-template-columns: var(--sidebar-width) minmax(0, 1fr);
}

.sidebar {
  position: sticky;
  top: 0;
  height: 100vh;
  background: var(--bg-rail);
  border-right: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  padding: 20px 16px 18px 16px;
  z-index: 25;
}

.sidebar-top {
  display: flex;
  flex-direction: column;
  gap: 24px;
}

.brand-link {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 2px 6px;
  text-decoration: none;
}

.brand-link:hover {
  text-decoration: none;
}

.brand-lockup-img {
  display: block;
  width: 158px;
  height: 36px;
}

.brand-mobile {
  display: none;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.brand-mark {
  width: 28px;
  height: 28px;
  display: block;
  flex-shrink: 0;
}

.brand-mobile-title {
  display: block;
  margin: 0;
  font-size: 13.5px;
  font-weight: 700;
  color: var(--ink-primary);
  letter-spacing: 0.04em;
  white-space: nowrap;
}

.brand-mobile-sub {
  display: block;
  margin: 0;
  font-size: 11px;
  color: var(--ink-muted);
  white-space: nowrap;
}

.nav-section-label {
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.09em;
  text-transform: uppercase;
  color: var(--ink-muted);
  padding: 0 10px;
  margin: 0 0 8px 0;
}

.nav-links {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.nav-link {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 12px;
  border-radius: var(--radius-sm);
  color: var(--ink-secondary);
  font-size: 13.5px;
  font-weight: 500;
  text-decoration: none;
  transition: background-color 0.14s ease, color 0.14s ease;
}

.nav-link:hover {
  background: var(--bg-active-nav);
  color: var(--ink-primary);
  text-decoration: none;
}

.nav-link.active {
  background: var(--bg-active-nav);
  color: var(--ink-primary);
  font-weight: 600;
  box-shadow: inset 2.5px 0 0 0 var(--accent-teal);
}

.nav-icon {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  color: var(--ink-muted);
}

.nav-link.active .nav-icon,
.nav-link:hover .nav-icon {
  color: var(--accent-teal);
}

.rail-footer {
  border-top: 1px solid var(--border-subtle);
  padding-top: 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.rail-meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
}

.rail-meta-key {
  color: var(--ink-muted);
}

.rail-meta-val {
  color: var(--ink-primary);
  font-weight: 600;
  text-align: right;
}

.rail-disclaimer {
  margin: 4px 0 0 0;
  padding: 10px 11px;
  border-radius: var(--radius-sm);
  background: var(--bg-canvas);
  border: 1px solid var(--border-subtle);
  font-size: 11px;
  line-height: 1.45;
  color: var(--ink-muted);
}

.mobile-bar-actions {
  display: none;
  align-items: center;
  gap: 8px;
}

/* --- Main Workspace --- */

.workspace {
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.context-bar {
  position: sticky;
  top: 0;
  z-index: 15;
  background: rgba(246, 245, 241, 0.92);
  backdrop-filter: blur(8px);
  border-bottom: 1px solid var(--border-subtle);
  padding: 12px 32px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.context-bar-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex-wrap: wrap;
}

.context-crumb {
  font-size: 12.5px;
  color: var(--ink-muted);
  font-weight: 500;
}

.context-sep {
  color: var(--border-strong);
}

.context-route-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-primary);
}

.context-bar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.container {
  width: 100%;
  max-width: 1200px;
  margin: 0 auto;
  padding: 28px 32px 40px 32px;
  flex: 1;
}

.page-header {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  margin-bottom: 20px;
}

.page-title {
  margin: 0 0 4px 0;
  font-size: 24px;
  font-weight: 700;
  letter-spacing: -0.025em;
  color: var(--ink-primary);
}

.page-subtitle {
  margin: 0;
  color: var(--ink-secondary);
  font-size: 13.5px;
  max-width: 720px;
}

/* --- Status Indicators & Buttons --- */

.status-tag {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: var(--radius-xs);
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.015em;
  white-space: nowrap;
  border: 1px solid transparent;
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
  background: currentColor;
}

.tag-teal {
  background: var(--accent-teal-soft);
  color: var(--accent-teal);
  border-color: var(--accent-teal-border);
}

.tag-success {
  background: var(--status-success-soft);
  color: var(--status-success);
  border-color: var(--status-success-border);
}

.tag-warning {
  background: var(--status-warning-soft);
  color: var(--status-warning);
  border-color: var(--status-warning-border);
}

.tag-danger {
  background: var(--status-danger-soft);
  color: var(--status-danger);
  border-color: var(--status-danger-border);
}

.tag-neutral {
  background: var(--status-neutral-soft);
  color: var(--status-neutral);
  border-color: var(--status-neutral-border);
}

.btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 1px solid var(--border-strong);
  background: var(--bg-surface);
  color: var(--ink-primary);
  padding: 6px 12px;
  border-radius: var(--radius-sm);
  font-family: var(--font-sans);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  box-shadow: var(--shadow-btn);
  transition: background-color 0.14s ease, border-color 0.14s ease;
}

.btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--ink-muted);
}

.btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
  box-shadow: none;
}

.btn-icon {
  width: 13px;
  height: 13px;
  flex-shrink: 0;
  color: var(--ink-secondary);
}

/* --- Provenance Strip & Exception Alerts --- */

.provenance-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
  padding: 11px 16px;
  margin-bottom: 20px;
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  box-shadow: var(--shadow-card);
}

.provenance-items {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  min-width: 0;
}

.provenance-item {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--ink-secondary);
}

.provenance-divider {
  width: 1px;
  height: 16px;
  background: var(--border-subtle);
  flex-shrink: 0;
}

.provenance-ts {
  font-size: 12px;
  color: var(--ink-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.alert-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
  padding: 12px 16px;
  margin-bottom: 20px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
}

.alert-strip-warning {
  border-color: var(--status-warning-border);
  background: var(--status-warning-soft);
}

.alert-strip-danger {
  border-color: var(--status-danger-border);
  background: var(--status-danger-soft);
}

.alert-strip-body {
  min-width: 0;
  flex: 1;
}

.alert-strip-title {
  margin: 0 0 2px 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-primary);
}

.alert-strip-text {
  margin: 0;
  font-size: 12.5px;
  color: var(--ink-secondary);
}

/* --- Cards & KPI Hierarchy --- */

.card {
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  padding: 20px 22px;
  min-width: 0;
  box-shadow: var(--shadow-card);
}

.card-flush {
  padding: 0;
  overflow: hidden;
}

.card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 16px;
  flex-wrap: wrap;
}

.card-flush .card-header {
  padding: 16px 22px 14px 22px;
  margin-bottom: 0;
  border-bottom: 1px solid var(--border-subtle);
}

.card-title-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.card-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--ink-primary);
  letter-spacing: -0.01em;
}

.card-caption {
  margin: 0;
  font-size: 12px;
  color: var(--ink-muted);
}

.kpi-primary-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
  margin-bottom: 16px;
}

.kpi-card {
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  padding: 20px 22px;
  min-width: 0;
  box-shadow: var(--shadow-card);
}

.kpi-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 12px;
}

.kpi-label {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.07em;
  color: var(--ink-muted);
  margin: 0;
}

.kpi-scope {
  font-size: 11px;
  font-weight: 500;
  color: var(--ink-muted);
}

.kpi-value {
  font-size: 30px;
  font-weight: 700;
  letter-spacing: -0.03em;
  font-variant-numeric: tabular-nums;
  line-height: 1.15;
  margin: 0 0 6px 0;
  color: var(--ink-primary);
}

.kpi-sub {
  font-size: 12.5px;
  color: var(--ink-secondary);
  margin: 0;
  font-variant-numeric: tabular-nums;
}

.kpi-sub-muted {
  color: var(--ink-muted);
  font-size: 12px;
}

.posture-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
  margin-bottom: 22px;
}

.posture-card {
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  padding: 16px 20px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-shadow: var(--shadow-card);
}

.posture-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.posture-metric {
  font-size: 16px;
  font-weight: 600;
  color: var(--ink-primary);
  font-variant-numeric: tabular-nums;
  margin: 0;
}

/* --- Allocation Visualization & Architecture Pipeline --- */

.split-analytics {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
  gap: 16px;
  margin-bottom: 22px;
}

.alloc-stack {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.alloc-asset-block {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.alloc-asset-block + .alloc-asset-block {
  padding-top: 14px;
  border-top: 1px solid var(--border-subtle);
}

.alloc-header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.alloc-asset-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-primary);
}

.alloc-total {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-primary);
  font-variant-numeric: tabular-nums;
}

.alloc-bar-frame {
  width: 100%;
  height: 11px;
  border-radius: 6px;
  overflow: hidden;
  background: var(--bar-track);
}

.alloc-bar-svg {
  display: block;
  width: 100%;
  height: 100%;
}

.alloc-seg-track {
  fill: var(--bar-track);
}

.alloc-seg-swept {
  fill: var(--bar-settled);
}

.alloc-seg-pending {
  fill: var(--bar-pending);
}

.alloc-seg-quarantined {
  fill: var(--bar-quarantined);
}

.alloc-legend {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}

.alloc-legend-item {
  padding: 11px 12px;
  border-radius: var(--radius-sm);
  background: var(--bg-subtle);
  border: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.alloc-legend-label {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 10.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--ink-muted);
}

.swatch {
  width: 8px;
  height: 8px;
  border-radius: 2px;
  flex-shrink: 0;
}

.swatch-settled { background: var(--bar-settled); }
.swatch-pending { background: var(--bar-pending); }
.swatch-quarantined { background: var(--bar-quarantined); }

.alloc-legend-val {
  font-size: 15px;
  font-weight: 700;
  color: var(--ink-primary);
  font-variant-numeric: tabular-nums;
}

.alloc-legend-meta {
  font-size: 11.5px;
  color: var(--ink-secondary);
  font-variant-numeric: tabular-nums;
}

.alloc-footnote {
  margin: 12px 0 0 0;
  font-size: 12px;
  color: var(--ink-muted);
  line-height: 1.5;
}

.alloc-unavailable {
  padding: 18px 16px;
  border-radius: var(--radius-sm);
  border: 1px dashed var(--border-strong);
  background: var(--bg-subtle);
  color: var(--ink-secondary);
  font-size: 13px;
}

/* --- CAP-84 Pipeline --- */

.pipeline-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.pipeline-step {
  display: grid;
  grid-template-columns: 26px minmax(0, 1fr);
  gap: 12px;
  align-items: start;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--bg-subtle);
  border: 1px solid var(--border-subtle);
}

.pipeline-num {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: var(--bg-surface);
  border: 1px solid var(--border-strong);
  color: var(--ink-primary);
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
  margin-top: 1px;
}

.pipeline-step-teal .pipeline-num {
  border-color: var(--accent-teal-border);
  color: var(--accent-teal);
  background: var(--accent-teal-soft);
}

.pipeline-step-warning .pipeline-num {
  border-color: var(--status-warning-border);
  color: var(--status-warning);
  background: var(--status-warning-soft);
}

.pipeline-title {
  margin: 0 0 2px 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-primary);
}

.pipeline-desc {
  margin: 0;
  font-size: 12px;
  color: var(--ink-secondary);
  line-height: 1.45;
}

/* --- Verified 6-Tx Ledger Timeline (Proof Mode) --- */

.timeline-grid {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 10px;
}

.timeline-node {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 13px;
  border-radius: var(--radius-sm);
  background: var(--bg-subtle);
  border: 1px solid var(--border-subtle);
  text-decoration: none;
  transition: border-color 0.14s ease, background-color 0.14s ease, box-shadow 0.14s ease;
}

.timeline-node:hover {
  border-color: var(--accent-teal-border);
  background: var(--bg-surface);
  box-shadow: var(--shadow-card);
  text-decoration: none;
}

.timeline-node-warning {
  border-color: var(--status-warning-border);
  background: var(--status-warning-soft);
}

.timeline-node-warning:hover {
  border-color: var(--status-warning);
}

.timeline-step-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.timeline-step-badge {
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-weight: 700;
  color: var(--ink-secondary);
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  padding: 1px 6px;
  border-radius: var(--radius-xs);
}

.timeline-node-warning .timeline-step-badge {
  color: var(--status-warning);
  border-color: var(--status-warning-border);
}

.timeline-ledger {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--ink-muted);
  font-variant-numeric: tabular-nums;
}

.timeline-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-primary);
  line-height: 1.3;
}

.timeline-detail {
  font-size: 11.5px;
  color: var(--ink-secondary);
  font-variant-numeric: tabular-nums;
}

.timeline-hash {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--accent-teal);
  margin-top: auto;
}

/* --- Sections & Tables --- */

.section-gap {
  margin-bottom: 22px;
}

.mono {
  font-family: var(--font-mono);
  font-size: 12px;
}

.num {
  font-variant-numeric: tabular-nums;
}

.align-right {
  text-align: right;
}

.text-muted {
  color: var(--ink-muted);
}

.text-secondary {
  color: var(--ink-secondary);
}

.cell-primary {
  font-weight: 600;
  color: var(--ink-primary);
}

.cell-sub {
  display: block;
  margin-top: 2px;
  font-size: 11.5px;
  color: var(--ink-muted);
}

.row-chevron {
  color: var(--ink-muted);
  font-size: 15px;
  text-align: right;
  width: 24px;
}

.table-wrap {
  width: 100%;
  max-width: 100%;
  overflow-x: auto;
}

.table-card-standalone {
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  overflow: hidden;
  box-shadow: var(--shadow-card);
}

table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}

thead th {
  text-align: left;
  padding: 10px 13px;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--ink-muted);
  background: var(--bg-subtle);
  border-bottom: 1px solid var(--border-subtle);
  white-space: nowrap;
}

thead th.align-right {
  text-align: right;
}

tbody td {
  padding: 12px 13px;
  border-bottom: 1px solid var(--border-subtle);
  vertical-align: middle;
  color: var(--ink-primary);
}

tbody tr:last-child td {
  border-bottom: none;
}

tbody tr.clickable {
  transition: background-color 0.12s ease;
}

tbody tr.clickable:hover {
  background: var(--bg-hover);
  cursor: pointer;
}

tbody tr.clickable:hover .row-chevron {
  color: var(--accent-teal);
}

td.mono {
  white-space: nowrap;
}

.card-prose {
  margin: 0;
  padding: 12px 22px;
  font-size: 13px;
  color: var(--ink-secondary);
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-subtle);
}

/* --- Filters & Pagination --- */

.filter-bar {
  display: flex;
  align-items: flex-end;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 16px;
  padding: 14px 18px;
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-card);
}

.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 170px;
}

.field label {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--ink-muted);
  font-weight: 600;
}

.field select {
  background: var(--bg-surface);
  color: var(--ink-primary);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  padding: 7px 10px;
  font-family: var(--font-sans);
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

.pagination-meta {
  font-size: 12.5px;
  color: var(--ink-secondary);
  font-variant-numeric: tabular-nums;
}

.pagination-actions {
  display: flex;
  gap: 8px;
}

/* --- Slide-Over Detail Drawer --- */

.drawer-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(15, 27, 45, 0.34);
  backdrop-filter: blur(2px);
  z-index: 50;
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
  border-left: 1px solid var(--border-subtle);
  box-shadow: var(--shadow-drawer);
  padding: 24px 26px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.drawer-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  border-bottom: 1px solid var(--border-subtle);
  padding-bottom: 14px;
}

.drawer-badges {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.drawer-note {
  margin: 0;
  padding: 12px 14px;
  border-radius: var(--radius-sm);
  background: var(--bg-subtle);
  border: 1px solid var(--border-subtle);
  font-size: 12.5px;
  color: var(--ink-secondary);
}

.drawer-section-title {
  margin: 4px 0 0 0;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--ink-muted);
}

.kv-list {
  display: grid;
  grid-template-columns: 154px minmax(0, 1fr);
  gap: 10px 14px;
  margin: 0;
  font-size: 13px;
  padding: 14px 16px;
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
  border: 1px solid var(--border-subtle);
}

.kv-list dt {
  color: var(--ink-muted);
  font-weight: 500;
}

.kv-list dd {
  margin: 0;
  color: var(--ink-primary);
  word-break: break-word;
}

.kv-list dd.mono {
  word-break: break-all;
}

/* --- Terminology Guide & Footer --- */

.glossary-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.glossary-item {
  padding: 14px 15px;
  border-radius: var(--radius-sm);
  background: var(--bg-subtle);
  border: 1px solid var(--border-subtle);
}

.glossary-item h4 {
  margin: 0 0 5px 0;
  font-size: 12px;
  font-weight: 700;
  color: var(--ink-primary);
  font-family: var(--font-mono);
}

.glossary-item p {
  margin: 0;
  font-size: 12px;
  color: var(--ink-secondary);
  line-height: 1.5;
}

.empty-state {
  padding: 32px 18px;
  text-align: center;
  color: var(--ink-secondary);
  font-size: 13.5px;
}

.footer {
  border-top: 1px solid var(--border-subtle);
  padding: 18px 32px 26px 32px;
  color: var(--ink-muted);
  font-size: 12px;
  display: flex;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}

/* --- Responsive Breakpoints --- */

@media (max-width: 1024px) {
  .app-shell {
    grid-template-columns: 1fr;
  }

  .sidebar {
    position: sticky;
    top: 0;
    height: auto;
    border-right: none;
    border-bottom: 1px solid var(--border-subtle);
    padding: 10px 20px 0 20px;
    gap: 8px;
  }

  .sidebar-top {
    gap: 10px;
  }

  .sidebar-brand-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .brand-lockup-img {
    display: none;
  }

  .brand-mobile {
    display: flex;
  }

  .mobile-bar-actions {
    display: flex;
  }

  .nav-section-label,
  .rail-footer,
  .context-bar {
    display: none;
  }

  .nav-links {
    flex-direction: row;
    gap: 4px;
    overflow-x: auto;
    padding-bottom: 0;
  }

  .nav-link {
    padding: 9px 12px;
    border-radius: 0;
    white-space: nowrap;
  }

  .nav-link.active {
    background: transparent;
    box-shadow: inset 0 -2px 0 0 var(--accent-teal);
  }

  .container {
    padding: 20px;
  }

  .footer {
    padding: 16px 20px 28px 20px;
  }

  .kpi-primary-grid,
  .posture-grid,
  .glossary-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .split-analytics {
    grid-template-columns: 1fr;
  }

  .timeline-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}

@media (max-width: 640px) {
  .sidebar {
    padding: 10px 14px 0 14px;
  }

  .container {
    padding: 16px 14px 28px 14px;
  }

  .footer {
    padding: 14px 14px 24px 14px;
  }

  .brand-mobile-sub {
    display: none;
  }

  .page-title {
    font-size: 20px;
  }

  .kpi-value {
    font-size: 26px;
  }

  .kpi-primary-grid,
  .posture-grid,
  .alloc-legend,
  .glossary-grid {
    grid-template-columns: 1fr;
  }

  .timeline-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .provenance-divider {
    display: none;
  }

  .field {
    min-width: 0;
    width: 100%;
  }

  .kv-list {
    grid-template-columns: 1fr;
    gap: 4px;
  }

  .drawer {
    padding: 18px 16px;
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
  const refreshBtns = document.querySelectorAll('[data-refresh-btn]');
  const route = document.body.getAttribute('data-route') || '/';

  const PROOF_TIMELINE = [
    {
      step: 'Tx 01',
      ledger: '6373186',
      label: 'Vault Deployed',
      detail: 'WFlowVault v1',
      hash: '9f4c8243fa09342dfde06b7c5da060670469ec768c3475988d703b6c29768a27',
      tone: 'neutral',
    },
    {
      step: 'Tx 02',
      ledger: '6373190',
      label: 'CAP-84 Deposit',
      detail: '+25 XLM · Attributed',
      hash: '62c1cc57dc5487bbc7dd7a92d2e8875cbd184221de6dedc8d247715c49acf31f',
      tone: 'neutral',
    },
    {
      step: 'Tx 03',
      ledger: '6373191',
      label: 'Bare Transfer',
      detail: '5 XLM · Quarantined',
      hash: '5ebce357bafa3748035908d90f58edd22b941e43b0275571186d65e9ac4d913f',
      tone: 'warning',
    },
    {
      step: 'Tx 04',
      ledger: '6373193',
      label: 'Sweep Batch #0',
      detail: '25 XLM → Treasury',
      hash: '1bf28863a1552aa1d9a32154c7697787e5834c4f57cb4554bb00cfac66749c83',
      tone: 'neutral',
    },
    {
      step: 'Tx 05',
      ledger: '6373195',
      label: 'CAP-84 Deposit',
      detail: '+15 XLM · Attributed',
      hash: 'abafc13ae554552f251f7fdfedbb189a4c313a182e0f68bc6c685bbef05a3005',
      tone: 'neutral',
    },
    {
      step: 'Tx 06',
      ledger: '6373197',
      label: 'Sweep Batch #1',
      detail: '15 XLM · Post-Restart',
      hash: '33a350a3f9d7d1b42423f7d4d3fff9eda41524f26b995224cbf9e5f5dcd9123b',
      tone: 'neutral',
    },
  ];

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

  function formatInt(val) {
    if (val === null || val === undefined || val === '') return 'Unavailable';
    const raw = String(val).trim();
    if (!/^-?[0-9]+$/.test(raw)) return raw;
    const neg = raw.startsWith('-');
    const digits = neg ? raw.slice(1) : raw;
    const grouped = digits.replace(/\\B(?=(\\d{3})+(?!\\d))/g, ',');
    return (neg ? '-' : '') + grouped;
  }

  function formatXlm(stroops, assetLabel) {
    if (stroops === null || stroops === undefined || stroops === '') return 'Unavailable';
    const isNativeXlm = !assetLabel || /^XLM\\b/i.test(String(assetLabel));
    try {
      const s = BigInt(String(stroops));
      const neg = s < 0n;
      const abs = neg ? -s : s;
      const whole = abs / 10000000n;
      const frac = abs % 10000000n;
      const fracStr = frac === 0n ? '' : '.' + frac.toString().padStart(7, '0').replace(/0+$/, '');
      const unit = isNativeXlm ? ' XLM' : ' units';
      return (neg ? '-' : '') + formatInt(whole.toString()) + fracStr + unit;
    } catch {
      return formatInt(stroops) + ' stroops';
    }
  }

  function shortHash(h) {
    if (!h) return '—';
    if (h.length <= 18) return h;
    return h.slice(0, 8) + '…' + h.slice(-8);
  }

  function formatTs(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toISOString().replace('T', ' ').replace(/\\.\\d{3}Z$/, ' UTC').replace('Z', ' UTC');
  }

  function humanLabel(code) {
    const map = {
      ATTRIBUTED: 'Attributed',
      UNATTRIBUTED_NO_MUXED_ID: 'Bare Transfer',
      UNATTRIBUTED_UNKNOWN_ID: 'Unknown Muxed ID',
      DISABLED_ADDRESS_DEPOSIT: 'Disabled W-Address',
      OTHER_INCOMING_CREDIT: 'Other Credit',
      SWEPT: 'Swept',
      CONFIRMED: 'Confirmed',
      QUARANTINED: 'Quarantined',
      SWEEP_QUEUED: 'Sweep Queued',
      MANUALLY_RESOLVED: 'Manually Resolved',
      HISTORICAL_RECORD: 'Historical Record',
      HEALTHY: 'Healthy',
      DEGRADED: 'Degraded',
      HALTED: 'Halted (Off-Chain)',
      UNAVAILABLE: 'Unavailable',
      VERIFIED: 'Verified',
      DISABLED: 'Disabled',
      FAILED: 'Failed',
      MATCH: 'Match',
      DRIFT_HALTED: 'Drift Halted',
      WASM_MISMATCH_HALTED: 'Wasm Mismatch',
    };
    const key = String(code || '').toUpperCase();
    return map[key] || String(code || 'Unknown');
  }

  function tagToneForStatus(status) {
    const s = String(status || '').toUpperCase();
    if (['VERIFIED', 'MATCH', 'HEALTHY', 'CONFIRMED', 'SWEPT', 'ATTRIBUTED'].includes(s)) return 'tag-success';
    if (['LIVE_CONTROL_PLANE'].includes(s)) return 'tag-teal';
    if (['HISTORICAL_RECORD', 'HISTORICAL_TESTNET_EVIDENCE', 'DISABLED'].includes(s)) return 'tag-neutral';
    if (['QUARANTINED', 'DEGRADED', 'STALE', 'SWEEP_QUEUED', 'SUBMITTED', 'UNATTRIBUTED_NO_MUXED_ID', 'UNATTRIBUTED_UNKNOWN_ID', 'DISABLED_ADDRESS_DEPOSIT'].includes(s)) return 'tag-warning';
    if (['HALTED', 'FAILED', 'DRIFT_HALTED', 'WASM_MISMATCH_HALTED', 'FAILED_TERMINAL', 'RECONCILIATION_REQUIRED', 'UNAVAILABLE'].includes(s)) return 'tag-danger';
    return 'tag-neutral';
  }

  function statusTag(text, tone, rawCode) {
    const cls = tone || tagToneForStatus(rawCode || text);
    return '<span class="status-tag ' + cls + '"><span class="status-dot" aria-hidden="true"></span>' + esc(text) + '</span>';
  }

  function openDrawer(title, html) {
    if (!drawerBackdrop || !drawerTitle || !drawerBody) return;
    drawerTitle.textContent = title;
    drawerBody.innerHTML = html;
    drawerBackdrop.classList.add('open');
    if (drawerClose) drawerClose.focus();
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

  function renderProvenanceStrip(data) {
    const isHistorical = data.evidenceClass === 'HISTORICAL_TESTNET_EVIDENCE';
    const sourceTag = isHistorical
      ? statusTag('Historical Testnet Evidence', 'tag-neutral')
      : statusTag('Live Control-Plane BFF', 'tag-teal');

    let liveHtml = '';
    if (data.liveChainVerification) {
      const lv = data.liveChainVerification;
      const lvLabel = lv.status === 'VERIFIED'
        ? 'On-Chain Verified (' + lv.transactionsVerified + '/' + lv.transactionsChecked + ' Txs)'
        : 'On-Chain Check: ' + humanLabel(lv.status);
      liveHtml = '<span class="provenance-divider" aria-hidden="true"></span>' +
        '<span class="provenance-item">' + statusTag(lvLabel, tagToneForStatus(lv.status)) + '</span>';
    }

    const contractId = (data.vaultHealth && data.vaultHealth.contractId)
      ? data.vaultHealth.contractId
      : (data.items && data.items[0] && data.items[0].vaultContractId)
        ? data.items[0].vaultContractId
        : (isHistorical ? 'CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY' : null);
    const contractHtml = contractId
      ? '<span class="provenance-divider" aria-hidden="true"></span>' +
        '<span class="provenance-item">Contract <span class="mono">' + esc(shortHash(contractId)) + '</span></span>'
      : '';

    let html =
      '<div class="provenance-strip">' +
        '<div class="provenance-items">' +
          '<span class="provenance-item">' + sourceTag + '</span>' +
          liveHtml +
          contractHtml +
        '</div>' +
        '<span class="provenance-ts">Snapshot: ' + esc(formatTs(data.fetchedAt)) + '</span>' +
      '</div>';

    if (data.upstreamAvailable === false) {
      html += '<div class="alert-strip alert-strip-danger">' +
        '<div class="alert-strip-body">' +
          '<p class="alert-strip-title">Upstream Control-Plane Unavailable</p>' +
          '<p class="alert-strip-text">' + esc(data.upstreamError || 'Control-Plane upstream is unreachable. Metrics are marked Unavailable rather than zero or verified.') + '</p>' +
        '</div>' +
        statusTag('Unavailable', 'tag-danger') +
      '</div>';
    } else if (data.stale) {
      html += '<div class="alert-strip alert-strip-warning">' +
        '<div class="alert-strip-body">' +
          '<p class="alert-strip-title">Stale Health Snapshot</p>' +
          '<p class="alert-strip-text">The latest Keeper health check exceeds the freshness threshold. Verify Keeper liveness before relying on operational posture.</p>' +
        '</div>' +
        statusTag('Stale Snapshot', 'tag-warning') +
      '</div>';
    }

    if (data.liveChainVerification && (data.liveChainVerification.status === 'FAILED' || data.liveChainVerification.status === 'UNAVAILABLE')) {
      const lv = data.liveChainVerification;
      const cls = lv.status === 'FAILED' ? 'alert-strip-danger' : 'alert-strip-warning';
      html += '<div class="alert-strip ' + cls + '">' +
        '<div class="alert-strip-body">' +
          '<p class="alert-strip-title">Live Stellar Testnet Verification: ' + esc(humanLabel(lv.status)) + '</p>' +
          '<p class="alert-strip-text">' + esc(lv.note) + '</p>' +
        '</div>' +
        statusTag(humanLabel(lv.status), tagToneForStatus(lv.status)) +
      '</div>';
    }

    return html;
  }

  function renderAllocationBarForAsset(asset, isHistorical) {
    let swept = 0n;
    let pending = 0n;
    let quarantined = 0n;
    try {
      swept = BigInt(String(asset.confirmedSettlementAmountStroops || '0'));
      pending = BigInt(String(asset.pendingSweepAmountStroops || '0'));
      quarantined = BigInt(String(asset.quarantinedAmountStroops || '0'));
    } catch {
      return '<div class="alloc-unavailable">Unable to parse asset totals for ' + esc(asset.assetLabel) + '.</div>';
    }

    const total = swept + pending + quarantined;
    let wSwept = 0;
    let wPending = 0;
    let wQuarantined = 0;
    let pctSwept = '0.0%';
    let pctPending = '0.0%';
    let pctQuarantined = '0.0%';

    if (total > 0n) {
      const sweptBp = Number((swept * 10000n) / total);
      const pendingBp = Number((pending * 10000n) / total);
      const quarBp = Math.max(0, 10000 - sweptBp - pendingBp);

      wSwept = Math.round((sweptBp / 10000) * 1000);
      wPending = Math.round((pendingBp / 10000) * 1000);
      wQuarantined = Math.max(0, 1000 - wSwept - wPending);

      pctSwept = (sweptBp / 100).toFixed(1) + '%';
      pctPending = (pendingBp / 100).toFixed(1) + '%';
      pctQuarantined = (quarBp / 100).toFixed(1) + '%';
    }

    const xPending = wSwept;
    const xQuarantined = wSwept + wPending;

    return '<div class="alloc-asset-block">' +
      '<div class="alloc-header">' +
        '<span class="alloc-asset-name">' + esc(asset.assetLabel) + ' <span class="kpi-sub-muted">&middot; ' + esc(formatInt(asset.attributedDepositCount)) + ' attributed</span></span>' +
        '<span class="alloc-total">' + (isHistorical ? 'Historical Observed: ' : 'Total Observed: ') + esc(formatXlm(total.toString(), asset.assetLabel)) + '</span>' +
      '</div>' +
      '<div class="alloc-bar-frame">' +
        '<svg class="alloc-bar-svg" viewBox="0 0 1000 11" preserveAspectRatio="none" role="img" aria-label="Custody allocation breakdown for ' + esc(asset.assetLabel) + '">' +
          '<rect class="alloc-seg-track" x="0" y="0" width="1000" height="11" />' +
          (wSwept > 0 ? '<rect class="alloc-seg-swept" x="0" y="0" width="' + wSwept + '" height="11" />' : '') +
          (wPending > 0 ? '<rect class="alloc-seg-pending" x="' + xPending + '" y="0" width="' + wPending + '" height="11" />' : '') +
          (wQuarantined > 0 ? '<rect class="alloc-seg-quarantined" x="' + xQuarantined + '" y="0" width="' + wQuarantined + '" height="11" />' : '') +
        '</svg>' +
      '</div>' +
      '<div class="alloc-legend">' +
        '<div class="alloc-legend-item">' +
          '<span class="alloc-legend-label"><span class="swatch swatch-settled" aria-hidden="true"></span>Settled Sweeps</span>' +
          '<span class="alloc-legend-val">' + esc(formatXlm(swept.toString(), asset.assetLabel)) + '</span>' +
          '<span class="alloc-legend-meta">' + esc(pctSwept) + ' · ' + esc(formatInt(asset.confirmedSettlementBatchCount)) + ' batch(es)</span>' +
        '</div>' +
        '<div class="alloc-legend-item">' +
          '<span class="alloc-legend-label"><span class="swatch swatch-pending" aria-hidden="true"></span>Pending Sweep</span>' +
          '<span class="alloc-legend-val">' + esc(formatXlm(pending.toString(), asset.assetLabel)) + '</span>' +
          '<span class="alloc-legend-meta">' + esc(pctPending) + ' · ' + esc(formatInt(asset.pendingSweepDepositCount)) + ' deposit(s)</span>' +
        '</div>' +
        '<div class="alloc-legend-item">' +
          '<span class="alloc-legend-label"><span class="swatch swatch-quarantined" aria-hidden="true"></span>Quarantined</span>' +
          '<span class="alloc-legend-val">' + esc(formatXlm(quarantined.toString(), asset.assetLabel)) + '</span>' +
          '<span class="alloc-legend-meta">' + esc(pctQuarantined) + ' · ' + esc(formatInt(asset.quarantinedDepositCount)) + ' excluded</span>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  function renderCustodyAllocationCard(data) {
    const isHistorical = data.evidenceClass === 'HISTORICAL_TESTNET_EVIDENCE';
    const headerBadge = data.upstreamAvailable === false
      ? statusTag('Unavailable', 'tag-danger')
      : data.stale
        ? statusTag('Stale Snapshot', 'tag-warning')
        : isHistorical
          ? statusTag('Historical E2E Split', 'tag-neutral')
          : statusTag('Verified Aggregates', 'tag-success');

    let bodyHtml = '';
    if (data.upstreamAvailable === false) {
      bodyHtml = '<div class="alloc-unavailable">Upstream Control-Plane is unreachable. Custody allocation percentages and totals are marked Unavailable rather than displaying zero.</div>';
    } else if (!data.assetAggregates || data.assetAggregates.length === 0) {
      bodyHtml = '<div class="alloc-unavailable">No verified asset deposit or settlement aggregates recorded yet.</div>';
    } else {
      bodyHtml = '<div class="alloc-stack">' +
        data.assetAggregates.map(function (a) {
          return renderAllocationBarForAsset(a, isHistorical);
        }).join('') +
      '</div>';
    }

    const multiNote = data.assetAggregates && data.assetAggregates.length > 1
      ? 'Distinct assets are rendered independently and never summed together. '
      : '';

    return '<section class="card">' +
      '<div class="card-header">' +
        '<div class="card-title-group">' +
          '<h2 class="card-title">Custody Allocation &amp; Isolation</h2>' +
          '<p class="card-caption">Attributed settlement volume vs. quarantined bare transfers</p>' +
        '</div>' +
        headerBadge +
      '</div>' +
      bodyHtml +
      '<p class="alloc-footnote">' + esc(multiNote + data.metricsScopeNote) + '</p>' +
    '</section>';
  }

  function renderPipelineCard() {
    return '<section class="card">' +
      '<div class="card-header">' +
        '<div class="card-title-group">' +
          '<h2 class="card-title">CAP-84 Custody Pipeline</h2>' +
          '<p class="card-caption">Operational separation on Stellar Protocol 30</p>' +
        '</div>' +
        statusTag('Testnet Only · Not Audited', 'tag-warning') +
      '</div>' +
      '<ol class="pipeline-list">' +
        '<li class="pipeline-step">' +
          '<span class="pipeline-num">1</span>' +
          '<div>' +
            '<p class="pipeline-title">Native CAP-84 W-Address Ingress</p>' +
            '<p class="pipeline-desc">Stellar Protocol 30 / CAP-84 specifies muxed contract addresses (<code>W</code>-addresses) and emits <code>to_muxed_id</code> in SAC transfer events.</p>' +
          '</div>' +
        '</li>' +
        '<li class="pipeline-step pipeline-step-warning">' +
          '<span class="pipeline-num">2</span>' +
          '<div>' +
            '<p class="pipeline-title">Zero-Key Indexer &amp; Quarantine</p>' +
            '<p class="pipeline-desc">Attributes valid muxed deposits to customer records; quarantines bare <code>C</code>-address transfers fail-closed so unattributed funds never sweep.</p>' +
          '</div>' +
        '</li>' +
        '<li class="pipeline-step pipeline-step-teal">' +
          '<span class="pipeline-num">3</span>' +
          '<div>' +
            '<p class="pipeline-title">Sweeper-Only Settler</p>' +
            '<p class="pipeline-desc">Executes monotonic nonce-ordered sweeps to allowlisted treasuries via <code>WFlowVault</code> with crash-safe restart recovery.</p>' +
          '</div>' +
        '</li>' +
        '<li class="pipeline-step">' +
          '<span class="pipeline-num">4</span>' +
          '<div>' +
            '<p class="pipeline-title">Read-Only Keeper Reconciliation</p>' +
            '<p class="pipeline-desc">Verifies on-chain vault balance vs. indexed state (<code>&Delta; 0</code>) and pinned Wasm hash; triggers off-chain PostgreSQL halts only.</p>' +
          '</div>' +
        '</li>' +
      '</ol>' +
    '</section>';
  }

  function renderProofTimelineCard(data) {
    if (data.evidenceClass !== 'HISTORICAL_TESTNET_EVIDENCE') return '';
    const lv = data.liveChainVerification;
    const verifyBadge = lv && lv.status === 'VERIFIED'
      ? statusTag('6/6 Confirmed on Horizon', 'tag-success')
      : statusTag('Recorded Dec 21, 2026', 'tag-neutral');

    const nodes = PROOF_TIMELINE.map(function (item) {
      const nodeCls = item.tone === 'warning' ? 'timeline-node timeline-node-warning' : 'timeline-node';
      const url = 'https://stellar.expert/explorer/testnet/tx/' + item.hash;
      return '<a class="' + nodeCls + '" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' +
        '<div class="timeline-step-row">' +
          '<span class="timeline-step-badge">' + esc(item.step) + '</span>' +
          '<span class="timeline-ledger">#' + esc(formatInt(item.ledger)) + '</span>' +
        '</div>' +
        '<span class="timeline-label">' + esc(item.label) + '</span>' +
        '<span class="timeline-detail">' + esc(item.detail) + '</span>' +
        '<span class="timeline-hash">' + esc(shortHash(item.hash)) + ' &nearr;</span>' +
      '</a>';
    }).join('');

    return '<section class="card section-gap">' +
      '<div class="card-header">' +
        '<div class="card-title-group">' +
          '<h2 class="card-title">Verified Clean-Clone Testnet Lifecycle</h2>' +
          '<p class="card-caption">Complete 6-transaction historical demonstration sequence on Stellar Testnet (click any transaction to open Stellar Expert)</p>' +
        '</div>' +
        verifyBadge +
      '</div>' +
      '<div class="timeline-grid">' + nodes + '</div>' +
    '</section>';
  }

  async function inspectDeposit(depositId) {
    openDrawer('Deposit Record', '<div class="empty-state">Loading deposit details...</div>');
    try {
      const res = await apiGet('/api/deposits/' + encodeURIComponent(depositId));
      const d = res.deposit;
      const html =
        '<div class="drawer-badges">' +
          statusTag(humanLabel(d.status), tagToneForStatus(d.status)) +
          statusTag(humanLabel(d.classification), tagToneForStatus(d.classification)) +
          statusTag(d.dataSource === 'HISTORICAL_TESTNET_EVIDENCE' ? 'Historical Evidence' : 'Live Record', 'tag-neutral') +
        '</div>' +
        (d.note ? '<p class="drawer-note">' + esc(d.note) + '</p>' : '') +
        '<p class="drawer-section-title">Custody &amp; Attribution</p>' +
        '<dl class="kv-list">' +
          '<dt>Deposit ID</dt><dd class="mono">' + esc(d.depositId) + '</dd>' +
          '<dt>Amount</dt><dd class="num"><strong>' + esc(formatXlm(d.amountStroops, d.assetLabel)) + '</strong> <span class="text-muted">(' + esc(formatInt(d.amountStroops)) + ' stroops)</span></dd>' +
          '<dt>Asset</dt><dd>' + esc(d.assetLabel) + '<span class="cell-sub mono">' + esc(d.sacContractId) + '</span></dd>' +
          '<dt>Classification Code</dt><dd class="mono">' + esc(d.classification) + '</dd>' +
          '<dt>Status Code</dt><dd class="mono">' + esc(d.status) + '</dd>' +
          '<dt>Customer Ref</dt><dd>' + (d.customerRef ? esc(d.customerRef) : '<span class="text-muted">Not recorded / Unattributed</span>') + '</dd>' +
          '<dt>CAP-84 W-Address</dt><dd class="mono">' + (d.wAddress ? esc(d.wAddress) : (d.classification === 'UNATTRIBUTED_NO_MUXED_ID' ? 'None (bare C-address transfer)' : '<span class="text-muted">Not recorded in historical summary</span>')) + '</dd>' +
          '<dt>Muxed ID (u64)</dt><dd class="mono">' + (d.toMuxedId ? esc(d.toMuxedId) : '<span class="text-muted">None / Not recorded</span>') + '</dd>' +
        '</dl>' +
        '<p class="drawer-section-title">On-Chain Evidence &amp; Settlement</p>' +
        '<dl class="kv-list">' +
          '<dt>Vault Contract</dt><dd class="mono">' + esc(d.vaultContractId) + '</dd>' +
          '<dt>Ledger Sequence</dt><dd class="num">#' + esc(formatInt(d.ledger)) + '</dd>' +
          '<dt>Transaction Hash</dt><dd class="mono"><a href="' + esc(d.stellarExpertUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(d.txHash) + ' &nearr;</a></dd>' +
          '<dt>Settlement Batch</dt><dd class="mono">' + (d.sweepBatchId ? esc(d.sweepBatchId) : '<span class="text-muted">Not swept (quarantined or pending)</span>') + '</dd>' +
          '<dt>Created At</dt><dd>' + esc(formatTs(d.createdAt)) + '</dd>' +
          '<dt>Updated At</dt><dd>' + esc(formatTs(d.updatedAt)) + '</dd>' +
        '</dl>';
      openDrawer('Deposit Detail', html);
    } catch (err) {
      openDrawer('Deposit Detail', '<div class="alert-strip alert-strip-danger"><p class="alert-strip-text">' + esc(err.message) + '</p></div>');
    }
  }

  async function inspectSettlement(sweepBatchId) {
    openDrawer('Settlement Batch', '<div class="empty-state">Loading settlement batch details...</div>');
    try {
      const res = await apiGet('/api/settlements/' + encodeURIComponent(sweepBatchId));
      const s = res.settlement;
      const depositsHtml = (s.deposits && s.deposits.length > 0)
        ? s.deposits.map(function (dep) {
            return '<tr><td class="mono">' + esc(dep.depositId) + '</td><td class="num align-right"><strong>' + esc(formatXlm(dep.amountStroops, s.assetLabel)) + '</strong></td></tr>';
          }).join('')
        : '<tr><td colspan="2" class="empty-state">No deposit membership rows available.</td></tr>';

      const attemptsHtml = (s.attempts && s.attempts.length > 0)
        ? s.attempts.map(function (a) {
            return '<tr>' +
              '<td>' + esc(a.phase) + '</td>' +
              '<td>' + statusTag(humanLabel(a.outcome), tagToneForStatus(a.outcome)) + '</td>' +
              '<td class="num align-right">' + esc(a.observedOnChainNonce ?? '—') + '</td>' +
              '<td class="num align-right">' + esc(a.observedChainLedger ? '#' + formatInt(a.observedChainLedger) : '—') + '</td>' +
              '<td>' + esc(formatTs(a.createdAt)) + '</td>' +
            '</tr>';
          }).join('')
        : '<tr><td colspan="5" class="empty-state">Individual RPC submission attempt rows are not stored in the historical proof summary (available in live Control-Plane mode).</td></tr>';

      const html =
        '<div class="drawer-badges">' +
          statusTag(humanLabel(s.state), tagToneForStatus(s.state)) +
          (s.isRescue ? statusTag('Out-of-Band Rescue', 'tag-warning') : statusTag('Authorized Sweep', 'tag-teal')) +
        '</div>' +
        (s.note ? '<p class="drawer-note">' + esc(s.note) + '</p>' : '') +
        '<p class="drawer-section-title">Batch Specification</p>' +
        '<dl class="kv-list">' +
          '<dt>Batch ID</dt><dd class="mono">' + esc(s.sweepBatchId) + '</dd>' +
          '<dt>Sweep Nonce</dt><dd class="num">#' + esc(s.expectedNonce ?? 'Unavailable') + '</dd>' +
          '<dt>Amount Swept</dt><dd class="num"><strong>' + esc(formatXlm(s.amountStroops, s.assetLabel)) + '</strong> <span class="text-muted">(' + esc(formatInt(s.amountStroops)) + ' stroops)</span></dd>' +
          '<dt>Asset</dt><dd>' + esc(s.assetLabel) + '</dd>' +
          '<dt>Vault Contract</dt><dd class="mono">' + esc(s.vaultContractId) + '</dd>' +
          '<dt>Treasury Destination</dt><dd class="mono">' + esc(s.destinationAddress ?? 'Allowlisted Testnet Treasury (disposable E2E run)') + '</dd>' +
          '<dt>Confirmed Ledger</dt><dd class="num">' + (s.confirmedLedger ? '#' + esc(formatInt(s.confirmedLedger)) : '<span class="text-muted">Not recorded</span>') + '</dd>' +
          '<dt>Transaction Hash</dt><dd class="mono">' + (s.txHash && s.stellarExpertUrl ? '<a href="' + esc(s.stellarExpertUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(s.txHash) + ' &nearr;</a>' : '<span class="text-muted">Pending / Not recorded</span>') + '</dd>' +
          '<dt>Fee Charged</dt><dd class="num">' + (s.feeStroops ? esc(formatInt(s.feeStroops)) + ' stroops' : '<span class="text-muted">Not recorded</span>') + '</dd>' +
          '<dt>Error Code</dt><dd>' + esc(s.errorCode ?? 'None') + '</dd>' +
        '</dl>' +
        '<p class="drawer-section-title">Included Deposits</p>' +
        '<div class="table-card-standalone"><div class="table-wrap"><table><thead><tr><th>Deposit ID</th><th class="align-right">Amount</th></tr></thead><tbody>' + depositsHtml + '</tbody></table></div></div>' +
        '<p class="drawer-section-title">Settlement Attempts</p>' +
        '<div class="table-card-standalone"><div class="table-wrap"><table><thead><tr><th>Phase</th><th>Outcome</th><th class="align-right">Nonce</th><th class="align-right">Ledger</th><th>Timestamp</th></tr></thead><tbody>' + attemptsHtml + '</tbody></table></div></div>';
      openDrawer('Settlement Batch Detail', html);
    } catch (err) {
      openDrawer('Settlement Batch Detail', '<div class="alert-strip alert-strip-danger"><p class="alert-strip-text">' + esc(err.message) + '</p></div>');
    }
  }

  async function renderOverview() {
    root.innerHTML = '<div class="empty-state">Loading W-Flow operational overview...</div>';
    try {
      const data = await apiGet('/api/overview');
      const m = data.metrics;
      const vh = data.vaultHealth;
      const rec = data.reconciliation;
      const isHistorical = data.evidenceClass === 'HISTORICAL_TESTNET_EVIDENCE';
      const scopeTag = isHistorical ? 'Historical E2E' : 'Tenant Total';

      const recentDepRows = data.recentDeposits.length
        ? data.recentDeposits.map(function (d) {
            return '<tr class="clickable" tabindex="0" data-deposit-id="' + esc(d.depositId) + '">' +
              '<td class="mono"><span class="cell-primary">' + esc(shortHash(d.depositId)) + '</span><span class="cell-sub">' + esc(d.assetLabel) + '</span></td>' +
              '<td>' + statusTag(humanLabel(d.classification), tagToneForStatus(d.classification)) + '</td>' +
              '<td>' + statusTag(humanLabel(d.status), tagToneForStatus(d.status)) + '</td>' +
              '<td class="num align-right"><span class="cell-primary">' + esc(formatXlm(d.amountStroops, d.assetLabel)) + '</span><span class="cell-sub">' + esc(formatInt(d.amountStroops)) + ' stroops</span></td>' +
              '<td class="num align-right mono">#' + esc(formatInt(d.ledger)) + '</td>' +
              '<td class="mono"><a href="' + esc(d.stellarExpertUrl) + '" target="_blank" rel="noopener noreferrer" data-stop-row="1">' + esc(shortHash(d.txHash)) + ' &nearr;</a></td>' +
              '<td class="row-chevron" aria-hidden="true">&rsaquo;</td>' +
            '</tr>';
          }).join('')
        : '<tr><td colspan="7" class="empty-state">No deposit records available.</td></tr>';

      const recentSetRows = data.recentSettlements.length
        ? data.recentSettlements.map(function (s) {
            return '<tr class="clickable" tabindex="0" data-settlement-id="' + esc(s.sweepBatchId) + '">' +
              '<td class="mono"><span class="cell-primary">' + esc(shortHash(s.sweepBatchId)) + '</span><span class="cell-sub">' + esc(s.assetLabel) + '</span></td>' +
              '<td class="num mono">Nonce #' + esc(s.expectedNonce ?? '?') + '</td>' +
              '<td>' + statusTag(humanLabel(s.state), tagToneForStatus(s.state)) + '</td>' +
              '<td class="num align-right"><span class="cell-primary">' + esc(formatXlm(s.amountStroops, s.assetLabel)) + '</span><span class="cell-sub">' + esc(formatInt(s.amountStroops)) + ' stroops</span></td>' +
              '<td class="num align-right mono">' + (s.confirmedLedger ? '#' + esc(formatInt(s.confirmedLedger)) : '—') + '</td>' +
              '<td class="mono">' + (s.txHash && s.stellarExpertUrl ? '<a href="' + esc(s.stellarExpertUrl) + '" target="_blank" rel="noopener noreferrer" data-stop-row="1">' + esc(shortHash(s.txHash)) + ' &nearr;</a>' : '<span class="text-muted">—</span>') + '</td>' +
              '<td class="row-chevron" aria-hidden="true">&rsaquo;</td>' +
            '</tr>';
          }).join('')
        : '<tr><td colspan="7" class="empty-state">No settlement batches available.</td></tr>';

      const contractUrl = vh.contractId
        ? 'https://stellar.expert/explorer/testnet/contract/' + encodeURIComponent(vh.contractId)
        : null;

      root.innerHTML =
        '<div class="page-header">' +
          '<div>' +
            '<h1 class="page-title">Operations Overview</h1>' +
            '<p class="page-subtitle">Read-only custody posture covering CAP-84 deposit attribution, quarantine isolation, nonce-ordered settlement, and reconciliation.</p>' +
          '</div>' +
        '</div>' +
        renderProvenanceStrip(data) +
        '<div class="kpi-primary-grid">' +
          '<div class="kpi-card">' +
            '<div class="kpi-head"><p class="kpi-label">Attributed Deposits</p><span class="kpi-scope">' + esc(scopeTag) + '</span></div>' +
            '<p class="kpi-value">' + (m.attributedDepositCount !== null ? esc(formatInt(m.attributedDepositCount)) : 'Unavailable') + '</p>' +
            '<p class="kpi-sub">' + (m.totalDepositedStroops !== null ? esc(formatXlm(m.totalDepositedStroops, m.assetLabel)) + ' <span class="kpi-sub-muted">(' + esc(formatInt(m.totalDepositedStroops)) + ' stroops)</span>' : 'See per-asset breakdown below') + '</p>' +
          '</div>' +
          '<div class="kpi-card">' +
            '<div class="kpi-head"><p class="kpi-label">Settled Sweep Volume</p><span class="kpi-scope">' + esc(scopeTag) + '</span></div>' +
            '<p class="kpi-value">' + (m.settledAmountStroops !== null ? esc(formatXlm(m.settledAmountStroops, m.assetLabel)) : (data.assetAggregates && data.assetAggregates.length > 1 ? 'Multi-Asset' : 'Unavailable')) + '</p>' +
            '<p class="kpi-sub">' + (m.settledBatchCount !== null ? esc(formatInt(m.settledBatchCount)) + ' confirmed sweep batches' : 'Summary unavailable') + '</p>' +
          '</div>' +
          '<div class="kpi-card">' +
            '<div class="kpi-head"><p class="kpi-label">Quarantined Deposits</p><span class="kpi-scope">Excluded from Sweeps</span></div>' +
            '<p class="kpi-value">' + (m.quarantinedDepositCount !== null ? esc(formatInt(m.quarantinedDepositCount)) : 'Unavailable') + '</p>' +
            '<p class="kpi-sub">' + (m.quarantinedAmountStroops !== null ? esc(formatXlm(m.quarantinedAmountStroops, m.assetLabel)) + ' held in vault <span class="kpi-sub-muted">(' + esc(formatInt(m.quarantinedAmountStroops)) + ' stroops)</span>' : 'See per-asset breakdown below') + '</p>' +
          '</div>' +
        '</div>' +
        '<div class="posture-grid">' +
          '<div class="posture-card">' +
            '<div class="posture-top"><span class="kpi-label">Vault Custody State</span>' + statusTag(humanLabel(vh.operationalStatus), tagToneForStatus(vh.operationalStatus)) + '</div>' +
            '<p class="posture-metric mono">' + (contractUrl ? '<a href="' + esc(contractUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(shortHash(vh.contractId)) + ' &nearr;</a>' : 'No vault configured') + '</p>' +
            '<p class="kpi-sub kpi-sub-muted">Paused on-chain: ' + esc(vh.pausedOnChain === null ? 'Unknown' : String(vh.pausedOnChain)) + '</p>' +
          '</div>' +
          '<div class="posture-card">' +
            '<div class="posture-top"><span class="kpi-label">Keeper Reconciliation</span>' + statusTag(humanLabel(rec.status), tagToneForStatus(rec.status)) + '</div>' +
            '<p class="posture-metric">&Delta; ' + (rec.deltaStroops !== null ? esc(formatInt(rec.deltaStroops)) + ' stroops' : 'Unavailable') + '</p>' +
            '<p class="kpi-sub kpi-sub-muted">' + esc(rec.note) + '</p>' +
          '</div>' +
          '<div class="posture-card">' +
            '<div class="posture-top"><span class="kpi-label">Pinned WFlowVault v1 Wasm</span>' + statusTag(humanLabel(data.liveChainVerification.contractCheck.status), tagToneForStatus(data.liveChainVerification.contractCheck.status)) + '</div>' +
            '<p class="posture-metric mono">' + esc(shortHash(vh.pinnedWasmSha256)) + '</p>' +
            '<p class="kpi-sub kpi-sub-muted">16,524 bytes · Immutable v1 contract</p>' +
          '</div>' +
        '</div>' +
        '<div class="split-analytics">' +
          renderCustodyAllocationCard(data) +
          renderPipelineCard() +
        '</div>' +
        renderProofTimelineCard(data) +
        '<section class="card card-flush section-gap">' +
          '<div class="card-header">' +
            '<div class="card-title-group">' +
              '<h2 class="card-title">Recent Deposits</h2>' +
              '<p class="card-caption">Select any row to inspect CAP-84 attribution, quarantine reason, and Stellar Expert evidence</p>' +
            '</div>' +
            '<a href="/deposits">Open Deposit Explorer &rarr;</a>' +
          '</div>' +
          '<div class="table-wrap"><table><thead><tr>' +
            '<th>Deposit</th><th>Classification</th><th>Status</th><th class="align-right">Amount</th><th class="align-right">Ledger</th><th>Transaction</th><th></th>' +
          '</tr></thead><tbody>' + recentDepRows + '</tbody></table></div>' +
        '</section>' +
        '<section class="card card-flush">' +
          '<div class="card-header">' +
            '<div class="card-title-group">' +
              '<h2 class="card-title">Recent Settlement Batches</h2>' +
              '<p class="card-caption">Monotonic nonce-ordered treasury sweeps executed by the Sweeper-only Settler</p>' +
            '</div>' +
            '<a href="/security">Settlement &amp; Security &rarr;</a>' +
          '</div>' +
          '<div class="table-wrap"><table><thead><tr>' +
            '<th>Batch</th><th>Nonce</th><th>State</th><th class="align-right">Amount</th><th class="align-right">Confirmed Ledger</th><th>Transaction</th><th></th>' +
          '</tr></thead><tbody>' + recentSetRows + '</tbody></table></div>' +
        '</section>';

      bindRowClicks();
    } catch (err) {
      root.innerHTML = '<div class="alert-strip alert-strip-danger"><div class="alert-strip-body"><p class="alert-strip-title">Failed to Load Overview</p><p class="alert-strip-text">' + esc(err.message) + '</p></div></div>';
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
            const addrCell = d.wAddress
              ? '<span class="mono">' + esc(shortHash(d.wAddress)) + '</span>'
              : (d.classification === 'UNATTRIBUTED_NO_MUXED_ID'
                  ? '<span class="text-secondary mono">Bare C-address</span>'
                  : '<span class="text-muted" title="Not recorded in historical proof summary">&mdash;</span>');
            const custCell = d.customerRef
              ? esc(d.customerRef)
              : '<span class="text-muted" title="Not recorded in historical proof summary">&mdash;</span>';
            const tsCell = d.createdAt
              ? esc(formatTs(d.createdAt))
              : '<span class="text-muted" title="Not recorded in historical proof summary">&mdash;</span>';

            return '<tr class="clickable" tabindex="0" data-deposit-id="' + esc(d.depositId) + '">' +
              '<td class="mono"><span class="cell-primary">' + esc(shortHash(d.depositId)) + '</span><span class="cell-sub">' + esc(d.assetLabel) + '</span></td>' +
              '<td>' + custCell + '</td>' +
              '<td>' + addrCell + '</td>' +
              '<td>' + statusTag(humanLabel(d.classification), tagToneForStatus(d.classification)) + '</td>' +
              '<td>' + statusTag(humanLabel(d.status), tagToneForStatus(d.status)) + '</td>' +
              '<td class="num align-right"><span class="cell-primary">' + esc(formatXlm(d.amountStroops, d.assetLabel)) + '</span><span class="cell-sub">' + esc(formatInt(d.amountStroops)) + ' stroops</span></td>' +
              '<td class="num align-right mono">#' + esc(formatInt(d.ledger)) + '</td>' +
              '<td class="mono"><a href="' + esc(d.stellarExpertUrl) + '" target="_blank" rel="noopener noreferrer" data-stop-row="1">' + esc(shortHash(d.txHash)) + ' &nearr;</a></td>' +
              '<td class="num">' + tsCell + '</td>' +
              '<td class="row-chevron" aria-hidden="true">&rsaquo;</td>' +
            '</tr>';
          }).join('')
        : '<tr><td colspan="10" class="empty-state">No deposits match the selected filters.</td></tr>';

      root.innerHTML =
        '<div class="page-header">' +
          '<div>' +
            '<h1 class="page-title">Deposit Explorer</h1>' +
            '<p class="page-subtitle">Inspect attributed CAP-84 deposits and quarantined bare transfers. Select any row to open full audit evidence.</p>' +
          '</div>' +
        '</div>' +
        renderProvenanceStrip(data) +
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
            '<option value="10"' + (state.depositsLimit === 10 ? ' selected' : '') + '>10 rows</option>' +
            '<option value="20"' + (state.depositsLimit === 20 ? ' selected' : '') + '>20 rows</option>' +
            '<option value="50"' + (state.depositsLimit === 50 ? ' selected' : '') + '>50 rows</option>' +
          '</select></div>' +
          '<button type="button" class="btn" id="filter-reset">Reset Filters</button>' +
        '</div>' +
        '<div class="table-card-standalone"><div class="table-wrap"><table><thead><tr>' +
          '<th>Deposit</th><th>Customer Ref</th><th>W-Address</th><th>Classification</th><th>Status</th><th class="align-right">Amount</th><th class="align-right">Ledger</th><th>Tx Hash</th><th>Timestamp</th><th></th>' +
        '</tr></thead><tbody>' + rows + '</tbody></table></div></div>' +
        '<div class="pagination-bar">' +
          '<span class="pagination-meta">Showing ' + esc(data.items.length) + ' record(s) · Bounded page limit: ' + esc(data.limit) + '</span>' +
          '<div class="pagination-actions">' +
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
      root.innerHTML = '<div class="alert-strip alert-strip-danger"><div class="alert-strip-body"><p class="alert-strip-title">Failed to Load Deposits</p><p class="alert-strip-text">' + esc(err.message) + '</p></div></div>';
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
            return '<tr class="clickable" tabindex="0" data-settlement-id="' + esc(s.sweepBatchId) + '">' +
              '<td class="mono"><span class="cell-primary">' + esc(shortHash(s.sweepBatchId)) + '</span></td>' +
              '<td class="num mono">Nonce #' + esc(s.expectedNonce ?? '?') + '</td>' +
              '<td>' + statusTag(humanLabel(s.state), tagToneForStatus(s.state)) + '</td>' +
              '<td>' + (s.isRescue ? statusTag('Rescue', 'tag-warning') : statusTag('Sweep', 'tag-neutral')) + '</td>' +
              '<td class="num align-right"><span class="cell-primary">' + esc(formatXlm(s.amountStroops, s.assetLabel)) + '</span><span class="cell-sub">' + esc(formatInt(s.amountStroops)) + ' stroops</span></td>' +
              '<td class="num align-right mono">' + (s.confirmedLedger ? '#' + esc(formatInt(s.confirmedLedger)) : '—') + '</td>' +
              '<td class="mono">' + (s.txHash && s.stellarExpertUrl ? '<a href="' + esc(s.stellarExpertUrl) + '" target="_blank" rel="noopener noreferrer" data-stop-row="1">' + esc(shortHash(s.txHash)) + ' &nearr;</a>' : '<span class="text-muted">—</span>') + '</td>' +
              '<td class="row-chevron" aria-hidden="true">&rsaquo;</td>' +
            '</tr>';
          }).join('')
        : '<tr><td colspan="8" class="empty-state">No settlement batches available.</td></tr>';

      const quarantineRows = data.quarantinedDeposits.length
        ? data.quarantinedDeposits.map(function (d) {
            return '<tr class="clickable" tabindex="0" data-deposit-id="' + esc(d.depositId) + '">' +
              '<td class="mono"><span class="cell-primary">' + esc(shortHash(d.depositId)) + '</span></td>' +
              '<td>' + statusTag(humanLabel(d.classification), tagToneForStatus(d.classification)) + '</td>' +
              '<td>' + statusTag(humanLabel(d.status), tagToneForStatus(d.status)) + '</td>' +
              '<td class="num align-right"><span class="cell-primary">' + esc(formatXlm(d.amountStroops, d.assetLabel)) + '</span><span class="cell-sub">' + esc(formatInt(d.amountStroops)) + ' stroops</span></td>' +
              '<td class="num align-right mono">#' + esc(formatInt(d.ledger)) + '</td>' +
              '<td class="mono"><a href="' + esc(d.stellarExpertUrl) + '" target="_blank" rel="noopener noreferrer" data-stop-row="1">' + esc(shortHash(d.txHash)) + ' &nearr;</a></td>' +
              '<td class="row-chevron" aria-hidden="true">&rsaquo;</td>' +
            '</tr>';
          }).join('')
        : '<tr><td colspan="7" class="empty-state">No quarantined deposits recorded.</td></tr>';

      const boundaryRows = data.securityBoundaries.map(function (b) {
        const zeroKey = /^None\\b/i.test(b.signingAuthority);
        const authTag = zeroKey
          ? statusTag('Zero Signing Keys', 'tag-success')
          : /Sweeper role only/i.test(b.signingAuthority)
            ? statusTag('Sweeper-Only Key', 'tag-warning')
            : statusTag('On-Chain Roles', 'tag-neutral');
        return '<tr>' +
          '<td class="mono"><span class="cell-primary">' + esc(b.component) + '</span></td>' +
          '<td>' + esc(b.role) + '</td>' +
          '<td>' + authTag + '<span class="cell-sub">' + esc(b.signingAuthority) + '</span></td>' +
          '<td class="text-secondary">' + esc(b.boundaryNote) + '</td>' +
        '</tr>';
      }).join('');

      const histRows = data.historicalDeployments.map(function (h) {
        return '<tr>' +
          '<td><span class="cell-primary">' + esc(h.label) + '</span></td>' +
          '<td class="mono"><a href="' + esc(h.stellarExpertUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(h.contractId) + ' &nearr;</a></td>' +
          '<td class="text-secondary">' + esc(h.note) + '</td>' +
        '</tr>';
      }).join('');

      root.innerHTML =
        '<div class="page-header">' +
          '<div>' +
            '<h1 class="page-title">Settlement &amp; Security</h1>' +
            '<p class="page-subtitle">Read-only verification of sweep nonce progression, reconciliation integrity, quarantine isolation, and signing-key boundaries.</p>' +
          '</div>' +
          statusTag('Read-Only · No Signing Controls', 'tag-neutral') +
        '</div>' +
        renderProvenanceStrip(data) +
        '<div class="posture-grid">' +
          '<div class="posture-card">' +
            '<div class="posture-top"><span class="kpi-label">Vault Operational Status</span>' + statusTag(humanLabel(vh.operationalStatus), tagToneForStatus(vh.operationalStatus)) + '</div>' +
            '<p class="posture-metric">Paused: ' + esc(vh.pausedOnChain === null ? 'Unknown' : String(vh.pausedOnChain)) + '</p>' +
            '<p class="kpi-sub kpi-sub-muted">Halt reason: ' + esc(vh.haltReason ?? 'None') + '</p>' +
          '</div>' +
          '<div class="posture-card">' +
            '<div class="posture-top"><span class="kpi-label">Reconciliation Integrity</span>' + statusTag(humanLabel(rec.status), tagToneForStatus(rec.status)) + '</div>' +
            '<p class="posture-metric">&Delta; ' + (rec.deltaStroops !== null ? esc(formatInt(rec.deltaStroops)) + ' stroops' : 'Unavailable') + '</p>' +
            '<p class="kpi-sub kpi-sub-muted">' + esc(rec.note) + '</p>' +
          '</div>' +
          '<div class="posture-card">' +
            '<div class="posture-top"><span class="kpi-label">Keeper On-Chain Authority</span>' + statusTag('Zero Signing Keys', 'tag-success') + '</div>' +
            '<p class="posture-metric">Off-Chain Halts Only</p>' +
            '<p class="kpi-sub kpi-sub-muted">Keeper halts PostgreSQL processing only. On-chain pause(), unpause(), rescue_token(), and TTL bumps remain separate out-of-band governance actions.</p>' +
          '</div>' +
        '</div>' +
        '<section class="card card-flush section-gap">' +
          '<div class="card-header">' +
            '<div class="card-title-group">' +
              '<h2 class="card-title">Settlement Batches &amp; Sweep Nonce Progression</h2>' +
              '<p class="card-caption">Select any batch to inspect included deposits and RPC attempt history</p>' +
            '</div>' +
          '</div>' +
          '<div class="table-wrap"><table><thead><tr>' +
            '<th>Batch ID</th><th>Nonce</th><th>State</th><th>Type</th><th class="align-right">Amount</th><th class="align-right">Confirmed Ledger</th><th>Treasury Tx</th><th></th>' +
          '</tr></thead><tbody>' + batchRows + '</tbody></table></div>' +
        '</section>' +
        '<section class="card card-flush section-gap">' +
          '<div class="card-header">' +
            '<div class="card-title-group">' +
              '<h2 class="card-title">Quarantined Deposits</h2>' +
              '<p class="card-caption">Unattributed funds isolated out of treasury settlement batches</p>' +
            '</div>' +
            statusTag('Excluded from Automated Sweeps', 'tag-warning') +
          '</div>' +
          '<p class="card-prose">Bare transfers sent directly to the vault C-address (without a CAP-84 muxed ID) or to unknown/disabled IDs are quarantined fail-closed by the Indexer so unattributed funds are never swept into treasury batches.</p>' +
          '<div class="table-wrap"><table><thead><tr>' +
            '<th>Deposit ID</th><th>Classification</th><th>Status</th><th class="align-right">Amount</th><th class="align-right">Ledger</th><th>Tx Hash</th><th></th>' +
          '</tr></thead><tbody>' + quarantineRows + '</tbody></table></div>' +
        '</section>' +
        '<section class="card card-flush section-gap">' +
          '<div class="card-header">' +
            '<div class="card-title-group">' +
              '<h2 class="card-title">Security Boundaries &amp; Key Isolation</h2>' +
              '<p class="card-caption">Strict privilege separation enforced across all W-Flow services</p>' +
            '</div>' +
          '</div>' +
          '<div class="table-wrap"><table><thead><tr>' +
            '<th>Component</th><th>Role</th><th>Signing Authority</th><th>Boundary Guarantee</th>' +
          '</tr></thead><tbody>' + boundaryRows + '</tbody></table></div>' +
        '</section>' +
        '<section class="card card-flush section-gap">' +
          '<div class="card-header">' +
            '<div class="card-title-group">' +
              '<h2 class="card-title">Verified Testnet Contract Deployments</h2>' +
              '<p class="card-caption">Immutable WFlowVault v1 deployments matching pinned Wasm SHA-256</p>' +
            '</div>' +
          '</div>' +
          '<div class="table-wrap"><table><thead><tr>' +
            '<th>Deployment</th><th>Contract ID (Stellar Expert)</th><th>Notes</th>' +
          '</tr></thead><tbody>' + histRows + '</tbody></table></div>' +
        '</section>' +
        '<section class="card">' +
          '<div class="card-header">' +
            '<div class="card-title-group">' +
              '<h2 class="card-title">Status &amp; Terminology Reference</h2>' +
              '<p class="card-caption">Exact definitions of operational states used across W-Flow</p>' +
            '</div>' +
          '</div>' +
          '<div class="glossary-grid">' +
            '<div class="glossary-item"><h4>ATTRIBUTED / SWEPT</h4><p>A CAP-84 deposit matched to an active W-address muxed ID and swept to the allowlisted treasury by the Sweeper-only Settler.</p></div>' +
            '<div class="glossary-item"><h4>QUARANTINED</h4><p>A bare or unattributed deposit isolated by the Indexer. Quarantined funds remain in the vault and are never auto-swept.</p></div>' +
            '<div class="glossary-item"><h4>CONFIRMED (Batch)</h4><p>A settlement sweep transaction finalized on Stellar Testnet and matched to its on-chain <code>wflow_sweep</code> event and nonce.</p></div>' +
            '<div class="glossary-item"><h4>MATCH (&Delta; 0)</h4><p>Keeper reconciliation confirmed on-chain vault balance equals expected indexed deposits minus swept and rescued totals.</p></div>' +
            '<div class="glossary-item"><h4>HALTED (Off-Chain)</h4><p>PostgreSQL operational halt triggered by Keeper on drift, Wasm mismatch, or out-of-band rescue. Distinct from on-chain <code>pause()</code>.</p></div>' +
            '<div class="glossary-item"><h4>UNAVAILABLE</h4><p>Live RPC, Horizon, or Control-Plane could not be reached. W-Flow fails closed and never displays VERIFIED when data is unavailable.</p></div>' +
          '</div>' +
        '</section>';

      bindRowClicks();
    } catch (err) {
      root.innerHTML = '<div class="alert-strip alert-strip-danger"><div class="alert-strip-body"><p class="alert-strip-title">Failed to Load Settlement &amp; Security</p><p class="alert-strip-text">' + esc(err.message) + '</p></div></div>';
    }
  }

  function bindRowClicks() {
    document.querySelectorAll('tr[data-deposit-id]').forEach(function (tr) {
      const open = function () {
        const id = tr.getAttribute('data-deposit-id');
        if (id) void inspectDeposit(id);
      };
      tr.addEventListener('click', function (ev) {
        if (ev.target && ev.target.closest && ev.target.closest('[data-stop-row]')) return;
        open();
      });
      tr.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          open();
        }
      });
    });
    document.querySelectorAll('tr[data-settlement-id]').forEach(function (tr) {
      const open = function () {
        const id = tr.getAttribute('data-settlement-id');
        if (id) void inspectSettlement(id);
      };
      tr.addEventListener('click', function (ev) {
        if (ev.target && ev.target.closest && ev.target.closest('[data-stop-row]')) return;
        open();
      });
      tr.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          open();
        }
      });
    });
  }

  function loadCurrentRoute() {
    if (route === '/deposits') return renderDeposits();
    if (route === '/security') return renderSecurity();
    return renderOverview();
  }

  refreshBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      void loadCurrentRoute();
    });
  });

  void loadCurrentRoute();
})();
`;

export function renderOpsConsoleHtml(activeRoute: ConsoleRoute, mode: OpsConsoleMode): string {
  const modeLabel = mode === 'proof' ? 'TESTNET PROOF MODE' : 'LIVE READ-ONLY BFF';
  const modeTone = mode === 'proof' ? 'tag-neutral' : 'tag-teal';
  const routeTitle =
    activeRoute === '/deposits'
      ? 'Deposit Explorer'
      : activeRoute === '/security'
        ? 'Settlement & Security'
        : 'Overview';

  const navClass = (r: ConsoleRoute): string => (r === activeRoute ? 'nav-link active' : 'nav-link');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>W-Flow Operations Console — ${routeTitle}</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="stylesheet" href="/assets/styles.css" />
</head>
<body data-route="${activeRoute}" data-mode="${mode}">
  <div class="app-shell">
    <aside class="sidebar">
      <div class="sidebar-top">
        <div class="sidebar-brand-row">
          <a class="brand-link" href="/" aria-label="W-Flow Operations Console home">
            <img class="brand-lockup-img" src="/assets/logo-horizontal.svg" alt="W-FLOW" width="158" height="36" />
            <span class="brand-mobile">
              <img class="brand-mark" src="/assets/logo-symbol.svg" alt="W-Flow logo" width="28" height="28" />
              <span>
                <span class="brand-mobile-title">W-FLOW</span>
                <span class="brand-mobile-sub">Operations Console</span>
              </span>
            </span>
          </a>
          <div class="mobile-bar-actions">
            <span class="status-tag ${modeTone}"><span class="status-dot" aria-hidden="true"></span>${mode === 'proof' ? 'PROOF' : 'LIVE'}</span>
            <button type="button" class="btn" data-refresh-btn="1">Refresh</button>
          </div>
        </div>

        <div>
          <p class="nav-section-label">Operations</p>
          <nav class="nav-links" aria-label="Primary navigation">
            <a class="${navClass('/')}" href="/">
              <svg class="nav-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="2" y="2" width="5" height="5" rx="1" /><rect x="9" y="2" width="5" height="5" rx="1" /><rect x="2" y="9" width="5" height="5" rx="1" /><rect x="9" y="9" width="5" height="5" rx="1" /></svg>
              <span>Overview</span>
            </a>
            <a class="${navClass('/deposits')}" href="/deposits">
              <svg class="nav-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h7" stroke-linecap="round" /></svg>
              <span>Deposit Explorer</span>
            </a>
            <a class="${navClass('/security')}" href="/security">
              <svg class="nav-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M8 1.8L13.2 4v3.8c0 3.1-2.2 5.4-5.2 6.4-3-1-5.2-3.3-5.2-6.4V4L8 1.8z" stroke-linejoin="round" /><path d="M5.8 8.1l1.5 1.5 3-3.1" stroke-linecap="round" stroke-linejoin="round" /></svg>
              <span>Settlement &amp; Security</span>
            </a>
          </nav>
        </div>
      </div>

      <div class="rail-footer">
        <div class="rail-meta-row">
          <span class="rail-meta-key">Network</span>
          <span class="rail-meta-val">Stellar Testnet</span>
        </div>
        <div class="rail-meta-row">
          <span class="rail-meta-key">Access</span>
          <span class="rail-meta-val">READ-ONLY</span>
        </div>
        <div class="rail-meta-row">
          <span class="rail-meta-key">Mode</span>
          <span class="rail-meta-val">${mode === 'proof' ? 'Sanitized Proof' : 'Control-Plane BFF'}</span>
        </div>
        <p class="rail-disclaimer">W-Flow Operations Console — Testnet demonstration only. Zero signing keys. Not independently audited and not Mainnet-ready.</p>
      </div>
    </aside>

    <div class="workspace">
      <header class="context-bar">
        <div class="context-bar-left">
          <span class="context-crumb">W-Flow Operations Console</span>
          <span class="context-sep" aria-hidden="true">/</span>
          <span class="context-route-name">${routeTitle}</span>
        </div>
        <div class="context-bar-right">
          <span class="status-tag ${modeTone}"><span class="status-dot" aria-hidden="true"></span>${modeLabel}</span>
          <span class="status-tag tag-neutral">READ-ONLY</span>
          <button type="button" class="btn" id="refresh-btn" data-refresh-btn="1">
            <svg class="btn-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.3-3.6" stroke-linecap="round" /><path d="M13.5 2.5v2.6h-2.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
            <span>Refresh</span>
          </button>
        </div>
      </header>

      <main class="container" id="app-root">
        <div class="empty-state">Initializing W-Flow Operations Console...</div>
      </main>

      <footer class="footer">
        <span>W-Flow — Deposit infrastructure for Stellar smart accounts (Apache-2.0). Stellar provides native CAP-84; W-Flow adds custody, indexing, quarantine, settlement, reconciliation, and monitoring.</span>
        <span>Testnet demonstration only &middot; Not independently audited &middot; Not Mainnet-ready</span>
      </footer>
    </div>
  </div>

  <div class="drawer-backdrop" id="drawer-backdrop" role="dialog" aria-modal="true" aria-labelledby="drawer-title">
    <aside class="drawer">
      <div class="drawer-header">
        <h3 class="card-title" id="drawer-title">Record Detail</h3>
        <button type="button" class="btn" id="drawer-close">Close</button>
      </div>
      <div id="drawer-body"></div>
    </aside>
  </div>

  <script src="/assets/app.js" defer></script>
</body>
</html>
`;
}
