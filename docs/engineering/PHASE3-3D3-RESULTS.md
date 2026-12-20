# W-Flow Phase 3 — Sub-Milestone 3D.3 Completion Report
## Multi-Vault Settlement Scheduler, Service Lifecycle & Live Stellar Testnet E2E

**Date:** 2026-12-20  
**Base Published Commit (`HEAD` / `origin/main`):** `aff37554c348240fa9c716edd64e5fbf461b7ab7`  
**Network Verified:** Stellar Testnet (`Test SDF Network ; September 2015`, `https://soroban-testnet.stellar.org`)  
**Status:** Operational settlement service completed and verified with deterministic unit, PostgreSQL `16.16` integration, and live Stellar Testnet E2E tests.

> [!NOTE]
> Passing deterministic local, PostgreSQL `16.16`, and Stellar Testnet E2E tests validates engineering behavior under controlled disposable-fund Testnet conditions. This report does **not** claim production readiness, independent third-party security certification, or exactly-once blockchain transaction delivery.

---

## 1. Features Completed

1. **Multi-Vault Settlement Scheduler ([`apps/settler/src/scheduler.ts`](../../apps/settler/src/scheduler.ts)):**
   - Discovers configured vaults via `listSettlementVaults()` (`ACTIVE`, `PAUSED`, and `HALTED`) so recovery-first (`findActiveSweepBatchForVault`) always runs for vaults with active in-flight batches while non-`ACTIVE` vaults remain blocked from creating new sweeps.
   - Prevents same-vault overlap both in-process (`inFlightVaultIds`) and cross-process via `runVaultSettlementCycle()`'s PostgreSQL advisory lock ordering (`vault lock -> signer lock`).
   - Enforces bounded concurrency (`SETTLER_MAX_CONCURRENT_VAULTS`, default `2`) and configurable non-overlapping polling (`SETTLER_POLL_INTERVAL_MS`, default `5000`).
   - Isolates per-vault exceptions and classifies transient PostgreSQL discovery errors (`classifySettlerDiscoveryError`) so one failing vault or transient DB outage never halts sibling vaults or kills the scheduler.
2. **Process Entrypoint & Graceful Lifecycle ([`apps/settler/src/main.ts`](../../apps/settler/src/main.ts)):**
   - Exports composable `startSettlerService()` + `verifySettlerDatabaseReadiness()` and runs directly via `npm run settler:start`.
   - Validates configuration, Sweeper-only privileged-key guards, Mainnet refusal, `SWEEPER_SECRET_KEY` isolation, PostgreSQL connectivity, and required migration `0003_settler_audit.sql` strictly before starting polling.
   - Handles `SIGINT` and `SIGTERM` idempotently: stops accepting new cycles immediately, drains in-flight vault cycles within `SETTLER_SHUTDOWN_TIMEOUT_MS` (default `30000`), closes PostgreSQL resources safely, removes signal listeners, and preserves durable write-ahead batch state (`SUBMITTING`/`SUBMITTED`/`RECONCILIATION_REQUIRED`) if a drain times out (`exitCode = 1`) so restart recovery reconciles without double-sweeping.
3. **Configuration, Scripts & Repository Hygiene:**
   - Extended [`apps/settler/src/config.ts`](../../apps/settler/src/config.ts) and [`.env.example`](../../.env.example) with bounded scheduler/shutdown settings (zero real secrets).
   - Added `settler:start` and `test:settler:testnet` scripts in [`package.json`](../../package.json) (zero new dependencies).
   - Added concise user-facing [`README.md`](../../README.md) with no embedded audit logs, security reviews, or pitch material, and placed this engineering report under `docs/engineering/`.

---

## 2. Live Stellar Testnet End-to-End Evidence

Executed via `npm run test:settler:testnet` ([`apps/settler/test/settler.testnet.test.ts`](../../apps/settler/test/settler.testnet.test.ts)) against live Stellar Testnet (`https://soroban-testnet.stellar.org`) and PostgreSQL `16.16` using disposable Friendbot accounts strictly in memory.

### Verified On-Chain Identity
- **Pinned `WFlowVault` v1 Wasm (exact 3-way match: local file, manifest, live `ContractInstance`):** `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003` (`16,524` bytes)
- **Live Testnet `WFlowVault` Contract ID:** `CBY4SRMJIDYBQT52DPHST4IKSJQIUBB2KY4YLHWEGJN4HC2BUOBEEV3W`
- **Official Testnet Native XLM SAC:** `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`
- **Treasury Address:** `GCTZ7J43DXJ5CH5KR4QCBCVJA54SGCHUWEQYFCPNFDH7PG24NL7JL6YI`
- **Sweeper Address:** `GBUFM54ZAKWJME5DRE6ALABRYIFFFXFRMUIPRKJHOGXL5FX5E3J4EFDM`
- **Customer CAP-84 `u64` Muxed ID (`> 2^53`):** `9007199254741007`
- **Customer CAP-84 `W`-Address:** `WBY4SRMJIDYBQT52DPHST4IKSJQIUBB2KY4YLHWEGJN4HC2BUOBEEABAAAAAAAAAB6RMS`

### Verified Live Testnet Transactions

| Step | Action | Ledger | Transaction Hash | Verified Outcome |
|---|---|---:|---|---|
| 1 | Upload `WFlowVault` v1 Wasm | `6353436` | [`c154b2ba...15028233a`](https://stellar.expert/explorer/testnet/tx/c154b2ba4f7056158a58165519e9724ba8a56bb87eafec96bf9950a15028233a) | `SUCCESS` (`528dde1e...7ef63003`, `16,524` B) |
| 2 | Instantiate `WFlowVault` v1 | `6353437` | [`4dbf4198...a0eaaf8b`](https://stellar.expert/explorer/testnet/tx/4dbf419817db272f7a2dac59525457fec7ef4ada39066e553fae6224a0eaaf8b) | `SUCCESS` (`CBY4SRMJ...UOBEEV3W`) |
| 3 | `set_token_config` (XLM SAC) | `6353438` | [`5b0bac14...721f3c70c`](https://stellar.expert/explorer/testnet/tx/5b0bac14fbea6b8eed8a3ad2d900b2df67584ac88d422ce3bf7d379721f3c70c) | `SUCCESS` |
| 4 | `set_destination` (Treasury) | `6353439` | [`83f59e3b...c25a7be06`](https://stellar.expert/explorer/testnet/tx/83f59e3b8035e697e43a2b7c8ebe6076211d0be474e65f8b2f5a813c25a7be06) | `SUCCESS` |
| 5 | CAP-84 `W`-Address Deposit #1 (`Memo.none()`) | `6353440` | [`255c5e43...cb558d240`](https://stellar.expert/explorer/testnet/tx/255c5e4375aa641d44bc255d7cf2b9570e62c363edbf9d899bd44e6cb558d240) | `25,000,000` stroops -> `ATTRIBUTED / CONFIRMED` (`to_muxed_id=9007199254741007`) |
| 6 | Bare Deposit (`Memo.none()`) | `6353442` | [`60b3cb9e...654d33aa`](https://stellar.expert/explorer/testnet/tx/60b3cb9e1e8dad12bd8610b2d607ba9c2bf3c544a7514cb7a1bdb8ca654d33aa) | `5,000,000` stroops -> `QUARANTINED` (never swept) |
| 7 | **Scheduler Authorized Sweep #1 (`nonce=0`)** | `6353447` | [`656a3acd...2ae68622`](https://stellar.expert/explorer/testnet/tx/656a3acd5ce29887252c4acfaca101956b28c0a523b812ce27c780be2ae68622) | `25,000,000` stroops -> `CONFIRMED` (`wflow_sweep` event `0027287847081971712-0000000001`, `sweep_id=218109c5...ea1c2697`) |
| 8 | CAP-84 `W`-Address Deposit #2 (`Memo.none()`) | `6353451` | [`dd9db39a...c2566e05e`](https://stellar.expert/explorer/testnet/tx/dd9db39aac97cb6be85fd74fadce15fb362274bcfd3430fa0608ce6c2566e05e) | `15,000,000` stroops -> `ATTRIBUTED / CONFIRMED` |
| 9 | **Restart-Verified Sweep #2 (`nonce=1`)** | `6353454` | [`d39062b3...79568614`](https://stellar.expert/explorer/testnet/tx/d39062b3eb463873d2abbc5e44f4f297c710f20e9e4ab52c92461aff79568614) | `15,000,000` stroops -> `SUBMITTED` before shutdown, `CONFIRMED` across restart (`wflow_sweep` event `0027287877146714112-0000000001`, `sweep_id=be600ab3...cb2b9739`, 0 duplicate batches) |

### Verified Balances, Accounting & Checkpoints
- **Treasury XLM SAC Balance:** `100,000,000,000` -> `100,025,000,000` (`+25,000,000`) -> `100,040,000,000` (**`+40,000,000` stroops = `+4.0 XLM` exact**)
- **Vault Final State:** `vault_balance = 5,000,000` (exact quarantined bare deposit untouched), `total_swept = 40,000,000`, `sweep_nonce = 2`
- **Database State:** `2` `CONFIRMED` `sweep_batches`, `2` `SWEPT` + `1` `QUARANTINED` `deposits`, latest `reconciliation_runs` = `MATCH` (`delta_stroops = 0`), `indexer_checkpoints` = `SAC_TOKEN` (`RUNNING`, `6353454`) & `VAULT_CONTRACT` (`RUNNING`, `6353454`), zero signed XDR or secret keys persisted.
- **Operational Observation:** Initial Soroban persistent storage rent for creating a brand-new `UsedSweepId` entry with 1-year TTL extension on Testnet required `15,530,197` stroops (`~1.55 XLM`); the settler's fee-cap guard (`SETTLER_MAX_FEE_STROOPS`) caught a `2,000,000` stroops cap cleanly before signing (`ABORTED_PRE_SIGN`), and succeeded cleanly once raised to `30,000,000` stroops (`3.0 XLM`).

---

## 3. Complete Verification Matrix

| Suite / Check | Result |
|---|---|
| `npm run typecheck` (`tsc --noEmit`) | **PASS** (0 errors) |
| `npm run build` (`tsc`) | **PASS** (0 errors) |
| `npm run test:settler:unit` | **17/17 PASS** (`config-signer`, `tx-builder-rpc`, `scheduler` incl. overlap, concurrency, isolation, shutdown/timeout, startup failures) |
| `npm run test:settler:integration` (PostgreSQL `16.16`) | **10/10 PASS** (`settler.integration` 8/8 + `scheduler.integration` 2/2) |
| `npm run test:settler:testnet` (Live Stellar Testnet + PG `16.16`) | **1/1 PASS** (2 full deposit-to-sweep cycles incl. quarantine & restart recovery) |
| `npm run db:migrate` (PostgreSQL `16.16`) | **PASS** (idempotent; `0001`, `0002`, `0003` already applied) |
| `npm run test:db:integration` (PostgreSQL `16.16`) | **12/12 PASS** |
| `npm run test:indexer:integration` (PostgreSQL `16.16`) | **8/8 PASS** |
| `npm run test:core` | **36/36 PASS** |
| `npm run test:db:unit` | **9/9 PASS** |
| `npm run test:indexer:unit` | **15/15 PASS** |
| `npm run poc:smoke` | **PASS** |
| `npm test` (Phase 1 PoC suite) | **6/6 PASS** |
| `cargo fmt --all -- --check` | **PASS** |
| `cargo clippy --all-targets --locked --offline -- -D warnings` | **PASS** |
| `cargo test --locked --offline` | **10/10 PASS** |
| Migration checksums (`0001`, `0002`, `0003`) & Wasm SHA-256 | **UNCHANGED** (`528dde1e...7ef63003`, `16,524` B) |
| Secret scan across all changed/new files | **PASS** (`SECRET_HITS: 0`) |

---

## 4. Remaining Limitations

1. **Testnet-Only Local Signer:** `LocalTestnetKeypairSigner` rejects `Networks.PUBLIC`. Mainnet operation requires an external KMS/HSM `VaultSigner` implementation and an independent security audit.
2. **Fee Budget Sizing:** Operators must size `SETTLER_MAX_FEE_STROOPS` to cover Soroban persistent state rent (`~1.55 XLM` observed on Testnet for fresh 1-year `UsedSweepId` entries).
3. **Future Milestones (Out of Scope for 3D.3):** Tier 3 Keeper (Milestone 3E — periodic Wasm health & TTL extension daemon), Control-Plane API (Milestone 3F — customer/W-address provisioning & operator endpoints), and external third-party security audit.
