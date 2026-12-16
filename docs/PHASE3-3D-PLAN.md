# W-Flow Phase 3 — Milestone 3D Architecture & Implementation Plan
## Persistent, Restart-Safe Settlement Worker (`apps/settler`)

**Date:** 2026-12-16  
**Status:** Finalized Architecture Plan — Approved Decisions & Safeguards Incorporated (**Awaiting Separate Implementation Approval**; zero code, migration, package, contract, or Git changes made)  
**Verified Baseline Commit (`origin/main`):** `09c2579e31afcdb0a4e9aa79a3e290b2a7c97de6`  
**Verified Pinned `WFlowVault` v1 Wasm SHA-256:** `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003` (`16,524` bytes)  
**Scope:** Milestone 3D — Settlement Worker (`apps/settler`), settlement database repository (`packages/db/src/settler-repo.ts`), pluggable `VaultSigner` boundary, approved `packages/core` refinements (`G-2`, `G-3`), forward-only migration `0003_settler_audit.sql`, deterministic fault-injection/crash-recovery suites, and opt-in live Stellar Testnet verification.

> [!NOTE]
> This document records the finalized, approved Phase 3D architecture plan and cross-layer consistency review. No implementation code, migrations, dependencies, contracts, or commits have been created yet. No production key-management system (KMS/HSM), Tier 3 Keeper daemon (Milestone 3E), Control-Plane API (Milestone 3F), or dashboard is built in Milestone 3D. Passing local tests and Stellar Testnet verification will validate engineering behavior under controlled test conditions and will **not** constitute production-readiness certification or an external security audit.

---

## 0. Approved Decisions & Mandatory Safeguards (Locked for Implementation)

### Approved Architecture Decisions
1. **Migration `0003_settler_audit.sql` (Option A — Approved):** Add forward-only `db/migrations/0003_settler_audit.sql` (`vault_tokens.default_destination_id`, `sweep_batches` transaction identity & balance/reconciliation columns, immutable `sweep_batch_deposits`, append-only `sweep_attempts`, and composite `(vault_id, id)` destination FK constraints). Keep `0001_init.sql` (`b4f22354...724b`) and `0002_indexer_metadata.sql` (`055780a5...21f4`) completely untouched.
2. **`packages/core` Refinements `G-2` & `G-3` (Approved):**
   - `G-2`: Allow `RECONCILIATION_REQUIRED -> FAILED_RETRYABLE` for a consensus-finalized `txStatus === 'FAILED'` transaction **only** when `onChainNonce === expectedNonce`, `sweepRecordState === 'CLEAN_NONE'`, and `archivalOrRpcError !== true`.
   - `G-3`: Block `canCreateNewSweep` whenever `streamStatuses` is empty or any required vault stream is not `'RUNNING'` (including `'BACKFILLING'`).
3. **Standalone Pre-Flight Reconciliation Gate in `apps/settler` (Approved):** Run live Wasm-hash (`getLedgerEntries`), `vault_info()`, allowlist parity, and ledger-barrier expanded reconciliation inside `apps/settler` before batch creation, persisting fresh `reconciliation_runs` and updating `vaults.last_health_check_at` / `last_verified_wasm_hash`.
4. **Out-of-Band `wflow_rescue` Gate (Option A — Approved):** **Every** newly observed `wflow_rescue` requires explicit audited operator reconciliation before settlement may resume on that vault—**regardless of whether `delta === 0n` or apparent remaining balance covers attributed deposits**.

### Additional Mandatory Safeguards Incorporated
- **S-1 — Immutable Destination Snapshot:** Snapshot both `destination_address` and `destination_id` into every `sweep_batches` row at creation (`TX 1`). Subsequent updates to `vault_tokens.default_destination_id` or `vault_destinations` never redirect or mutate existing batches.
- **S-2 — Complete Persisted & Verified Transaction Identity:** Persist and verify `network_passphrase`, `vault_contract_id`, `sweep_id`, `expected_nonce`, `tx_hash`, `signer_public_key`, `fee_stroops`, `timeout_ledger`, and cryptographic `membership_hash` over immutable `sweep_batch_deposits` rows across signing, submission, confirmation, and recovery.
- **S-3 — Strict Prohibition Against Replacement Batches During Ambiguity:** Never create a replacement batch or derive a new `sweep_id` while any earlier batch on the vault remains in `PREPARING`, `SUBMITTING`, `SUBMITTED`, or `RECONCILIATION_REQUIRED`.
- **S-4 — Independent Signer-Side Transaction Validation:** `VaultSigner.signSweepTransaction()` independently decodes the raw XDR and verifies the exact single operation (`invokeHostFunction` -> `sweep`), all 5 arguments, `networkPassphrase`, `vaultContractId`, `expectedNonce`, `sweepId`, `Memo.none()`, CAP-21 `LedgerBounds.maxLedger`, `SorobanAuthorizationEntry` scope, and exact `BigInt` fee cap before signing.
- **S-5 — Strict Fail-Closed Invariant:** Archival/Hot-Archive errors, RPC provider disagreement, incomplete/malformed RPC responses, unexpected nonce changes, unreconciled `wflow_rescue` events, and missing/stale reconciliation evidence ALWAYS fail closed (`RECONCILIATION_REQUIRED` and/or vault `HALTED`).

---

## 1. Current Repository & Architecture Inspection Findings

All repository artifacts were inspected directly against `09c2579e31afcdb0a4e9aa79a3e290b2a7c97de6` without assuming prior documentation remained complete or exact.

### 1.1 Verified Existing Capabilities (No Changes Required)
1. **Immutable `WFlowVault` v1 Contract (`contracts/wflow-vault/src/{lib,storage,types}.rs`):**
   - Verified compiled artifact: `16,524` bytes, exact SHA-256 `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003` matching `wasm-manifest.json`. **No security defect was found; zero contract or Wasm modifications are needed for Phase 3D.**
   - Exact `sweep()` signature (`lib.rs:194–289`):
     ```rust
     pub fn sweep(
       env: Env,
       expected_nonce: u64,
       sweep_id: BytesN<32>,
       token: Address,
       destination: Address,
       amount: i128,
     ) -> Result<u64, VaultError>
     ```
   - Atomic on-chain guards enforced inside `sweep()`: `!is_paused()`, `sweeper.require_auth()`, `amount > 0`, `destination != vault_addr`, `is_destination_allowed(&destination)`, `TokenConfig.enabled`, `amount <= max_single_sweep`, fixed discrete ledger window `window_spent(token, ledger_seq / window_ledgers) + amount <= window_limit`, `expected_nonce == SweepNonce`, `!has_sweep_id(&sweep_id)`, and `token_client.balance(&vault_addr) >= amount`.
   - Read-only getters already exposed: `vault_info()`, `vault_balance(token)`, `sweep_nonce()`, `token_config(token)`, `is_destination_allowed(destination)`, `window_spent(token, window_bucket)`, `total_swept(token)`, `total_rescued(token)`, `sweep_record(sweep_id)`.
   - Storage TTL constants (`types.rs:15–17`): instance storage `INSTANCE_BUMP_TARGET = 518,400` ledgers (~30 days); persistent `UsedSweepId` / `TotalSwept` / `TotalRescued` / `TokenWindowSpent` `PERSISTENT_BUMP_TARGET = 3,110,400` ledgers (~180 days).
2. **Existing Shared Core (`packages/core/src/`):**
   - Exact branded `U64`, `I128`, `PositiveI128`, `NonNegativeI128`, `LedgerSeq`, `checkedAddI128`/`checkedSubI128` (`numeric.ts`).
   - Deterministic `deriveSweepId(vaultContractId, expectedNonce, sweepBatchId)` and `deriveVaultSettlerLockKey(vaultId)` (`identifiers.ts`).
   - Fixed-window `computeWindowBucket()`, oldest-first `planSweepBatch()`, and expanded `evaluateReconciliation()` (`accounting.ts`).
   - `evaluateVaultEligibility()` (`eligibility.ts`) and `decodeVaultInfoScVal()`, `decodeTokenConfigScVal()`, `decodeSweepRecordScVal()`, `extractExecutableWasmHashHex()`, `parseVaultErrorCode()` (`vault-codec.ts`).
   - `assertDepositTransition()` and `assertSweepBatchTransition()` (`state-machines.ts`).
3. **Existing Database & Indexer (`db/migrations/0001_init.sql`, `0002_indexer_metadata.sql`, `packages/db/src/`):**
   - `0001_init.sql` (`b4f22354...724b`) already provides `vaults`, `vault_tokens`, `vault_destinations`, `deposits`, `sweep_batches` (including `uq_sweep_batches_active_nonce` partial unique index over `('PREPARING', 'SUBMITTING', 'SUBMITTED', 'CONFIRMED', 'RECONCILIATION_REQUIRED')`), `reconciliation_runs`, and `audit_logs`.
   - `packages/db/src/pool.ts` provides `assertPgStringNumericParsers()`, `withClientTransaction()`, and hardened `withTryAdvisoryLock()` (destroying pooled sessions on unlock failure).
   - `packages/db/src/indexer-repo.ts` provides `getTokenAccountingSummary()` (including `clawbackOut`, `rescuedOut`, `conservativeNetAvailableEstimate`) and vault-scoped `sweep_id` attribute parity + nonce-conflict fail-closed halting.

### 1.2 Material Gaps & Subtleties Uncovered During Inspection (Must Be Addressed in Phase 3D)

| # | Location Inspected | Material Finding | Required Phase 3D Design Action |
|---|---|---|---|
| **G-1** | `contracts/wflow-vault/src/lib.rs:293–303` | **`rescue_token()` does NOT require `paused == true`.** Cold `Admin` can invoke `rescue_token()` while the vault is unpaused (`paused == false`), concurrently consuming the shared `SweepNonce` and reducing `vault_balance(token)` while `Settler` is active. Furthermore, `indexer-repo.ts:862–878` logs `OUT_OF_BAND_RESCUE_INDEXED` without halting the vault when no local batch occupies that nonce. | `Settler` must verify live on-chain `sweep_nonce()`, `vault_balance(sac)`, `total_swept(sac)`, and `total_rescued(sac)` on every cycle, run ledger-barrier reconciliation against indexed `chain_events`, and cap sweep amounts by `min(onChainVaultBalance, conservativeNetAvailableEstimate)` while halting on any balance/total drift. |
| **G-2** | `packages/core/src/state-machines.ts:262–305` | **`assertSweepBatchTransition('RECONCILIATION_REQUIRED', 'FAILED_RETRYABLE', ctx)` currently hardcodes `ctx.txStatus !== 'NOT_FOUND'` (L275).** When a submitted transaction is consensus-finalized on-chain as `FAILED` (e.g., `VaultPaused #4` or `ExceedsWindowLimit #13`), `txStatus === 'FAILED'` is *stronger* proof than `NOT_FOUND` that the tx will never execute, yet `state-machines.ts` currently throws! | Refine `assertSweepBatchTransition` in `packages/core/src/state-machines.ts` (backward-compatible) to allow `RECONCILIATION_REQUIRED -> FAILED_RETRYABLE` for EITHER: (a) `txStatus === 'FAILED'` AND `onChainNonce === expectedNonce` AND `sweepRecordState === 'CLEAN_NONE'` AND `!archivalOrRpcError`, OR (b) `txStatus === 'NOT_FOUND'` AND `latestLedger > timeoutLedger + 2n` AND `onChainNonce === expectedNonce` AND `sweepRecordState === 'CLEAN_NONE'` AND `!archivalOrRpcError`. |
| **G-3** | `packages/core/src/eligibility.ts:86–91` | `evaluateVaultEligibility()` checks `streamStatuses` for `'RETENTION_GAP_HALTED'` and `'ERROR_HALTED'`, but **does NOT block `canCreateNewSweep` when a stream is `'BACKFILLING'`** (nor when `streamStatuses` is empty, e.g., checkpoints not yet initialized). | Block `canCreateNewSweep` whenever `streamStatuses.length === 0` or any stream status !== `'RUNNING'` (including `'BACKFILLING'`). Keep passive indexing and read-only in-flight resolution unaffected. |
| **G-4** | `db/migrations/0001_init.sql:47–56` | **`vault_destinations` lacks destination routing/selection metadata.** Up to `16` enabled destinations can exist per vault (`MAX_ALLOWED_DESTINATIONS = 16`), so when `> 1` destination is enabled, there is no deterministic rule for which treasury destination receives a `(vault_id, sac_contract_id)` sweep. | Add explicit destination binding (`default_destination_id UUID REFERENCES vault_destinations(id)` nullable on `vault_tokens`) in forward-only `0003_settler_audit.sql`: if `vault_tokens.default_destination_id` is set, use it (requiring `enabled = TRUE` both in DB and on-chain); if `NULL`, permit automatic selection **only** when exactly `1` `enabled = TRUE` row exists in `vault_destinations` for that vault—otherwise fail closed (`AMBIGUOUS_OR_MISSING_DESTINATION`). |
| **G-5** | `db/migrations/0001_init.sql:117–148` | **`sweep_batches` lacks durable historical membership after unlink and lacks a structured per-attempt/simulation/reconciliation log.** Once a failed batch unlinks deposits (`deposits.sweep_batch_id = NULL`), which deposits were in that batch is lost; similarly, simulation results, `VaultError` codes, RPC provider responses, and on-chain nonce observations need durable structured audit rows. | Add forward-only `0003_settler_audit.sql` introducing immutable `sweep_batch_deposits` (join table preserving historical membership permanently) and `sweep_attempts` (append-only audit log of every pre-flight check, simulation, signing, submission, tx poll, and reconciliation probe) plus `vault_tokens.default_destination_id` and `sweep_batches.tx_max_ledger` / `last_reconciled_at` metadata. Leave `0001_init.sql` and `0002_indexer_metadata.sql` completely untouched. |
| **G-6** | Stellar CAP-21 `LedgerBounds` vs wall-clock `TimeBounds` | `setTimeout(seconds)` produces wall-clock `TimeBounds`, whose ledger correspondence drifts with variable ledger close times. `timeout_ledger + 2` safety proofs require **consensus-enforced `LedgerBounds`** (`maxLedger` is exclusive in Stellar Core). | Every Soroban sweep transaction MUST set CAP-21 `LedgerBounds { minLedger: 0, maxLedger: timeoutLedger }` (in addition to bounded `TimeBounds`) so once `latestLedger >= timeoutLedger` (checked with `+2` safety margin: `latestLedger > timeoutLedger + 2n`), Stellar Core consensus mathematically forbids inclusion of that transaction in any future ledger. |
| **G-7** | Milestone 3D runs before Milestone 3E (`apps/keeper`) | `evaluateVaultEligibility()` requires fresh `vaults.last_health_check_at`, `last_verified_wasm_hash`, and fresh `reconciliation_runs` (`status = 'MATCH'`). Because `apps/keeper` is Milestone 3E, `apps/settler` must not bypass these checks or depend on unbuilt services. | Embed a deterministic **Pre-Flight On-Chain Verification & Ledger-Barrier Reconciliation** step inside `apps/settler` that reads live `getLedgerEntries` (exact Wasm hash), `vault_info()`, `vault_balance(sac)`, `total_swept(sac)`, and `total_rescued(sac)` (waiting for `SAC_TOKEN` and `VAULT_CONTRACT` checkpoints `>= snapshotLedger`), persists fresh `reconciliation_runs` + `vaults.last_health_check_at` / `last_verified_wasm_hash`, and evaluates `evaluateVaultEligibility()` fail-closed. Milestone 3E `Keeper` will later run the same checks on an independent cadence plus TTL bumps. |

---

## 2. Core Safety Model: Distinguishing DB Idempotency, Submission, and On-Chain Replay Protection

W-Flow explicitly **does not** claim "exactly-once blockchain execution" as a network primitive. Stellar RPC transaction submission over a network is inherently **at-least-once / outcome-ambiguous** across process crashes, TCP resets, and RPC timeouts.

Instead, W-Flow achieves **at-most-once settlement execution with zero duplicate sweeps and deterministic convergence** by composing three independent layers:

| Layer | Mechanism | What It Guarantees | What It Cannot Alone Guarantee |
|---|---|---|---|
| **1. Off-Chain DB Idempotency & Exclusive Claiming** | Per-vault `pg_try_advisory_lock(deriveVaultSettlerLockKey(vaultId))`, partial unique index `uq_sweep_batches_active_nonce`, `deposits.sweep_batch_id` + `FOR UPDATE SKIP LOCKED`, CAS `UPDATE ... WHERE state = $expected`, write-ahead `PREPARING -> SUBMITTING`. | At most one active batch per `(vault_id, expected_nonce)`; no deposit can enter two active batches; no signed tx is ever transmitted before its `tx_hash` & `timeout_ledger` are durable on disk. | Cannot tell whether a tx transmitted right before a crash reached Stellar validators; cannot stop out-of-band Admin `rescue_token`. |
| **2. Consensus-Bounded Transaction Submission** | Deterministic `tx_hash` computed locally after signing (before network I/O), Stellar classic account `sequence_number`, and CAP-21 `LedgerBounds { minLedger: 0, maxLedger: timeoutLedger }`. | Bounds submission ambiguity strictly to ledgers `< timeoutLedger`. Once `latestLedger > timeoutLedger + 2n`, the signed tx is permanently consensus-invalid and can never execute later. | `getTransaction(txHash)` has finite RPC retention (e.g., 24h–7d), so `NOT_FOUND` alone cannot prove non-execution after a long outage. |
| **3. On-Chain `WFlowVault` Replay Protection** | Monotonic instance-stored `DataKey::SweepNonce` (`u64`) + persistent `DataKey::UsedSweepId(BytesN<32>) -> SweepRecord` bound to `sha256("wflow:sweep:v1:" || vault_c || ":" || expected_nonce || ":" || sweep_batch_id)`. | Any `expected_nonce` can succeed **at most once** on-chain (`#14 InvalidNonce` thereafter); any `sweep_id` leaves a durable on-chain receipt (`#15 SweepIdAlreadyUsed`). Even if `getTransaction` expired after an 8-day outage, `onChainNonce === expectedNonce` + clean `sweep_record === None` proves non-execution. | Persistent `UsedSweepId` entries can enter Stellar Hot Archive if un-bumped past 180 days; therefore archival/RPC read errors on `sweep_record()` **always fail closed** (`RECONCILIATION_REQUIRED` + vault halt) and are never treated as `None`. |

---

## 3. Proposed Settlement Worker Architecture

### 3.1 Process & Security Boundaries
`apps/settler` is a standalone process entrypoint inside the existing modular monorepo with strict separation from `apps/indexer`, `apps/api`, and out-of-band `Admin`/`Pauser` roles:

```text
packages/core  (pure domain, zero I/O, zero env, zero DB, zero keys)
      ▲
      │
packages/db    (PostgreSQL 16.16 pool, advisory locks, migrations, indexer-repo, settler-repo)
      ▲
      │
apps/settler   (Sweeper-only signer boundary; NEVER holds Admin or Pauser keys)
  ├── src/config.ts              Strict Zod env validation; forbids ADMIN/PAUSER keys; URL redaction
  ├── src/signer.ts              Pluggable VaultSigner interface + LocalTestnetKeypairSigner (dev/Testnet)
  ├── src/rpc-client.ts          Reuses/extends FailoverRpcManager with Soroban simulate/prepare/send/getTransaction/getLedgerEntries
  ├── src/tx-builder.ts          Builds WFlowVault::sweep() tx with CAP-21 LedgerBounds, simulation & auth/Wasm/footprint validation
  ├── src/recovery.ts            Deterministic RECONCILIATION_REQUIRED / SUBMITTING / SUBMITTED / PREPARING recovery engine
  ├── src/vault-settler.ts       Single-vault advisory-locked settlement orchestrator (recovery-first, pre-flight gate, batching, submit, confirm)
  ├── src/scheduler.ts           Bounded-concurrency multi-vault scheduler with graceful in-flight shutdown & health state
  └── src/main.ts                Process entrypoint (SIGINT/SIGTERM graceful drain)
```

### 3.2 Settlement Eligibility Rules (Area A)
A deposit row is eligible for settlement **if and only if ALL of the following hold**:

1. **Deposit-Level Invariants (enforced in SQL query AND re-asserted in `packages/core::planSweepBatch`):**
   - `deposits.classification = 'ATTRIBUTED'` (strictly excludes `UNATTRIBUTED_NO_MUXED_ID`, `UNATTRIBUTED_UNKNOWN_ID`, `DISABLED_ADDRESS_DEPOSIT`, `OTHER_INCOMING_CREDIT`).
   - `deposits.status = 'CONFIRMED'` (strictly excludes `QUARANTINED`, `MANUALLY_RESOLVED`, `SWEEP_QUEUED`, `SWEPT`).
   - `deposits.sweep_batch_id IS NULL` (cannot belong to any active batch).
   - `deposits.customer_id IS NOT NULL` AND `deposits.deposit_address_id IS NOT NULL`.
   - `deposits.amount_stroops > 0`.
   - **Manual quarantine lock preserved:** Per approved Milestone 3B Decision 1, `QUARANTINED -> MANUALLY_RESOLVED` is terminal; manually resolved deposits can **never** enter `CONFIRMED` or become settlement-eligible automatically.
   - **Clawback & disputed/unresolved exclusion:** If any SAC `clawback` event occurred on the vault, the vault is `HALTED` (`CLAWBACK_HALTED`) and `Settler` refuses all new sweeps; even after an audited operator unhalt, `effectiveBalanceCap = min(onChainVaultBalance, conservativeNetAvailableEstimate)` strictly deducts `clawbackOut`, and `evaluateReconciliation()` must pass with `deltaStroops === 0n`.
2. **Vault, Token, Destination & Indexer Eligibility (Fail-Closed Gate):**
   - `vaults.status = 'ACTIVE'` (blocks `PENDING_ACTIVATION`, `PAUSED`, `HALTED`, `RETIRED`).
   - `vaults.paused_on_chain = FALSE` AND live `vault_info().paused === false`.
   - Live on-chain contract Wasm hash (`getLedgerEntries(ContractInstance)`) === `vaults.expected_wasm_hash` === pinned `contracts/wflow-vault/wasm-manifest.json` SHA-256 (`528dde1e...7ef63003`).
   - Live `vault_info()` supplementary fields match DB (`protocol_tag === 'WFLOWVLT'`, `version === 1`, `network_id`, `admin`, `sweeper === signer.publicKey`, `pauser`).
   - **Indexer catch-up & stream health barrier:** Every `VAULT_CONTRACT` and `index_enabled` `SAC_TOKEN` stream for this vault has `indexer_checkpoints.status = 'RUNNING'` (blocks on `ERROR_HALTED`, `RETENTION_GAP_HALTED`, `BACKFILLING`, or missing checkpoint) AND `last_processed_ledger >= snapshotLedger` AND lag `<= maxIndexerLagLedgers`.
   - **Zero unresolved batches & zero replacement batches (Safeguard S-3):** No existing `sweep_batches` row for `vault_id` in `('PREPARING', 'SUBMITTING', 'SUBMITTED', 'RECONCILIATION_REQUIRED')`. While any earlier batch on that vault remains ambiguous or in flight, `Settler` runs Recovery Mode exclusively and **never** creates a replacement batch or new `sweep_id`.
   - **Zero unreconciled `wflow_rescue` events (Approved Decision 4):** No `sweep_batches` row with `is_rescue = TRUE AND last_reconciled_at IS NULL`, no `chain_events (event_type = 'wflow_rescue')` lacking an audited operator reconciliation record, and live `vault.total_rescued(sac) === indexedRescuedOut`. If **any** newly observed `wflow_rescue` is unreconciled—even if `delta === 0n` and `onChainBalance >= confirmedUnsweptAttributed`—`Settler` halts the vault (`OUT_OF_BAND_RESCUE_RECONCILIATION_REQUIRED`), writes `audit_logs ('VAULT_HALTED_UNRECONCILED_RESCUE')`, and blocks all new sweeps until explicit audited operator reconciliation clears it.
   - **Token & destination allowlists (DB + On-Chain parity):**
     - `vault_tokens.sweep_enabled = TRUE` AND live `vault.token_config(sac)` exists with `enabled === true`.
     - Selected treasury destination exists in `vault_destinations` with `enabled = TRUE`, `destination !== vaultContractId`, AND live `vault.is_destination_allowed(destination) === true`.
   - **Fresh zero-drift reconciliation:** Expanded reconciliation at `snapshotLedger` passes `evaluateReconciliation().status === 'MATCH'` (`deltaStroops === 0n`, `totalSweptMatch === true`, `totalRescuedMatch === true`, `wasmHashMatch === true`).

### 3.3 Settlement Batching Rules (Area B)
- **Batch Scope & Destination Snapshotting (Safeguard S-1):** Strictly scoped to a single tuple **`(vault_id, sac_contract_id, destination_address)`**. Deposits from different vaults, different SAC tokens, or incompatible destinations are **never** mixed. Both `destination_address` and `destination_id` are **snapshotted immutably** onto `sweep_batches` at `TX 1` creation; subsequent changes to `vault_tokens.default_destination_id` affect only future batches and **never** alter an existing batch's destination.
- **Destination Selection:**
  1. If `vault_tokens.default_destination_id` is configured, select that `vault_destinations` row (enforced same-vault by composite FK `(vault_id, default_destination_id)` and checked `enabled = TRUE`).
  2. Otherwise, if `vault_destinations` has **exactly one** `enabled = TRUE` row for `vault_id`, select it.
  3. If `0` or `> 1` enabled destinations exist with no `default_destination_id`, **fail closed** (`AMBIGUOUS_OR_MISSING_DESTINATION`) and do not create a batch.
- **Deterministic Ordering & Sizing:**
  - Claim candidates in deterministic oldest-first order (`ORDER BY ledger ASC, deposit_id ASC`) using `FOR UPDATE SKIP LOCKED` inside the advisory-locked transaction, capped at `SETTLER_MAX_DEPOSITS_PER_BATCH` (default `500`, configurable `1..5000`).
  - Pass candidates to `packages/core::planSweepBatch()` with:
    - `vaultBalance = min(liveOnChainVaultBalance, tokenAccountingSummary.conservativeNetAvailableEstimate)`
    - `maxSingleSweep = min(dbToken.maxSingleSweep, onChainTokenConfig.maxSingleSweep)`
    - `windowLimit = min(dbToken.windowLimit, onChainTokenConfig.windowLimit)`
    - `windowSpent = liveOnChainWindowSpent` for `computeWindowBucket(latestLedger, onChainTokenConfig.windowLedgers)`
    - `minSweepThreshold = dbToken.minSweepThreshold`
  - **Defer cleanly** (no batch row created, no error) if `planSweepBatch()` returns `DEFER` (`NO_ELIGIBLE_DEPOSITS`, `WINDOW_EXHAUSTED`, `INSUFFICIENT_VAULT_BALANCE`, `BELOW_MIN_THRESHOLD`).
- **Deterministic Identifiers & Immutable Membership Proof (Safeguard S-2):**
  - `sweep_batch_id`: UUID v4 generated at TX 1 (`PREPARING`) creation and persisted atomically with deposit links.
  - `sweep_id`: `deriveSweepId({ vaultContractId, expectedNonce, sweepBatchId })` (`sha256("wflow:sweep:v1:" || vault_c || ":" || expected_nonce || ":" || sweep_batch_id)`).
  - `membership_hash`: `computeBatchMembershipHash(selectedDeposits)` (`sha256("wflow:batch-members:v1:" || canonical sorted "depositId:amountStroops" lines)`), stored immutably on `sweep_batches` at TX 1 alongside append-only `sweep_batch_deposits` rows and re-verified before signing, submission, and confirmation.

---

## 4. Detailed Transaction Lifecycle, State Transitions & Write-Ahead Safety (Area D)

```mermaid
stateDiagram-v2
    [*] --> PREPARING: Advisory lock + pre-flight gate + TX 1 (claim deposits + sweep_batch_deposits)
    PREPARING --> SUBMITTING: Build with LedgerBounds + simulate + validate + sign + TX 2 (persist tx_hash, seq, maxLedger)
    PREPARING --> FAILED_RETRYABLE: Pre-sign failure OR crash before TX 2 (tx_hash IS NULL) -> unlink deposits
    SUBMITTING --> SUBMITTED: sendTransaction PENDING or DUPLICATE (TX 3)
    SUBMITTING --> RECONCILIATION_REQUIRED: Crash after TX 2, timeout, 5xx, TRY_AGAIN_LATER, or ERROR
    SUBMITTED --> CONFIRMED: getTransaction SUCCESS + VAULT_CONTRACT wflow_sweep indexed -> deposits SWEPT
    SUBMITTED --> RECONCILIATION_REQUIRED: Crash, getTransaction FAILED, timeout_ledger exceeded, or RPC error
    RECONCILIATION_REQUIRED --> CONFIRMED: on_chain_nonce > expected_nonce AND matching wflow_sweep/sweep_record found
    RECONCILIATION_REQUIRED --> FAILED_TERMINAL: on_chain_nonce > expected_nonce AND proven different sweep_id consumed nonce -> unlink deposits
    RECONCILIATION_REQUIRED --> FAILED_RETRYABLE: (tx FAILED OR (tx NOT_FOUND & latest > maxLedger+2)) AND nonce unchanged AND sweep_record CLEAN_NONE -> unlink deposits
    FAILED_RETRYABLE --> [*]
    FAILED_TERMINAL --> [*]
    CONFIRMED --> [*]
```

### 4.1 Exact 10-Step Ordered Write-Ahead Lifecycle

1. **Acquire Per-Vault Lock & Check Recovery First:** Acquire `pg_try_advisory_lock(deriveVaultSettlerLockKey(vaultId))`. Query for any `sweep_batches` row in `('PREPARING', 'SUBMITTING', 'SUBMITTED', 'RECONCILIATION_REQUIRED')`. If found, execute **Recovery Mode (Section 6)** and exit the vault cycle without creating a new batch.
2. **Pre-Flight On-Chain & Indexer Gate:**
   - Query `getHealth()` (`latestLedger`) and verify all vault streams are `RUNNING` and caught up (`last_processed_ledger >= snapshotLedger` within `maxIndexerLagLedgers`).
   - Query live `getLedgerEntries(ContractInstance)` -> verify exact Wasm hash (`528dde1e...7ef63003`).
   - Simulate `vault_info()`, `token_config(sac)`, `is_destination_allowed(dest)`, `vault_balance(sac)`, `window_spent(sac, bucket)`, `total_swept(sac)`, `total_rescued(sac)`.
   - Verify `vault_info().sweeper === signer.publicKey`, `!paused`, allowlists match, and `evaluateReconciliation().status === 'MATCH'` (`delta === 0n`). Persist fresh `reconciliation_runs` & `vaults.last_health_check_at`/`last_verified_wasm_hash`.
   - Run `evaluateVaultEligibility()` fail-closed.
3. **Select Eligible Deposits & Commit TX 1 (`PREPARING`):**
   - Lock eligible deposits (`FOR UPDATE SKIP LOCKED`), size with `planSweepBatch()`.
   - Compute deterministic `sweep_id` and `membership_hash`.
   - Atomically in **TX 1**:
     - Insert `sweep_batches` with `state = 'PREPARING'`, snapshotted `network_passphrase`, `vault_contract_id`, `destination_id`, `destination_address`, `expected_nonce = onChainNonce`, `sweep_id`, `amount_stroops`, `membership_hash`, `pre_sweep_balance_stroops = onChainVaultBalance`, `tx_hash = NULL`.
     - Insert immutable rows into `sweep_batch_deposits (sweep_batch_id, deposit_id, amount_stroops)`.
     - Update selected `deposits SET status = 'SWEEP_QUEUED', sweep_batch_id = $batchId WHERE status = 'CONFIRMED' AND sweep_batch_id IS NULL`.
     - Append `sweep_attempts (phase = 'PREPARING', outcome = 'OK')` and `audit_logs ('SWEEP_BATCH_CREATED')`.
4. **Build & Simulate Exact Soroban Transaction (Outside DB TX, Zero Network Broadcast):**
   - Always build from the **snapshotted `sweep_batches` row** (never re-reading `vault_tokens.default_destination_id`) after verifying `batch.network_passphrase`, `batch.vault_contract_id`, `batch.sweep_id`, and `membership_hash` against `sweep_batch_deposits`.
   - Fetch Sweeper source account sequence from RPC (`getAccount(signer.publicKey)`).
   - Compute `timeoutLedger = latestLedger + SWEEP_TX_TIMEOUT_LEDGERS` (default `24` ledgers, configurable `6..120`).
   - Build `TransactionBuilder` with:
     - `Memo.none()`
     - **CAP-21 `setLedgerbounds({ minLedger: 0, maxLedger: timeoutLedger })`** (consensus-enforced exclusive upper bound: tx is valid strictly for `ledger < maxLedger`; verified preserved by `@stellar/stellar-sdk@17.5.0`'s `TransactionBuilder.cloneFrom`)
     - Wall-clock `TimeBounds` safety envelope (`setTimeout(timeoutLedger * 10)`)
     - Single operation: `vaultContract.call('sweep', u64(expectedNonce), BytesN<32>(sweepId), Address(sac), Address(batch.destinationAddress), i128(amount))`
   - **Call `simulateTransaction()` explicitly — DO NOT call `server.prepareTransaction()` directly!** *(Verified in `@stellar/stellar-sdk@17.5.0`: `prepareTransaction()` only throws on `Api.isSimulationError` and silently assembles transactions even when `Api.isSimulationRestore` / `restorePreamble` is present!)*
5. **Strict Pre-Sign Validation & Assembly (Fail Closed Before Signing):**
   - Reject `Api.isSimulationError(sim)` (log exact `VaultError` code in `sweep_attempts`; if `VaultPaused #4`, `TokenNotAllowed #7`, `DestinationNotAllowed #8`, or `Unauthorized #3`, also halt/pause vault as appropriate; transition `PREPARING -> FAILED_RETRYABLE` and unlink deposits because `tx_hash IS NULL`).
   - **Archival Safety Gate:** Check `Api.isSimulationRestore(sim)` (`sim.restorePreamble !== undefined`) **before** calling `rpc.assembleTransaction()`. Any unexpected `restorePreamble` (especially referencing `UsedSweepId` or vault state) **aborts assembly, refuses to sign, halts the vault (`ARCHIVAL_OR_RPC_ERROR_HALTED`), and records `sweep_attempts`**.
   - Assemble strictly via `rpc.assembleTransaction(rawTx, sim).build()` (verified to preserve `ledgerBounds`, `timeBounds`, `memo`, `source`, and `sequence`).
   - **Authorization & Footprint Validation:** Confirm target contract is strictly `batch.vaultContractId`, method is `'sweep'`, args match the snapshotted batch, `op.auth` contains zero sub-invocations and no third-party address auth, and assembled total fee `<= SETTLER_MAX_FEE_STROOPS`.
6. **Sign In-Memory & Commit TX 2 (`SUBMITTING` — Strictly BEFORE `sendTransaction`):**
   - Pass the assembled transaction XDR to `VaultSigner.signSweepTransaction(preparedTxXdr, context)` (which independently re-validates the complete XDR per Safeguard S-4).
   - Compute exact deterministic **`txHash = signedTx.hash().toString('hex')`** locally.
   - **Atomically commit TX 2 (`PREPARING -> SUBMITTING` CAS):**
     - Update `sweep_batches SET state = 'SUBMITTING', tx_hash = $txHash, signer_public_key = $signerPub, source_account_seq = $seq, timeout_ledger = $timeoutLedger, fee_stroops = $feeStroops, submitted_at = now() WHERE sweep_batch_id = $id AND state = 'PREPARING'`.
     - Insert `sweep_attempts (phase = 'SUBMITTING', tx_hash, source_account_seq, timeout_ledger, fee_stroops, outcome = 'SIGNED_WRITE_AHEAD')`.
   - **Signed XDR bytes MUST NOT leave process memory until TX 2 `COMMIT` succeeds, and are NEVER persisted to PostgreSQL.**
7. **Submit Signed Transaction (`sendTransaction`) & Exact-Envelope Timeout Handling:**
   - Send the in-memory `signedTransactionXdr` over RPC.
   - **Bounded In-Memory Exact-Envelope Retry:** If `sendTransaction` returns transient `TRY_AGAIN_LATER`, HTTP 429/5xx, or a network timeout **and** `latestLedger < timeoutLedger - 2n`, `Settler` may retry submitting the **exact same in-memory `signedTransactionXdr`** (bounded retries + Secondary failover). Because the envelope carries the identical `tx_hash`, `source_account_seq`, and `LedgerBounds.maxLedger`, re-broadcasting the identical envelope is **100% protocol-idempotent** (Stellar Core returns `DUPLICATE` if already queued).
   - Record response in `sweep_attempts (phase = 'SUBMIT')`:
     - `PENDING` or `DUPLICATE` -> CAS update `SUBMITTING -> SUBMITTED` (TX 3).
     - `ERROR`, exhausted transient retries, or process crash -> CAS update `SUBMITTING -> RECONCILIATION_REQUIRED` (TX 3) and enter **Recovery Mode**. **Never** build or sign a replacement envelope while the earlier attempt remains un-expired or ambiguous!
8. **Poll & Verify On-Chain Result (`getTransaction`):**
   - Poll `getTransaction(txHash)` with bounded backoff up to `timeoutLedger + 2`:
     - `SUCCESS`: confirm transaction ledger `confirmedLedger`, wait for `VAULT_CONTRACT` indexer stream to index `wflow_sweep` at `(vault_id, sweep_id, expected_nonce)` (or observe Stream B already transitioned batch to `CONFIRMED`).
     - `FAILED`: transition `SUBMITTED -> RECONCILIATION_REQUIRED` and enter Recovery Mode to verify `on_chain_nonce === expected_nonce` + `sweep_record === CLEAN_NONE` before unlinking.
     - `NOT_FOUND` past `timeoutLedger + 2` or persistent RPC errors: transition `SUBMITTED -> RECONCILIATION_REQUIRED` and enter Recovery Mode.
9. **Reconcile Vault State & Confirm Outcome:**
   - Once Stream B indexes `wflow_sweep` matching `(vault_id, sweep_id, expected_nonce, token, destination, amount)` (already enforced by hardened `indexer-repo.ts`), the batch is `CONFIRMED` with `vault_event_id` and `confirmed_ledger`, and all linked `SWEEP_QUEUED` deposits are atomically `SWEPT`.
   - `Settler` verifies post-sweep `vault_balance(sac)` and `total_swept(sac)` match expected post-sweep balance (`delta === 0n`) and appends a `reconciliation_runs` snapshot + `sweep_attempts (phase = 'CONFIRMED')`.
10. **Deposit Release Rule:**
    - Deposits transition `SWEEP_QUEUED -> CONFIRMED` (`sweep_batch_id = NULL`) **ONLY** when the linked batch reaches a proven non-execution state (`PREPARING -> FAILED_RETRYABLE` with `tx_hash IS NULL`, `RECONCILIATION_REQUIRED -> FAILED_RETRYABLE` with proven `CLEAN_NONE` + unchanged nonce + finalized failure/expiry, or `RECONCILIATION_REQUIRED -> FAILED_TERMINAL` with proven competing `sweep_id` at `expected_nonce`).

### 4.2 Explicit Crash-Window Analysis (Between Persisting `tx_hash` and Submitting)

| Crash Boundary | Persisted DB State on Restart | Network / Chain Possibility | Recovery Behavior | Double-Sweep Possible? |
|---|---|---|---|---|
| **Crash before TX 1 commits** | No `sweep_batches` row; deposits still `CONFIRMED`. | Zero tx built or sent. | Normal next cycle re-selects deposits. | **No** |
| **Crash after TX 1 (`PREPARING`), before TX 2 commits** | `state = 'PREPARING'`, `tx_hash IS NULL`, deposits `SWEEP_QUEUED`. | Even if `signTransaction()` finished in memory, signed bytes were **never** transmitted prior to TX 2 `COMMIT`. | Restart detects `PREPARING` (`tx_hash IS NULL`) -> transitions `FAILED_RETRYABLE`, unlinks deposits back to `CONFIRMED`. | **No** |
| **Crash AFTER TX 2 commits (`SUBMITTING`), BEFORE `sendTransaction()` hits socket** | `state = 'SUBMITTING'`, `tx_hash` & `timeout_ledger` persisted. | Tx never reached network, **but** process cannot distinguish this from post-send crash. | Transitions to `RECONCILIATION_REQUIRED`, polls `getTransaction(txHash)` until `latestLedger > timeoutLedger + 2n` (`LedgerBounds.maxLedger` guarantees permanent expiry), confirms `NOT_FOUND` + `onChainNonce === expectedNonce` + `sweep_record === CLEAN_NONE`, then marks `FAILED_RETRYABLE` and unlinks deposits. | **No** (bounded delay `<= timeoutLedger + 2`, ~2 min) |
| **Crash AFTER `sendTransaction()` hits socket, BEFORE TX 3 (`SUBMITTED`) commits** | `state = 'SUBMITTING'`, `tx_hash` & `timeout_ledger` persisted. | Tx may be pending, confirmed, failed, or dropped. | Identical to above: transitions `SUBMITTING -> RECONCILIATION_REQUIRED`, polls `getTransaction(txHash)` + `onChainNonce` + `VAULT_CONTRACT` events + `sweep_record`. If tx landed, converges to `CONFIRMED` & `SWEPT`; if dropped/expired, converges to `FAILED_RETRYABLE`. | **No** |
| **Crash AFTER TX 3 (`SUBMITTED`), BEFORE confirmation** | `state = 'SUBMITTED'`, `tx_hash` & `timeout_ledger` persisted. | Tx pending, confirmed, or failed. | Stream B indexes `wflow_sweep` -> auto-confirms batch to `CONFIRMED` & deposits `SWEPT`; otherwise Settler resumes polling `txHash` and reconciles identically. | **No** |

### 4.3 Verified Stellar Protocol Semantics: Source Account Sequence vs. `WFlowVault::SweepNonce` vs. `txFAILED`

Stellar's classic account `sequence_number` (on the Sweeper `G...` source account) and `WFlowVault`'s `DataKey::SweepNonce` (in contract instance storage) are **completely independent monotonic counters** with distinct failure semantics. Never conflate them during recovery or retry:

| Ledger Outcome | Classic `source_account_seq` (`signer.publicKey`) | Fee Charged | `WFlowVault::SweepNonce` (Instance Storage) | `WFlowVault::UsedSweepId` (Persistent Storage) | SAC Transfer & `TotalSwept` |
|---|---|---|---|---|---|
| **`txSUCCESS`** | **Consumed** (`seq -> seq + 1`) | Inclusion + used resource fee | **Incremented** (`N -> N + 1`) | **Persisted** (`Some(SweepRecord)`) | Executed & incremented |
| **`txFAILED`** (contract revert e.g. `#4 VaultPaused`, `#13 ExceedsWindowLimit`, `#16 InsufficientVaultBalance`, or SAC transfer trap) | **CONSUMED** (`seq -> seq + 1`) | Inclusion fee burned (refundable resource fee refunded) | **UNCHANGED (`N`)** — Soroban host atomically rolls back all contract state! | **NOT PERSISTED (`None`)** — atomically rolled back! | **ROLLED BACK** (zero balance change) |
| **`txFAILED`** caused by **`#14 InvalidNonce`** or **`#15 SweepIdAlreadyUsed`** | **CONSUMED** (`seq -> seq + 1`) | Inclusion fee burned | **ALREADY `> N`** (mutated by the *winning* earlier tx, NOT by this failed tx) | **`Some(record)`** (if `#15` from earlier tx) or **`None`** (if `#14` from competing `rescue_token`) | Not executed by this tx (inspect winning tx at nonce `N`!) |
| **Pre-inclusion rejection / drop** (`txBAD_SEQ`, `txTOO_LATE`, `txBAD_AUTH`, dropped / `NOT_FOUND`) | **NOT consumed by this tx** *(may still advance independently if another tx used the same `G...` account)* | None | **UNCHANGED (`N`)** | **NOT PERSISTED (`None`)** | Not executed |

**Operational Rules Enforced From This Table:**
1. **`source_account_seq` advancing NEVER proves `sweep()` succeeded** (it advances on `txFAILED` and on any unrelated transaction signed by the same `G...` account).
2. **Finalized `txFAILED` NEVER alone authorizes `FAILED_RETRYABLE`:** Because `#14 InvalidNonce` and `#15 SweepIdAlreadyUsed` also surface as `txFAILED`, transitioning `RECONCILIATION_REQUIRED -> FAILED_RETRYABLE` on `txStatus === 'FAILED'` STILL strictly requires `onChainNonce === expectedNonce` AND `sweep_record(sweep_id) === CLEAN_NONE` AND `!archivalOrRpcError`.
3. **Safe Resubmission After Expiry or Failure:** Once a batch reaches `FAILED_RETRYABLE` (either via finalized `txFAILED` + unchanged nonce + `CLEAN_NONE`, or via `NOT_FOUND` + `latestLedger > timeoutLedger + 2n` + unchanged nonce + `CLEAN_NONE`), `Settler` unlinks deposits and builds a **brand-new batch** on the next cycle with a new `sweep_batch_id`, new `sweep_id`, **fresh `getAccount(signer.publicKey)` sequence number** (never locally incremented or cached), and fresh CAP-21 `LedgerBounds.maxLedger`.
4. **No Early Bypass via `source_account_seq`:** Even if `account.sequence >= submitted_source_account_seq` while `txHash` is `NOT_FOUND`, `Settler` still waits for `latestLedger > timeoutLedger + 2n` (or finalized `txFAILED`) plus `onChainNonce` + `sweep_record` checks so a lagging RPC node cannot cause a premature retry.
5. **No Fee-Bump Wrapping in v1:** Milestone 3D does not wrap sweep transactions in `FeeBumpTransaction` (keeping a single 1:1 `tx_hash`). If fee-bumping is ever added in a future phase, both inner and outer hashes must be persisted.

---

## 5. Nonce & Concurrency Design (Area C)

1. **Per-Vault Single-Writer Serialization:**
   - Every vault's `WFlowVault` maintains a single global `DataKey::SweepNonce` (`u64`) shared across all tokens (`sweep()`) and out-of-band `rescue_token()`.
   - `apps/settler` acquires `pg_try_advisory_lock(deriveVaultSettlerLockKey(vaultId))` on a dedicated `PoolClient` (using hardened `withTryAdvisoryLock()` from `packages/db/src/pool.ts`).
   - Multiple vaults settle **concurrently** (bounded by `SETTLER_MAX_CONCURRENT_VAULTS`, default `4`), while concurrent workers targeting the **same** vault skip immediately (`LOCK_CONTENDED`) without blocking or racing.
2. **Database Enforcement (Defense-in-Depth Beyond Advisory Locks):**
   - `uq_sweep_batches_active_nonce` (`0001_init.sql:151–153`) enforces at the PostgreSQL index level that at most **one** `sweep_batches` row per `(vault_id, expected_nonce)` may exist in `('PREPARING', 'SUBMITTING', 'SUBMITTED', 'CONFIRMED', 'RECONCILIATION_REQUIRED')`.
   - Every `sweep_batches` state update uses strict Compare-and-Swap (`WHERE sweep_batch_id = $1 AND state = $expectedState`) and asserts `rowCount === 1`, preventing stale workers from overwriting Stream B confirmations or concurrent operator halts.
   - **Canonical Lock Ordering (Indexer + Settler Deadlock Prevention):** All multi-table transactions acquire row locks strictly in the order: `vaults` -> `sweep_batches` -> `deposits` (`ORDER BY deposit_id ASC`) -> `audit_logs`.
3. **Nonce Acquisition & Verification:**
   - `Settler` never increments a local counter blindly. It reads live `onChainNonce = vault.sweep_nonce()` from RPC, cross-checks that `onChainNonce` equals `MAX(confirmed_or_reconstructed expected_nonce) + 1` (or `0n` if none) from indexed `chain_events` (`wflow_sweep` / `wflow_rescue`).
   - If `onChainNonce` is **ahead** of indexed `VAULT_CONTRACT` events, `Settler` **defers** until Stream B catches up (preventing sweeping before an unindexed sweep/rescue is accounted for!).
   - If an observed nonce increases while a batch is active (`onChainNonce > batch.expected_nonce`), `Settler` **NEVER assumes** its batch succeeded: it catches up Stream B, inspects the indexed event at `nonce === batch.expected_nonce`, AND cross-checks `vault.sweep_record(batch.sweep_id)` before transitioning to either `CONFIRMED` (matching `sweep_id` + full attribute parity) or `FAILED_TERMINAL` (proven different `sweep_id`, e.g., Admin `rescue_token`).
4. **Shared Sweeper Source Account Sequencing (Multi-Vault Note):**
   - If two vaults share the **same** Sweeper `G...` Stellar account, concurrent transactions from two vaults would collide on the classic Stellar account's `sequence_number` (`tx_bad_seq`).
   - **Design Rule:** Either (a) use one distinct Sweeper `G...` account per vault, OR (b) serialize `prepare -> submit` by an additional per-signer advisory lock `deriveSignerAccountLockKey(signerPublicKey)`! Adding `deriveSignerAccountLockKey(signerPublicKey)` around the short `fetchAccount -> build -> sign -> sendTransaction` phase guarantees zero `tx_bad_seq` collisions even if multiple vaults share a Sweeper account!

---

## 6. Exhaustive Ambiguous Outcome & Crash Recovery Matrix (Area E)

```mermaid
flowchart TD
    Start["Active batch found on restart / poll"] --> State{Batch state?}
    State -->|PREPARING & tx_hash IS NULL| Prep["Mark FAILED_RETRYABLE + unlink deposits"]
    State -->|SUBMITTING / SUBMITTED / RECONCILIATION_REQUIRED| Poll["Poll getTransaction(tx_hash) + getHealth()"]
    Poll -->|SUCCESS| WaitIdx["Wait for VAULT_CONTRACT stream to index wflow_sweep"]
    WaitIdx -->|Matching sweep_id & parity| Conf["CONFIRMED + deposits SWEPT"]
    WaitIdx -->|Attribute mismatch| Halt["HALT vault + keep RECONCILIATION_REQUIRED"]
    Poll -->|FAILED| CheckFail["Check on_chain_nonce & sweep_record(sweep_id)"]
    CheckFail -->|Archival/RPC error| Halt
    CheckFail -->|nonce == expected & CLEAN_NONE| Retry["FAILED_RETRYABLE + unlink deposits"]
    CheckFail -->|nonce > expected| NonceAdv["Inspect indexed event at expected_nonce + sweep_record"]
    Poll -->|NOT_FOUND or RPC error| Exp{"latestLedger > timeoutLedger + 2 AND providers agree?"}
    Exp -->|No| Keep["Keep RECONCILIATION_REQUIRED; retry next tick"]
    Exp -->|Yes| NonceCheck{"Compare on_chain_nonce vs expected_nonce"}
    NonceCheck -->|Archival/RPC error or provider disagreement| Halt
    NonceCheck -->|on_chain_nonce > expected_nonce| NonceAdv
    NonceAdv -->|Same sweep_id & parity + event indexed| Conf
    NonceAdv -->|Different sweep_id proven (e.g. rescue_token)| Term["FAILED_TERMINAL + unlink deposits (if vault unhalted & recon MATCH)"]
    NonceAdv -->|Event missing / ambiguous| Halt
    NonceCheck -->|on_chain_nonce == expected_nonce| Probe["Simulate vault.sweep_record(sweep_id)"]
    Probe -->|CLEAN_NONE| Retry
    Probe -->|Some(record) or Archival/RPC error| Halt
```

| # | Scenario | Exact Recovery Procedure | Batch End State | Deposits Unlinked? | Vault Halted? |
|---|---|---|---|---|---|
| **1** | **Crash before TX 2 (`PREPARING`, `tx_hash IS NULL`)** | Signed tx was never transmitted. Assert `tx_hash IS NULL`, mark `FAILED_RETRYABLE`, unlink `SWEEP_QUEUED -> CONFIRMED`, log `sweep_attempts`. | `FAILED_RETRYABLE` | **Yes** | No |
| **2** | **Crash immediately after TX 2 or `sendTransaction()` (`SUBMITTING`)** | Move to `RECONCILIATION_REQUIRED` and enter recovery probe (`getTransaction` -> `onChainNonce` -> `sweep_record`). | Converges to `CONFIRMED`, `FAILED_RETRYABLE`, or `FAILED_TERMINAL` | Only on proven non-execution or proven competing nonce | Only on archival/parity/RPC conflict |
| **3** | **RPC timeout / HTTP 429 / 5xx during `sendTransaction()`** | Never re-sign or re-submit blindly. Transition `SUBMITTING -> RECONCILIATION_REQUIRED`; poll `getTransaction(txHash)` (failover to Secondary if needed). | `RECONCILIATION_REQUIRED` -> converges | No (until proven) | No (unless persistent mismatch/archival error) |
| **4** | **RPC returns `NOT_FOUND` for `txHash`** | **Never** treat `NOT_FOUND` as proof of non-execution while `latestLedger <= timeoutLedger + 2` (or if RPC errored). Wait until `latestLedger > timeoutLedger + 2` (`LedgerBounds.maxLedger` consensus expiry), then independently verify `onChainNonce === expectedNonce` AND `sweep_record(sweep_id) === CLEAN_NONE` (protects against `getTransaction` retention expiry too!). | Stays `RECONCILIATION_REQUIRED` until proven -> `FAILED_RETRYABLE` | **Only** after `latestLedger > timeoutLedger + 2`, `onChainNonce === expectedNonce`, and `CLEAN_NONE` | Only on archival error / invariant mismatch |
| **5** | **Transaction remains pending (`NOT_FOUND` / mempool before `timeoutLedger`)** | Keep `SUBMITTED` / `RECONCILIATION_REQUIRED` and poll on backoff schedule until `SUCCESS`, `FAILED`, or `latestLedger > timeoutLedger + 2`. | `SUBMITTED` / `RECONCILIATION_REQUIRED` | **No** | No |
| **6** | **Transaction succeeds on-chain, DB confirmation write fails** | On restart, Stream B (`VAULT_CONTRACT` indexer) and/or Settler recovery observes `getTransaction === SUCCESS` + indexed `wflow_sweep` with matching `sweep_id`, and idempotently commits `CONFIRMED` + `deposits = 'SWEPT'`. | `CONFIRMED` | **No (already swept)** | No |
| **7** | **Transaction fails on-chain (`getTransaction === FAILED`)** | Move `SUBMITTED -> RECONCILIATION_REQUIRED`. Inspect `VaultError`: verify `onChainNonce === expectedNonce` AND `sweep_record === CLEAN_NONE`. If `#4 VaultPaused` / `#7 TokenNotAllowed` / `#8 DestinationNotAllowed` / `#3 Unauthorized`, also sync pause/halt vault. If `#14 InvalidNonce` or `#15 SweepIdAlreadyUsed`, run Scenario 10/11. | `FAILED_RETRYABLE` (after nonce + `CLEAN_NONE` proof) | Only after proof | Yes on auth/allowlist/pause mismatch |
| **8** | **Database becomes unavailable mid-processing** | Before TX 2: tx never sent; retry safely once DB returns. After TX 2: in-flight tx is already recorded with `tx_hash` & `timeout_ledger`; scheduler stays alive (`F-03`-style transient DB classification) and runs Recovery Mode when DB reconnects. | Preserved atomically by Postgres | **No** | No |
| **9** | **Primary and Secondary RPC providers disagree** | If one reports `SUCCESS` and the other `NOT_FOUND` (lagging), trust `SUCCESS` once corroborated by `VAULT_CONTRACT` event / `onChainNonce`. If both report `latestLedger > timeoutLedger + 2` yet disagree on `onChainNonce`, `sweep_record`, or `txStatus`, **fail closed**: keep `RECONCILIATION_REQUIRED`, halt vault (`RPC_PROVIDER_DISAGREEMENT_HALTED`), record both provider payloads in `sweep_attempts` + `audit_logs`. | `RECONCILIATION_REQUIRED` | **No** | **Yes** |
| **10** | **On-chain nonce advances unexpectedly (`onChainNonce > expectedNonce`)** | Catch up `VAULT_CONTRACT` stream to `latestLedger`. Read `chain_events` at `sweep_nonce = expectedNonce` AND simulate `sweep_record(batch.sweep_id)`:<br>• Same `sweep_id` + full attribute parity -> `CONFIRMED` & `SWEPT`.<br>• Different `sweep_id` proven in `chain_events` AND `sweep_record(batch.sweep_id) === CLEAN_NONE` -> `FAILED_TERMINAL` (our tx can never succeed due to `#14 InvalidNonce`).<br>• Missing event / archival error / ambiguity -> keep `RECONCILIATION_REQUIRED` + halt vault. | `CONFIRMED`, `FAILED_TERMINAL`, or halted `RECONCILIATION_REQUIRED` | Only when different `sweep_id` is proven **and** vault is not halted | Yes if missing/ambiguous |
| **11** | **Admin `rescue_token` observed (active batch OR idle vault — Approved Decision 4)** | • **Competing active batch:** Phase 3C Indexer transitions local batch to `RECONCILIATION_REQUIRED` (never `FAILED_TERMINAL`), keeps deposits `SWEEP_QUEUED`, and halts vault (`NONCE_CONFLICT_RECONCILIATION_REQUIRED`). Settler verifies `onChainNonce > expectedNonce`, indexed `wflow_rescue` `sweep_id !== batch.sweep_id`, and `sweep_record(batch.sweep_id) === CLEAN_NONE`, recording audit proof while keeping vault `HALTED` and deposits locked until explicit audited operator reconciliation.<br>• **No active local batch (idle vault):** Even if `delta === 0n` and apparent remaining balance covers attributed deposits, Settler's pre-flight gate detects `is_rescue = TRUE AND last_reconciled_at IS NULL` (or `onChainTotalRescued > indexedRescuedOut`), **immediately halts the vault (`OUT_OF_BAND_RESCUE_RECONCILIATION_REQUIRED`)**, logs `VAULT_HALTED_UNRECONCILED_RESCUE`, and blocks all new sweeps until explicit audited operator reconciliation clears the rescue record and resumes the vault. | `RECONCILIATION_REQUIRED` (competing) or `CONFIRMED` with `last_reconciled_at IS NULL` (idle) | **No** while vault is `HALTED` | **Yes** (`HALTED` unconditionally until audited reconciliation) |
| **12** | **Contract pause or allowlist changes mid-processing** | Before TX 2: pre-sign simulation fails (`#4`/`#7`/`#8`), batch -> `FAILED_RETRYABLE`, deposits unlinked, vault paused/halted. After TX 2: if tx already included before pause, converges to `CONFIRMED`; if tx failed on-chain (`#4`/`#7`/`#8`), Scenario 7 confirms non-execution and releases deposits while vault remains paused/halted so no new sweep starts. | Converges safely | Only if non-execution proven | Yes (`paused_on_chain = TRUE` or `HALTED`) |
| **13** | **Archival / Hot Archive / reconciliation data unreadable** | Any RPC error, timeout, or `restorePreamble` / archival failure on `sweep_record()` or `getLedgerEntries()` or `vault_balance()` **MUST NEVER** be treated as `CLEAN_NONE` or unused `sweep_id`. Keep batch in `RECONCILIATION_REQUIRED`, keep deposits `SWEEP_QUEUED`, halt vault (`ARCHIVAL_OR_RPC_ERROR_HALTED`), and write `audit_logs`. | `RECONCILIATION_REQUIRED` | **NEVER** | **Yes** |

---

## 7. Signer Security Boundary (Area F)

1. **Role Isolation (Enforced at Startup):**
   - `apps/api` and `apps/indexer`: **zero** signing keys (`ForbiddenIndexerEnvError` already enforced in `apps/indexer`).
   - `apps/settler`: holds **ONLY** the Sweeper signing capability. Startup boot guard (`assertNoPrivilegedKeysInSettlerEnv`) **refuses to start** if `ADMIN_SECRET_KEY`, `PAUSER_SECRET_KEY`, `*_ADMIN_KEY*`, `*_PAUSER_KEY*`, or any mnemonic/seed phrase env var is present, and pre-flight verification confirms `signer.publicKey === vault_info().sweeper` and `signer.publicKey !== vault_info().admin` and `signer.publicKey !== vault_info().pauser`!
2. **Pluggable `VaultSigner` Interface (`apps/settler/src/signer.ts`):**
   ```ts
   export interface SweepSignContext {
     readonly vaultId: string;
     readonly vaultContractId: ContractId;
     readonly networkPassphrase: string;
     readonly sweepBatchId: string;
     readonly expectedNonce: U64;
     readonly sweepId: HexSha256;
     readonly sacContractId: ContractId;
     readonly destinationAddress: StellarAddress;
     readonly amountStroops: PositiveI128;
     readonly maxLedger: LedgerSeq;
     readonly maxFeeStroops: U64;
   }

   export interface VaultSigner {
     readonly signerId: string;
     readonly publicKey: AccountAddress;
     signSweepTransaction(
       preparedTransactionXdr: string,
       context: SweepSignContext,
     ): Promise<{
       readonly signedTransactionXdr: string;
       readonly txHash: HexSha256;
     }>;
   }
   ```
   - **Independent Signer-Side Transaction Validation (Safeguard S-4, Verified Against `@stellar/stellar-sdk@17.5.0`):** Before touching any private key, `signSweepTransaction()` parses `preparedTransactionXdr` via `TransactionBuilder.fromXDR(preparedTransactionXdr, context.networkPassphrase)` and independently validates all 11 assertions:
     1. **Envelope type:** `parsed instanceof Transaction` (unconditionally rejects `FeeBumpTransaction` / `'innerTransaction' in parsed`).
     2. **Network passphrase:** `LocalTestnetKeypairSigner` explicitly refuses `Networks.PUBLIC` (Mainnet passphrase).
     3. **Source account & extra signers:** `tx.source === this.publicKey` (classic `G...` only; rejects muxed `M...` source), `tx.extraSigners` is empty (`length === 0`), and `op.source` is `undefined` or `=== this.publicKey` (blocks operation-level source account hijacking).
     4. **Exact fee cap:** `parseU64(tx.fee) <= context.maxFeeStroops` (exact `BigInt`, zero JS `Number`).
     5. **Memo:** `tx.memo.type === 'none'` (strictly `Memo.none()`).
     6. **Consensus-enforced preconditions:** CAP-21 `tx.ledgerBounds` is present with `minLedger === 0` and `BigInt(tx.ledgerBounds.maxLedger) === context.maxLedger` (`> 0n`, rejecting missing or unbounded `maxLedger === 0`), AND `tx.timeBounds` has finite `BigInt(maxTime) > 0n`.
     7. **Single Soroban contract invocation:** `tx.operations.length === 1`, `op.type === 'invokeHostFunction'`, and `op.func.type === 'hostFunctionTypeInvokeContract'` (rejects contract creation, Wasm upload, TTL/restore ops, or classic payment ops).
     8. **Contract identity & method:** `op.func.invokeContract.contractAddress` === `context.vaultContractId` and `functionName` === `'sweep'` (rejects `rescue_token`, `set_sweeper`, `propose_admin`, `pause`, etc.).
     9. **Complete 5-argument parity decoded from raw ScVals:** `args.length === 5`; `args[0]` (`u64`) === `context.expectedNonce`; `args[1]` (`BytesN<32>`) === `context.sweepId` === `deriveSweepId({ vaultContractId, expectedNonce, sweepBatchId })`; `args[2]` (`Address`) === `context.sacContractId`; `args[3]` (`Address`) === `context.destinationAddress` (`!== context.vaultContractId`); `args[4]` (`i128`) === `context.amountStroops` (`> 0n`).
     10. **Soroban authorization entries (`op.auth`) & invocation scope (CAP-46-11 / Protocol 30):** Because v1 executes with `tx.source === sweeper` and `WFlowVault::sweep()` authorizes its internal `token_client.transfer(&vault_addr, ...)` via contract self-auth (`vault_addr`), `op.auth` MUST satisfy:
         - `op.auth.length <= 1` (either `0` for implicit top-level invoker auth, or `1` explicit source-account entry).
         - If `op.auth.length === 1`:
           - `entry.credentials.type === 'sorobanCredentialsSourceAccount'` (rejects `sorobanCredentialsAddress`, `sorobanCredentialsAddressV2`, and `sorobanCredentialsAddressWithDelegates` in v1!).
           - `entry.rootInvocation.function.type === 'sorobanAuthorizedFunctionTypeContractFn'` (rejects `CreateContractHostFn` / `CreateContractV2HostFn`).
           - `rootInvocation.function.contractFn` matches `context.vaultContractId`, `'sweep'`, and the exact same 5 arguments.
           - **`entry.rootInvocation.subInvocations.length === 0`** (CRITICAL: blocks any injected nested sub-invocation on the Sweeper account, such as a spoofed `sac.transfer(sweeper, attacker, ...)` attempting to drain the Sweeper's own balance!).
     11. **Deterministic hash return:** Signs in memory and returns `{ signedTransactionXdr, txHash }` where `txHash = tx.hash().toString('hex')` matches pre-broadcast write-ahead storage without ever logging secret material.
   - **Milestone 3D Implementation:** `LocalTestnetKeypairSigner` (for local/Testnet only, explicitly refusing `Networks.PUBLIC` mainnet passphrase unless a future HSM/KMS adapter is wired!). Secret seed is read from `SWEEPER_SECRET_KEY` (never stored in DB, never passed into `pino`, never serialized into errors or `sweep_attempts`).
   - **Future Production Path (Out of Scope for 3D):** Swap `LocalTestnetKeypairSigner` with `AwsKmsVaultSigner` / `GcpKmsVaultSigner` / `HsmVaultSigner` implementing the exact same `VaultSigner` interface with zero changes to `apps/settler` orchestration.

---

## 8. Database Changes & Forward-Only Migration Proposal (`0003_settler_audit.sql`) (Area G)

- `db/migrations/0001_init.sql` (`b4f22354...724b`) and `db/migrations/0002_indexer_metadata.sql` (`055780a5...21f4`) remain **100% untouched**.
- Proposed forward-only **`db/migrations/0003_settler_audit.sql`** (purely additive, preserving all existing data):

```sql
-- W-Flow Phase 3 — Milestone 3D Settlement Worker Audit & Destination Routing
-- Forward-only migration: leaves 0001_init.sql and 0002_indexer_metadata.sql untouched.
-- All new columns on existing tables are nullable so Phase 3C indexer inserts remain 100% compatible.

-- 1. Enable same-vault composite FK targeting vault_destinations(vault_id, id)
ALTER TABLE vault_destinations
    ADD CONSTRAINT uq_vault_destinations_vault_id_id UNIQUE (vault_id, id);

-- 2. Optional deterministic default treasury destination per (vault, token), enforced same-vault
ALTER TABLE vault_tokens
    ADD COLUMN default_destination_id UUID,
    ADD CONSTRAINT fk_vault_tokens_default_destination
        FOREIGN KEY (vault_id, default_destination_id)
        REFERENCES vault_destinations(vault_id, id)
        ON DELETE RESTRICT;

-- 3. Immutable transaction identity, destination snapshot, fee, membership hash & rescue reconciliation metadata
ALTER TABLE sweep_batches
    ADD COLUMN destination_id UUID,
    ADD COLUMN network_passphrase TEXT,
    ADD COLUMN vault_contract_id CHAR(56)
        CHECK (vault_contract_id IS NULL OR vault_contract_id ~ '^C[A-Z2-7]{55}$'),
    ADD COLUMN signer_public_key TEXT
        CHECK (signer_public_key IS NULL OR signer_public_key ~ '^G[A-Z2-7]{55}$'),
    ADD COLUMN fee_stroops NUMERIC(20,0)
        CHECK (fee_stroops IS NULL OR (fee_stroops >= 0 AND fee_stroops <= 18446744073709551615)),
    ADD COLUMN membership_hash CHAR(64)
        CHECK (membership_hash IS NULL OR membership_hash ~ '^[0-9a-f]{64}$'),
    ADD COLUMN last_reconciled_at TIMESTAMPTZ,
    ADD COLUMN rescue_reconciled_by TEXT,
    ADD COLUMN rescue_reconciliation_note TEXT,
    ADD COLUMN pre_sweep_balance_stroops NUMERIC(39,0)
        CHECK (pre_sweep_balance_stroops IS NULL OR (pre_sweep_balance_stroops >= 0 AND pre_sweep_balance_stroops <= 170141183460469231731687303715884105727)),
    ADD COLUMN post_sweep_balance_stroops NUMERIC(39,0)
        CHECK (post_sweep_balance_stroops IS NULL OR (post_sweep_balance_stroops >= 0 AND post_sweep_balance_stroops <= 170141183460469231731687303715884105727)),
    ADD CONSTRAINT fk_sweep_batches_destination
        FOREIGN KEY (vault_id, destination_id)
        REFERENCES vault_destinations(vault_id, id)
        ON DELETE RESTRICT;

CREATE INDEX idx_sweep_batches_unreconciled_rescues
    ON sweep_batches (vault_id, created_at DESC)
    WHERE is_rescue = TRUE AND last_reconciled_at IS NULL;

-- 4. Immutable batch-to-deposit membership audit trail (persists even after failed-batch unlinking)
CREATE TABLE sweep_batch_deposits (
    sweep_batch_id UUID NOT NULL REFERENCES sweep_batches(sweep_batch_id) ON DELETE RESTRICT,
    deposit_id UUID NOT NULL REFERENCES deposits(deposit_id) ON DELETE RESTRICT,
    amount_stroops NUMERIC(39,0) NOT NULL
        CHECK (amount_stroops > 0 AND amount_stroops <= 170141183460469231731687303715884105727),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (sweep_batch_id, deposit_id)
);

CREATE INDEX idx_sweep_batch_deposits_deposit
    ON sweep_batch_deposits (deposit_id, created_at DESC);

-- 5. Append-only durable settlement attempt, simulation, submission & recovery probe log
CREATE TABLE sweep_attempts (
    attempt_id UUID PRIMARY KEY,
    sweep_batch_id UUID NOT NULL REFERENCES sweep_batches(sweep_batch_id) ON DELETE RESTRICT,
    vault_id UUID NOT NULL REFERENCES vaults(vault_id) ON DELETE RESTRICT,
    phase TEXT NOT NULL CHECK (phase IN (
        'PREPARING',
        'SIMULATE',
        'SUBMITTING',
        'SUBMIT',
        'POLL',
        'RECONCILE',
        'CONFIRMED',
        'FAILED'
    )),
    outcome TEXT NOT NULL CHECK (char_length(outcome) > 0),
    rpc_provider_id TEXT,
    tx_hash CHAR(64) CHECK (tx_hash IS NULL OR tx_hash ~ '^[0-9a-f]{64}$'),
    source_account_seq TEXT,
    timeout_ledger BIGINT CHECK (timeout_ledger IS NULL OR timeout_ledger >= 0),
    observed_chain_ledger BIGINT CHECK (observed_chain_ledger IS NULL OR observed_chain_ledger >= 0),
    observed_on_chain_nonce NUMERIC(20,0)
        CHECK (observed_on_chain_nonce IS NULL OR (observed_on_chain_nonce >= 0 AND observed_on_chain_nonce <= 18446744073709551615)),
    vault_error_code INTEGER,
    fee_stroops NUMERIC(20,0)
        CHECK (fee_stroops IS NULL OR (fee_stroops >= 0 AND fee_stroops <= 18446744073709551615)),
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_sweep_attempts_batch
    ON sweep_attempts (sweep_batch_id, created_at ASC);
CREATE INDEX idx_sweep_attempts_vault
    ON sweep_attempts (vault_id, created_at DESC);
```

- **Exact Integer Discipline:** Every `u64` (`expected_nonce`, `observed_on_chain_nonce`, `fee_stroops`) uses `NUMERIC(20,0)` and every `i128` (`amount_stroops`, `pre_sweep_balance_stroops`, `post_sweep_balance_stroops`) uses `NUMERIC(39,0)`, read as exact strings via `assertPgStringNumericParsers()` and parsed via `packages/core` (`parseU64`, `parsePositiveI128`, `parseNonNegativeI128`)—zero JS `Number` conversion anywhere.

---

## 9. Operational Behavior (Area H)

- **Startup & Indexer Catch-Up Barrier:**
  - Validate strict env config via Zod (`parseStrictSafeInt` bounds, forbid `ADMIN`/`PAUSER` keys, redact RPC URLs to `protocol//host`).
  - Verify `assertPgStringNumericParsers()` and DB schema migrations applied.
  - On startup, **Recovery Mode** runs read-only checks on any in-flight batches; **new sweep creation is blocked** for any vault until all `VAULT_CONTRACT` and `index_enabled` `SAC_TOKEN` streams have `status = 'RUNNING'` and lag `<= SETTLER_MAX_INDEXER_LAG_LEDGERS` (default `2` ledgers) AND pre-flight reconciliation passes (`delta === 0n`).
- **Graceful Shutdown (`SIGINT` / `SIGTERM`):**
  - Stop scheduling new ticks immediately (`running = false`).
  - If a vault is currently inside `PREPARING` (pre-TX 2), abort cleanly and let TX 1 roll back or mark `FAILED_RETRYABLE`.
  - If a transaction has already committed TX 2 (`SUBMITTING`) or TX 3 (`SUBMITTED`), allow a bounded drain window (`SETTLER_SHUTDOWN_DRAIN_MS`, default `15_000` ms) to finish `sendTransaction` / TX 3 status update cleanly before releasing advisory locks and closing `pg.Pool`; if drain times out, exit safely knowing TX 2's durable `tx_hash` & `timeout_ledger` guarantee crash-safe recovery on next startup.
- **Polling, Backoff & Rate Limits:**
  - `SETTLER_POLL_INTERVAL_MS` (default `10_000`, `1_000..300_000`), `SETTLER_TX_POLL_INTERVAL_MS` (default `2_000`, `500..15_000`), `SETTLER_MAX_CONCURRENT_VAULTS` (default `4`, `1..16`), `SETTLER_TX_TIMEOUT_LEDGERS` (default `24`, `6..120`), `SETTLER_MAX_FEE_STROOPS` (default `1_000_000` = 0.1 XLM, parsed as exact `U64` decimal string!), `SETTLER_MAX_DEPOSITS_PER_BATCH` (default `500`, `1..5_000`).
  - Transient RPC errors (`RpcTransientError`) use bounded exponential backoff + Secondary failover; deterministic `RpcProtocolError` is never blindly retried; transient DB discovery errors are classified and retried without crashing the scheduler (`F-03` pattern).
- **Health & Readiness:**
  - Expose internal readiness state (`isReady`, `consecutiveDiscoveryFailures`, `activeVaultsInFlight`, per-vault `lastCycleAt`, `haltedVaultCount`) structured for Milestone 3F API/health integration and structured `pino` JSON logs with `redactRpcUrlForLogging()` and secret redaction.
- **Vault Halt & Resume Rules:**
  - `Settler` can **only halt** a vault (`status = 'HALTED'`, `halt_reason = ...`, `audit_logs` entry) on safety violations (Wasm mismatch, reconciliation drift, archival/RPC read error on `sweep_record`, RPC provider disagreement, sweep attribute mismatch, cross-vault collision).
  - `Settler` **NEVER automatically resumes/unhalts** a `HALTED` vault. Resume requires explicit audited operator action (and fresh `MATCH` reconciliation), and on-chain `unpause()` remains strictly out-of-band cold `Admin`.
- **Database Restore & Chain-First Recovery:**
  - After restoring a DB backup, `apps/indexer` catches up `VAULT_CONTRACT` first and halts any vault with an unmatched post-backup `wflow_sweep` (`POST_RESTORE_SWEEP_RECONCILIATION_REQUIRED`). Because `Settler` checks both the indexer catch-up barrier and `onChainNonce` parity with indexed `chain_events`, `Settler` will never sweep already-swept deposits after a restore.

---

## 10. Testing Strategy & Measurable Acceptance Criteria (Area I)

Deterministic offline/PostgreSQL tests and live Stellar Testnet tests are strictly separated (live Testnet remains opt-in via `npm run test:settler:testnet`).

### 10.1 Deterministic Test Matrix

| Category | Test File | Measurable Acceptance Criteria |
|---|---|---|
| **Core State-Machine & Eligibility Updates** | `packages/core/test/state-machines.test.ts`, `eligibility.test.ts` | Proves `RECONCILIATION_REQUIRED -> FAILED_RETRYABLE` accepts consensus-finalized `txStatus === 'FAILED'` (only when `onChainNonce === expectedNonce`, `CLEAN_NONE`, `!archivalOrRpcError`) AND still rejects archival errors or changed nonce; proves `BACKFILLING` / empty `streamStatuses` blocks `canCreateNewSweep`. |
| **Config, Signer & Redaction Guard** | `apps/settler/test/config-signer.test.ts` | Rejects `ADMIN_SECRET_KEY`, `PAUSER_SECRET_KEY`, mnemonics, invalid safe-int bounds, and `Networks.PUBLIC` in `LocalTestnetKeypairSigner`; verifies `redactRpcUrlForLogging`; verifies `VaultSigner` rejects tampered contract ID, method name, destination, amount, or missing `LedgerBounds.maxLedger` before signing. |
| **Transaction Builder & Simulation Gate** | `apps/settler/test/tx-builder.test.ts` | Verifies exact `WFlowVault::sweep` XDR construction with CAP-21 `LedgerBounds`, exact `u64` (`> 2^53`) nonce and `i128` amount encoding, fee-cap rejection, and fail-closed rejection of `restorePreamble` archival ambiguity. |
| **Scheduler & Graceful Shutdown** | `apps/settler/test/scheduler.test.ts` | Proves transient DB discovery errors keep scheduler alive, zero overlapping vault ticks, graceful `stop()` drains active in-flight cycle safely. |
| **PostgreSQL `16.16` Integration & Exhaustive Crash/Fault Injection** | `apps/settler/test/settler.integration.test.ts` | Against live `postgres:16.16-alpine` (`0001` + `0002` + `0003`) + controllable in-memory RPC:<br>1. **Eligibility & Quarantine Exclusion:** Quarantined, unattributed, disabled-address, mint, and `MANUALLY_RESOLVED` deposits are never selected; paused/halted/stale-lag/backfilling/clawback-halted vaults create `0` batches.<br>2. **Batching & Fixed Window:** Oldest-first sizing respects `maxSingleSweep`, `windowLimit - windowSpent`, `minSweepThreshold`, `vaultBalance`, and single-token/destination scope; `sweep_batch_deposits` preserves membership permanently.<br>3. **Crash Injection at Every Boundary:** Crash before TX 1, after TX 1 (`PREPARING`), after sign before TX 2, after TX 2 (`SUBMITTING`) before `sendTransaction`, after `sendTransaction` before TX 3 (`SUBMITTED`), and after on-chain `SUCCESS` before DB confirm -> **0 duplicate sweeps, 0 lost deposits** across all 6 crash points.<br>4. **Ambiguity & Recovery:** `sendTransaction` timeout/5xx/`TRY_AGAIN_LATER`, `NOT_FOUND` before vs after `timeoutLedger + 2`, on-chain `FAILED` (`#4`, `#13`, `#16`), RPC provider disagreement -> halt, simulated archival error on `sweep_record()` -> stays `RECONCILIATION_REQUIRED` + halts vault (never `FAILED_RETRYABLE`).<br>5. **Nonce & Rescue Conflicts:** Out-of-band `rescue_token` advancing `SweepNonce` during active batch -> vault stays `HALTED`, deposits stay locked `SWEEP_QUEUED` (never auto-unlinked while halted); post-unhalt competing nonce proven via `wflow_rescue` -> `FAILED_TERMINAL`.<br>6. **Concurrency & Multi-Vault:** Two concurrent workers on same vault -> advisory lock enforces single writer (`LOCK_CONTENDED`); two vaults sharing one Sweeper account -> per-signer lock prevents `tx_bad_seq`; DB rollback on CAS mismatch. |

### 10.2 Opt-In Live Stellar Testnet Verification (`apps/settler/test/settler.testnet.test.ts`)
- Strictly uses **disposable Friendbot accounts** and the **actual deployed hardened `WFlowVault` v1 Wasm (`528dde1e...7ef63003`)** on `soroban-testnet.stellar.org` + ephemeral PostgreSQL `16.16` schema (zero mocks as evidence of Testnet execution):
  1. Deploy `WFlowVault`, configure XLM SAC & treasury destination allowlist, seed DB metadata & customer `W`-address (`muxed_id = 9007199254740999n`).
  2. Send real CAP-84 muxed deposit (`30,000,000` stroops, `Memo.none()`) + bare-`i128` control deposit (`5,000,000` stroops).
  3. Run Phase 3C `apps/indexer` (`pollSingleStream`) -> verifies `30M` `ATTRIBUTED`/`CONFIRMED` and `5M` `UNATTRIBUTED_NO_MUXED_ID`/`QUARANTINED`.
  4. Run Phase 3D `apps/settler` (`LocalTestnetKeypairSigner` holding ONLY Sweeper key) -> executes real `WFlowVault::sweep()` with CAP-21 `LedgerBounds` -> asserts `30M` swept to treasury, `5M` quarantined untouched (`balance(vault) === 5,000,000n` observed live via RPC!), `total_swept === 30,000,000n` observed live, `sweep_nonce === 1n` observed live, `sweep_record(sweep_id)` observed live matching batch attributes, `sweep_batches.state === 'CONFIRMED'`, `deposits.status === 'SWEPT'`, `reconciliation_runs.status === 'MATCH'` (`delta === 0n`).
  5. Exercise live on-chain replay rejection / rescue-conflict scenario on Testnet: run a second real Admin `rescue_token` advancing `SweepNonce` and verify `apps/settler` detects the nonce conflict / balance change safely without double-sweeping!

---

## 11. Implementation Milestones, Dependencies & Effort

- **New npm dependencies:** **ZERO (`0`).** Reuses `@stellar/stellar-sdk@17.5.0`, `pg@8.23.1`, `zod@4.6.7`, `pino@10.4.0`, `typescript@7.0.2`, `tsx@4.23.16`.

| Sub-Milestone | Scope | Est. Effort |
|---|---|---|
| **3D.1 — Core Refinements, Migration `0003` & Settler DB Repo** | Refine `packages/core` (`state-machines.ts` `FAILED` recovery + `eligibility.ts` `BACKFILLING`/empty-stream guard + `deriveSignerAccountLockKey`); add `db/migrations/0003_settler_audit.sql` (`0001`/`0002` untouched); implement `packages/db/src/settler-repo.ts` with CAS transitions, `sweep_batch_deposits`, and `sweep_attempts`. | **0.5–1 day** |
| **3D.2 — Config, Pluggable `VaultSigner`, Soroban RPC Adapter & TX Builder** | Implement `apps/settler/src/{config,signer,rpc-client,tx-builder}.ts` with Sweeper-only guard, URL redaction, CAP-21 `LedgerBounds`, simulation/auth/footprint/archival checks, and `LocalTestnetKeypairSigner` (refusing Mainnet). | **0.5–1 day** |
| **3D.3 — Recovery Engine, Single-Vault Settler, Scheduler & Entrypoint** | Implement `apps/settler/src/{recovery,vault-settler,scheduler,main}.ts` covering full 10-step write-ahead lifecycle, pre-flight Wasm/reconciliation gate, all 13 recovery scenarios, multi-provider disagreement handling, and graceful in-flight shutdown. | **1 day** |
| **3D.4 — Deterministic Unit, PostgreSQL `16.16` Integration & Crash-Injection Tests** | Implement all Section 10.1 suites (6 crash-point injections, archival error halt, rescue conflict, concurrent workers, multi-vault shared signer, provider disagreement). | **0.5–1 day** |
| **3D.5 — Opt-In Live Stellar Testnet E2E Verification & Hardening Review** | Run `npm run test:settler:testnet` against real deployed `WFlowVault` v1 + `apps/indexer` + PostgreSQL `16.16`; verify all regression gates, Wasm SHA-256 unchanged, secret scan, and write `docs/PHASE3-3D-RESULTS.md`. | **0.5 day** |
| **Total Estimated Effort** | Complete Milestone 3D | **~3–4 engineering days** |

---

## 12. Risks, Resolved Decisions & Out-of-Scope Items

### 12.1 Resolved Design Decisions (All 4 Approved)
1. **Migration `0003_settler_audit.sql`:** **Approved (Option A)** — forward-only migration adding same-vault composite destination FKs, `vault_tokens.default_destination_id`, nullable transaction-identity/balance/reconciliation columns on `sweep_batches`, immutable `sweep_batch_deposits`, and append-only `sweep_attempts`. `0001_init.sql` and `0002_indexer_metadata.sql` remain untouched.
2. **`packages/core` Refinements (`G-2` & `G-3`):** **Approved** — allow finalized `txStatus === 'FAILED'` on `RECONCILIATION_REQUIRED -> FAILED_RETRYABLE` only after all on-chain checks pass (`onChainNonce === expectedNonce`, `CLEAN_NONE`, `!archivalOrRpcError`), and block `canCreateNewSweep` on empty `streamStatuses` or any `BACKFILLING` stream.
3. **Standalone Pre-Flight Reconciliation Gate (`G-7`):** **Approved** — run live Wasm-hash, `vault_info()`, and ledger-barrier reconciliation inside `apps/settler`, persisting `reconciliation_runs` and updating `vaults.last_health_check_at` / `last_verified_wasm_hash`.
4. **Out-of-Band `wflow_rescue` Policy (`G-1`):** **Approved (Option A)** — every newly observed `wflow_rescue` requires explicit audited operator reconciliation (`last_reconciled_at` + `audit_logs`) before settlement resumes, regardless of `delta === 0n` or apparent remaining balance.

### 12.2 Explicit Risks & Out-of-Scope Items
- **Key Risks:**
  - *Public Testnet RPC `getTransaction` retention & rate limits:* Mitigated by never relying on `NOT_FOUND` alone (`onChainNonce` + `sweep_record` + `LedgerBounds.maxLedger` prove non-execution independently) and configurable timeouts/failover.
  - *Window bucket rollover during high-latency submission:* `computeWindowBucket(latestLedger)` may roll into the next bucket on-chain (safe; increases available window). Never risks over-sweeping.
  - *Local vs. Testnet Hot Archive:* Same honesty boundary as Phase 3A/3C—simulated RPC archival errors prove `apps/settler` fails closed, while multi-day live Core Hot Archive expiration remains separate from fast CI runs.
- **Explicitly Out of Scope for Milestone 3D:**
  - Production KMS/HSM implementation (interface designed & enforced; `LocalTestnetKeypairSigner` used for Testnet/dev only).
  - Tier 3 standalone Keeper daemon & permissionless TTL bumper (Milestone 3E).
  - Control-Plane HTTP API (`apps/api`, Milestone 3F) and any frontend dashboard or wallet UI.
  - Any modification to `WFlowVault` v1 Rust contract or compiled Wasm (`528dde1e...7ef63003`).

---

## 13. Final Cross-Layer Architecture Consistency Review

Verified directly against actual Phase 2 contract code, Phase 3B core modules, Phase 3C indexer/repository code, and migrations `0001_init.sql` + `0002_indexer_metadata.sql`:

| Layer | Inspected Artifact(s) | Consistency Check Result | Notes / Non-Breaking Details |
|---|---|---|---|
| **Phase 2 Contract & Wasm** | `contracts/wflow-vault/src/{lib,storage,types}.rs`, `wasm-manifest.json` | **100% Consistent — Zero Blockers** | `sweep()` 5-arg ABI, all 9 read-only getters (`vault_info`, `vault_balance`, `sweep_nonce`, `token_config`, `is_destination_allowed`, `window_spent`, `total_swept`, `total_rescued`, `sweep_record`), `VaultError` codes `1..19`, and persistent `DataKey::UsedSweepId` match Phase 3D verbatim. Zero contract or Wasm changes required (`528dde1e...7ef63003` unchanged). |
| **Phase 3B Shared Core** | `packages/core/src/{accounting,eligibility,identifiers,numeric,state-machines,types,vault-codec}.ts` | **Consistent with Approved Refinements `G-2`, `G-3`** | `deriveSweepId`, `deriveVaultSettlerLockKey`, `computeWindowBucket`, `planSweepBatch`, `evaluateReconciliation`, `assertDepositTransition`, and all Soroban ScVal codecs align 1:1. Approved backward-compatible additions: `G-2` (`txStatus === 'FAILED'` in `state-machines.ts`), `G-3` (`BACKFILLING`/empty-streams guard in `eligibility.ts`), plus `deriveSignerAccountLockKey` and `computeBatchMembershipHash` in `identifiers.ts` (preserving `packages/core`'s zero-I/O, zero-DB, zero-RPC, zero-keys boundary). |
| **Phase 3C Event Indexer** | `apps/indexer/src/*.ts`, `packages/db/src/{pool,indexer-repo}.ts` | **100% Consistent — Zero Blockers** | Advisory lock namespaces are strictly disjoint (`wflow:lock:stream:v1:` vs `wflow:lock:settler:v1:` vs `wflow:lock:signer:v1:`). Canonical lock order (`vaults -> sweep_batches -> deposits -> audit_logs`) and CAS `WHERE state = $expected` eliminate deadlocks and races between Stream B confirmation and Settler recovery. Phase 3C's `OUT_OF_BAND_RESCUE_INDEXED` inserts `sweep_batches (is_rescue = TRUE, last_reconciled_at = NULL)`, which Settler's pre-flight gate deterministically catches and halts (`OUT_OF_BAND_RESCUE_RECONCILIATION_REQUIRED`) under Approved Decision 4 without breaking any Phase 3C test. |
| **Database Migrations** | `db/migrations/0001_init.sql`, `db/migrations/0002_indexer_metadata.sql` | **100% Consistent — Zero Blockers** | `0001_init.sql` (`b4f22354...724b`) and `0002_indexer_metadata.sql` (`055780a5...21f4`) remain completely untouched. Every new column on `vault_tokens` and `sweep_batches` in `0003_settler_audit.sql` is nullable, preserving 100% compatibility with existing Phase 3A/3C queries and `indexer-repo.ts` chain-reconstructed rows. Composite FKs `(vault_id, default_destination_id)` and `(vault_id, destination_id)` prevent cross-vault destination references at the PostgreSQL schema level. |

**Remaining Blockers:** **None (`0`).** The architecture is internally consistent across all layers and ready for separate Milestone 3D implementation approval.
