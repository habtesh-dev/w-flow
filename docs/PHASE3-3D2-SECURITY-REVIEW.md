# W-Flow Phase 3 — Sub-Milestone 3D.2 Adversarial Code & Security Review

**Date:** 2026-12-16 (Hardening Remediation & Re-Verification: 2026-12-20)  
**Review Type:** Read-Only Adversarial Audit + Post-Hardening Re-Verification of Actual Source Code & Tests  
**Local Base Commit (`HEAD`):** `2c33106db78514292cfe0a9bb707914eeb52be36` (Phase 3D.2 + `R-01`–`R-08` hardening uncommitted in working tree)  
**Initial Assessment:** `CONDITIONAL PASS` (0 Critical, 3 High `R-01`–`R-03`, 3 Medium `R-04`–`R-06`, 2 Low `R-07`–`R-08`)  
**Post-Hardening Assessment:** **PASS — All 8 Findings (`R-01`–`R-08`) Remediated & Verified by Reproducing Regression Tests (0 Critical, 0 High, 0 Medium, 0 Low Remaining)**

---

## 1. Executive Summary

| Severity | Count | Finding IDs |
|---|---:|---|
| **Critical** | **0** | None |
| **High** | **3** | `R-01`, `R-02`, `R-03` |
| **Medium** | **3** | `R-04`, `R-05`, `R-06` |
| **Low** | **2** | `R-07`, `R-08` |

### Files Inspected Directly
- `apps/settler/src/config.ts`
- `apps/settler/src/signer.ts`
- `apps/settler/src/rpc-client.ts`
- `apps/settler/src/tx-builder.ts`
- `apps/settler/src/recovery.ts`
- `apps/settler/src/vault-settler.ts`
- `apps/settler/src/index.ts`
- `packages/db/src/settler-repo.ts` (TX 1–3, recovery transitions, new read/sync helpers)
- `apps/settler/test/{config-signer,tx-builder-rpc,settler.integration}.test.ts`

### Verified Strengths Across All Five Review Areas
1. **Signer Boundary (`signer.ts`):** All direct bypass attempts against contract ID, function name, 5 arguments (`u64`, `BytesN<32>`, `Address`, `i128`), `deriveSweepId`, `FeeBumpTransaction`, pre-signed envelopes, raw `keyTypeMuxedEd25519` transaction source, raw muxed `op.sourceAccount` (empirically verified via read-only probe: caught with `OP_SOURCE_HIJACK_FORBIDDEN`), `extraSigners`, `fee > maxFeeStroops`, raw non-`none` memo, missing/mismatched CAP-21 `LedgerBounds`, CAP-46-11 `op.auth` with nested `subInvocations` or `sorobanCredentialsAddress`, and `Networks.PUBLIC` (Mainnet) are **rejected before touching the private key**. Zero DB/RPC/FS I/O inside `VaultSigner`, and `#keypair` is isolated in an ES private field.
2. **Archival Restoration Gate (`rpc-client.ts`, `tx-builder.ts`):** `JsonRpcSettlerProvider.simulateTransaction()` checks `Api.isSimulationError` -> `Api.isSimulationRestore` -> `Api.isSimulationSuccess` in exact required order, aborting `restorePreamble` strictly before `rpc.assembleTransaction()` and before invoking `VaultSigner`. Read-only `sweep_record()` throws `SettlerRpcArchivalError` on `RESTORE_REQUIRED` and never coerces errors to `CLEAN_NONE`.
3. **Database-Enforced Integrity (`0003_settler_audit.sql`, `settler-repo.ts`):** `sweep_batch_deposits`, `sweep_attempts`, and `reconciliation_runs` are protected by PostgreSQL triggers (`23001`), `uq_sweep_batches_single_in_flight_per_vault` enforces Safeguard `S-3` at the schema level, destination snapshots (`S-1`) and `membership_hash` (`S-2`) are verified, and zero signed XDR or secret material is persisted in PostgreSQL.

---

## 2. Detailed Findings

### High-Severity Findings

#### `R-01` — Multi-Provider Recovery Disagreement Bypass Before/Across `timeoutLedger + 2` & `max` vs. `min` Sub-Query Ledger
- **Severity:** **High**
- **Review Areas:** Area 2 (Submission & Recovery), Area 3 (On-Chain Authority)
- **File & Function:** `apps/settler/src/rpc-client.ts` — `FailoverSettlerRpcManager.queryConsensusRecoveryState()` (L1230–L1328)
- **What Is Wrong:**
  1. Disagreement checks on `txStatus`, `onChainNonce`, and `sweepRecord` only execute inside `if (bothPastExpiry)` (`ref.latestLedger > timeoutLedger + 2n && other.latestLedger > timeoutLedger + 2n`, L1269–L1310).
  2. Per-provider `latestLedger` is computed as `max(txOutcome.latestLedger, sweepRecord.latestLedger)` (L1230–L1233) and omits `nonceRes.latestLedger`, rather than `min(txOutcome.latestLedger, nonceRes.latestLedger, sweepRecord.latestLedger)`.
  3. When 2 providers are configured and Secondary lags below `timeoutLedger + 2n` (or fails transiently), Primary alone can satisfy `obs.latestLedger > timeoutLedger + 2n` and authorize deposit unlinking (`FAILED_RETRYABLE`) without Secondary agreeing past expiry.
- **Reproducible Scenarios:**
  - *Scenario A (Pre-expiry `FAILED` vs `FOUND`):* `timeoutLedger = 1040`. At ledger `1015`, Primary reports `FAILED / nonce=0 / CLEAN_NONE` while Secondary reports `NOT_FOUND / nonce=1 / FOUND`. `bothPastExpiry` is `false`, `ref.status !== 'NOT_FOUND' && other.status !== 'NOT_FOUND'` is `false`, so L1316 ranks `FAILED` (2) > `NOT_FOUND` (1) and returns `AGREED` with Primary -> `recovery.ts:686` resolves `FAILED_RETRYABLE` and **unlinks deposits even though Secondary observed `sweepRecord = FOUND` and `nonce = 1`**.
  - *Scenario B (Straddling `timeoutLedger + 2`):* Primary is at `1045` (`NOT_FOUND / nonce=0 / CLEAN_NONE`) while Secondary is at `1041 <= 1042` (`NOT_FOUND / nonce=1 / FOUND`). `bothPastExpiry` is `false`; L1321 selects Primary (`1045 > 1041`) as `AGREED` -> `recovery.ts:742` unlinks deposits despite Secondary observing `FOUND`!
- **Minimal Correction:**
  1. Compute per-provider `latestLedger = min(txOutcome.latestLedger, nonceRes.latestLedger, sweepRecord.latestLedger)`.
  2. Across any two responding providers (regardless of `bothPastExpiry`):
     - If any provider reports `sweepRecord.state === 'FOUND'` while another reports `CLEAN_NONE` (or mismatched record fields) -> return `PROVIDER_DISAGREEMENT`.
     - If one provider reports `FAILED` or `NOT_FOUND` with `onChainNonce === expected` while another reports a strictly higher `onChainNonce` or `SUCCESS` -> return `PROVIDER_DISAGREEMENT`.
  3. When `this.providers.length >= 2`, do not allow `EXPIRED_NOT_FOUND` deposit release unless **all** configured providers respond and agree past `timeoutLedger + 2n` (if Secondary is merely lagging below `timeoutLedger + 2n` with identical `nonce` and `CLEAN_NONE`, cap the returned `latestLedger` to `min(observations.latestLedger)` so recovery waits cleanly in `STILL_PENDING`; if Secondary is unreachable, defer rather than unlinking unilaterally).

---

#### `R-02` — Hidden Inner Retry Loop & Unverified `txHash` Echo in `sendTransaction`
- **Severity:** **High**
- **Review Areas:** Area 2 (Submission & Recovery), Area 3 (On-Chain Authority)
- **File & Function:** `apps/settler/src/rpc-client.ts` — `FailoverSettlerRpcManager.sendTransaction()` (L916–L918); `apps/settler/src/vault-settler.ts` — `runVaultSettlementCycle()` (L824–L886)
- **What Is Wrong:**
  1. `rpcManager.sendTransaction()` calls `this.runWithFailover()`, which runs its own hidden retry loop (`(maxTransientRetries + 1) * providers.length`) **without** checking `latestLedger + 2n < timeoutLedger` and **without** recording `sweep_attempts`, nested inside `vault-settler.ts:824`'s `maxSendRetries` loop (amplifying up to 18 broadcasts and permitting retries past `timeoutLedger - 2`).
  2. `vault-settler.ts:826–831` accepts `PENDING` / `DUPLICATE` from `sendTransaction` without asserting `outcome.txHash === signed.txHash`.
- **Reproducible Scenario:**
  - Configure 2 RPC providers with `maxTransientRetries = 2` and `config.maxSendRetries = 2`. Inject slow transient timeouts on `sendTransaction`. `runWithFailover()` silently retries across Primary and Secondary even if `latestLedger` crosses `timeoutLedger - 2`, without writing `sweep_attempts` rows, and then `vault-settler.ts` repeats the outer loop. Separately, a faulty RPC node returning `status: 'PENDING'` with a mismatched `hash` field would transition `SUBMITTING -> SUBMITTED` without flagging protocol corruption.
- **Minimal Correction:**
  1. Add a single-pass `sendTransactionOnce(signedTransactionXdr)` path (no hidden inner retry loop; try Primary, and on `SettlerRpcTransientError` try Secondary once only if `latestLedger + 2n < timeoutLedger`) so `vault-settler.ts`'s loop is the sole bounded retry controller with explicit ledger-bound checks and `sweep_attempts` logging on every attempt.
  2. Assert `outcome.txHash === signed.txHash`; on mismatch, throw `SettlerRpcProtocolError` and escalate `SUBMITTING -> RECONCILIATION_REQUIRED`.

---

#### `R-03` — Stale Caller `vault` Snapshot Inside Advisory Lock, Missing `vaults.status = 'ACTIVE'` Guard in TX 2, and Hardcoded `pausedOnChain: false` Post-Sweep
- **Severity:** **High**
- **Review Areas:** Area 4 (Concurrency), Area 5 (Database Integrity), Area 3 (On-Chain Authority)
- **File & Function:** `apps/settler/src/vault-settler.ts` — `runVaultSettlementCycle()` (L193–L220, L680–L815, L1067–L1081); `packages/db/src/settler-repo.ts` — `commitBatchSubmittingWriteAhead()` (L1412–L1500)
- **What Is Wrong:**
  1. `runVaultSettlementCycle()` never re-reads the `vaults` row from PostgreSQL **after** acquiring `deriveVaultSettlerLockKey(vault.vaultId)`; it relies on the caller-supplied `vault: SettlementVaultRecord` snapshot throughout pre-flight and recovery.
  2. Between TX 1 (`createPreparingSweepBatch`) and TX 2 (`commitBatchSubmittingWriteAhead`), the worker may wait up to `signerLockMaxAttempts * signerLockRetryDelayMs` for the shared signer lock while `apps/indexer` halts the vault (e.g., `CLAWBACK_HALTED`) or an operator pauses/halts it. `commitBatchSubmittingWriteAhead()` locks `sweep_batches` but **does not lock/check `vaults.status = 'ACTIVE' AND paused_on_chain = FALSE`**, allowing TX 2 to commit `SUBMITTING` and broadcast a sweep on a freshly halted vault.
  3. Post-sweep reconciliation (`vault-settler.ts:1072`) passes hardcoded `pausedOnChain: false` to `recordPreflightHealthAndReconciliation()`, which **overwrites `vaults.paused_on_chain = TRUE` back to `FALSE`** if Admin paused the vault immediately after the sweep confirmed.
- **Reproducible Scenarios:**
  - *Halt race:* Vault is `ACTIVE` at TX 1 (`PREPARING`). While Worker A waits on `signerLockKey` held by Vault 2, `apps/indexer` processes a SAC `clawback` and sets `vaults.status = 'HALTED'`. Worker A acquires `signerLockKey`, signs, commits TX 2 (`SUBMITTING`), and submits the sweep despite `vaults.status === 'HALTED'`.
  - *Pause clobber:* Sweep confirms at ledger `N`; Admin pauses vault at ledger `N+1` and Stream B updates `vaults.paused_on_chain = TRUE`; Worker A's post-sweep snapshot executes `recordPreflightHealthAndReconciliation(..., pausedOnChain: false)` and resets `vaults.paused_on_chain = FALSE`.
- **Minimal Correction:**
  1. Reload `vault` from PostgreSQL inside `withTryAdvisoryLock(deriveVaultSettlerLockKey(vault.vaultId))` before Step 1 (both recovery and pre-flight use fresh DB state).
  2. Inside `commitBatchSubmittingWriteAhead()` (`settler-repo.ts`), lock `vaults` first (preserving canonical lock order `vaults -> sweep_batches`) and reject with `SettlerConflictError` if `status !== 'ACTIVE' || paused_on_chain === true` (and in `vault-settler.ts`, abort `PREPARING -> FAILED_RETRYABLE` cleanly when caught before signing/broadcast).
  3. Read live `vault_info().paused` during post-sweep reconciliation (Step 10) instead of hardcoding `pausedOnChain: false`.

---

### Medium-Severity Findings

#### `R-04` — `resolveBatchFailedRetryableAndUnlink()` Can Release Deposits on an Already-`HALTED` Vault
- **Severity:** **Medium**
- **Review Areas:** Area 5 (Database Integrity), Area 2 (Submission & Recovery)
- **File & Function:** `packages/db/src/settler-repo.ts` — `resolveBatchFailedRetryableAndUnlink()` (L1903–L1975); `apps/settler/src/recovery.ts` — `recoverActiveSweepBatch()` (L686–L763)
- **What Is Wrong:** Unlike `resolveBatchFailedTerminal()` (`settler-repo.ts:2044–2053`), `resolveBatchFailedRetryableAndUnlink()` does not check whether the parent vault's `status === 'HALTED'`.
- **Reproducible Scenario:** A vault is halted (`ARCHIVAL_OR_RPC_ERROR_HALTED`, `RPC_PROVIDER_DISAGREEMENT_HALTED`, or `CLAWBACK_HALTED`) while a batch is in `RECONCILIATION_REQUIRED`. On a subsequent recovery tick after the transient RPC issue clears (while `vaults.status` is still `'HALTED'`), `recoverActiveSweepBatch()` calls `resolveBatchFailedRetryableAndUnlink()`, moving the batch out of `RECONCILIATION_REQUIRED` and releasing `SWEEP_QUEUED` deposits back to `CONFIRMED` without operator review of the halt incident.
- **Minimal Correction:** Lock `vaults` inside `resolveBatchFailedRetryableAndUnlink()` (canonical order `vaults -> sweep_batches -> deposits`) and throw `SettlerConflictError` if `vaults.status === 'HALTED'`. In `recovery.ts:686–763`, if the refreshed `vault.status === 'HALTED'`, record the recovery probe observation in `sweep_attempts` and return a locked halted outcome instead of unlinking deposits; for a fresh policy-mismatch `txFAILED` (`#3/#7/#8`) on an `ACTIVE` vault, halt without auto-unlinking (or require operator clearance).

---

#### `R-05` — `SUBMITTED` Fast-Path Confirmation Omits `readSweepRecord()` and `indexed.txHash === batch.txHash`
- **Severity:** **Medium**
- **Review Areas:** Area 2 (Submission & Recovery), Area 3 (On-Chain Authority)
- **File & Function:** `apps/settler/src/recovery.ts` — `recoverActiveSweepBatch()` (L278–L385)
- **What Is Wrong:** In the `SUBMITTED` fast-path (`txOutcome.status === 'SUCCESS'`), confirmation checks `findIndexedVaultActionByNonce()` and `rpcManager.readSweepNonce()`, but omits both `indexed.txHash === batch.txHash` and authoritative `rpcManager.readSweepRecord(batch.sweepId)` (both of which are checked on the `RECONCILIATION_REQUIRED` path at L542–L556).
- **Reproducible Scenario:** If an RPC provider erroneously reports `SUCCESS` on `getTransaction` while the on-chain `UsedSweepId` record is missing or archived (or `indexed.txHash` differs from `batch.txHash`), the `SUBMITTED` fast-path does not detect the discrepancy.
- **Minimal Correction:** On the `SUBMITTED` `SUCCESS` path, assert `indexed.txHash === txHash` AND call `rpcManager.readSweepRecord(...)` verifying `state === 'FOUND'`, `!isRescue`, and exact parity (`nonce`, `token`, `destination`, `amount`) before calling `confirmSweepBatchWithEvent()`.

---

#### `R-06` — Signer XDR Validation Hardening: `timeBounds.minTime`, `SorobanTransactionData` (`ext`), and Trimmed Mainnet Check
- **Severity:** **Medium**
- **Review Areas:** Area 1 (Signer Boundary)
- **File & Function:** `apps/settler/src/signer.ts` — `validatePreparedSweepXdr()` (L278, L348–L360, L394–L414)
- **What Is Wrong:** While no unauthorized fund transfer, method substitution, arg tampering, or sub-invocation bypass exists, three narrower XDR envelope fields are not yet constrained inside `validatePreparedSweepXdr()`:
  1. `tx.timeBounds.minTime` is unchecked — a malicious orchestrator could set `minTime > maxTime` (or far-future `minTime`), guaranteeing `txTOO_EARLY` failure.
  2. `rawEnv.v1.tx.ext` (`SorobanTransactionData`) is unchecked — should verify `ext.type === 0 || ext.type === 1`, and when `ext.type === 1`, `0n <= BigInt(ext.sorobanData.resourceFee) <= txFee`.
  3. Mainnet guard checks `context.networkPassphrase === Networks.PUBLIC` without also checking `context.networkPassphrase.trim() === Networks.PUBLIC`.
- **Minimal Correction:** Add `minTime <= maxTime` (and `minTime >= 0n`), `ext.type` + `resourceFee <= txFee` checks, and trimmed Mainnet passphrase rejection in `validatePreparedSweepXdr()`, with adversarial unit tests in `config-signer.test.ts`.

---

### Low-Severity Findings

#### `R-07` — Authoritative `vault_info().networkIdHex` Not Verified Against `sha256(vault.networkPassphrase)`
- **Severity:** **Low**
- **Review Area:** Area 3 (On-Chain Authority)
- **File & Function:** `apps/settler/src/vault-settler.ts` — `runVaultSettlementCycle()` (L329)
- **What Is Wrong:** `vaultInfo.networkIdHex` (returned on-chain by `env.ledger().network_id()`) is decoded by `decodeVaultInfoScVal()` but never compared to `sha256(vault.networkPassphrase)`.
- **Minimal Correction:** Compare `vaultInfo.networkIdHex === sha256Hex(vault.networkPassphrase)` right after `assertExpectedVaultInfoMetadata(vaultInfo)` and halt/fail-closed on mismatch (`NETWORK_ID_MISMATCH_HALTED`).

---

#### `R-08` — `SignerValidationError` Before TX 2 Propagates Without Explicit Security Audit Log or Immediate `PREPARING` Cleanup
- **Severity:** **Low**
- **Review Area:** Area 1 (Signer Boundary), Area 4 (Concurrency)
- **File & Function:** `apps/settler/src/vault-settler.ts` — `runVaultSettlementCycle()` (L791–L794)
- **What Is Wrong:** If `signer.signSweepTransaction()` rejects a transaction with `SignerValidationError` (indicating a serious tx-builder bug or XDR tampering), the error propagates out of the signer lock, leaving the `PREPARING` batch (`tx_hash IS NULL`) orphaned until the next cycle aborts it, without recording a security audit halt.
- **Minimal Correction:** Catch `SignerValidationError`, abort `PREPARING -> FAILED_RETRYABLE` (`tx_hash IS NULL`), halt the vault (`SIGNER_VALIDATION_REJECTED_HALTED`) with an `audit_logs` entry, and return a structured halt result.

---

## 3. Summary by Requested Review Area

| Review Area | Verdict | Key Notes |
|---|---|---|
| **1. Signer Boundary** | Strong (`0` Critical/High, `1` Medium `R-06`, `1` Low `R-08`) | All 11 core validation gates held against adversarial XDR bypass attempts (including raw muxed `sourceAccount`, muxed `op.source`, raw non-`none` memo, `FeeBumpTransaction`, CAP-46-11 `subInvocations`, and `sorobanCredentialsAddress`). |
| **2. Submission & Recovery** | Needs Hardening (`2` High: `R-01`, `R-02`; `1` Medium: `R-05`) | Write-ahead TX 1–3 ordering, crash boundaries, and zero signed-XDR persistence are sound; fix multi-provider disagreement edge cases (`R-01`), nested `sendTransaction` retry/hash verification (`R-02`), and `SUBMITTED` fast-path `sweep_record` check (`R-05`). |
| **3. On-Chain Authority** | Needs Hardening (`R-01`, `R-03`, `R-05`, `R-07`) | Pre-flight correctly queries live Wasm hash, `vault_info()`, allowlists, balances, and totals; fix post-sweep hardcoded `pausedOnChain: false` (`R-03`) and `networkIdHex` parity (`R-07`). |
| **4. Concurrency** | Needs Hardening (`1` High: `R-03`; `1` Low: `R-08`) | Canonical `vault lock -> signer lock` ordering prevents deadlocks and `tx_bad_seq` across shared-signer vaults; fix stale caller `vault` snapshot and TX 2 halt guard (`R-03`). |
| **5. Database Integrity** | Needs Hardening (`R-03`, `R-04`) | `0003` triggers, composite FKs, destination snapshots (`S-1`), and membership hashes (`S-2`) hold; add `vaults.status === 'HALTED'` guard to `resolveBatchFailedRetryableAndUnlink()` (`R-04`) and `commitBatchSubmittingWriteAhead()` (`R-03`). |

---

## 4. Hardening Remediation & Re-Verification Evidence (2026-12-20)

All 8 findings (`R-01` through `R-08`) were remediated in priority order (High -> Medium -> Low) without modifying migrations `0001`–`0003`, without modifying `contracts/wflow-vault/` or its compiled Wasm, and without adding any npm dependencies. Every finding is verified by dedicated regression tests reproducing the original failure scenario and asserting the hardened behavior.

| Finding | Severity | Status | Code Remediation | Reproducing Regression Test Evidence |
|---|---|---|---|---|
| **`R-01`** | High | **VERIFIED FIXED** | `apps/settler/src/rpc-client.ts` (`queryConsensusRecoveryState`), `apps/settler/src/recovery.ts`: per-provider `latestLedger = min(txOutcome, nonce, sweepRecord)`; unconditional pair-wise conflict detection across all responding providers at **any** ledger for `FOUND` vs `CLEAN_NONE`, mismatched `sweep_record`, `SUCCESS` vs `FAILED`, and `onChainNonce` divergence; ranking `SUCCESS > FOUND > higher nonce > FAILED > NOT_FOUND`; `minObservedLedger` + `allProvidersResponded` gate requiring all configured providers to respond and agree past `timeoutLedger + 2` before `EXPIRED_NOT_FOUND` deposit release. | `apps/settler/test/tx-builder-rpc.test.ts` (Scenarios A–D: pre-expiry `FAILED` vs `FOUND`, straddling `NOT_FOUND` vs `FOUND`, per-provider & cross-provider `min` ledger, `allProvidersResponded=false`); `apps/settler/test/settler.integration.test.ts` Test 7 (`R-01a` conflicting providers halt & block replacement batch, `R-01b` lagging secondary stays `STILL_PENDING`, `R-01c` unreachable secondary defers without releasing deposits). |
| **`R-02`** | High | **VERIFIED FIXED** | `apps/settler/src/rpc-client.ts` (`sendTransactionOnProvider`, single-pass `sendTransaction`), `apps/settler/src/vault-settler.ts`: removed hidden inner `runWithFailover` retry loop on `sendTransaction`; enforced `latestLedger + 2n < timeoutLedger` before every retry/failover with `RETRY_ABORTED_LEDGER_WINDOW_EXCEEDED` attempt logging; preserved exact in-memory envelope retry; asserted `outcome.txHash === signed.txHash` before `SUBMITTING -> SUBMITTED` (logging `SEND_TX_HASH_MISMATCH` and escalating `RECONCILIATION_REQUIRED` on mismatch). | `apps/settler/test/tx-builder-rpc.test.ts` (`R-02`: single-attempt `sendTransactionOnProvider` executes 0 hidden inner retries); `apps/settler/test/settler.integration.test.ts` Test 7 (`R-02a` retry aborted at `timeoutLedger - 2` with only 1 broadcast, `R-02b` mismatched echoed `txHash` escalates `RECONCILIATION_REQUIRED` instead of `SUBMITTED`). |
| **`R-03`** | High | **VERIFIED FIXED** | `packages/db/src/settler-repo.ts` (`getSettlementVaultById`, `commitBatchSubmittingWriteAhead`), `apps/settler/src/vault-settler.ts`: reload authoritative DB `vault` inside `withTryAdvisoryLock(deriveVaultSettlerLockKey)`; re-verify `status === 'ACTIVE' && !pausedOnChain` inside signer lock and atomically inside TX 2 (`vaults FOR UPDATE -> sweep_batches FOR UPDATE`, rejecting with `SettlerConflictError` and cleanly aborting `PREPARING` without broadcast); read live `vault_info().paused` during Step 10 post-sweep reconciliation instead of hardcoding `pausedOnChain: false`. | `packages/db/test/settler-repo.integration.test.ts` (`getSettlementVaultById` + TX 2 rejecting paused vault); `apps/settler/test/settler.integration.test.ts` Test 8 (`R-03a` stale `ACTIVE` caller snapshot reloaded as `HALTED` -> `SKIPPED_INELIGIBLE`, `R-03b` mid-flight halt before TX 2 -> `ABORTED_PRE_SIGN` with 0 broadcasts, `R-03c` Admin pause immediately after sweep persists `paused_on_chain = true`). |
| **`R-04`** | Medium | **VERIFIED FIXED** | `packages/db/src/settler-repo.ts` (`resolveBatchFailedRetryableAndUnlink`), `apps/settler/src/recovery.ts`: lock `vaults FOR UPDATE` in canonical order (`vaults -> sweep_batches -> deposits`) and throw `SettlerConflictError` if `vaults.status === 'HALTED'`; return `HALTED_VAULT_DEPOSITS_LOCKED` without unlinking when vault is `HALTED` or when a fresh finalized `txFAILED` reports a policy-mismatch contract error (`#3/#7/#8/#9`). | `packages/db/test/settler-repo.integration.test.ts` (direct `resolveBatchFailedRetryableAndUnlink` rejected on `HALTED` vault); `apps/settler/test/settler.integration.test.ts` Test 8 (`R-04b` `#7 TokenNotAllowed` halts & keeps deposit `SWEEP_QUEUED`; `R-04a` halted recovery & direct repo call both refuse unlinking; policy-mismatch batch stays locked until operator clearance). |
| **`R-05`** | Medium | **VERIFIED FIXED** | `apps/settler/src/recovery.ts`: strengthened `SUBMITTED` fast-path `SUCCESS` confirmation (and `RECONCILIATION_REQUIRED` parity check) to require BOTH `indexed.txHash === txHash` AND authoritative `rpcManager.readSweepRecord(batch.sweepId)` parity (`FOUND`, `!isRescue`, matching `nonce`, `token`, `destination`, `amount`). | `apps/settler/test/settler.integration.test.ts` Test 8 (`R-05`: mismatched `indexed.txHash` on `SUBMITTED` fast-path halts `HALTED_ATTRIBUTE_MISMATCH`; missing on-chain `sweep_record` likewise halts `HALTED_ATTRIBUTE_MISMATCH`). |
| **`R-06`** | Medium | **VERIFIED FIXED** | `apps/settler/src/signer.ts` (`validatePreparedSweepXdr`): added trimmed `Networks.PUBLIC` rejection, `0 <= timeBounds.minTime <= maxTime` validation, and raw `tx.ext` validation (`'v0' | 'sorobanData'`, `0 <= sorobanData.resourceFee <= txFee`) with `INVALID_SOROBAN_DATA` error code. | `apps/settler/test/config-signer.test.ts` (adversarial vectors 14–16: whitespace-padded Mainnet passphrase, inverted `timeBounds`, `SorobanTransactionData` `resourceFee > txFee` rejected and valid `resourceFee <= txFee` accepted). |
| **`R-07`** | Low | **VERIFIED FIXED** | `apps/settler/src/vault-settler.ts`: cross-check `vault_info().networkIdHex === sha256(vault.networkPassphrase)` in Step 4 and halt fail-closed (`NETWORK_ID_MISMATCH_HALTED`) on mismatch. | `apps/settler/test/settler.integration.test.ts` Test 8 (`R-07`: mismatched on-chain `network_id` halts with `NETWORK_ID_MISMATCH_HALTED` and 0 batches created). |
| **`R-08`** | Low | **VERIFIED FIXED** | `apps/settler/src/vault-settler.ts`: catch pre-TX-2 `SignerValidationError`, immediately abort `PREPARING -> FAILED_RETRYABLE` (`tx_hash IS NULL`), halt vault (`SIGNER_VALIDATION_REJECTED_HALTED`), write `VAULT_HALTED_SIGNER_VALIDATION_FAILURE` in `audit_logs`, and return `HALTED_SIGNER_VALIDATION_FAILURE`. | `apps/settler/test/settler.integration.test.ts` Test 8 (`R-08`: rejecting signer aborts `PREPARING` cleanly, halts vault, records `VAULT_HALTED_SIGNER_VALIDATION_FAILURE`, and broadcasts 0 transactions). |

### Post-Hardening Verdict

| Severity | Remaining Count |
|---|---:|
| **Critical** | **0** |
| **High** | **0** |
| **Medium** | **0** |
| **Low** | **0** |

**Final Verdict:** **PASS** for Phase 3D.2 local commit review (retaining standard non-production / pre-audit disclaimers and Phase 3D.3 deferred scope).
