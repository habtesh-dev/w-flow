# W-Flow Phase 3 — Milestone 3C Implementation & Verification Report

**Date:** 2026-12-16  
**Status:** Milestone 3C Complete — **Local Commits Ready for Review & Push Approval** (nothing pushed)  
**Base Commit (`origin/main`):** `0e3dcdd82eeb6544c94cd6cfbe4b70165ceafcca`  
**Scope:** Persistent Stellar Event Indexer (`apps/indexer`), forward-only `0002_indexer_metadata.sql`, compare-and-swap atomic `packages/db/src/indexer-repo.ts`, configurable audited backfill CLI (`scripts/backfill-events.ts`), unit/chaos/PostgreSQL integration suites, and opt-in live Stellar Testnet verification.

> [!NOTE]
> Passing local unit tests, PostgreSQL `16.16` chaos/integration tests, and live Stellar Testnet verification confirms functional behavior under controlled test conditions. This report does **not** constitute a production-readiness certification or external security audit.

---

## 1. Mandatory Safeguards & Approved Decisions Implemented

1. **Forward-Only Migration `0002_indexer_metadata.sql`:**
   - Added `chain_events.token_contract_id`, `chain_events.paused_state`, `idx_chain_events_vault_type_token`, `indexer_checkpoints.last_chain_ledger`, and `indexer_checkpoints.last_poll_at`.
   - Checksum of `0002_indexer_metadata.sql`: `055780a5be5fa91b658c293a63acb5a0ce3574a7d98203da54b638f8bbcb21f4`.
   - `db/migrations/0001_init.sql` remained **completely untouched** (verified checksum `b4f2235444216911a5777e630e1003fede464a6d3bc1baa7057e14092a27724b`).
2. **Checkpoint Compare-and-Swap (Safeguard 1):**
   - `commitIndexedPage()` executes under `pg_try_advisory_lock(deriveStreamLockKey(...))` on the same `PoolClient` holding the page `BEGIN ... COMMIT` transaction.
   - Inside the transaction, it locks the checkpoint row `FOR UPDATE`, compares all expected fields (`status`, `filterFingerprint`, `lastProcessedLedger`, `lastCursor`, `lastEventId`), and executes a full CAS `UPDATE ... WHERE` predicate — throwing `CheckpointConflictError` and rolling back the entire page on any mismatch (never relying on `GREATEST()` alone).
3. **Zero-Assumption Rescue-vs-Settlement Race (Requirement A):**
   - When Stream B observes a competing `wflow_rescue` (or unexpected `wflow_sweep`) at an `expected_nonce` occupied by an active local batch `A`: `Indexer` persists the event immutably in `chain_events`, transitions `A` to `RECONCILIATION_REQUIRED` (**never** `FAILED_TERMINAL`), **keeps `A`'s linked deposits locked in `SWEEP_QUEUED`** (never unlinking on assumption), halts the vault (`NONCE_CONFLICT_RECONCILIATION_REQUIRED`), and appends `audit_logs`.
4. **RPC Failover & Strict Response Discipline (Requirement B):**
   - `JsonRpcStellarProvider` strictly requires `Array.isArray(result.events)` and valid numeric ledger bounds; malformed JSON, missing `events`, HTTP 429/5xx, timeouts, or `-32602` history errors are **never** interpreted as empty pages.
   - Lagging Secondary RPC (`startLedger > health.latestLedger`) returns `PROVIDER_BEHIND_CHECKPOINT` without sending `-32602`, without regressing `last_processed_ledger` or `last_chain_ledger`, and without halting the stream.
5. **Clawback Accounting & Conservative Estimate (Requirement C & Safeguard 2):**
   - Historical `deposits` rows are preserved immutably; vault halts immediately (`CLAWBACK_HALTED`); `getTokenAccountingSummary()` exposes `clawbackOut` and `conservativeNetAvailableEstimate` explicitly as a **conservative accounting estimate only** — actual on-chain SAC balance reconciliation is required before settlement eligibility can resume.
6. **Fail-Closed Filter-Fingerprint & Configurable Audited Backfill (Requirement D & F-01):**
   - Mismatched `filter_fingerprint` halts the stream (`ERROR_HALTED`) without advancing cursor.
   - `scripts/backfill-events.ts` and `backfillStreamRange()` strictly validate positive safe integers for `--chunk-ledgers` (`1..10000`, default `5000`), `--page-limit` (`1..1000`, default `200`), and `--max-pages` (`1..500`, default `25`) plus `http(s)://` `--rpc-url`; require `--operator-id` + `--reason` + `--from-ledger <= last_processed_ledger` for `--allow-filter-reset` (logged in `audit_logs`); and **never** advance `chunkStart` or transition to `RUNNING` unless RPC positively confirms chunk exhaustion.
7. **Zero Signing Keys & Redacted Startup Logging (F-07):**
   - `apps/indexer/src/config.ts` fails closed at startup (`ForbiddenIndexerEnvError`) if any signing-key env var (`SWEEPER_SECRET_KEY`, `ADMIN_SECRET_KEY`, `PAUSER_SECRET_KEY`, `KMS_SWEEPER_KEY_ID`, `SIGNER_*`, `*_SECRET_KEY`, `*_PRIVATE_KEY`, `*MNEMONIC*`) or Stellar `S[A-Z2-7]{55}` seed value is present.
   - `redactRpcUrlForLogging()` redacts RPC URLs to `protocol//host` before logging so embedded userinfo, path tokens, or query keys cannot leak.
8. **Deterministic Pause Ordering & Vault-Scoped Sweep Parity (F-06 & F-09):**
   - `wflow_pause` state updates use deterministic `(ledger DESC, event_id DESC)` ordering to break same-ledger ties safely during backfill or replay.
   - `wflow_sweep` / `wflow_rescue` matching scopes to `(vault_id, sweep_id)`, verifies full attribute parity (`token`, `destination`, `nonce`, `amount`, `is_rescue`), and halts fail-closed on attribute mismatch or cross-vault `sweep_id` collision.

---

## 2. Reviewable Milestone 3C Local Commits (Not Pushed)
1. `68aef3f` — `docs(phase3): add approved Milestone 3C indexer architecture plan` (`docs/PHASE3-3C-PLAN.md`)
2. `523dc56` — `feat(db): add 0002_indexer_metadata migration and atomic indexer repository (3C.1)` (`db/migrations/0002_indexer_metadata.sql`, `packages/db/src/{pool,indexer-repo,index}.ts`, `packages/db/test/migrations.integration.test.ts`)
3. `7523741` — `feat(indexer): implement resilient RPC client, per-stream poller, scheduler, and backfill CLI (3C.2-3C.3)` (`.env.example`, `package.json`, `apps/indexer/src/{config,rpc-client,stream-poller,scheduler,main}.ts`, `scripts/backfill-events.ts`)
4. `8b8feb2` (`8b8feb2e466eea2db851a8defbef7d7287c6a1e5`) — `test(indexer): add unit, Postgres integration, chaos, and live Testnet verification with 3C results (3C.4-3C.5)` (`apps/indexer/test/{config,rpc-client,stream-poller.unit,indexer.integration,indexer.testnet}.test.ts`, `docs/PHASE3-3C-RESULTS.md`)
5. `cfaa7cc` (`cfaa7cc1b595c56bdf367426c08726816b450760`) — `fix(indexer): harden backfill exhaustion, lock cleanup, scheduler, failover, sweep parity, and Testnet checks (F-01..F-09)` (pre-push hardening implementation & regression tests; see `docs/PHASE3-3C-HARDENING-RESULTS.md`)

**Dependencies & Contract Impact:**
- **New npm dependencies:** `0` (`package-lock.json` untouched; `@stellar/stellar-sdk@17.5.0` unchanged).
- **WFlowVault v1 contract & Wasm:** Completely untouched (`16,524` bytes, SHA-256 `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`).

---

## 3. Complete Verification Matrix

| Check | Command | Result | Details |
|---|---|---|---|
| **TypeScript Typecheck & Build** | `npm run typecheck && npm run build` | **PASS** | `0` errors under strict TypeScript `7.0.2` ESM |
| **Indexer Unit & Mock-RPC Tests** | `npm run test:indexer:unit` | **PASS (15/15)** | `4` suites (`config`, `rpc-client`, `stream-poller.unit`, `scheduler`): signing-key boot guard, strict safe-int & backfill CLI validation, RPC URL redaction, 429/503 retry + failover, zero retries on `RpcProtocolError`, incomplete/malformed JSON rejection, timeout abort, `-32602` history error, scheduler discovery-error recovery & non-overlapping ticks, filter fingerprints, client-side `endLedger` |
| **Indexer PostgreSQL 16.16 Integration & Chaos** | `npm run test:indexer:integration` | **PASS (8/8)** | Live `postgres:16.16-alpine`: pre-`COMMIT` crash rollback, duplicate replay, malformed-page & RPC-error non-advancement, post-submit `SUBMITTED -> CONFIRMED & SWEPT`, Requirement A rescue-conflict halt (no `FAILED_TERMINAL`, no deposit unlinking), Requirement C clawback halt & `conservativeNetAvailableEstimate`, Requirement B lagging Secondary non-regression, Safeguard 1 CAS conflict rollback, concurrent advisory-lock contention, retention-gap halt, audited filter reset + chunked backfill (`chunkLedgers=2, pageLimit=1`), backfill overflow & exact page-boundary exhaustion (`F-01`), Primary `getHealth` ok + `getEvents` fail -> Secondary failover (`F-04`), vault-scoped sweep attribute parity & cross-vault collision (`F-06`), `authorizeAuditedFilterReset` rejections (`F-08`), historical `last_event_id` preservation & same-ledger `wflow_pause` ordering (`F-09`) |
| **Opt-In Live Stellar Testnet Verification** | `npm run test:indexer:testnet` | **PASS (1/1)** | Live `soroban-testnet.stellar.org` + local `postgres:16.16-alpine`; verified live RPC Wasm hash (`getLedgerEntries`), live SAC `balance(vault)`, live `WFlowVault::total_swept`/`total_rescued` simulations, direct row-level assertions on all 5 `chain_events` & 2 `deposits` rows, chunked backfill (`chunkLedgers=2, pageLimit=1`), and `reconciliationDelta = 0` |
| **DB Migration & Schema Integration** | `npm run db:migrate` & `npm run test:db:integration` | **PASS (5/5)** | `0001_init.sql` checksum preserved (`b4f22354...724b`); `0002_indexer_metadata.sql` applied & idempotent; real Postgres aborted-TX advisory lock session disposal (`F-02`) |
| **Core Package Regression** | `npm run test:core` | **PASS (35/35)** | `10` suites, zero regressions |
| **DB Unit Regression** | `npm run test:db:unit` | **PASS (9/9)** | `2` suites (`numeric` 5/5 + `pool` advisory-lock disposal 4/4), zero regressions |
| **Phase 1 PoC & Smoke Regression** | `npm run poc:smoke` & `npm test` | **PASS (6/6)** | Zero regressions |
| **Rust Checks & Wasm Hash** | `cargo fmt/clippy/test` & `stellar contract build` | **PASS (10/10)** | `0` warnings; `16,524` bytes, exact SHA-256 `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`, `24` exported functions |
| **Secret & Claims Scan** | Bounded regex across all non-ignored files | **PASS** | `SECRET_AND_CLAIMS_SCAN_OK` |

---

## 4. Live Stellar Testnet Verification Evidence (Sub-Milestone 3C.5 & Hardened Re-Run)

> [!IMPORTANT]
> **Live Testnet Observations vs. Local Test Fixtures:**  
> - **Live Stellar Testnet Observations:** Disposable Friendbot accounts, contract Wasm upload, `WFlowVault` deployment, CAP-84 muxed `W`-address SAC transfer (`Memo.none()`), bare-`i128` SAC transfer, `pause()`, `unpause()`, `sweep()`, live `getEvents` polling/backfill from `soroban-testnet.stellar.org`, live `getLedgerEntries` contract Wasm hash inspection, and live `simulateTransaction` reads of XLM SAC `balance(vault)` and `WFlowVault::{total_swept, total_rescued}` all executed against live Stellar Testnet.  
> - **Local PostgreSQL Fixtures:** Vault metadata, `vault_tokens`, customer row (`testnet-cust-1`), `deposit_addresses` row for `muxed_id = 9007199254740999`, and the pre-submission `sweep_batches` row (`state = 'SUBMITTED'`) were seeded locally in an ephemeral PostgreSQL `16.16` schema to simulate the Phase 3 API/Settler state that Milestone 3C's indexer consumes.

All Testnet keys were disposable in-memory Friendbot accounts (never logged or saved).

### Hardened Live Testnet Run (`cfaa7cc`, Live RPC State Reads + Direct Row Assertions)
- **Deployed `WFlowVault` v1 Contract ID:** `CAX5SYDIRQBIJQIYGJYDJCKGQGKAZGFSAGYFIUPZU4FO2OX4BOZZBJAF`
- **Live Observed On-Chain Wasm SHA-256 (`getLedgerEntries`):** `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003` (matched pinned manifest)
- **Official Testnet XLM SAC:** `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`
- **Customer `W`-Address (`muxed_id = 9007199254740999`):** `WAX5SYDIRQBIJQIYGJYDJCKGQGKAZGFSAGYFIUPZU4FO2OX4BOZZAABAAAAAAAAAA7E4O`
- **Deterministic `sweep_id`:** `e6106a295be247acf811f67e388904a96f0874dd52019a77974cdc4e808a6d86`
- **Live Observed On-Chain State (`simulateTransaction`):** `balance(vault) = 15,000,000` stroops, `total_swept(XLM) = 20,000,000` stroops, `total_rescued(XLM) = 0` stroops -> `evaluateReconciliation()` returned `MATCH` (`reconciliationDelta = 0`).

| Action | Ledger | Transaction Hash (Stellar Expert) | Persisted `chain_events.event_id` | Directly Asserted DB State |
|---|---|---|---|---|
| Upload pinned Wasm | `6281157` | [`76216dcc...4a0f5bf1`](https://stellar.expert/explorer/testnet/tx/76216dcc6c586cf1126437f19eed978ff768c924a93e8b77f737140a4a0f5bf1) | — | — |
| Deploy `WFlowVault` | `6281158` | [`7a071758...eba88936`](https://stellar.expert/explorer/testnet/tx/7a0717586920c53b1ac428e6f08b0edc048b273e22250f0de109b035eba88936) | — | Live `getLedgerEntries` Wasm hash = `528dde1e...7ef63003` |
| Muxed `W`-address deposit (`30,000,000` stroops, `Memo.none()`) | `6281161` | [`28e35ead...f3aa84fa`](https://stellar.expert/explorer/testnet/tx/28e35ead2dddb576268779a72793a5a173f38bd18f9fd4609f0f9a0af3aa84fa) | `0026977381076008960-0000000000` | `transfer`, `to_muxed_id = 9007199254740999`, `deposits` -> `ATTRIBUTED` / `CONFIRMED` |
| Bare-`i128` deposit (`5,000,000` stroops) | `6281162` | [`b4ea83e3...fbe85088`](https://stellar.expert/explorer/testnet/tx/b4ea83e3806d3b2c03c1311d223cc8373bd1242b6d9df321ca6d1300fbe85088) | `0026977385370951680-0000000000` | `transfer`, `to_muxed_id = null`, `deposits` -> `UNATTRIBUTED_NO_MUXED_ID` / `QUARANTINED` |
| `WFlowVault::pause()` (1-topic filter proof) | `6281163` | [`d91623f8...1e5c3a64`](https://stellar.expert/explorer/testnet/tx/d91623f8d3b66eadf693be01077e8ed01311da0873f51e7a49906e0e1e5c3a64) | `0026977389665931264-0000000000` | `wflow_pause`, `paused_state = true`, `from_address = pauser` |
| `WFlowVault::unpause()` (1-topic filter proof) | `6281164` | [`8567ecc8...608dc6a8`](https://stellar.expert/explorer/testnet/tx/8567ecc811fa5e7b885b52f30ecb6c96a0c5dbf4b5c8b574f27d658a608dc6a8) | `0026977393960919040-0000000000` | `wflow_pause`, `paused_state = false`, `vaults.paused_on_chain = false` |
| `WFlowVault::sweep()` (`20,000,000` stroops, 3-topic filter proof) | `6281165` | [`fcc36307...1b9d28227`](https://stellar.expert/explorer/testnet/tx/fcc36307148d44cdb1bb55da6c4319b4ee6b25094e2a1e77a4c215e1b9d28227) | `0026977398255861760-0000000001` | `wflow_sweep`, `sweep_nonce = 0`, `sweep_batches.state = CONFIRMED`, `vault_event_id` matched |

*(Initial pre-hardening Testnet run evidence on `8b8feb2` deployed vault `CDGEJTXEDA7KYYOGJZCCEFW4QEB4BLTJXWQ4MEZWFAWTNKJYCBM3OX3O` across ledgers `6278122–6278132`.)*

---

## 5. Remaining Limitations & Downstream Requirements
1. **Live Testnet CAP-67 `mint` & `clawback`:** Native XLM SAC does not support issuer `mint` or `clawback`. CAP-67 3-topic `mint` and `clawback` decoding, vault halting, and conservative balance deduction are verified via local unit and PostgreSQL `16.16` integration fixtures (`packages/core` and `apps/indexer/test/indexer.integration.test.ts`); live Testnet verification with a custom issuer-controlled clawback-enabled Stellar asset remains a future addition.
2. **Out-of-Band `wflow_rescue` Reconciliation Requirement (Milestones 3D & 3E):** When Stream B indexes an out-of-band Admin `wflow_rescue` with no competing local batch, the indexer reconstructs a `CONFIRMED` `sweep_batches` row (`is_rescue = TRUE`) and logs `OUT_OF_BAND_RESCUE_INDEXED` without independently halting the vault (relying on `WFlowVault`'s on-chain `require_paused` precondition to keep `paused_on_chain = true` during rescue). Downstream **Milestone 3D (`apps/settler`)** and **Milestone 3E (`apps/keeper`)** MUST verify actual on-chain SAC balances and run full accounting reconciliation before resuming automated sweep eligibility after any out-of-band rescue + unpause.
3. **Downstream Resolution Services Pending:** Vault halts (`NONCE_CONFLICT_RECONCILIATION_REQUIRED`, `SWEEP_ATTRIBUTE_MISMATCH_RECONCILIATION_REQUIRED`, `CROSS_VAULT_SWEEP_ID_COLLISION`, `CLAWBACK_HALTED`, `POST_RESTORE_SWEEP_RECONCILIATION_REQUIRED`, `RETENTION_GAP_HALTED`) intentionally fail closed; automated on-chain nonce/archival reconciliation (`apps/settler`, Milestone 3D), periodic Wasm-hash/balance reconciliation (`apps/keeper`, Milestone 3E), and operator API endpoints (`apps/api`, Milestone 3F) are out of scope for Milestone 3C.
4. **Archival Backfill Source Beyond 7-Day RPC Window:** `scripts/backfill-events.ts` requires an archival Stellar RPC endpoint (or future Galexie/Data Lake reader adapter) when recovering gaps older than public RPC's `120,960`-ledger (~7-day) retention window.
