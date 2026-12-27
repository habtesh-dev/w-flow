# W-Flow Brand Specification

**W-Flow — Deposit infrastructure for Stellar smart accounts.**

## 1. Logo Concept

The W-Flow emblem is an original, three-channel interlocking geometric **W** designed for institutional financial infrastructure:
- **Left & Center Channels (Deep Navy `#0F1B2D`):** Structured deposit ingress and immutable `WFlowVault` attribution routing, separated by precision negative-space channels.
- **Right Settlement Egress Channel (Institutional Teal `#0D827A`):** Verified, authorized treasury settlement flowing out of custody.

The mark contains zero gradients, decorative dots, arrows, coins, or blockchain clichés. Its negative-space geometry remains unmistakable in pure monochrome (`currentColor`) and at `16px` favicon scale, and is completely independent of the official Stellar logo.

## 2. Logo Assets (`docs/brand/`)

| Variant | File | Console Asset Route | Usage |
|---|---|---|---|
| Primary Horizontal Lockup | `docs/brand/wflow-logo-horizontal.svg` | `/assets/logo-horizontal.svg` | Sidebar headers, documentation, presentations |
| Standalone Symbol | `docs/brand/wflow-symbol.svg` | `/assets/logo-symbol.svg` | Compact mobile headers, square avatars, light surfaces |
| Monochrome Symbol | `docs/brand/wflow-symbol-mono.svg` | — | Single-color print, watermark, or high-contrast contexts (`currentColor`) |
| Dark Badge Symbol | `docs/brand/wflow-symbol-dark.svg` | — | Dark surfaces, app tiles, dark-mode embeds |
| Favicon | `docs/brand/favicon.svg` | `/favicon.svg` | Browser tabs and bookmarks (`32x32` high-contrast badge) |

## 3. Light Institutional Color System

| Token | Name | Hex | Role |
|---|---|---|---|
| `--bg-canvas` | Warm Alabaster | `#F6F5F1` | Primary page canvas |
| `--bg-rail` | Warm Ivory | `#FBFAF7` | Navigation sidebar foundation |
| `--bg-surface` | Crisp White | `#FFFFFF` | Elevated cards, tables, drawers |
| `--ink-primary` | Deep Navy | `#0F1B2D` | Primary typography, structural figures, logo base |
| `--accent-teal` | Institutional Teal | `#0D827A` | Selected states, links, verified settlement flow |
| `--ink-secondary` | Slate Navy | `#435268` | Secondary body copy and table metadata |
| `--ink-muted` | Muted Slate | `#64748B` | Labels, column headers, timestamps |
| `--status-success` | Deep Emerald-Teal | `#0E7466` | Verified, matched, attributed, swept states |
| `--status-warning` | Warm Ochre | `#8F520E` | Quarantined, stale, and Testnet caution states |
| `--status-danger` | Institutional Crimson | `#B42318` | Halted, failed, and unavailable states |

## 4. Typography

System font stacks only (zero external font CDNs or font dependencies, preserving strict `Content-Security-Policy: default-src 'self'`):
- **UI Sans:** `-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif`
- **Tabular / Monospace:** `ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace` with `font-variant-numeric: tabular-nums` for stroops, XLM amounts, ledgers, and nonces.

## 5. Usage Guidelines

- Maintain at least `25%` of the symbol width as clear space around the mark.
- Use Teal sparingly to communicate meaningful state (selected navigation, verified settlement, links)—never as decorative clutter.
- Do not distort aspect ratio, add glow/drop-shadows to the mark, or pair the mark with misleading Mainnet/audited claims.
- Minimum rendered sizes: `16px` for `favicon.svg`, `24px` for `wflow-symbol.svg`, `132px` width for `wflow-logo-horizontal.svg`.
