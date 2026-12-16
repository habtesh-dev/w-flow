# W-Flow Phase 3 — Milestone 3C Architecture & Implementation Plan: Persistent Stellar Event Indexer

**Date:** 2026-12-16  
**Status:** Revised Plan — **Approved Decisions & Safety Requirements Incorporated, Awaiting Final Sign-Off** (planning-only; no code implemented, no migrations created, no existing files modified, nothing committed or pushed)  
**Verified Baseline:** `main` synced with `origin/main` at `0e3dcdd82eeb6544c94cd6cfbe4b70165ceafcca` (clean working tree)  
**Pinned Contract Baseline:** Immutable `WFlowVault` v1 (`soroban-sdk =30.0.0`, `contracts/wflow-vault/wasm-manifest.json`, `16,524` bytes, SHA-256 `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`) — **strictly frozen**  
**Runtime Baseline:** Node.js 24 LTS (`.nvmrc` / `package.json`; local dev verified on `v25.9.0`), strict TypeScript `7.0.2` ESM, `@stellar/stellar-sdk@17.5.0`, PostgreSQL `16.16-alpine` via Docker Compose

### Approved Decisions (Locked)
1. **Forward-Only Migration `0002_indexer_metadata.sql` (Option A):** Add the four metadata fields (`chain_events.token_contract_id`, `chain_events.paused_state`, `indexer_checkpoints.last_chain_ledger`, `indexer_checkpoints.last_poll_at`) in a new forward-only migration. **`0001_init.sql` remains strictly untouched.**
2. **Filter-Fingerprint Mismatch (Option A — Fail-Closed):** Halt the affected stream (`ERROR_HALTED`) on any `filter_fingerprint` mismatch. Resets require explicit, audited operator authorization (`--operator-id` + `--reason` recorded in `audit_logs`) and an explicit `--from-ledger` replay window so events can never be silently skipped.
3. **Live Testnet Verification Scope:** Keep `npm run test:indexer:testnet` opt-in and separate from deterministic offline/local `npm run test:indexer`.

**Explicit Scope Exclusions:**
- No Customer / Control-Plane HTTP API (`apps/api`, Milestone 3F).
- No Settlement Worker (`apps/settler`, Milestone 3D) or Tier 3 Keeper (`apps/keeper`, Milestone 3E).
- No frontend dashboard, wallet integrations, or signing capabilities.
- No changes to `WFlowVault` v1 contract logic or compiled Wasm.
- No claims of production readiness or formal security audit completion based on local or Testnet verification.

---

## 1. Existing Architecture & Repository Findings

### 1.1 Verified Existing Capabilities (Already Implemented & Tested)
- **PostgreSQL `16.16` foundation (Milestone 3A):** `db/migrations/0001_init.sql` (SHA-256 `b4f2235444216911a5777e630e1003fede464a6d3bc1baa7057e14092a27724b`) defines `vaults`, `vault_tokens`, `vault_destinations`, `customers`, `deposit_addresses`, `indexer_checkpoints` (`PRIMARY KEY (vault_id, stream_kind, target_contract_id)`), `chain_events` (`event_id TEXT PK`), `sweep_batches` (including `uq_sweep_batches_active_nonce`), `deposits` (`event_id UNIQUE`), `reconciliation_runs`, `api_keys`, `idempotency_keys`, and `audit_logs` (`actor_key_id` nullable).
- **Exact `bigint` & advisory-lock DB utilities (`packages/db`):** `assertPgStringNumericParsers()` enforces `OID 20` (`INT8`) and `OID 1700` (`NUMERIC`) string returns; `withTransaction()` and `withTryAdvisoryLock()` are verified against live `postgres:16.16-alpine`.
- **Pure domain codecs & logic (`packages/core`, Milestone 3B, 35/35 tests):**
  - `buildSacTokenEventFilter()`, `buildVaultContractEventFilter()`, `decodeSacEvent()`, `decodeVaultContractEvent()`
  - `attributeIncomingSacEvent()` (all 5 classifications + `SELF_TRANSFER_IGNORED` + Decision 1 quarantine lock)
  - `planPageIngestion()` (Cases A, B, C cursor/watermark rules + duplicate separation)
  - `deriveDepositId()`, `computeFilterFingerprint()`, `deriveStreamLockKey()`
  - Strict zero-I/O security boundary verified statically across all 15 `packages/core/src/*.ts` files.
- **Live Testnet Phase 1/2 evidence:** 4-topic SAC `transfer` (muxed `ScMap { amount, to_muxed_id }` & bare `i128`) and 3-topic `wflow_sweep` decoding were empirically verified against live Stellar Testnet RPC v30.

### 1.2 Concrete Gaps & Inconsistencies Resolved in This Plan

| # | Area | Finding in Current Repository | Resolution in Milestone 3C |
|---|---|---|---|
| **G-1** | `chain_events` (`0001_init.sql` L94–115) | Missing typed `token_contract_id` (for `wflow_sweep`/`wflow_rescue` `topics[1]`) and `paused_state` (for `wflow_pause`). | Approved forward-only `db/migrations/0002_indexer_metadata.sql` adds both columns + composite index `(vault_id, event_type, token_contract_id)`. `0001_init.sql` untouched. |
| **G-2** | `indexer_checkpoints` (`0001_init.sql` L79–92) | Missing `last_chain_ledger` and `last_poll_at` for DB-level startup catch-up barrier & lag queries. | Approved forward-only `0002_indexer_metadata.sql` adds both columns. |
| **G-3** | `uq_sweep_batches_active_nonce` & Rescue-vs-Settlement Race | A passive indexer **must never** assume a competing `SUBMITTED` batch failed or unlink its deposits solely from observing a `wflow_rescue` event; yet inserting a second active row at `(vault_id, expected_nonce)` would collide with `uq_sweep_batches_active_nonce`. | Persist `wflow_rescue` immutably in `chain_events`, transition the competing local batch to `RECONCILIATION_REQUIRED` (**keeping its deposits locked in `SWEEP_QUEUED`**), halt the vault (`NONCE_CONFLICT_RECONCILIATION_REQUIRED`), and defer final `FAILED_TERMINAL` / deposit unlinking until full on-chain nonce, tx-status, and archival-clean `sweep_record` verification (Section 4.3). |
| **G-4** | Failover to lagging Secondary RPC | Resuming from `startLedger = checkpoint.last_processed_ledger` against a Secondary RPC whose `latestLedger < startLedger` triggers `-32602`. | Pre-query `getHealth()` guard detects lagging Secondary, never sends `-32602`, never regresses checkpoints or `last_chain_ledger`, keeps stream `RUNNING`, and retries cleanly (Section 5.2). |
| **G-5** | Empty/incomplete RPC responses & cursor handling | Coercing missing/errored `response.events` to `[]` would silently advance cursors past missing ledgers; empty `""` cursors cause `-32602`. | Strictly validate every `getHealth()` and `getEvents()` JSON structure; **never** treat RPC errors, timeouts, incomplete responses, or unavailable history as empty pages; normalize `""` cursor to `null` (Section 5.1–5.2). |

### 1.3 Unverified Live-RPC Assumptions (Verified Empirically in 3C.5 Testnet Suite)
1. 4-slot SAC `transfer` filter `["transfer", "*", VAULT_C, "*"]` (vs `"**"` tested in Phase 1/2) on live `soroban-testnet.stellar.org`.
2. Exact 1-topic `["wflow_pause"]` and 3-topic CAP-67 `["mint", VAULT_C, "*"]` live RPC filter matching.
3. Live `stellar-rpc v30` empty-page `response.cursor` behavior and configurable chunk/page pagination limits (`INDEXER_MAX_SCAN_SPAN_LEDGERS`, `INDEXER_PAGE_LIMIT`).

---

## 2. Proposed Indexer Architecture & Process Boundaries

### 2.1 Process Topology & Strict Security Boundaries
`apps/indexer` runs as a **standalone Node.js process entrypoint** inside the modular monorepo:
- **Zero signing keys:** `apps/indexer/src/config.ts` validates `process.env` via Zod and **refuses to start** if any signing-key variable is present (`SWEEPER_SECRET_KEY`, `ADMIN_SECRET_KEY`, `PAUSER_SECRET_KEY`, `KMS_SWEEPER_KEY_ID`, or any `*_SECRET_KEY` / `SIGNER_*` key).
- **Read-only on Stellar:** Invokes only `getHealth()` and `getEvents()` (`Primary` + optional `Secondary`). Never constructs, signs, or submits transactions.
- **Single-writer per stream:** Each `(vault_id, stream_kind, target_contract_id)` acquires `pg_try_advisory_lock(deriveStreamLockKey(...))` before polling.

```mermaid
flowchart TB
    Main["apps/indexer/src/main.ts\nBoot Guard + Graceful SIGINT/SIGTERM"] --> Scheduler["StreamScheduler\nDiscovers active vaults & index_enabled tokens\nBounded Concurrency"]
    Scheduler --> Lock["pg_try_advisory_lock\nderiveStreamLockKey"]
    Lock --> Poller["StreamPoller\nPer-Contract Single-Stream Loop"]
    Poller --> RpcMgr["RpcClientManager\nStrict Response Validator + Primary/Secondary Failover\nLagging-Provider Guard + Timeout/Backoff"]
    RpcMgr --> RPC[("Stellar RPC v30\ngetHealth / getEvents")]
    Poller --> Core["packages/core\nbuild*Filter / decode*Event\nattributeIncomingSacEvent / planPageIngestion"]
    Poller --> Repo["packages/db IndexerRepository\nSingle ACID Tx per Page:\nchain_events + deposits + sweep_batches + vaults + checkpoints"]
    Repo --> PG[("PostgreSQL 16.16\nwflow-postgres")]
    Backfill["scripts/backfill-events.ts\nConfigurable Chunk/Page Limits\nAudited Filter Reset CLI"] --> Poller
```

### 2.2 Proposed File Layout (Milestone 3C Only)

```text
db/
  migrations/
    0002_indexer_metadata.sql         # Forward-only: token_contract_id, paused_state, last_chain_ledger, last_poll_at

packages/
  db/
    src/
      indexer-repo.ts                 # ACID page commit, zero-assumption nonce-conflict halt, clawback accounting summary, audit logs
      index.ts                        # Export indexer-repo alongside pool, migrator, numeric, env

apps/
  indexer/
    src/
      config.ts                       # Strict Zod env config + fail-closed forbidden signing-key guard
      rpc-client.ts                   # Strict response validation, Primary/Secondary failover, lagging-provider guard, timeout/retry
      stream-poller.ts                # Per-stream poll/decode/commit/recovery engine (shared by live daemon & backfill CLI)
      scheduler.ts                    # Vault/token stream discovery, checkpoint seeding, bounded-concurrency loop & startup catch-up barrier
      main.ts                         # Standalone process entrypoint with redacting pino logs & graceful shutdown
    test/
      config.test.ts                  # Env validation & forbidden signing-key refusal tests
      rpc-client.test.ts              # Failover, lagging Secondary, incomplete/malformed response rejection, timeout/429/5xx, retention gap
      stream-poller.unit.test.ts      # Filter-fingerprint halt, audited filter reset, partial-page decode halt, Case A/B/C cursor invariants
      indexer.integration.test.ts     # Real Postgres 16.16: atomic commit/rollback, crash-during-ingest, crash-after-submit, duplicate replay,
                                      # concurrent workers, rescue-vs-settlement halt (no unlinking), clawback accounting & balance deduction,
                                      # post-restore unmatched wflow_sweep halt, configurable chunk/page backfill
      indexer.testnet.test.ts         # Opt-in live Stellar Testnet verification (SAC transfer, CAP-67 mint, 1-topic pause, 3-topic sweep, chunking)

scripts/
  backfill-events.ts                  # Configurable --chunk-ledgers / --page-limit / --max-pages + audited --allow-filter-reset CLI
```

---

## 3. Event Streams & Exact Filter Definitions

For every vault where `vaults.status <> 'RETIRED'`:

1. **`VAULT_CONTRACT` Stream (`1` per vault, `target_contract_id = vault.contract_id`):**
   - `buildVaultContractEventFilter({ vaultContractId })` (`packages/core`):
     - `contractIds: [VAULT_C]`, `topics`: `["wflow_sweep", "*", "*"]` (3-topic), `["wflow_rescue", "*", "*"]` (3-topic), `["wflow_pause"]` (1-topic).
   - Initialized at `last_processed_ledger = vault.opening_ledger`, `last_cursor = null`, `status = 'RUNNING'`, `filter_fingerprint = computeFilterFingerprint(filter)`.
2. **`SAC_TOKEN` Stream (`1` per row in `vault_tokens` where `index_enabled = TRUE`, `target_contract_id = sac_contract_id`):**
   - `buildSacTokenEventFilter({ sacContractId, vaultContractId })` (`packages/core`):
     - `contractIds: [SAC_C]`, `topics`: `["transfer", "*", VAULT_C, "*"]` (4-topic), `["mint", VAULT_C, "*"]` (CAP-67 3-topic), `["clawback", VAULT_C, "*"]` (CAP-67 3-topic).
   - Initialized at `last_processed_ledger = vault_token.onboarding_ledger`, `last_cursor = null`, `status = 'RUNNING'`, `filter_fingerprint = computeFilterFingerprint(filter)`.

### Fail-Closed Filter-Fingerprint Validation & Audited Reset (Approved Decision 2)
- Every poll compares `currentFingerprint = computeFilterFingerprint(filter)` against `checkpoint.filter_fingerprint`.
- On mismatch:
  - **Fail closed immediately:** transition `indexer_checkpoints.status = 'ERROR_HALTED'`, `last_error = 'FILTER_FINGERPRINT_MISMATCH'`, write `audit_logs (action = 'STREAM_HALTED_FILTER_MISMATCH')`, and **never** reuse the old cursor or advance the checkpoint.
- **Explicit Audited Reset Protocol (`scripts/backfill-events.ts --allow-filter-reset`):**
  - Requires `--operator-id <non-empty-id>`, `--reason "<non-empty justification>"`, and explicit `--from-ledger <L1>` / `--to-ledger <L2>`.
  - Rejects execution if `--operator-id` or `--reason` is missing, or if `--from-ledger > checkpoint.last_processed_ledger` (preventing any silent ledger gap when switching to a broader filter!).
  - Records `audit_logs (action = 'OPERATOR_FILTER_RESET_AUTHORIZED', details: { operatorId, reason, oldFingerprint, newFingerprint, fromLedger, toLedger })` atomically.
  - Replays every ledger in `[fromLedger, toLedger]` through the **exact same** atomic page ingestion path (bounded by configurable `--chunk-ledgers` and `--page-limit`) before committing the updated `filter_fingerprint` and resuming `RUNNING`.

---

## 4. Database Persistence & Transaction Strategy

### 4.1 Approved Forward-Only Migration `db/migrations/0002_indexer_metadata.sql`
`0001_init.sql` is **never modified** (checksum stays `b4f2235444216911a5777e630e1003fede464a6d3bc1baa7057e14092a27724b`).

```sql
-- W-Flow Phase 3 — Milestone 3C Indexer Metadata Additions (forward-only)
ALTER TABLE chain_events
    ADD COLUMN token_contract_id CHAR(56)
        CHECK (token_contract_id IS NULL OR token_contract_id ~ '^C[A-Z2-7]{55}$'),
    ADD COLUMN paused_state BOOLEAN;

CREATE INDEX idx_chain_events_vault_type_token
    ON chain_events (vault_id, event_type, token_contract_id)
    WHERE token_contract_id IS NOT NULL;

ALTER TABLE indexer_checkpoints
    ADD COLUMN last_chain_ledger BIGINT CHECK (last_chain_ledger IS NULL OR last_chain_ledger >= 0),
    ADD COLUMN last_poll_at TIMESTAMPTZ;
```

### 4.2 Exact Atomic Page Transaction (Single PostgreSQL TX per Validated Page)
1. **Outside DB TX:** Perform `getHealth()`, `getEvents()`, strict RPC response structure validation, and full-page XDR decoding (`decodeSacEvent` / `decodeVaultContractEvent`).
   - If **any** event fails decoding or validation -> do **NOT** open the write TX; in a separate error TX set `indexer_checkpoints.status = 'ERROR_HALTED'`, record `last_error`, append `audit_logs`, and **leave `last_cursor`, `last_processed_ledger`, and `last_event_id` completely unchanged**.
2. **Inside Single ACID `BEGIN ... COMMIT` TX** (on `PoolClient` holding `pg_try_advisory_lock(deriveStreamLockKey)`):
   - Lock checkpoint row `FOR UPDATE`; verify `status IN ('RUNNING','BACKFILLING')` and `last_cursor IS NOT DISTINCT FROM $polledCursor`.
   - Insert each decoded event `< endLedger` into `chain_events` (`ON CONFLICT (event_id) DO NOTHING RETURNING event_id`), populating `token_contract_id` (`sac_contract_id` for SAC events, `event.token` for `wflow_sweep`/`wflow_rescue`) and `paused_state` (for `wflow_pause`).
   - Apply side effects **only** for newly inserted events in page order:
     - `SAC_TOKEN` `transfer`/`mint`: classify via `attributeIncomingSacEvent()` -> `INSERT INTO deposits ... ON CONFLICT (event_id) DO NOTHING` (or skip deposit creation for `SELF_TRANSFER_IGNORED`).
     - `SAC_TOKEN` `clawback`: preserve all existing `deposits` rows unchanged, set `vaults.status = 'HALTED'`, `halt_reason = 'CLAWBACK_HALTED'`, append `audit_logs (action = 'VAULT_HALTED_CLAWBACK')`.
     - `VAULT_CONTRACT` `wflow_pause`: monotonically update `vaults.paused_on_chain = event.paused` only if `event.ledger >= max_indexed_pause_ledger`, append `audit_logs`.
     - `VAULT_CONTRACT` `wflow_sweep`/`wflow_rescue`: apply **Zero-Assumption Nonce-Conflict & Confirmation Protocol (Section 4.3)**.
   - **Non-Regressing Checkpoint Advance:** Assert `nextCheckpoint.lastProcessedLedger >= prevCheckpoint.lastProcessedLedger` in TypeScript AND enforce `GREATEST(last_processed_ledger, $3)` and `GREATEST(COALESCE(last_chain_ledger, 0), $5)` in SQL.
   - `COMMIT`.

### 4.3 Zero-Assumption Rescue-vs-Settlement Race & Confirmation Protocol (Requirement A)
The Indexer is a passive event observer and **MUST NEVER** mark a submitted settlement batch `FAILED_TERMINAL` or unlink `SWEEP_QUEUED` deposits solely because a `wflow_rescue` (or competing `wflow_sweep`) event was observed.

Inside Stream B's atomic TX when indexing `wflow_sweep` or `wflow_rescue` (`nonce = N`, `sweep_id = Y`):
1. **Exact `sweep_id` match (`SELECT ... FROM sweep_batches WHERE sweep_id = $Y FOR UPDATE`):**
   - If found and already `CONFIRMED`: idempotent no-op (backfill `vault_event_id` if null).
   - If found in `PREPARING`/`SUBMITTING`/`SUBMITTED`/`RECONCILIATION_REQUIRED`:
     - Transition batch -> `CONFIRMED` (`confirmed_ledger = event.ledger`, `vault_event_id = event.eventId`, `tx_hash = event.txHash`).
     - Transition linked `deposits` (`WHERE sweep_batch_id = $batchId AND status = 'SWEEP_QUEUED'`) -> `SWEPT`.
2. **No `sweep_id` match -> check active row at same nonce (`SELECT ... FROM sweep_batches WHERE vault_id = $1 AND expected_nonce = $N AND state IN ('PREPARING','SUBMITTING','SUBMITTED','CONFIRMED','RECONCILIATION_REQUIRED') FOR UPDATE`):**
   - **Competing active local batch `A` (`A.sweep_id !== Y`) EXISTS:**
     - **DO NOT mark `A` `FAILED_TERMINAL`. DO NOT unlink `A`'s `SWEEP_QUEUED` deposits.**
     - Note: `wflow_rescue` / `wflow_sweep` is **already durably persisted** in `chain_events` (so accounting and audit history never lose it, and no `23505` occurs on `uq_sweep_batches_active_nonce`!).
     - Transition `A` -> `state = 'RECONCILIATION_REQUIRED'` (preserving `A.tx_hash`, `A.timeout_ledger`, and all linked `SWEEP_QUEUED` deposits), setting `error_code = 'COMPETING_ONCHAIN_NONCE_EVENT'` and `error_detail = 'Competing <event_type> event_id=<id> sweep_id=<Y> observed at nonce=<N>'`.
     - **Halt the vault fail-closed:** `UPDATE vaults SET status = 'HALTED', halt_reason = 'NONCE_CONFLICT_RECONCILIATION_REQUIRED'`.
     - Append `audit_logs (action = 'VAULT_HALTED_NONCE_CONFLICT', details: { localBatchId: A.sweep_batch_id, localSweepId: A.sweep_id, onChainEventId: event.eventId, onChainEventType: event.eventType, onChainSweepId: Y, nonce: N })`.
     - **Downstream Resolution Gate (Settler 3D / Operator):** Batch `A` may ONLY transition `RECONCILIATION_REQUIRED -> FAILED_TERMINAL` (and unlink deposits) AFTER explicit on-chain verification proves ALL of:
       1. `vault.sweep_nonce() > N` (on-chain nonce advancement confirmed),
       2. `getTransaction(A.tx_hash)` did NOT succeed (`FAILED`, or `NOT_FOUND` strictly past `timeout_ledger + 2`),
       3. `vault.sweep_record(Y)` confirms the competing event on-chain AND `vault.sweep_record(A.sweep_id)` cleanly returns `None` (zero archival/RPC error).
       - If transaction status, event ordering, or archival state is ambiguous -> **keep `A` in `RECONCILIATION_REQUIRED`, keep deposits locked in `SWEEP_QUEUED`, and keep vault `HALTED`**.
   - **No competing active row at `expected_nonce = N`:**
     - Insert chain-confirmed `sweep_batches` row (`reconstructed_from_chain = TRUE`, `is_rescue = (eventType === 'wflow_rescue')`, `state = 'CONFIRMED'`, `confirmed_ledger = event.ledger`, `vault_event_id = event.eventId`, `tx_hash = event.txHash`, `sac_contract_id = event.token`, `destination_address = event.destination`, `expected_nonce = N`, `sweep_id = Y`, `amount_stroops = event.amount`).
     - If `wflow_rescue`: append `audit_logs (action = 'OUT_OF_BAND_RESCUE_INDEXED')`.
     - If `wflow_sweep` (unmatched local batch — e.g., post-restore gap): immediately set `vaults.status = 'HALTED'`, `halt_reason = 'POST_RESTORE_SWEEP_RECONCILIATION_REQUIRED'`, and append `audit_logs (action = 'VAULT_HALTED_POST_RESTORE_SWEEP')`.

---

## 5. Cursor, Checkpoint Recovery & RPC Failover Algorithm (Requirement B)

### 5.1 Strict RPC Response Validation (Never Treat Errors or Incomplete Responses as Empty Pages)
`apps/indexer/src/rpc-client.ts` enforces strict structural validation on every RPC response:
- **`getHealth()` validation:** Must return HTTP 200, valid JSON-RPC result with `status === 'healthy'`, finite integer `oldestLedger >= 0`, `latestLedger >= oldestLedger`. Any network error, timeout, HTTP 429/5xx, JSON parse failure, JSON-RPC `error`, or missing/invalid ledger field throws typed `RpcTransientError` or `RpcProtocolError` — **never** defaults to synthetic ledgers.
- **`getEvents()` validation:** Must return HTTP 200, valid JSON-RPC result where `Array.isArray(result.events)` is `true` AND `result.latestLedger` is a valid non-negative `u32` integer.
  - **NEVER coerce `result.events ?? []` on a malformed/incomplete/errored response!** Any missing `events` array, truncated payload, JSON-RPC error, or timeout throws immediately and aborts the poll without touching `indexer_checkpoints`.
  - Detect retention-pruned errors (`-32602` indicating startLedger/cursor outside retention window) distinctly from transient errors and fail closed to `RETENTION_GAP_HALTED`.
  - Normalize empty string cursor `""` -> `null` (only on valid responses).

### 5.2 Exact Poll, Failover & Lagging-Secondary Algorithm
```text
1. Acquire pg_try_advisory_lock(deriveStreamLockKey(vaultId, streamKind, targetContractId)).
   If not acquired -> another worker holds stream; return cleanly.
2. Read checkpoint row. If status !== 'RUNNING' -> skip (never auto-resume halted streams).
3. Verify checkpoint.filter_fingerprint === computeFilterFingerprint(filter).
   If mismatch -> fail closed (ERROR_HALTED / FILTER_FINGERPRINT_MISMATCH + audit_logs), stop.
4. Select active RPC provider (Primary; fail over to Secondary only after Primary exhausts transient retries):
   Call health = await rpc.getHealth() (strictly validated; timeout bounded).
   - RETENTION GAP CHECK:
     If checkpoint.last_processed_ledger < health.oldestLedger:
       FAIL CLOSED immediately: checkpoint.status = 'RETENTION_GAP_HALTED',
       vaults.status = 'HALTED' ('RETENTION_GAP_HALTED'), audit_logs, stop!
       NEVER treat unavailable history as an empty page.
5. Determine query mode:
   - Same provider & non-empty checkpoint.last_cursor:
       mode = 'cursor', cursor = checkpoint.last_cursor.
   - Fresh stream OR failover to different rpc_provider_id:
       Discard stale provider cursor; startLedger = checkpoint.last_processed_ledger (inclusive).
       LAGGING-PROVIDER GUARD (Requirement B):
       If startLedger > health.latestLedger:
         - Do NOT send getEvents (prevents -32602).
         - Do NOT regress checkpoint.last_processed_ledger or last_chain_ledger.
         - Do NOT mark stream ERROR_HALTED or RETENTION_GAP_HALTED.
         - Log structured warning with lagLedgers = startLedger - health.latestLedger,
           return { outcome: 'PROVIDER_BEHIND_CHECKPOINT' }, retry next tick.
       Bound chunk end: chunkEnd = min(health.latestLedger + 1n, startLedger + maxScanSpanLedgers).
6. Multi-page loop (for page = 0; page < maxPagesPerTick; page++):
   a. Call rpc.getEvents(...) (strictly validated; never pass both cursor and startLedger/endLedger).
   b. Pre-decode ALL events via packages/core (decodeSacEvent / decodeVaultContractEvent).
      If ANY event throws EventDecodeError -> write ERROR_HALTED (separate TX),
      LEAVE CHECKPOINT UNCHANGED, stop!
   c. Commit single ACID page TX (Section 4.2) with GREATEST() non-regression guard on
      last_processed_ledger and last_chain_ledger.
   d. Break if truncatedByEndLedger OR events.length === 0 OR events.length < pageLimit OR nextCursor === prevCursor.
```

### 5.3 Stellar SCP Finality & Startup Catch-Up Barrier
- Stellar Consensus Protocol (**SCP**) provides immediate deterministic finality per closed ledger (zero blockchain reorgs). Cross-provider lag is safely absorbed by the `PROVIDER_BEHIND_CHECKPOINT` guard, and failover overlap is deduplicated losslessly by `event_id`.
- On startup, `StreamScheduler` runs an immediate catch-up pass across all `RUNNING` `VAULT_CONTRACT` and `SAC_TOKEN` streams until `last_chain_ledger - last_processed_ledger <= INDEXER_CATCHUP_MAX_LAG_LEDGERS` (default `2`), persisting fresh `last_chain_ledger` and `last_poll_at` in PostgreSQL so downstream `Settler`/`Keeper` processes can enforce the startup catch-up barrier cleanly.

---

## 6. Event Decoding, Attribution & Clawback Accounting Rules (Requirement C)

- **Decoding & Attribution:** 100% delegated to Milestone 3B `packages/core` (`decodeSacEvent`, `decodeVaultContractEvent`, `attributeIncomingSacEvent`), preserving Decision 1 quarantine lock (`QUARANTINED -> MANUALLY_RESOLVED` only; zero automated settlement eligibility for quarantined deposits).
- **Clawback Accounting & Available-Balance Protection (Requirement C):**
  1. **Immutable deposit history:** Existing customer `deposits` rows are **never** deleted or mutated when a SAC `clawback` occurs.
  2. **Immediate custody protection:** Stream A atomically persists `chain_events (event_type = 'clawback', token_contract_id = sac_contract_id, amount_stroops = amount)`, halts the vault (`vaults.status = 'HALTED'`, `halt_reason = 'CLAWBACK_HALTED'`), and appends `audit_logs`.
  3. **Accurate available-balance & settlement eligibility calculations:** `packages/db/src/indexer-repo.ts` exposes `getTokenAccountingSummary(vaultId, sacContractId)` returning exact `bigint` fields directly from indexed `chain_events` + `deposits`:
     - `attributedIn`, `unattributedIn`, `otherIn`, `sweptOut`, `rescuedOut`, `clawbackOut` (`SUM(chain_events.amount_stroops WHERE event_type = 'clawback' AND token_contract_id = $sac)`)
     - `confirmedUnsweptAttributed` (`SUM(deposits.amount_stroops WHERE classification = 'ATTRIBUTED' AND status = 'CONFIRMED' AND sweep_batch_id IS NULL)`)
     - **`netAvailableAfterClawback = max(0n, confirmedUnsweptAttributed - clawbackOut)`** *(minus any future audited operator clawback settlement adjustments)*
     - **Hard Invariant:** Both `evaluateReconciliation()` (`- C_clawback`) AND downstream sweep sizing (`availableBalance = min(onChainVaultBalance, netAvailableAfterClawback)`) strictly deduct `clawbackOut` so **clawed-back amounts can NEVER be treated as available or sweepable funds**, even if an operator later investigates and unhalts the vault!

---

## 7. Failure-Mode Matrix

| Failure Scenario | Detection | Exact System Behavior | Checkpoint Advances? | Vault Halts? |
|---|---|---|---|---|
| **Crash mid-page (before DB `COMMIT`)** | Postgres rollback + advisory lock auto-release | Restart replays exact same page; zero partial writes or lost events | **No** | No |
| **Crash after DB `COMMIT` / after tx submission** | Persisted checkpoint & `SUBMITTED` batch row | Restart resumes from committed cursor; Stream B confirms `wflow_sweep` -> `CONFIRMED` & `deposits` -> `SWEPT` | Already committed / advances on confirm | No |
| **RPC timeout / 429 / 5xx / incomplete or malformed JSON** | Strict validator throws `RpcTransientError`/`RpcProtocolError` | Retry with backoff + failover to Secondary; **NEVER treated as empty page** | **NEVER** | No (alerts if sustained) |
| **Secondary RPC behind persisted checkpoint (`startLedger > latestLedger`)** | Pre-query `getHealth()` check | Returns `PROVIDER_BEHIND_CHECKPOINT`, logs lag warning, retries next tick; **NEVER regresses checkpoint** | **No** | No |
| **Unavailable history / expired cursor (`last_processed_ledger < oldestLedger`)** | Pre-query `getHealth()` or RPC `-32602` | Sets `RETENTION_GAP_HALTED`, halts vault (`RETENTION_GAP_HALTED`), writes `audit_logs`; requires backfill CLI | **NEVER** | **Yes** |
| **Partial page decode failure (1 malformed event in N)** | Pre-decode before `BEGIN`; `EventDecodeError` | Entire page aborted; `ERROR_HALTED` + `audit_logs`; **0 events skipped, 0 rows written** | **NEVER** | Blocks issuance/sweeps |
| **Duplicate pages / overlapping failover ledgers** | `chain_events.event_id` PK + `deposits.event_id` UNIQUE | Duplicates ignored cleanly (`ON CONFLICT DO NOTHING`) | Yes (normal progress) | No |
| **Concurrent indexer workers on same stream** | `pg_try_advisory_lock(deriveStreamLockKey)` + `FOR UPDATE` | Second worker skips cleanly; zero race conditions | Single-writer only | No |
| **Filter-fingerprint mismatch** | `checkpoint.filter_fingerprint !== currentFingerprint` | Sets `ERROR_HALTED` (`FILTER_FINGERPRINT_MISMATCH`); requires audited `--allow-filter-reset` replay | **NEVER** | Blocks issuance/sweeps |
| **Competing `wflow_rescue` while local batch is active at same `nonce`** | Stream B active-nonce lookup finds different `sweep_id` | Persists `wflow_rescue` in `chain_events`, sets local batch `RECONCILIATION_REQUIRED` (**keeps deposits `SWEEP_QUEUED` — NEVER unlinks or marks `FAILED_TERMINAL`**), halts vault (`NONCE_CONFLICT_RECONCILIATION_REQUIRED`), writes `audit_logs` | Yes (event recorded safely) | **Yes** |
| **Ambiguous tx/event ordering or archival state on conflict** | Reconciliation verification gate | Keeps batch `RECONCILIATION_REQUIRED`, deposits locked `SWEEP_QUEUED`, vault `HALTED` | N/A | **Yes** |
| **Unmatched `wflow_sweep` (post-restore gap)** | No local `sweep_batches` row at `sweep_id` or `nonce` | Inserts `reconstructed_from_chain = TRUE` `CONFIRMED` row + halts vault (`POST_RESTORE_SWEEP_RECONCILIATION_REQUIRED`) | Yes | **Yes** |
| **Issuer `clawback` on `VAULT_C`** | CAP-67 `clawback` decoded | Preserves historical `deposits`, persists `chain_events`, deducts from `netAvailableAfterClawback`, halts vault (`CLAWBACK_HALTED`) | Yes | **Yes** |

---

## 8. Security & Operational Considerations

- **Credential isolation:** `apps/indexer` holds **zero** Stellar private keys or KMS credentials; boot fails closed on any signing env var.
- **Structured redacting logs (`pino`):** Redacts `DATABASE_URL`, `authorization`, passwords, and `S[A-Z2-7]{55}` secrets.
- **Graceful shutdown:** `SIGINT`/`SIGTERM` stops scheduler ticks, awaits active atomic page commit, releases advisory locks, and closes `pg.Pool`.
- **Lag alerts:** Warn at `lag > 120` ledgers (~10 min); critical alert when retention margin `lastProcessedLedger - oldestLedger < 17_280` (< ~1 day).
- **Honesty boundary:** Local tests, chaos tests, and Testnet runs do not constitute production readiness certification or external security audit completion.

---

## 9. Detailed Implementation Sequence (Sub-Milestones 3C.1 – 3C.5)

| Sub-Milestone | Scope | Est. Effort |
|---|---|---|
| **3C.1 — Migration `0002` & DB Indexer Repository** | Create forward-only `db/migrations/0002_indexer_metadata.sql` (`0001_init.sql` untouched); implement `packages/db/src/indexer-repo.ts` (atomic page TX, `GREATEST` non-regression checkpoint updates, zero-assumption nonce-conflict `RECONCILIATION_REQUIRED` + halt, `clawback` halt, `getTokenAccountingSummary` with `netAvailableAfterClawback`, monotonic `wflow_pause`). | **0.5–1 day** |
| **3C.2 — Strict Config & Resilient RPC Client** | Implement `apps/indexer/src/config.ts` (forbidden-key boot guard + configurable chunk/page limits) and `apps/indexer/src/rpc-client.ts` (strict response schema validation, Primary/Secondary failover, `PROVIDER_BEHIND_CHECKPOINT` guard, timeout/429/5xx backoff). | **0.5 day** |
| **3C.3 — Stream Poller, Scheduler & Audited Backfill CLI** | Implement `stream-poller.ts`, `scheduler.ts`, `main.ts`, and `scripts/backfill-events.ts` (configurable `--chunk-ledgers`, `--page-limit`, `--max-pages`, and audited `--allow-filter-reset --operator-id --reason --from-ledger --to-ledger`). | **1 day** |
| **3C.4 — Unit, Fault-Injection & PostgreSQL 16.16 Integration Tests** | Implement all reproducible tests required in Section 10 (rescue-vs-settlement halt, RPC failover & lagging secondary, incomplete-page non-advancement, clawback accounting deduction, crash-during-ingest, crash-after-submit, concurrent workers, configurable backfill & audited filter reset). | **0.5–1 day** |
| **3C.5 — Opt-In Live Stellar Testnet Verification** | Run `npm run test:indexer:testnet` against `soroban-testnet.stellar.org` + local `postgres:16.16-alpine` to empirically verify 4-slot SAC `transfer`, CAP-67 `mint`, 1-topic `wflow_pause`, 3-topic `wflow_sweep`, empty-page cursor behavior, and chunked backfill pagination. | **0.5 day** |
| **Total Estimated Effort** | Complete Milestone 3C | **~3–4 engineering days** |

---

## 10. Test Matrix & Measurable Acceptance Criteria (Requirement E)

| Category | Test File | Reproducible Scenarios & Measurable Acceptance Criteria |
|---|---|---|
| **Config & Security Guard** | `apps/indexer/test/config.test.ts` | Validates configurable chunk/page defaults & bounds; rejects `SWEEPER_SECRET_KEY`, `ADMIN_SECRET_KEY`, `SIGNER_*`, or invalid RPC URLs at startup. |
| **RPC Failover & Error Discipline (Req. B)** | `apps/indexer/test/rpc-client.test.ts` | Local simulated HTTP JSON-RPC server proves: (1) timeout/429/503 retries + failover Primary -> Secondary discards old cursor & resumes via `startLedger`; (2) Secondary behind persisted checkpoint (`latestLedger < last_processed_ledger`) returns `PROVIDER_BEHIND_CHECKPOINT`, sends zero `-32602`, and **never regresses checkpoint**; (3) incomplete/malformed JSON (`events` missing/non-array, truncated body, JSON-RPC error) throws `RpcProtocolError` — **never treated as empty page**; (4) `last_processed_ledger < oldestLedger` triggers `RETENTION_GAP_HALTED`. |
| **Non-Advancing Checkpoints & Audited Filter Reset (Req. D & E)** | `apps/indexer/test/stream-poller.unit.test.ts` | Explicitly asserts **`last_cursor`, `last_processed_ledger`, and `last_event_id` remain byte-for-byte unchanged** after: (1) 1 malformed event mid-page (`EventDecodeError` -> `ERROR_HALTED`, `0` rows persisted); (2) incomplete/errored RPC response; (3) retention-gap halt; (4) `filter_fingerprint` mismatch (`ERROR_HALTED`). Also verifies audited filter reset rejects missing `--operator-id`/`--reason` or `--from-ledger > last_processed_ledger`, writes `audit_logs`, and replays without skipping events. |
| **PostgreSQL 16.16 Integration & Crash Recovery (Req. A, C, D, E)** | `apps/indexer/test/indexer.integration.test.ts` | Against live `postgres:16.16-alpine` (`0001_init.sql` + `0002_indexer_metadata.sql`):<br>1. **Crash during page ingestion (pre-`COMMIT`):** Injected DB fault mid-TX rolls back `chain_events`, `deposits`, and `indexer_checkpoints` atomically; restart replays page -> exact counts, zero duplicates, checkpoint unchanged until clean commit.<br>2. **Crash after transaction submission:** Local `sweep_batch` persisted in `SUBMITTED` state across restart -> Stream B ingests `wflow_sweep` and atomically transitions batch -> `CONFIRMED` and deposits -> `SWEPT` without double-processing.<br>3. **Rescue-vs-settlement race (Req. A):** Competing `wflow_rescue` observed while local batch `A` is `SUBMITTED` at same `expected_nonce` -> asserts `wflow_rescue` IS persisted in `chain_events`, batch `A` moves to `RECONCILIATION_REQUIRED` (**NOT `FAILED_TERMINAL`**), `A`'s deposits stay `SWEEP_QUEUED` (**NOT unlinked**), vault halts (`NONCE_CONFLICT_RECONCILIATION_REQUIRED`), and `audit_logs` records the conflict.<br>4. **Clawback accounting (Req. C):** CAP-67 `clawback` preserves existing `deposits` rows unchanged, persists `clawback` with `token_contract_id`, halts vault (`CLAWBACK_HALTED`), and `getTokenAccountingSummary()` returns exact `clawbackOut` with `netAvailableAfterClawback = max(0n, confirmedUnsweptAttributed - clawbackOut)` (proving clawed-back stroops cannot be treated as available funds!).<br>5. **Configurable backfill chunking (Req. D):** Multi-ledger replay with `--chunk-ledgers 2 --page-limit 1` ingests all events across chunk boundaries with zero skipped or duplicated events.<br>6. **Duplicate replay & concurrent workers:** Repeated pages produce `0` duplicates; two concurrent workers on the same stream -> advisory lock enforces single writer with zero cursor regression.<br>7. **Post-restore unmatched `wflow_sweep` & monotonic `wflow_pause`:** Unmatched `wflow_sweep` reconstructs row & halts vault (`POST_RESTORE_SWEEP_RECONCILIATION_REQUIRED`); older replayed `wflow_pause` cannot overwrite newer pause state. |
| **Opt-In Live Stellar Testnet Verification (Req. D)** | `apps/indexer/test/indexer.testnet.test.ts` | Opt-in `npm run test:indexer:testnet` against `soroban-testnet.stellar.org` + local `postgres:16.16-alpine`: validates live RPC behavior for 4-slot SAC `transfer` (muxed `> 2^53` + bare `i128`), CAP-67 `mint` (if issuer-mintable disposable asset used), 1-topic `wflow_pause`, 3-topic `wflow_sweep`, empty-page cursor behavior, and chunked backfill pagination; confirms `delta === 0n` in PostgreSQL. |
| **Full Regression Gates** | Root scripts + Rust | `npm run typecheck`, `npm run build`, `npm run test:core` (`35/35`), `npm run test:db:unit` (`5/5`), `npm run test:db:integration` (`5/5`), `npm run test:indexer`, `npm run poc:smoke`, `npm test` (`6/6`), `cargo fmt/clippy/test` (`10/10`), Wasm SHA-256 unchanged (`528dde1e...7ef63003`), secret scan clean. |

---

## 11. Dependencies & Configuration Requirements

- **New npm dependencies:** **ZERO (`0`).** Reuses existing `@stellar/stellar-sdk@17.5.0`, `pg@8.23.1`, `zod@4.6.7`, `pino@10.4.0`, `typescript@7.0.2`, `tsx@4.23.16`.
- **Configurable Environment & Backfill Parameters:**

| Variable / CLI Flag | Required | Default | Bounds / Purpose |
|---|---|---|---|
| `DATABASE_URL` | Yes | — | PostgreSQL `16.16` connection string |
| `PRIMARY_RPC_URL` | Yes | `https://soroban-testnet.stellar.org` | Primary Stellar RPC endpoint |
| `PRIMARY_RPC_PROVIDER_ID` | No | `primary` | Cursor portability provider tag |
| `SECONDARY_RPC_URL` | No | — | Optional failover Stellar RPC endpoint |
| `SECONDARY_RPC_PROVIDER_ID` | No | `secondary` | Secondary provider tag |
| `INDEXER_POLL_INTERVAL_MS` | No | `5000` | `500..300000` ms between poll cycles |
| `INDEXER_PAGE_LIMIT` / `--page-limit` | No | `200` | `1..1000` events per `getEvents` page |
| `INDEXER_MAX_PAGES_PER_TICK` / `--max-pages` | No | `25` | `1..500` pages per tick/chunk |
| `INDEXER_MAX_SCAN_SPAN_LEDGERS` / `--chunk-ledgers` | No | `5000` | `1..10000` ledgers per `startLedger` chunk |
| `INDEXER_MAX_CONCURRENT_STREAMS` | No | `4` | `1..16` concurrent streams per tick |
| `INDEXER_RPC_TIMEOUT_MS` | No | `15000` | `1000..120000` ms per RPC request |
| `INDEXER_CATCHUP_MAX_LAG_LEDGERS` | No | `2` | Startup catch-up readiness threshold |
| `LOG_LEVEL` | No | `info` | Structured `pino` log level |

---

## 12. Remaining Risks & Sign-Off Readiness

- **Live Testnet RPC filter verification risk:** If live `soroban-testnet.stellar.org` exhibits any unexpected edge case on 4-slot `["transfer", "*", VAULT_C, "*"]` vs `"**"` or 1-topic `["wflow_pause"]`, Sub-Milestone 3C.5 will surface it immediately before Milestone 3C is marked complete (no silent workarounds).
- **Operator workflow for `NONCE_CONFLICT_RECONCILIATION_REQUIRED` and `CLAWBACK_HALTED`:** Both halts intentionally fail closed until Milestone 3D (`apps/settler` on-chain reconciliation) / Milestone 3F (`apps/api` operator endpoints) or an audited operator script resolves them.
- **No unresolved architectural decisions remain.** Once you give final approval on this revised plan, implementation will start at Sub-Milestone **3C.1**.
