# W-Flow Phase 4B.1 — Recovery & Reconciliation Security Remediation (`A-01` & `A-02`)

**Date:** `2026-12-21`
**Status:** **VERIFIED LOCALLY AGAINST POSTGRESQL `16.16` (TESTNET / LOCAL VERIFICATION ONLY — NOT PRODUCTION-READY OR EXTERNALLY AUDITED)**

---

## 1. Baseline Commit

- **Branch:** `main`
- **Baseline `HEAD` / `origin/main`:** `eaac065c08cfc232db8a37b13fb3870513a8f895`
- **Pre-existing Untracked File Preserved:** `docs/engineering/POST-PUSH-JUDGE-READINESS.md`
- **Frozen Artifacts Verified Unchanged:**
  - `db/migrations/0001_init.sql` (`b4f2235444216911a5777e630e1003fede464a6d3bc1baa7057e14092a27724b`)
  - `db/migrations/0002_indexer_metadata.sql` (`055780a5be5fa91b658c293a63acb5a0ce3574a7d98203da54b638f8bbcb21f4`)
  - `db/migrations/0003_settler_audit.sql` (`fc4b5c2e16bfccf6366b4b709ef46d6befa1185047733bb207f0c82f87c5fb5c`)
  - `db/migrations/0004_control_plane_tenants.sql` (`5612a7a915254fb4c0b355381b757f9f321ac518a9dd2b49ece2e48175cd26c2`)
  - `contracts/wflow-vault/src/{lib,types,storage}.rs` and `target/wasm32v1-none/release/wflow_vault.wasm` (`16,524` bytes, SHA-256 `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`)

---

## 2. Confirmed Findings Addressed

- **A-01 (HIGH):** Stale, pre-halt, single-token-partial, and unrefreshed-Wasm reconciliation evidence accepted by `recordControlledOperatorVaultResume` (`packages/db/src/keeper-repo.ts`), combined with missing advisory-lock serialization against active Keeper inspections.
- **A-02 (HIGH):** Pre-rescue, non-cumulative, invalidated, overwritten, and reusable reconciliation evidence accepted by both `wflow_validate_rescue_reconciliation_evidence` (`db/migrations/0003_settler_audit.sql`) and `recordAuditedRescueReconciliation` (`packages/db/src/settler-repo.ts`).

---

## 3. Root Causes

1. **Missing Halt Boundary & Causal Ordering (`A-01`):** `vaults` lacked `halted_at` and causal sequence tracking; `recordControlledOperatorVaultResume` checked only `vault_id`, `status = 'MATCH'`, `delta_stroops = 0`, and `wasm_hash_match` on one `reconciliation_runs` row without checking recency, latest-run status, post-halt health check freshness, or all configured tokens in `vault_tokens`. Keeper security-gate halts (`WASM_MISMATCH_HALTED`, `ROLE_MISMATCH_HALTED`, `NETWORK_ID_MISMATCH_HALTED`, `ARCHIVAL_OR_RPC_ERROR_HALTED`, `RPC_PROVIDER_DISAGREEMENT_HALTED`) also left the pre-incident `last_verified_wasm_hash` and `last_health_check_at` intact.
2. **Missing Keeper Lock Serialization (`A-01`):** `recordControlledOperatorVaultResume` locked `vaults FOR UPDATE` inside its DB transaction without acquiring `deriveVaultKeeperLockKey(vaultId)`, allowing it to interleave with an active `inspectAndReconcileVault` off-DB RPC probe.
3. **Unbound Rescue Evidence & Cumulative Accounting Oversight (`A-02`):** Both `wflow_validate_rescue_reconciliation_evidence()` and `recordAuditedRescueReconciliation()` omitted `confirmed_ledger` presence/ordering, `checked_at`/`created_seq` ordering, cumulative `rescued_out` verification (since `WFlowVault::TotalRescued` and `getTokenAccountingSummary().rescuedOut` are cumulative across all rescues for `(vault_id, sac_contract_id)`), newer non-`MATCH` invalidation, 1-to-1 non-reuse across distinct rescues, and post-clearance immutability against direct SQL `UPDATE`s.

---

## 4. Exact Implementation Changes

- **`db/migrations/0005_security_reconciliation_hardening.sql` (new forward-only migration):**
  - Final LF-normalized SHA-256: `3d44f4bc092e7c6eab2998012cc72e513b9870a19b525770347a2f30282496ff`
  - Adds shared monotonic sequence `wflow_security_event_seq` for deterministic causal ordering immune to sub-millisecond OS clock ties.
  - Adds `reconciliation_runs.run_seq BIGINT NOT NULL DEFAULT nextval('wflow_security_event_seq')` directly via volatile `DEFAULT` so pre-existing rows receive unique non-null sequence values during `ALTER TABLE` without executing `UPDATE` and without disabling or bypassing `0003`'s `trg_reconciliation_runs_no_update_delete` append-only trigger.
  - Adds `sweep_batches.created_seq` (chronologically backfilled), unique index `uq_reconciliation_runs_run_seq`, and composite index `idx_reconciliation_runs_vault_token_seq`.
  - Adds `vaults.halted_at`, `vaults.halt_seq`, and `vaults.last_health_check_seq`, conservatively backfilling pre-existing `HALTED` rows with `halt_seq > max(reconciliation_runs.run_seq)` and `last_health_check_seq = NULL` (zero manufactured post-halt evidence), enforced by `chk_vaults_halted_metadata_consistency` and trigger `trg_vaults_maintain_halt_metadata`.
  - Adds `uq_sweep_batches_rescue_reconciliation_run_id` enforcing 1-to-1 binding (no reuse of one `reconciliation_run_id` across distinct rescue batches).
  - Replaces `wflow_validate_rescue_reconciliation_evidence()` and `trg_sweep_batches_validate_rescue_reconciliation` enforcing: (1) post-clearance immutability (`restrict_violation` `23001`), (2) `is_rescue = TRUE` & `state = 'CONFIRMED'`, (3) fail-closed rejection when `confirmed_ledger IS NULL`, (4) same vault/token zero-delta Wasm-verified `MATCH`, (5) `v_recon.ledger >= NEW.confirmed_ledger`, (6) `v_recon.checked_at >= NEW.created_at` AND `v_recon.run_seq > NEW.created_seq`, (7) cumulative `v_recon.rescued_out >= SUM(amount_stroops)` over all confirmed rescues for `(vault_id, sac_contract_id)` through `NEW.expected_nonce`, (8) no newer non-`MATCH` run, and (9) no reuse across distinct rescue batches (`23505`).
- **`packages/db/src/keeper-repo.ts`:**
  - `haltVaultForKeeperSafety`: supports `invalidateVerification?: boolean`; explicitly sets `halted_at = now()` and `halt_seq = nextval('wflow_security_event_seq')`, and clears `last_verified_wasm_hash`, `last_health_check_at`, and `last_health_check_seq` when `invalidateVerification` is true.
  - `recordKeeperHealthCheckOnly`: explicitly advances `last_health_check_seq = nextval('wflow_security_event_seq')` while preserving `halted_at` and `halt_seq` on halted vaults.
  - `recordControlledOperatorVaultResume`: acquires transaction-scoped `pg_try_advisory_xact_lock(deriveVaultKeeperLockKey(vaultId))` before locking `vaults FOR UPDATE` (serializing against active Keeper inspections and concurrent operator resumes with zero nested locks); enforces post-halt health check freshness (`last_health_check_seq > halt_seq`, `last_health_check_at >= halted_at`, age `<= maxHealthAgeSeconds`), matching `expected_wasm_hash`, supplied run recency/post-halt/configured-token/latest-run checks using numeric `BIGINT` ordering (`SELECT ..., reconciliation_runs.run_seq ... ORDER BY reconciliation_runs.run_seq DESC, reconciliation_runs.checked_at DESC`), **all configured tokens** in `vault_tokens` having fresh post-halt latest zero-delta Wasm-verified `MATCH` runs, absence of newer non-`MATCH` runs, and clears `halted_at`/`halt_seq` on resume.
- **`apps/keeper/src/vault-keeper.ts`:**
  - Passes `invalidateVerification: true` on `ARCHIVAL_OR_RPC_ERROR_HALTED`, `RPC_PROVIDER_DISAGREEMENT_HALTED`, `WASM_MISMATCH_HALTED`, `VAULT_METADATA_MISMATCH_HALTED`, `NETWORK_ID_MISMATCH_HALTED`, and `ROLE_MISMATCH_HALTED`.
- **`packages/db/src/settler-repo.ts`:**
  - `recordAuditedRescueReconciliation`: enforces canonical lock order (`vaults FOR UPDATE` -> `sweep_batches FOR UPDATE`) and mirrors every PostgreSQL trigger check (fail-closed `confirmed_ledger IS NULL`, ledger/timestamp/causal-sequence ordering, cumulative `rescued_out`, newer non-`MATCH` invalidation, and non-reuse).
  - `recordPreflightHealthAndReconciliation`: on non-`MATCH`, advances `halted_at`/`halt_seq`, clears `last_health_check_at`/`last_health_check_seq`, and clears `last_verified_wasm_hash` on `WASM_MISMATCH_HALTED`; on `MATCH`, advances `last_health_check_seq` while preserving `halted_at`/`halt_seq`.
  - `haltVaultForSettlerSafety`: explicitly advances `halted_at`/`halt_seq` and clears cached verification fields.
  - `getLatestReconciliationForToken`: orders by `run_seq DESC, checked_at DESC`.
- **`packages/db/src/indexer-repo.ts`:**
  - Explicitly sets `halted_at = now(), halt_seq = nextval('wflow_security_event_seq')` at all six `status = 'HALTED'` transition statements.

---

## 5. Migration 0005 Design Summary

- **File:** `db/migrations/0005_security_reconciliation_hardening.sql`
- **Final LF-Normalized SHA-256:** `3d44f4bc092e7c6eab2998012cc72e513b9870a19b525770347a2f30282496ff`
- **Accounting Model Proof (Cumulative `rescued_out`):** `getTokenAccountingSummary` (`packages/db/src/indexer-repo.ts:1126`) sums `chain_events` where `event_type = 'wflow_rescue'` for `(vault_id, token_contract_id)`, matching cumulative on-chain `WFlowVault::TotalRescued(token)`. Because each rescue consumes a strictly monotonic `expected_nonce`, any valid post-rescue reconciliation for rescue `NEW` must report `rescued_out >= SUM(amount_stroops)` of all confirmed rescue batches on `(vault_id, sac_contract_id)` with `expected_nonce <= NEW.expected_nonce`. Combined with `ledger >= confirmed_ledger`, `checked_at >= created_at`, `run_seq > created_seq`, and `UNIQUE (rescue_reconciliation_run_id)`, neither an earlier rescue's cumulative figure nor a reused run can clear a later rescue.
- **NULL `confirmed_ledger` Policy:** Fail closed (`check_violation` `23514` in SQL; `InvariantViolationError` in TS). Real indexer-reconstructed `wflow_rescue` rows (`packages/db/src/indexer-repo.ts:942-955`) always populate `confirmed_ledger`.
- **Two Defects Caught & Corrected During Live PostgreSQL `16.16` Verification:**
  1. Initial `0005` `UPDATE reconciliation_runs` backfill was rejected by `0003`'s `trg_reconciliation_runs_no_update_delete` (`23001`) on populated `0001`–`0004` databases -> replaced with PostgreSQL's volatile `ADD COLUMN run_seq BIGINT NOT NULL DEFAULT nextval('wflow_security_event_seq')` without disabling or touching the append-only trigger.
  2. Initial `keeper-repo.ts` `SELECT ..., run_seq::text ... ORDER BY run_seq DESC` resolved `ORDER BY` against the `TEXT` output alias (lexicographic sort `'9' > '10'`) -> fixed to select `reconciliation_runs.run_seq` directly and `ORDER BY reconciliation_runs.run_seq DESC, reconciliation_runs.checked_at DESC`.

---

## 6. New & Updated Regression Tests

- **`packages/db/test/migrations.integration.test.ts`:** Verifies `0001`–`0005` application, pinned checksums for `0001`–`0004`, idempotent re-run, and upgrading a populated `0001`–`0004` database containing a pre-existing `HALTED` vault + `MATCH` run (`halt_seq > preMatch.run_seq` and `last_health_check_seq IS NULL`, with `trg_reconciliation_runs_no_update_delete` intact).
- **`apps/keeper/test/keeper.integration.test.ts` (all 11 mandatory A-01 cases):**
  1. Old `MATCH` followed by newer `DRIFT_HALTED` rejected.
  2. Multi-token vault (`SAC_C` post-halt `MATCH` while `SAC_B_C` is `DRIFT_HALTED`) rejected.
  3. Pre-halt `MATCH` after `WASM_MISMATCH_HALTED` rejected + cached `last_verified_wasm_hash`/`last_health_check_at` verified cleared.
  4. Pre-halt `MATCH` after `ROLE_MISMATCH_HALTED` rejected + cached verification verified cleared.
  5. Missing post-halt health check rejected.
  6. Stale health check (`nowMs` past `maxHealthAgeSeconds`) rejected.
  7. Wrong/unconfigured token `MATCH` run rejected.
  8. Unresolved rescue blocks resume (and superseded pre-unpause `MATCH` run rejected while fresh post-unpause `MATCH` succeeds, verifying numeric `BIGINT` ordering past `9`).
  9. Active `SUBMITTED` sweep batch blocks resume.
  10. Fresh complete multi-token recovery succeeds and clears `halted_at`/`halt_seq`.
  11. Concurrent active Keeper inspection holding `deriveVaultKeeperLockKey` serializes and rejects concurrent operator resume with `SettlerConflictError`, succeeding once Keeper completes.
- **`packages/db/test/settler-repo.integration.test.ts` (all 11 mandatory A-02 cases + NULL-ledger test, exercising both direct SQL trigger and TS repository):**
  1. Pre-rescue `MATCH` with lower `ledger < confirmed_ledger` rejected (SQL `23514` + TS).
  2. Pre-rescue `MATCH` with older timestamp / `run_seq < created_seq` rejected (SQL `23514` + TS).
  3. Insufficient `rescued_out` (both single-rescue `4,999,999 < 5,000,000` and cumulative Rescue #1 + Rescue #2 `5,000,000 < 7,000,000`) rejected (SQL `23514` + TS).
  4. Newer `DRIFT_HALTED` invalidating earlier post-rescue `MATCH` rejected (SQL `23514` + TS).
  5. Cross-vault evidence rejected (SQL `23503` + TS).
  6. Cross-token evidence rejected (SQL `23514` + TS).
  7. Reuse of one `reconciliation_run_id` across distinct rescue batches rejected (SQL `23505` + TS).
  8. Direct SQL overwrite or un-clearing of already-cleared rescue rejected (`23001`).
  9. TypeScript repository overwrite of already-cleared rescue rejected (`SettlerConflictError`).
  10. Fail-closed `confirmed_ledger IS NULL` rejected (SQL `23514` + TS).
  11. Valid post-rescue clearance succeeds and concurrent dual-client clearance allows exactly one winner with one audit row.

---

## 7. Actual Commands and Test Results

### PostgreSQL `16.16` Integration Suites (`41 / 41` PASS — Ephemeral Schemas on `postgres:16.16-alpine`)
| Command | Result |
| :--- | :--- |
| `npm run test:db:integration` | **PASS** (`14/14` — `6/6` migrations + `8/8` settler-repo) |
| `npm run test:keeper:integration` | **PASS** (`4/4`) |
| `npm run test:indexer:integration` | **PASS** (`8/8`) |
| `npm run test:settler:integration` | **PASS** (`10/10` — `2/2` scheduler + `8/8` settler) |
| `npm run test:api:integration` | **PASS** (`5/5`) |

### Static Checks, Offline Unit Suites & Hygiene (`90 / 90` Unit Tests PASS)
| Command | Result |
| :--- | :--- |
| `npm run typecheck` (`tsc --noEmit`) | **PASS** (`0` errors) |
| `npm run test:core` | **PASS** (`36/36`) |
| `npm run test:db:unit` | **PASS** (`9/9`) |
| `npm run test:indexer:unit` | **PASS** (`15/15`) |
| `npm run test:settler:unit` | **PASS** (`17/17`) |
| `npm run test:keeper:unit` | **PASS** (`3/3`) |
| `npm run test:api:unit` | **PASS** (`10/10`) |
| `git diff --check` | **PASS** (`0` issues) |
| Secret scan across all Phase 4B.1 code/migration/test files | **PASS** (`0` findings) |

---

## 8. Remaining Production Limitations & Risks

Passing local PostgreSQL `16.16` integration and unit tests verifies the `A-01` and `A-02` fixes against the implemented test cases, **not** production readiness or independent security certification:
1. **No Operator CLI / Least-Privilege DB Roles Yet:** `recordControlledOperatorVaultResume` enforces `A-01` in TypeScript (`pg_try_advisory_xact_lock` + all-token validation). A database superuser running raw `UPDATE vaults SET status = 'ACTIVE'` still bypasses application checks until least-privilege PostgreSQL roles and an audited operator CLI are deployed.
2. **Out-of-Scope Security Findings Deferred:** Phase 4B.2 (`B-01`, `B-02`, `B-03` Control-Plane proxy trust and rate limiting), HSM/KMS `VaultSigner` integration, automated Soroban TTL maintenance/restoration, and `WFlowVault` v2 storage items (`C-02`, `C-03`) remain out of scope for Phase 4B.1.
3. **Not Independently Audited / Testnet Only:** No external third-party security audit has been completed, and Mainnet (`Networks.PUBLIC`) remains blocked by configuration guards.

---

## 9. Confirmation: `WFlowVault` v1 Wasm Unmodified

Verified via `git status`, `git diff --stat -- contracts/`, and `Get-FileHash`:
- `contracts/wflow-vault/src/lib.rs`, `types.rs`, `storage.rs`: **0 changes**.
- `target/wasm32v1-none/release/wflow_vault.wasm`: `16,524` bytes, unchanged SHA-256 `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`.

---

## 10. Confirmation: Zero Network Transactions or Deployments

- **0** Stellar Testnet or Mainnet transactions submitted.
- **0** contracts deployed or rebuilt.
- **0** pushes to remote (`local commit only`).
