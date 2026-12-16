# W-Flow Milestone 3C — Final Pre-Push Audit Report

**Audit Date:** 2026-12-16  
**Audit Mode:** Strictly Read-Only (zero source, test, migration, or Git history modifications)  
**Audited Git Range:**  
- **Base (`origin/main`):** `0e3dcdd82eeb6544c94cd6cfbe4b70165ceafcca`  
- **Final (`HEAD`):** `8b8feb2e466eea2db851a8defbef7d7287c6a1e5`  
- **Commits Reviewed (4):**
  1. `68aef3f225bb2788535ab83914a1fb7a7751b311` — `docs(phase3): add approved Milestone 3C indexer architecture plan`
  2. `523dc5670707bd8e6ead7c411689a38ce5900eef` — `feat(db): add 0002_indexer_metadata migration and atomic indexer repository (3C.1)`
  3. `752374137b9b2039e1edee41f696f2ba242e1af6` — `feat(indexer): implement resilient RPC client, per-stream poller, scheduler, and backfill CLI (3C.2-3C.3)`
  4. `8b8feb2e466eea2db851a8defbef7d7287c6a1e5` — `test(indexer): add unit, Postgres integration, chaos, and live Testnet verification with 3C results (3C.4-3C.5)`

## Executive Verdict: **CONDITIONAL PASS (Do Not Push Before Fixing `F-01`–`F-03`)**

The core live-polling ingestion architecture—atomic single-transaction event/deposit/checkpoint persistence with Compare-and-Swap (`FOR UPDATE` + full `WHERE` predicate), exact `BigInt` CAP-84 `to_muxed_id` decoding, bare-transfer quarantine, zero-signing-key boot guard, SQL parameterization, Requirement A rescue-vs-settlement fail-closed halting, Requirement C clawback halting and conservative balance deduction, forward-only `0002_indexer_metadata.sql` preserving `0001_init.sql`, and untouched Phase 2 Wasm—is **sound and verified** in actual source code.

However, source inspection identified **1 High-severity bug** (`F-01`: silent event truncation in `backfillStreamRange` when a chunk exceeds `maxPagesPerChunk` or receives invalid `--max-pages`/`--page-limit` CLI values), **4 Medium-severity findings** (`F-02` advisory-lock pool leak on unlock error, `F-03` unhandled rejection terminating `StreamScheduler` on transient DB discovery error, `F-04` missing `getEvents` Secondary failover and retry of non-retryable `RpcProtocolError`, `F-05` hardcoded on-chain values in `indexer.testnet.test.ts` `evaluateReconciliation()`), **3 Low-severity findings**, and **4 Informational notes**.

**Push Recommendation:** Hold push of `8b8feb2`. Add one small, clean pre-push hardening commit fixing **`F-01` (High)**, **`F-02`**, **`F-03`**, and ideally **`F-04`–`F-06`**, re-run the test suites, and then push.

> [!NOTE]
> This is an internal pre-push engineering audit of Milestone 3C (`apps/indexer` and `packages/db`). It is **not** a production-readiness certification or an external security audit.

---

## 1. Exact Files & Code Paths Inspected

### Changed Files in `0e3dcdd..8b8feb2` (20 files, `+4,658 / -8`)
- **Migrations & DB Layer:**
  - `db/migrations/0002_indexer_metadata.sql` (L1–15)
  - `packages/db/src/pool.ts` (L1–111)
  - `packages/db/src/indexer-repo.ts` (L1–1039)
  - `packages/db/src/index.ts` (L1–5)
  - `packages/db/test/migrations.integration.test.ts` (L1–216)
- **Indexer Service & Backfill CLI:**
  - `apps/indexer/src/config.ts` (L1–150)
  - `apps/indexer/src/rpc-client.ts` (L1–441)
  - `apps/indexer/src/stream-poller.ts` (L1–638)
  - `apps/indexer/src/scheduler.ts` (L1–147)
  - `apps/indexer/src/main.ts` (L1–67)
  - `scripts/backfill-events.ts` (L1–118)
  - `.env.example` (L1–29), `package.json` (L1–40)
- **Indexer Tests:**
  - `apps/indexer/test/config.test.ts` (L1–83)
  - `apps/indexer/test/rpc-client.test.ts` (L1–191)
  - `apps/indexer/test/stream-poller.unit.test.ts` (L1–107)
  - `apps/indexer/test/indexer.integration.test.ts` (L1–702)
  - `apps/indexer/test/indexer.testnet.test.ts` (L1–472)
- **Documentation:**
  - `docs/PHASE3-3C-PLAN.md` (L1–348)
  - `docs/PHASE3-3C-RESULTS.md` (L1–94)

### Cross-Checked Baseline Files (Verified Zero Diff in `0e3dcdd..8b8feb2`)
- `db/migrations/0001_init.sql` (L1–249; normalized LF SHA-256 `b4f2235444216911a5777e630e1003fede464a6d3bc1baa7057e14092a27724b`)
- `packages/core/src/events.ts` (L1–580), `packages/core/src/attribution.ts` (L1–158), `packages/core/src/idempotency.ts` (L1–183), `packages/core/src/numeric.ts` (L1–286)
- `packages/db/src/env.ts` (L1–82), `packages/db/src/migrator.ts` (L1–179)
- `contracts/wflow-vault/wasm-manifest.json` & `target/wasm32v1-none/release/wflow_vault.wasm` (`16,524` bytes, exact SHA-256 `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`)
- `package-lock.json` and `poc/` (zero diff)

---

## 2. Classified Audit Findings

### Summary Table

| ID | Severity | Area | File & Function | Summary |
|---|---|---|---|---|
| **F-01** | **High** | Backfill / Recovery | `apps/indexer/src/stream-poller.ts` (`backfillStreamRange`), `scripts/backfill-events.ts` | Silent chunk truncation if `maxPagesPerChunk` is reached before exhaustion, compounded by unvalidated `--page-limit`/`--max-pages` CLI flags |
| **F-02** | **Medium** | Concurrency / DB | `packages/db/src/pool.ts` (`withTryAdvisoryLock`) | `client.release()` called without error argument when `pg_advisory_unlock` fails, risking a leaked session advisory lock on a pooled connection |
| **F-03** | **Medium** | Recovery / Runtime | `apps/indexer/src/scheduler.ts` (`StreamScheduler.start`) | Uncaught error in `discoverMonitoredStreams` causes unhandled rejection and permanently stops the scheduler polling loop |
| **F-04** | **Medium** | RPC Failover | `apps/indexer/src/stream-poller.ts`, `apps/indexer/src/rpc-client.ts` | No failover to Secondary if Primary passes `getHealth()` but fails `getEvents()`; `runWithRetries` retries deterministic `RpcProtocolError` |
| **F-05** | **Medium** | Test Evidence | `apps/indexer/test/indexer.testnet.test.ts` | `evaluateReconciliation()` receives hardcoded `onChainBalance`/`onChainTotalSwept`/`observedWasmHash` instead of live RPC reads; `chain_events`/`deposits` rows verified mostly via aggregates |
| **F-06** | **Low** | Accounting / Integrity | `packages/db/src/indexer-repo.ts` (`commitIndexedPage`) | `wflow_sweep`/`wflow_rescue` lookup by `sweep_id` omits `vault_id` predicate and field parity checks (`nonce`, `token`, `destination`, `amount`, `is_rescue`) before auto-confirming |
| **F-07** | **Low** | Security / Logging | `apps/indexer/src/main.ts` (`main`) | Startup log prints raw `primaryRpcUrl` verbatim (could expose query/path API tokens if an authenticated RPC URL is configured) |
| **F-08** | **Low** | Test Coverage | `apps/indexer/test/` | Missing negative tests for `authorizeAuditedFilterReset` (`fromLedger > lastProcessedLedger`, empty `operatorId`/`reason`), backfill overflow, and `StreamScheduler` |
| **F-09** | **Informational** | Metadata & Edge Cases | `stream-poller.ts`, `indexer-repo.ts`, `PHASE3-3C-RESULTS.md` | Backfill `last_event_id` metadata regression, same-ledger `wflow_pause` tie-breaking, out-of-band `wflow_rescue` halt semantics, and Commit 4 hash placeholder |

---

### Detailed Findings

#### `F-01` — HIGH: Silent Event Truncation in `backfillStreamRange` & Unvalidated Backfill CLI Limits
- **Locations:**
  - `apps/indexer/src/stream-poller.ts` L474–480, L536–620 (`backfillStreamRange`)
  - `scripts/backfill-events.ts` L60–69 (`main`)
- **Evidence:**
  In `stream-poller.ts` L543–612:
  ```ts
      let pageCursor: string | null = null;
      for (let page = 0; page < params.maxPagesPerChunk; page += 1) {
        ...
        const nextPageCursor: string | null = pagePlan.nextCheckpoint.lastCursor;
        if (
          pagePlan.truncatedByEndLedger ||
          rpcResp.events.length === 0 ||
          rpcResp.events.length < params.pageLimit ||
          nextPageCursor === null ||
          nextPageCursor === pageCursor
        ) {
          break;
        }
        pageCursor = nextPageCursor;
      }

      chunksProcessed += 1;
      chunkStart = chunkEndInclusive + 1n;
  ```
  And in `scripts/backfill-events.ts` L60–65:
  ```ts
  const chunkLedgers = chunkLedgersArg
    ? BigInt(chunkLedgersArg)
    : config.maxScanSpanLedgers;
  const pageLimit = pageLimitArg ? Number(pageLimitArg) : config.pageLimit;
  const maxPagesPerChunk = maxPagesArg ? Number(maxPagesArg) : config.maxPagesPerTick;
  ```
- **Why it matters:**
  1. If any backfill chunk `[chunkStart, chunkEndInclusive]` contains more than `params.maxPagesPerChunk * params.pageLimit` matching events, the `for` loop exits naturally at `page === params.maxPagesPerChunk` without reaching chunk exhaustion. Because there is no exhaustion flag check, the outer `while` loop **silently skips all remaining events in that chunk**, advances `chunkStart = chunkEndInclusive + 1n`, and at L615–620 transitions `indexer_checkpoints.status` back to `'RUNNING'`.
  2. If a defective RPC returns `nextPageCursor === pageCursor` on a full page (`rpcResp.events.length === params.pageLimit`), breaking cleanly also silently drops the remainder of the chunk instead of failing closed.
  3. Neither `scripts/backfill-events.ts` nor `backfillStreamRange` validates `pageLimit` (`1..1000`), `maxPagesPerChunk` (`1..500`), or `--rpc-url` (`http(s)://`). Passing `--max-pages 0` or `--max-pages abc` (`NaN`) causes `0` loop iterations per chunk, skipping **100% of events** across `[fromLedger, toLedger]` and returning `'RUNNING'`.
- **Recommended Correction:**
  1. Enforce integer bounds inside `backfillStreamRange` (`pageLimit` in `[1, 1000]`, `maxPagesPerChunk` in `[1, 500]`) and validate CLI flags (`--chunk-ledgers`, `--page-limit`, `--max-pages`, `--rpc-url`) with Zod in `scripts/backfill-events.ts`.
  2. Track `let chunkExhausted = false;` inside each chunk; throw `RpcProtocolError` if `nextPageCursor === pageCursor` on a full page; set `chunkExhausted = true` only on genuine exhaustion (`truncatedByEndLedger || events.length < pageLimit || nextPageCursor === null`); after the `for` loop, if `!chunkExhausted`, throw `InvariantViolationError` (leaving status `'BACKFILLING'` and never advancing `chunkStart` or transitioning to `'RUNNING'`).

#### `F-02` — MEDIUM: `withTryAdvisoryLock` May Leak Session Advisory Lock Back Into `pg.Pool` on Unlock Error
- **Location:** `packages/db/src/pool.ts` L83–111 (`withTryAdvisoryLock`)
- **Evidence:**
  ```ts
  } finally {
    if (acquired) {
      try {
        await client.query('SELECT pg_advisory_unlock($1::bigint)', [lockKey.toString(10)]);
      } catch {
        // Session termination automatically releases advisory locks if socket died
      }
    }
    client.release();
  }
  ```
- **Why it matters:** If `pg_advisory_unlock` fails on a still-open connection (for example, query timeout or an aborted transaction state `25P02`), calling `client.release()` without an error argument returns the backend session to the idle pool while the session-level advisory lock is still held. Because PostgreSQL session advisory locks are re-entrant for the same backend PID, a subsequent worker checking out that same pooled client can acquire the lock concurrently, or other sessions remain locked out until idle disconnect.
- **Recommended Correction:** Capture any unlock failure in `let releaseErr: Error | undefined;` and invoke `client.release(releaseErr)` so `pg.Pool` destroys the underlying PostgreSQL session whenever explicit unlock fails.

#### `F-03` — MEDIUM: Unhandled Rejection in `StreamScheduler.start()` Stops Polling Loop on Transient DB Failure
- **Location:** `apps/indexer/src/scheduler.ts` L43–45 & L117–135 (`runTick`, `start`)
- **Evidence:** `discoverMonitoredStreams(this.pool)` (L44) runs outside any `try/catch`, and `loop()` in `start()` awaits `this.activeTick` with only `try { ... } finally { this.activeTick = null; }` (L121–126) via `void loop()`.
- **Why it matters:** A brief PostgreSQL restart or network hiccup during `discoverMonitoredStreams()` rejects `loop()`, producing an unhandled promise rejection (terminating Node.js) and bypassing `setTimeout` on L128 so the scheduler never recovers.
- **Recommended Correction:** Add a `catch (err)` block around `await this.activeTick` inside `loop()` that logs the error and still schedules the next tick while `this.running === true`.

#### `F-04` — MEDIUM: No Secondary Failover on `getEvents` Failure After Healthy `getHealth`, Plus Retries on Non-Retryable `RpcProtocolError`
- **Locations:**
  - `apps/indexer/src/stream-poller.ts` L173, L284
  - `apps/indexer/src/rpc-client.ts` L151–157, L383, L435–440
- **Evidence:**
  1. `pollSingleStream()` selects a provider solely via `selectHealthyProvider()` (`getHealth()`). If Primary passes `getHealth()` but subsequently fails on `getEvents()` (HTTP 429/5xx, timeout, or truncated payload), `getEventsFromProvider(provider, request)` retries only Primary and throws out of the tick without failing over to Secondary. Checkpoint safety is preserved (no advancement), but availability stalls until Primary recovers.
  2. `FailoverRpcManager.runWithRetries` (L383) retries `err instanceof RpcProtocolError`, contradicting `JsonRpcStellarProvider` L154 (`"Unexpected non-retryable HTTP ${response.status}"`) and wasting backoff cycles on deterministic 4xx / JSON-RPC `-32600`/`-32601` errors.
- **Recommended Correction:** Retry only `RpcTransientError` in `runWithRetries`. On `getEvents` failure with Primary (when Secondary is configured and not yet tried in this tick), fail over to Secondary—running Secondary's `getHealth()`, retention-gap guard, and `PROVIDER_BEHIND_CHECKPOINT` check before discarding Primary's cursor and querying from `startLedger`.

#### `F-05` — MEDIUM: Tautological On-Chain Values in Live Testnet Reconciliation Check & Indirect Row Assertions
- **Location:** `apps/indexer/test/indexer.testnet.test.ts` L402–465
- **Evidence:**
  1. L409–424 invokes `evaluateReconciliation()` with hardcoded values (`observedWasmHash: parseHexSha256(manifest.expectedWasmSha256)`, `onChainBalance: parseI128(15_000_000n)`, `onChainTotalSwept: parseNonNegativeI128(20_000_000n)`, `onChainTotalRescued: parseNonNegativeI128(0n)`) instead of querying live Testnet ledger entries (`getLedgerEntries` for Wasm hash) and live contract simulations (`xlmSac.balance(vaultContractId)`, `vault.accounting(xlmSac)`).
  2. L439–441 fetches `chain_events` (`event_id, event_type, ledger, to_muxed_id`) only for `console.log` output without direct `assert.equal` checks on `to_muxed_id === '9007199254740999'`, `deposits.classification` (`ATTRIBUTED` vs `UNATTRIBUTED_NO_MUXED_ID`), `deposits.status` (`CONFIRMED` vs `QUARANTINED`), `wflow_pause.paused_state`, or `wflow_sweep.token_contract_id`/`sweep_nonce`/`sweep_id`. *(Note: `getTokenAccountingSummary`, `vaultPoll.insertedEvents === 3`, `paused_on_chain === false`, and `batchState.state === 'CONFIRMED'` do genuinely verify indexed DB aggregates and side effects rather than merely RPC submission, so the Testnet test is not a no-op—it simply needs direct live-chain reads and explicit row assertions.)*
- **Recommended Correction:** Query live XLM SAC `balance(vaultContractId)`, live `WFlowVault::accounting(xlmSac)`, and live contract Wasm hash from `soroban-testnet.stellar.org` before calling `evaluateReconciliation()`, and add direct assertions on `chain_events` and `deposits` columns.

#### `F-06` — LOW: `sweep_id` Match in `commitIndexedPage` Omits `vault_id` Filter and Attribute Parity Checks
- **Location:** `packages/db/src/indexer-repo.ts` L736–775
- **Evidence:** `SELECT sweep_batch_id, state FROM sweep_batches WHERE sweep_id = $1 FOR UPDATE` does not filter `AND vault_id = $2` and transitions any non-`CONFIRMED` matched batch straight to `'CONFIRMED'` (and its `SWEEP_QUEUED` deposits to `'SWEPT'`) without verifying that `expected_nonce`, `sac_contract_id`, `destination_address`, `amount_stroops`, and `is_rescue === (ev.eventType === 'wflow_rescue')` match the on-chain event.
- **Recommended Correction:** Add `AND vault_id = $2` and compare all five attributes against `ev`; on any mismatch, transition the batch to `RECONCILIATION_REQUIRED`, leave deposits `SWEEP_QUEUED`, and halt the vault fail-closed.

#### `F-07` — LOW: Raw `primaryRpcUrl` Logged at Startup
- **Location:** `apps/indexer/src/main.ts` L51–60
- **Evidence:** `logger.info({ primaryRpcUrl: config.primaryRpcUrl, ... })` logs the full URL. If an operator configures an RPC provider that authenticates via URL query parameter or path key (e.g., `?api_key=...`), `createDbLogger()` (`packages/db/src/env.ts` L68–80) will not redact it.
- **Recommended Correction:** Log only `new URL(config.primaryRpcUrl).origin` (stripping userinfo, path tokens, and query strings).

#### `F-08` — LOW: Missing Negative & Scheduler Tests
- **Locations:** `apps/indexer/test/stream-poller.unit.test.ts`, `apps/indexer/test/indexer.integration.test.ts`
- **Evidence:**
  1. `docs/PHASE3-3C-PLAN.md` Section 10 required tests verifying audited filter-reset rejection for missing `operatorId`/`reason` or `fromLedger > lastProcessedLedger`. Those checks exist in `packages/db/src/indexer-repo.ts` (L350–380) and `scripts/backfill-events.ts` (L48–52) but lack automated negative tests.
  2. `apps/indexer/src/scheduler.ts` (`StreamScheduler` concurrency cap, `isStartupCaughtUp` barrier, error recovery) has no dedicated unit or integration test.
- **Recommended Correction:** Add automated tests covering `authorizeAuditedFilterReset` negative cases, `backfillStreamRange` chunk-overflow fail-closed behavior (`F-01`), and `StreamScheduler` tick/catch-up/error resilience (`F-03`).

#### `F-09` — INFORMATIONAL: Metadata & Edge-Case Observations
1. **Backfill `last_event_id` metadata overwrite (`apps/indexer/src/stream-poller.ts` L586):** When replaying an earlier ledger range `[fromLedger, toLedger]` behind `checkpoint.lastProcessedLedger`, `nextLedger` correctly stays non-regressing (`max`), and `nextCursor` is cleared to `null`, but `nextEventId` passes `pagePlan.nextCheckpoint.lastEventId`, overwriting a newer `last_event_id` with an older replayed event's ID. Preserve `checkpoint.lastEventId` when `pagePlan.nextCheckpoint.lastProcessedLedger < checkpoint.lastProcessedLedger`.
2. **Same-ledger `wflow_pause` ordering (`packages/db/src/indexer-repo.ts` L708–726):** Uses `MAX(ledger)` (`ev.ledger >= maxPauseLedger`). Comparing `MAX(event_id)` (lexicographically monotonic `<toid>-<index>`) would also preserve deterministic ordering if two pause transitions occurred in the same ledger during out-of-order backfill.
3. **Out-of-band `wflow_rescue` without an active competing batch (`packages/db/src/indexer-repo.ts` L862–878):** Reconstructs a `CONFIRMED` row and appends `OUT_OF_BAND_RESCUE_INDEXED` without setting `vaults.status = 'HALTED'` (relying on `WFlowVault`'s on-chain `require_paused` precondition to keep `paused_on_chain = true`). Milestone 3D/3E (`Settler` / `Keeper`) should still verify on-chain SAC balance before resuming automated sweeps after any out-of-band rescue + unpause.
4. **Commit 4 placeholder in `docs/PHASE3-3C-RESULTS.md` (L41):** Records `*(Commit 4 created immediately after this report)*` rather than `8b8feb2` because the report was committed inside Commit 4 itself.

---

## 3. Discrepancies Between `docs/PHASE3-3C-RESULTS.md` and Actual Implementation

| Report Claim (`docs/PHASE3-3C-RESULTS.md`) | Actual Source Verification | Discrepancy? |
|---|---|---|
| `0001_init.sql` untouched (SHA-256 `b4f22354...724b`), `0002_indexer_metadata.sql` SHA-256 `055780a5...21f4` (L17–18) | Verified exact byte/LF match via `node` SHA-256 and `git diff` (`0` changes to `0001_init.sql`) | **None (Exact Match)** |
| `0` new npm dependencies; `package-lock.json` & Wasm `16,524` B / `528dde1e...7ef63003` untouched (L44–45) | Verified exact match via `git diff` and local Wasm SHA-256 | **None (Exact Match)** |
| Test counts: `test:indexer:unit` 9/9, `test:indexer:integration` 5/5, `test:indexer:testnet` 1/1, `test:db:integration` 5/5 (L54–57) | Verified exact `it(...)` test counts across all 6 test files (`3+3+3=9`, `5`, `1`, `5`) | **None (Exact Match)** |
| `scripts/backfill-events.ts` enforces `--page-limit` (`1..1000`) and `--max-pages` (`1..500`) (L31) | `scripts/backfill-events.ts` L63–64 uses unvalidated `Number(...)` and `backfillStreamRange` only validates `chunkLedgers in [1, 10000]` | **YES — See `F-01`** |
| Live Testnet verification confirms `reconciliationDelta = 0` (`MATCH`) (L56, L86) | `indexer.testnet.test.ts` L409–424 passes hardcoded `onChainBalance = 15_000_000n`, `onChainTotalSwept = 20_000_000n`, and `observedWasmHash` to `evaluateReconciliation()` rather than querying live chain state | **YES — See `F-05`** |
| Commit 4 listed as `*(Commit 4 created immediately after this report)*` (L41) | Actual Commit 4 hash is `8b8feb2e466eea2db851a8defbef7d7287c6a1e5` | **Minor — See `F-09`** |
| `PHASE3-3C-PLAN.md` Section 8 states pino redacts `S[A-Z2-7]{55}` secrets; Section 10 includes negative filter-reset tests | `packages/db/src/env.ts` redacts named keys (not `S...` value patterns; `config.ts` blocks `S...` env values at startup), and negative filter-reset tests were not added | **Minor — See `F-08`** |

---

## 4. Critical Acceptance Criteria Coverage Matrix

| # | Audit Area | Covered? | Code & Test Evidence |
|---|---|---|---|
| **1** | **Atomic event ingestion** (advisory lock, checkpoint CAS, single-TX commit, rollback on malformed pages/DB failures) | **Mostly Covered** *(fix `F-02`)* | `commitIndexedPage` (`indexer-repo.ts` L467–970) runs `BEGIN..COMMIT` on the locked `PoolClient`, checks `FOR UPDATE` + full CAS `WHERE` predicate (L493–523, L912–955), pre-decodes entire page before TX (`stream-poller.ts` L316–352), tested by pre-`COMMIT` crash rollback, CAS conflict, malformed mid-page abort, and lock contention (`indexer.integration.test.ts` L287–389, L581–621). Fix `client.release(err)` in `pool.ts` (`F-02`). |
| **2** | **Event correctness** (CAP-84 `to_muxed_id` without JS `Number`, bare transfer quarantine, SAC + WFlowVault filters, duplicate suppression) | **Covered** | `packages/core/src/events.ts` L228–278 strictly enforces `typeof === 'bigint'` + `parseU64`/`parsePositiveI128`; `packages/db/src/pool.ts` L10–30 asserts `pg` `INT8`/`NUMERIC` string parsers; `attribution.ts` L72–92 quarantines bare transfers (`UNATTRIBUTED_NO_MUXED_ID` / `QUARANTINED`); `chain_events` PK & `deposits.event_id` UNIQUE with `ON CONFLICT DO NOTHING` deduplicate overlaps; `9007199254740999n` (`> 2^53`) tested both locally and on live Testnet. |
| **3** | **Recovery** (failover, provider-behind-checkpoint, retention gaps, restart/partial-page recovery, no silent checkpoint advancement) | **Partially Covered** *(fix `F-01`, `F-03`, `F-04`)* | Live polling (`pollSingleStream`) never silently advances on RPC/decode/DB errors, handles `PROVIDER_BEHIND_CHECKPOINT` without regression, and halts fail-closed on retention gaps (`indexer.integration.test.ts` L345–389, L536–633). **However**, `backfillStreamRange` can silently truncate dense chunks (`F-01`), `StreamScheduler` lacks DB-discovery catch (`F-03`), and `getEvents` errors do not fail over to Secondary (`F-04`). |
| **4** | **Security** (zero signing keys in indexer, strict config validation, SQL parameterization, no secret leakage, audited filter reset) | **Mostly Covered** *(fix `F-01`, `F-07`, `F-08`)* | Zero `Keypair`/signing imports across `apps/indexer/src/` and `scripts/backfill-events.ts`; `ForbiddenIndexerEnvError` rejects signing env vars & `S...` seeds (`config.ts` L16–51); **100%** of production SQL queries in `indexer-repo.ts` use `$1..$N` placeholders; diff secret scan clean (`0` matches); `authorizeAuditedFilterReset` enforces `operatorId`, `reason`, `fromLedger <= lastProcessedLedger`, and writes `audit_logs` (`indexer-repo.ts` L340–423). Fix backfill CLI validation (`F-01`), startup URL logging (`F-07`), and negative tests (`F-08`). |
| **5** | **Accounting & conflict handling** (clawback deduction + halt until on-chain reconciliation, rescue-vs-settlement halt without unlinking or false `FAILED_TERMINAL`) | **Covered** *(harden `F-06`)* | Clawback preserves `deposits`, halts vault (`CLAWBACK_HALTED`), and deducts `clawbackOut` in `conservativeNetAvailableEstimate` explicitly documented as estimate-only (`indexer-repo.ts` L97–102, L687–705, L977–1039; tested L499–534). Rescue-vs-settlement conflict persists `wflow_rescue`, transitions local batch to `RECONCILIATION_REQUIRED` (never `FAILED_TERMINAL`), keeps deposits `SWEEP_QUEUED`, and halts vault (`indexer-repo.ts` L777–833; tested L391–497). Harden `sweep_id` parity check (`F-06`). |
| **6** | **Migration** (`0001_init.sql` unchanged, `0002_indexer_metadata.sql` forward-only & checksum verified, existing data preserved) | **Covered** | `0001_init.sql` has `0` diff and preserved checksum `b4f22354...724b`; `0002_indexer_metadata.sql` is purely additive (`ALTER TABLE ... ADD COLUMN` nullable columns + partial index, checksum `055780a5...21f4`), preserving all existing rows; tamper-rejection verified in `migrations.integration.test.ts`. |
| **7** | **Test evidence & Wasm integrity** (tests match report, Testnet verifies indexed contents, Phase 2 Wasm hash unchanged) | **Mostly Covered** *(fix `F-05`)* | All reported test counts match actual files; Phase 2 Wasm matches bit-for-bit (`16,524` B, `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`); Testnet test genuinely indexes live Testnet events and verifies DB aggregates/state transitions (`sacPoll`, `vaultPoll`, `getTokenAccountingSummary`, `paused_on_chain`, `batchState`), **but** must replace hardcoded on-chain reconciliation inputs with live RPC reads and add explicit `chain_events`/`deposits` row assertions (`F-05`). |

---

## 5. Recommended Pre-Push Action Plan

Before pushing Milestone 3C to `origin/main`, create one focused pre-push hardening commit (without amending or rewriting the existing 4 commits) addressing:
1. **Must-Fix (Push Blockers):**
   - **`F-01` (High):** Enforce chunk exhaustion check + `pageLimit`/`maxPagesPerChunk`/`rpcUrl` bounds in `backfillStreamRange` and `scripts/backfill-events.ts`, plus negative tests.
   - **`F-02` (Medium):** Pass unlock error to `client.release(unlockErr)` in `packages/db/src/pool.ts`.
   - **`F-03` (Medium):** Catch & log `runTick()`/`discoverMonitoredStreams()` errors inside `StreamScheduler.start()` loop so transient DB blips cannot terminate the scheduler.
2. **Strongly Recommended in Same Hardening Commit:**
   - **`F-04` (Medium):** Restrict `runWithRetries` to `RpcTransientError` and enable Secondary failover on Primary `getEvents` failure.
   - **`F-05` (Medium):** Read live on-chain balance, vault accounting, and contract Wasm hash in `indexer.testnet.test.ts` and assert `chain_events`/`deposits` rows directly.
   - **`F-06`–`F-08` (Low):** Add `vault_id` + field parity validation on `sweep_id` match, redact `primaryRpcUrl` to origin in `main.ts`, and add negative filter-reset & scheduler unit/integration tests.
