# W-Flow Phase 3 — Milestone 3E Completion Report
## Read-Only Safety Keeper Service (`apps/keeper`)

**Date:** 2026-12-20  
**Base Published Commit (`HEAD` / `origin/main`):** `d3cbe3179d1cc4fccb413048a778711952084d93`  
**Network Verified:** Stellar Testnet (`Test SDF Network ; September 2015`, `https://soroban-testnet.stellar.org`)  
**Status:** Phase 3E Keeper implemented and verified with unit, PostgreSQL `16.16` integration, and live Stellar Testnet tests.

> [!NOTE]
> Passing deterministic local, PostgreSQL `16.16`, and disposable-fund Stellar Testnet tests validates engineering behavior under controlled conditions and does **not** constitute production readiness or independent security certification.

---

## 1. Features Completed

1. **Zero-Signing-Key Configuration & Boot Guard ([`apps/keeper/src/config.ts`](../../apps/keeper/src/config.ts)):**
   - Strictly rejects `ADMIN_*`, `PAUSER_*`, `SWEEPER_*`, `*_SECRET_KEY`, `*_PRIVATE_KEY`, `MNEMONIC`, `SEED_PHRASE`, and any Stellar `S[A-Z2-7]{55}` seed in Keeper's environment (`ForbiddenKeeperEnvError`).
   - Refuses Mainnet (`Networks.PUBLIC`) and redacts RPC URLs to `protocol//host` before logging.
2. **Strictly Read-Only Multi-Provider Consensus RPC Client ([`apps/keeper/src/rpc-client.ts`](../../apps/keeper/src/rpc-client.ts)):**
   - Exposes zero transaction submission or signing APIs; queries `getHealth`, `getContractWasmHash`, `vault_info`, `vault_balance`, `total_swept`, and `total_rescued` via unsigned read-only simulations.
   - Fails closed on archival restoration preambles (`KeeperRpcArchivalError`, never masked behind another provider) and multi-provider disagreements on Wasm hash, `network_id`, roles, metadata, ledger skew, non-monotonic counters, or same-ledger accounting/pause state (`KeeperRpcDisagreementError`).
3. **Per-Vault Safety Inspector & Reconciler ([`apps/keeper/src/vault-keeper.ts`](../../apps/keeper/src/vault-keeper.ts)):**
   - Acquires a domain-separated per-vault advisory lock (`deriveVaultKeeperLockKey`) distinct from Settler, Indexer, Signer, and Migration locks.
   - Verifies live Wasm hash (`528dde1e...7ef63003`), protocol metadata, `network_id`, and Admin/Sweeper/Pauser role parity; syncs authoritative `paused_on_chain` state.
   - Detects missing, halted, backfilling, lagging, or stale indexer checkpoints and stuck in-flight or delayed settler activity, emitting structured `KeeperAlert` records and canonical `evaluateVaultEligibility` status.
   - Detects unexpected rescue activity both from indexed DB records and directly from live on-chain `total_rescued > dbRescuedOut`, halting fail-closed (`OUT_OF_BAND_RESCUE_RECONCILIATION_REQUIRED`) without spamming duplicate audit rows on repeated ticks.
   - Persists zero-drift or drift-halted `reconciliation_runs` via `recordPreflightHealthAndReconciliation` and **never automatically resumes a `HALTED` vault**.
4. **Controlled Audited Operator Recovery ([`packages/db/src/keeper-repo.ts`](../../packages/db/src/keeper-repo.ts)):**
   - Provides `recordControlledOperatorVaultResume()` requiring explicit `operatorId`, `reason`, and a verified same-vault zero-delta Wasm-matched `MATCH` reconciliation run, rejecting fail-closed if the vault is not `HALTED`, paused on-chain, has any unreconciled rescue, has an active in-flight batch, or has missing/halted indexer streams.
5. **Multi-Vault Keeper Scheduler & Lifecycle ([`apps/keeper/src/scheduler.ts`](../../apps/keeper/src/scheduler.ts), [`apps/keeper/src/main.ts`](../../apps/keeper/src/main.ts)):**
   - Bounded concurrency, per-vault overlap prevention, failure isolation, transient DB discovery retry, live `getOperationalSnapshot()`, startup migration readiness (`0003_settler_audit.sql`), and idempotent `SIGINT`/`SIGTERM` graceful drain (`npm run keeper:start`).

---

## 2. Live Stellar Testnet Verification Evidence

Executed via `npm run test:keeper:testnet` ([`apps/keeper/test/keeper.testnet.test.ts`](../../apps/keeper/test/keeper.testnet.test.ts)) using disposable Friendbot accounts strictly in memory (zero signing keys provided to Keeper):

- **Pinned `WFlowVault` v1 Wasm (3-way exact match):** `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003` (`16,524` bytes)
- **Live Testnet Vault Contract ID:** `CC5ZK7DIJZ6GNPKYREFV4PXEU5RONCF54OILOPJARNT33VAHEW6L7ST6`
- **Official Testnet Native XLM SAC:** `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`
- **Customer CAP-84 `W`-Address (`u64` muxed ID `9007199254741019` > 2^53):** `WC5ZK7DIJZ6GNPKYREFV4PXEU5RONCF54OILOPJARNT33VAHEW6L6ABAAAAAAAAADNC7G`

| Step | Action | Ledger | Transaction Hash | Verified Keeper Outcome |
|---|---|---:|---|---|
| 1 | Upload `WFlowVault` v1 Wasm | `6354024` | [`6eb68530...5e0d15c`](https://stellar.expert/explorer/testnet/tx/6eb68530e667be0fcda32dc6068c5f50c6357263b58cc04ef29be8dc85e0d15c) | `SUCCESS` (`528dde1e...7ef63003`) |
| 2 | Instantiate `WFlowVault` v1 | `6354025` | [`dcf14adb...25b27e1a`](https://stellar.expert/explorer/testnet/tx/dcf14adbf884e053a8f03bc50ede521a38248c9c6e505955a4565a6225b27e1a) | `SUCCESS` (`CC5ZK7DI...HEW6L7ST6`) |
| 3 | CAP-84 `W`-Address Deposit (`20,000,000` stroops) | `6354029` | [`d5133a9f...6e08b421`](https://stellar.expert/explorer/testnet/tx/d5133a9f4c0a5e059c6a5830b407461a86c0c9adeccd93788fcc66db6e08b421) | Indexed -> Keeper confirmed `HEALTHY` + `MATCH` (`delta=0`) |
| 4 | Out-of-Band Admin `rescue_token` (`5,000,000` stroops) | `6354031` | [`ab3360af...96a27bb8`](https://stellar.expert/explorer/testnet/tx/ab3360af4cbeec25a23716cf3c8f0471755ff73b69e62eb7be53cc6996a27bb8) | Keeper halted BEFORE indexer caught up (`ONCHAIN_RESCUE_EXCEEDS_DB`); refused auto-resume after sync; rejected resume before rescue clearance; resumed cleanly only after audited clearance + `MATCH` (`15M` bal, `5M` rescued, `delta=0`) |

---

## 3. Complete Test & Integrity Matrix

| Suite / Check | Result |
|---|---|
| `npm run typecheck` (`tsc --noEmit`) | **PASS** (0 errors) |
| `npm run build` (`tsc`) | **PASS** (0 errors) |
| `npm run test:keeper:unit` | **3/3 PASS** |
| `npm run test:keeper:integration` (PostgreSQL `16.16`) | **3/3 PASS** |
| `npm run test:keeper:testnet` (Live Stellar Testnet + PG `16.16`) | **1/1 PASS** (`92.5s`) |
| `npm run db:migrate` (PostgreSQL `16.16`) | **PASS** (`0001`, `0002`, `0003` unchanged) |
| `npm run test:db:integration` | **12/12 PASS** |
| `npm run test:indexer:integration` | **8/8 PASS** |
| `npm run test:settler:integration` | **10/10 PASS** |
| `npm run test:core` | **36/36 PASS** |
| `npm run test:db:unit` | **9/9 PASS** |
| `npm run test:indexer:unit` | **15/15 PASS** |
| `npm run test:settler:unit` | **17/17 PASS** |
| `npm run poc:smoke` & `npm test` | **PASS** (6/6) |
| `cargo fmt --all -- --check`, `cargo clippy --all-targets --locked --offline -- -D warnings`, `cargo test --locked --offline` | **PASS** (10/10) |
| Migrations `0001`–`0003` & Wasm SHA-256 | **UNCHANGED** (`528dde1e...7ef63003`, `16,524` B) |
| Secret scan across all Phase 3E files | **PASS** (`SECRET_HITS: 0`) |

---

## 4. Operational Limitations

1. **Read-Only Monitor Only (Zero Signing Keys):** Keeper never invokes on-chain `pause()`, `bump_token_accounting()`, or `bump_sweep_record()` automatically. On-chain emergency pausing and permissionless TTL bumping require separate operator/out-of-band submission workflows.
2. **Testnet Network Guard:** `loadKeeperConfig()` rejects `Networks.PUBLIC` in Phase 3E.
3. **No HTTP Status Endpoint Yet:** Actionable status is exposed via `KeeperScheduler.getOperationalSnapshot()` and structured Pino logs; HTTP API/operator control endpoints belong to Milestone 3F (not started).
