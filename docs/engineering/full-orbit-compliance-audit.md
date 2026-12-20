# W-Flow — Stellar Hacks: Full Orbit Compliance Audit

**Date:** 2026-12-20  
**Repository:** https://github.com/habtesh-dev/w-flow  
**Branch / Base Published `HEAD`:** `main` / `d3cbe3179d1cc4fccb413048a778711952084d93` (Phase 3E + compliance updates uncommitted in working tree pending commit/push approval)  
**Hackathon Window (Verified via DoraHacks):** Submissions open `2026-12-14T16:00:00Z` (`08:00 UTC-8`) through `2026-12-29T20:00:00Z` (`12:00 UTC-8`)

---

## 1. Official Requirements Audit Matrix

| Requirement | Status | Evidence & Notes |
|---|---|---|
| Public open-source repo (GitHub/GitLab/Bitbucket) + License | **PASS** | `https://github.com/habtesh-dev/w-flow`, Apache License 2.0 (`LICENSE`, `package.json:6`). Note: confirm GitHub repository visibility is set to Public before submission (local git cannot query GitHub privacy settings directly). |
| Work completed during official hackathon window | **PASS** | All 19 published commits span `2026-12-15T07:44:07Z` (`f8e8fc24`) to `2026-12-20T18:36:46Z` (`d3cbe317`) — 100% inside Dec 14–29, 2026. |
| Clear README: what it does, who it is for, how to run it | **PASS** | Updated [`README.md`](../../README.md) with positioning, **Who W-Flow Is For**, **What W-Flow Adds Beyond Native CAP-84**, Architecture, Testnet Evidence, One-Command Demo, Environment Variables, and Limitations. |
| Runs on Stellar Testnet or Mainnet | **PASS** | Verified live on Stellar Testnet (`https://soroban-testnet.stellar.org`); Mainnet (`Networks.PUBLIC`) intentionally rejected for safety. |
| Real contract IDs & transaction hashes for judge verification | **PASS** | [`README.md`](../../README.md) lists verified live Testnet contracts (`CBY4SRMJ...UOBEEV3W`, `CC5ZK7DI...HEW6L7ST6`), pinned Wasm SHA-256 (`528dde1e...7ef63003`), and direct Stellar Expert tx links, all confirmed live via Soroban RPC at ledger `6354318`. |
| Clean-clone reproducible run instructions & env vars (no secrets) | **PASS** | `.env.example` + `docker-compose.yml` + `npm run demo:testnet` reuses the already-live on-chain pinned Wasm on Testnet (`reusedOnChainWasm: true`), so judges need only Node.js + Docker (zero Rust/Stellar CLI required). |
| Single command that starts the demo | **PASS** | Added `"demo:testnet": "npm run db:migrate && npm run test:settler:testnet"` in `package.json`; executed and passed live (`112.4s`, vault `CAXBSYIY...FPBBTNPE`). |
| Entrant legal/age/sanctions/KYC/payout compliance | **UNVERIFIED** | DoraHacks rules require entrants to be >=18, outside comprehensively sanctioned regions/SDN lists, and pass organizer/SDF identity/KYC verification for prize payout. Individual participant eligibility cannot be verified from the repository and must be confirmed by the submitter directly on DoraHacks. |
| Phase 3E + compliance changes published to `origin/main` | **FAIL (Blocker until pushed)** | Phase 3E Keeper, updated `README.md`, and `demo:testnet` are currently uncommitted locally; must be committed and pushed before DoraHacks submission so judges see the updated repo. |

---

## 2. Judging Categories — Honest Assessment

### Working Product (30 pts) — Strong (All 10 Steps Directly Verified Live on Testnet)
Executed `npm run demo:testnet` live on Stellar Testnet (vault `CAXBSYIY5HAZZG2QAWF7ZE6EVQGRZ3UO3PO4XM6XIFVLL6OHFPBBTNPE`, Wasm `528dde1e...7ef63003` reused on-chain):
1. CAP-84 `W`-address derived (`WAXBSYIY...B4Y74`, `u64` customer ID `9007199254741007 > 2^53`).
2. Real Testnet SAC XLM deposit #1 (`25,000,000` stroops, `Memo.none()`, tx `011a7c33...1d2d5e7`, ledger `6354220`) + bare deposit (`5,000,000` stroops, tx `d2c957b0...8bd0be`, ledger `6354221`).
3–5. Phase 3C `StreamScheduler` ingested, decoded `to_muxed_id`, attributed `25M` (`CONFIRMED`), quarantined `5M` (`QUARANTINED`), persisted PostgreSQL checkpoints.
6–8. Phase 3D.3 `SettlementScheduler` ran zero-drift pre-flight reconciliation (`MATCH`), executed authorized `WFlowVault::sweep` (`nonce = 0`, tx `d70a0124...9efb2c0b`, ledger `6354223`), confirmed Treasury `+25,000,000` stroops, left `5,000,000` quarantined untouched.
9–10. Deposit #2 (`15M`, tx `174103f1...2754b5a8`), graceful settler shutdown while `SUBMITTED`, restart & confirmation (`nonce = 1`, tx `76a3277e...1dfd3ee4`, ledger `6354228`, Treasury `+40,000,000` stroops total, `sweep_nonce = 2`, 0 duplicate batches, 0 signed XDR in DB).

### Innovation (25 pts) — Accurate & Differentiated
- **Native Stellar Protocol 30 / CAP-84:** Provides `W`-address StrKey encoding and `to_muxed_id` in SAC transfer events.
- **What W-Flow Adds:** End-to-end open-source custody and operational reliability around CAP-84 — immutable role-separated `WFlowVault` v1 with fixed-window limits and `SweepNonce` + `UsedSweepId` replay protection, atomic PostgreSQL attribution/quarantine, recovery-first settlement with independent raw-XDR signer validation, and a strictly read-only consensus Keeper.
- **Standard Infrastructure:** PostgreSQL advisory locks, Zod validation, Pino logging, and JSON-RPC failover are standard engineering practices applied rigorously rather than novel inventions.

### Market Fit (25 pts) — Clear Hypothesis, Zero External Validation Yet
- **Verified Ecosystem Problem:** Classic Stellar memo routing suffers from missing/malformed customer memos; Soroban smart accounts / CAP-84 eliminate memos but still leave fintechs, exchanges, and wallets needing safe vault sweeps, quarantine handling, and crash-safe reconciliation.
- **Reasonable Market Hypothesis:** Stellar fintechs, payment rails, and Soroban smart-account teams can reuse W-Flow instead of building bespoke custody/sweeper pipelines.
- **Actual External Validation:** **None yet.** No user interviews, customer pilots, or partnerships exist. *Smallest realistic validation action:* share the repo + `npm run demo:testnet` with 2–3 Stellar ecosystem wallet/anchor engineers in Stellar Discord / Dev channels and capture concrete feedback on token/destination ergonomics and API shape before Milestone 3F.

### Code Quality (20 pts) — Strong (Freshly Executed Checks)
| Command | Result |
|---|---|
| `npm run typecheck` & `npm run build` | **PASS** (0 errors) |
| `npm run test:core` | **36/36 PASS** |
| `npm run test:db:unit` / `test:db:integration` | **9/9 PASS** / **12/12 PASS** |
| `npm run test:indexer:unit` / `test:indexer:integration` | **15/15 PASS** / **8/8 PASS** |
| `npm run test:settler:unit` / `test:settler:integration` | **17/17 PASS** / **10/10 PASS** |
| `npm run test:keeper:unit` / `test:keeper:integration` | **3/3 PASS** / **3/3 PASS** |
| `npm run demo:testnet` (live Stellar Testnet) | **PASS** (`112.4s`, `reusedOnChainWasm: true`) |
| `npm run poc:smoke` & `npm test` | **PASS** (6/6) |
| `cargo fmt --check`, `cargo clippy -D warnings`, `cargo test` | **PASS** (10/10) |
| Migrations `0001`–`0003` & Wasm SHA-256 (`528dde1e...7ef63003`) | **UNCHANGED** |
| Secret scan across all modified/untracked files | **PASS** (`SECRET_HITS: 0`) |

---

## 3. Minimal Compliance Changes Made

1. [`README.md`](../../README.md) — Added judge-facing **Who W-Flow Is For**, **What W-Flow Adds Beyond Native CAP-84**, **Verified Stellar Testnet Deployment** (with verified Stellar Expert links), **How to Run the Demo** (`npm run demo:testnet`), **Environment Variables**, and **Security Boundaries & Current Limitations** (no internal audit dumps).
2. [`package.json`](../../package.json) — Added `"demo:testnet": "npm run db:migrate && npm run test:settler:testnet"` (1 line, zero new dependencies).
3. [`apps/settler/test/settler.testnet.test.ts`](../../apps/settler/test/settler.testnet.test.ts) — Reuses the already-live on-chain pinned Wasm (`528dde1e...7ef63003`) via `getLedgerEntries(contractCode)` when present so a clean clone without Rust/Stellar CLI can execute `npm run demo:testnet` cleanly.

---

## 4. Remaining Blockers Before DoraHacks Submission

1. **Commit & push** the verified Phase 3E + compliance changes to `origin/main` (requires user approval).
2. **Verify GitHub visibility** is Public on `https://github.com/habtesh-dev/w-flow`.
3. **Confirm personal eligibility** (age, non-sanctioned jurisdiction, KYC readiness) on DoraHacks directly.
4. *(Optional, non-blocking)* Note that `apps/keeper/test/keeper.testnet.test.ts` still reads local `target/.../wflow_vault.wasm`; adding the same on-chain Wasm reuse pattern there (if approved) would let clean clones run `test:keeper:testnet` without Rust as well.
