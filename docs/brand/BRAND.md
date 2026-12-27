# W-Flow Brand Specification

**W-Flow — Deposit infrastructure for Stellar smart accounts.**

## 1. Logo Concept

The W-Flow emblem is an original geometric **W** formed by connected flow paths representing:
- **Left node (Signal Mint):** Incoming CAP-84 `W`-address deposit attribution.
- **Center custody node (Ledger Gold):** Immutable `WFlowVault` smart-contract custody and verification checkpoint.
- **Right node (Flow Teal):** Authorized, reconciled treasury settlement sweep.

The mark is deliberately geometric and institutional, completely independent of the official Stellar logo.

## 2. Logo Assets (`docs/brand/`)

| Variant | File | Console Asset Route | Usage |
|---|---|---|---|
| Primary Horizontal Lockup | `docs/brand/wflow-logo-horizontal.svg` | `/assets/logo-horizontal.svg` | Sidebar headers, documentation, presentations |
| Standalone Symbol | `docs/brand/wflow-symbol.svg` | `/assets/logo-symbol.svg` | Compact mobile headers, square avatars, badges |
| Monochrome Variant | `docs/brand/wflow-symbol-mono.svg` | — | Single-color print, watermark, or high-contrast contexts (`currentColor`) |
| Favicon | `docs/brand/favicon.svg` | `/favicon.svg` | Browser tabs and bookmarks (`32x32` optically balanced stroke weights) |

## 3. Color Palette

| Token | Name | Hex | Role |
|---|---|---|---|
| `--bg-surface` | Midnight Navy | `#101B2D` | Primary card surfaces and brand mark foundation |
| `--accent-teal` | Flow Teal | `#16C7B0` | Primary interactive accent, active states, links |
| `--accent-mint` | Signal Mint | `#65D9B2` | Verified / healthy / positive settlement highlights |
| `--accent-gold` | Ledger Gold | `#E7B65C` | Custody checkpoint node, quarantine/stale caution states |
| `--text-primary` | Cloud White | `#F1F5F9` | High-contrast primary typography on dark navy |

## 4. Typography

System font stacks only (zero external font CDNs or font dependencies, preserving strict `Content-Security-Policy: default-src 'self'`):
- **UI Sans:** `-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif`
- **Tabular / Monospace:** `ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace` with `font-variant-numeric: tabular-nums` for stroops, XLM amounts, ledgers, and nonces.

## 5. Usage Guidelines

- Maintain at least `25%` of the symbol width as clear space around the mark.
- Do not distort aspect ratio, recolor outside the palette, or pair the mark with misleading Mainnet/audited claims.
- Minimum rendered sizes: `16px` for `favicon.svg`, `28px` for `wflow-symbol.svg`, `140px` width for `wflow-logo-horizontal.svg`.
