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
6. **Fail-Closed Filter-Fingerprint & Configurable Audited Backfill (Requirement D):**
   - Mismatched `filter_fingerprint` halts the stream (`ERROR_HALTED`) without advancing cursor.
   - `scripts/backfill-events.ts` supports configurable `--chunk-ledgers` (`1..10000`, default `5000`), `--page-limit` (`1..1000`, default `200`), and `--max-pages` (`1..500`, default `25`), and requires `--operator-id` + `--reason` + `--from-ledger <= last_processed_ledger` for `--allow-filter-reset` (logged in `audit_logs`).
7. **Zero Signing Keys in Indexer:**
   - `apps/indexer/src/config.ts` fails closed at startup (`ForbiddenIndexerEnvError`) if any signing-key env var (`SWEEPER_SECRET_KEY`, `ADMIN_SECRET_KEY`, `PAUSER_SECRET_KEY`, `KMS_SWEEPER_KEY_ID`, `SIGNER_*`, `*_SECRET_KEY`, `*_PRIVATE_KEY`, `*MNEMONIC*`) or Stellar `S[A-Z2-7]{55}` seed value is present.

---

## 2. Reviewable Milestone 3C Local Commits (Not Pushed)
1. `68aef3f` — `docs(phase3): add approved Milestone 3C indexer architecture plan` (`docs/PHASE3-3C-PLAN.md`)
2. `523dc56` — `feat(db): add 0002_indexer_metadata migration and atomic indexer repository (3C.1)` (`db/migrations/0002_indexer_metadata.sql`, `packages/db/src/{pool,indexer-repo,index}.ts`, `packages/db/test/migrations.integration.test.ts`)
3. `7523741` — `feat(indexer): implement resilient RPC client, per-stream poller, scheduler, and backfill CLI (3C.2-3C.3)` (`.env.example`, `package.json`, `apps/indexer/src/{config,rpc-client,stream-poller,scheduler,main}.ts`, `scripts/backfill-events.ts`)
4. *(Commit 4 created immediately after this report)* — `test(indexer): add unit, Postgres integration, chaos, and live Testnet verification with 3C results (3C.4-3C.5)` (`apps/indexer/test/{config,rpc-client,stream-poller.unit,indexer.integration,indexer.testnet}.test.ts`, `docs/PHASE3-3C-RESULTS.md`)

**Dependencies & Contract Impact:**
- **New npm dependencies:** `0` (`package-lock.json` untouched; `@stellar/stellar-sdk@17.5.0` unchanged).
- **WFlowVault v1 contract & Wasm:** Completely untouched (`16,524` bytes, SHA-256 `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`).

---

## 3. Complete Verification Matrix

| Check | Command | Result | Details |
|---|---|---|---|
| **TypeScript Typecheck & Build** | `npm run typecheck && npm run build` | **PASS** | `0` errors under strict TypeScript `7.0.2` ESM |
| **Indexer Unit & Mock-RPC Tests** | `npm run test:indexer:unit` | **PASS (9/9)** | `3` suites (`config`, `rpc-client`, `stream-poller.unit`): signing-key boot guard, 429/503 retry + failover, incomplete/malformed JSON rejection, timeout abort, `-32602` history error, filter fingerprints, client-side `endLedger` |
| **Indexer PostgreSQL 16.16 Integration & Chaos** | `npm run test:indexer:integration` | **PASS (5/5)** | Live `postgres:16.16-alpine`: pre-`COMMIT` crash rollback, duplicate replay, malformed-page & RPC-error non-advancement, post-submit `SUBMITTED -> CONFIRMED & SWEPT`, Requirement A rescue-conflict halt (no `FAILED_TERMINAL`, no deposit unlinking), Requirement C clawback halt & `conservativeNetAvailableEstimate`, Requirement B lagging Secondary non-regression, Safeguard 1 CAS conflict rollback, concurrent advisory-lock contention, retention-gap halt, audited filter reset + chunked backfill (`chunkLedgers=2, pageLimit=1`), monotonic `wflow_pause`, unmatched `wflow_sweep` post-restore halt |
| **Opt-In Live Stellar Testnet Verification** | `npm run test:indexer:testnet` | **PASS (1/1)** | Live `soroban-testnet.stellar.org` + local `postgres:16.16-alpine`; verified 4-slot SAC `transfer`, 1-topic `wflow_pause`, 3-topic `wflow_sweep`, empty-page cursor at tip, chunked backfill (`chunkLedgers=2, pageLimit=1`), and `reconciliationDelta = 0` |
| **DB Migration & Schema Integration** | `npm run db:migrate` & `npm run test:db:integration` | **PASS (5/5)** | `0001_init.sql` checksum preserved (`b4f22354...724b`); `0002_indexer_metadata.sql` applied & idempotent |
| **Core Package Regression** | `npm run test:core` | **PASS (35/35)** | `10` suites, zero regressions |
| **DB Unit Regression** | `npm run test:db:unit` | **PASS (5/5)** | Zero regressions |
| **Phase 1 PoC & Smoke Regression** | `npm run poc:smoke` & `npm test` | **PASS (6/6)** | Zero regressions |
| **Rust Checks & Wasm Hash** | `cargo fmt/clippy/test` & `stellar contract build` | **PASS (10/10)** | `0` warnings; `16,524` bytes, exact SHA-256 `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`, `24` exported functions |
| **Secret & Claims Scan** | Bounded regex across all non-ignored files | **PASS** | `SECRET_AND_CLAIMS_SCAN_OK` |

---

## 4. Live Stellar Testnet Verification Evidence (Sub-Milestone 3C.5)

All Testnet keys were disposable in-memory Friendbot accounts (never logged or saved).

- **Deployed `WFlowVault` v1 Contract ID:** `CDGEJTXEDA7KYYOGJZCCEFW4QEB4BLTJXWQ4MEZWFAWTNKJYCBM3OX3O`
- **Pinned Wasm SHA-256:** `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`
- **Official Testnet XLM SAC:** `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`
- **Customer `W`-Address (`muxed_id = 9007199254740999`):** `WDGEJTXEDA7KYYOGJZCCEFW4QEB4BLTJXWQ4MEZWFAWTNKJYCBM3OABAAAAAAAAAA5U7Q`
- **Deterministic `sweep_id`:** `21bb12ec45d12bb4c3a232d2615afddd1e8b6f77ec852795d93eebd2fcc4df60`

| Action | Ledger | Transaction Hash (Stellar Expert) | Indexed Event ID | Indexed Event Type / `to_muxed_id` |
|---|---|---|---|---|
| Upload pinned Wasm | `6278122` | [`c697532c...0b174f90`](https://stellar.expert/explorer/testnet/tx/c697532c166670dce5669c765c89534c81cbc09ecd6e84926404173a0b174f90) | — | — |
| Deploy `WFlowVault` | `6278123` | [`a5b9fe87...b9b46735`](https://stellar.expert/explorer/testnet/tx/a5b9fe87d38bc76b7b6b70fa998e5b8cdf36c5fef2c9bc59c6cea757b9b46735) | — | — |
| Muxed `W`-address deposit (`30,000,000` stroops, `Memo.none()`) | `6278126` | [`f85a2395...6a71cc43`](https://stellar.expert/explorer/testnet/tx/f85a23958e5955f7374786981c2af56973bc8060f0478da14f6a1efd6a71cc43) | `0026964345850253312-0000000000` | `transfer` / `9007199254740999` (`ATTRIBUTED`) |
| Bare-`i128` deposit (`5,000,000` stroops) | `6278127` | [`214f1512...9e520e1`](https://stellar.expert/explorer/testnet/tx/214f1512d555eb627ce0654db15b8f85d1c37e3d589db7787009b35349e520e1) | `0026964350145183744-0000000000` | `transfer` / `null` (`QUARANTINED`) |
| `WFlowVault::pause()` (1-topic filter proof) | `6278128` | [`700ade27...5ac5a1a`](https://stellar.expert/explorer/testnet/tx/700ade27566058abe678408f6d6ef84c6d0424968d5d122b9c81b6dac5ac5a1a) | `0026964354440155136-0000000000` | `wflow_pause` (`paused = true`) |
| `WFlowVault::unpause()` (1-topic filter proof) | `6278129` | [`450fef8f...86eee93`](https://stellar.expert/explorer/testnet/tx/450fef8f87b8b783a94a734d3d8cb10fc0d88afa1f07f0a2385c4d3a886eee93) | `0026964358735122432-0000000000` | `wflow_pause` (`paused = false`) |
| `WFlowVault::sweep()` (`20,000,000` stroops, 3-topic filter proof) | `6278132` | [`71946afa...e262e3d8`](https://stellar.expert/explorer/testnet/tx/71946afa377d532b534bab46c350b5e1c59679335f35a11914476ed2e262e3d8) | `0026964371620016128-0000000001` | `wflow_sweep` (`nonce = 0`, batch -> `CONFIRMED`) |

- **Accounting Conservation Verified:** `30,000,000` (attributed) + `5,000,000` (unattributed) - `20,000,000` (swept) = `15,000,000` stroops -> `reconciliationDelta = 0` (`MATCH`).
- **Live Filter Verification Confirmed:** 4-slot `["transfer", "*", VAULT_C, "*"]`, 1-topic `["wflow_pause"]`, 3-topic `["wflow_sweep", "*", "*"]`, empty-page tip poll, and `chunkLedgers = 2, pageLimit = 1` backfill all succeeded on live `soroban-testnet.stellar.org`.

---

## 5. Remaining Limitations
1. **Live Testnet CAP-67 `mint` & `clawback`:** Native XLM SAC does not support issuer `mint` or `clawback`. CAP-67 3-topic `mint` and `clawback` decoding, vault halting, and conservative balance deduction were thoroughly tested in `packages/core` and `apps/indexer/test/indexer.integration.test.ts`; live Testnet verification with a custom issuer-controlled clawback-enabled Stellar asset remains a future addition.
2. **Downstream Resolution Services Pending:** Vault halts (`NONCE_CONFLICT_RECONCILIATION_REQUIRED`, `CLAWBACK_HALTED`, `POST_RESTORE_SWEEP_RECONCILIATION_REQUIRED`, `RETENTION_GAP_HALTED`) intentionally fail closed; automated on-chain nonce/archival reconciliation (`apps/settler`, Milestone 3D), periodic Wasm-hash/balance reconciliation (`apps/keeper`, Milestone 3E), and operator API endpoints (`apps/api`, Milestone 3F) are out of scope for Milestone 3C.
3. **Archival Backfill Source Beyond 7-Day RPC Window:** `scripts/backfill-events.ts` requires an archival Stellar RPC endpoint (or future Galexie/Data Lake reader adapter) when recovering gaps older than public RPC's `120,960`-ledger (~7-day) retention window.
