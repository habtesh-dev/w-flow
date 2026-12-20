# W-Flow Phase 3 — Sub-Milestone 3D.2 Implementation & Verification Report
## Settlement Worker Orchestrator & Pluggable Signer Boundary (`apps/settler`)

**Date:** 2026-12-16 (Hardening Pass `R-01`–`R-08` Completed: 2026-12-20)  
**Local Base Commit (`HEAD` — unchanged; nothing committed or pushed):** `2c33106db78514292cfe0a9bb707914eeb52be36`  
**Scope Completed:** Sub-Milestone 3D.2 per approved `docs/PHASE3-3D2-PLAN.md` plus complete remediation of all 8 adversarial security review findings (`R-01`–`R-08` from `docs/PHASE3-3D2-SECURITY-REVIEW.md`): config & Sweeper-only boot guard, pluggable `VaultSigner` with independent 11-point raw-XDR validation (including `timeBounds`, `SorobanTransactionData`, and trimmed Mainnet guard), Soroban JSON-RPC & strict consensus failover/disagreement client, explicit simulation & restoration-gated tx builder, deterministic fail-closed recovery engine, single-vault advisory-locked settler orchestrator, additive read/sync/guard DB helpers, and full unit + adversarial + PostgreSQL `16.16` crash/concurrency/hardening regression suites.

> [!NOTE]
> Passing deterministic local and PostgreSQL `16.16` integration tests validates engineering behavior under controlled test conditions and does **not** constitute production-readiness certification, an external security audit, or exactly-once blockchain transaction delivery. Stellar RPC submission across crashes and timeouts remains inherently at-least-once / outcome-ambiguous; W-Flow achieves at-most-once settlement execution with zero duplicate sweeps and fail-closed convergence through DB write-ahead + advisory locks, CAP-21 `LedgerBounds` + independent signer XDR validation, and `WFlowVault`'s on-chain `SweepNonce` + `UsedSweepId` replay protection.

---

## 1. Exact Files Created & Modified

### 1.1 New Implementation & Test Files (`apps/settler/` & `docs/`)
- `apps/settler/src/config.ts` — Strict Zod config loader (`SettlerConfig`), Sweeper-only privileged-key boot guard (`ForbiddenSettlerEnvError` blocking `ADMIN_*`, `PAUSER_*`, `*_PRIVATE_KEY`, `MNEMONIC`, `SEED_PHRASE`, non-Sweeper `*_SECRET_KEY`, and stray Stellar `S...` seeds), Mainnet `Networks.PUBLIC` refusal, exact `U64` fee cap, and `redactRpcUrlForLogging()`. Never stores `SWEEPER_SECRET_KEY`.
- `apps/settler/src/signer.ts` — `VaultSigner` interface, `SweepSignContext`, `SignedSweepTransaction`, `SignerValidationError`, standalone `validatePreparedSweepXdr()` (independent 11-point raw-XDR & CAP-46-11 auth validator), and `LocalTestnetKeypairSigner` (isolating key material in private `#keypair`, refusing `Networks.PUBLIC`, zero DB/RPC/FS I/O).
- `apps/settler/src/rpc-client.ts` — `SettlerRpcProvider`, typed error classes (`SettlerRpcTransientError`, `SettlerRpcProtocolError`, `SettlerRpcArchivalError`), `JsonRpcSettlerProvider`, and `FailoverSettlerRpcManager` with authoritative direct-RPC getters (`getContractWasmHash`, `readVaultInfo`, `readSweepNonce`, `readVaultBalance`, `readTokenConfig`, `readIsDestinationAllowed`, `readWindowSpent`, `readTotalSwept`, `readTotalRescued`, `readSweepRecord`) and multi-provider `queryConsensusRecoveryState()` disagreement detection.
- `apps/settler/src/tx-builder.ts` — `buildRawSweepTransaction()` (CAP-21 `LedgerBounds`, `Memo.none()`, exact `u64`/`i128` encoding) and `buildAndSimulateSweepTransaction()` (explicit `simulateTransaction()`, fail-closed rejection of `Api.isSimulationRestore` / `restorePreamble` strictly before `rpc.assembleTransaction()`, `VaultError` extraction, post-assembly `LedgerBounds` & fee-cap verification).
- `apps/settler/src/recovery.ts` — Deterministic `recoverActiveSweepBatch()` engine covering `PREPARING`, `SUBMITTING`, `SUBMITTED`, and `RECONCILIATION_REQUIRED` across all 13 recovery scenarios without ever treating archival/RPC errors as `CLEAN_NONE` or auto-unlinking deposits on halted vaults.
- `apps/settler/src/vault-settler.ts` — Single-vault `runVaultSettlementCycle()` orchestrator enforcing per-vault advisory lock, recovery-first priority (`S-3`), authoritative on-chain pre-flight verification & reconciliation (Decisions 3 & 4), immutable destination snapshotting (`S-1`), `verifyBatchMembershipIntegrity()` (`S-2`), canonical lock order (`vault lock -> signer lock`) around `getAccount -> build -> simulate -> sign -> TX 2 -> sendTransaction -> TX 3`, bounded in-memory exact-envelope retry, inline confirmation polling, and post-sweep reconciliation.
- `apps/settler/src/index.ts` — Module barrel exports.
- `apps/settler/test/config-signer.test.ts` — Config, boot guard, URL redaction, secret isolation, and 13+ adversarial XDR tampering vectors (including raw `keyTypeMuxedEd25519` envelope, raw non-`none` memo envelope, `FeeBumpTransaction`, `op.source` hijacking, injected CAP-46-11 `subInvocations`, and `sorobanCredentialsAddress`).
- `apps/settler/test/tx-builder-rpc.test.ts` — `LedgerBounds` preservation across `rpc.assembleTransaction`, `u64 > 2^53` encoding, live JSON-RPC `restorePreamble` fail-closed rejection, fee-cap rejection, `VaultError` extraction, HTTP 503 retry & Secondary failover, request timeout, malformed JSON-RPC rejection, and multi-provider disagreement detection.
- `apps/settler/test/settler.integration.test.ts` — PostgreSQL `16.16` integration suite covering happy-path sweep & zero signed-XDR persistence, authoritative pre-flight fail-closed gates, pre-sign `restorePreamble` + `S-1` destination snapshot, all 6 crash & restart boundaries, exact-envelope retry + finalized `txFAILED` (`G-2`) + archival halt + rescue conflict lock + provider disagreement halt, and real parallel same-vault + shared-signer multi-vault concurrency.
- `docs/PHASE3-3D2-PLAN.md` — Approved Phase 3D.2 implementation plan (untracked alongside this results report).
- `docs/PHASE3-3D2-RESULTS.md` — This implementation & verification report.

### 1.2 Minimal Additive Modifications to Existing Files
- `packages/db/src/settler-repo.ts` — Added 4 read/sync helpers (`findIndexedVaultActionByNonce`, `getMaxIndexedVaultNonce`, `syncVaultObservedPauseState`, `getSettlementVaultById`) and hardened `commitBatchSubmittingWriteAhead()` (`R-03`) and `resolveBatchFailedRetryableAndUnlink()` (`R-04`) to lock `vaults FOR UPDATE` in canonical order (`vaults -> sweep_batches`) and enforce active/unpaused/non-halted invariants with zero schema changes.
- `packages/db/test/settler-repo.integration.test.ts` — Added PostgreSQL `16.16` assertions for the read/sync helpers and `R-03`/`R-04` repository guards.
- `package.json` — Added `test:settler:unit` and `test:settler:integration` scripts only (zero dependency changes).

---

## 2. Adversarial Security Hardening Summary (`R-01`–`R-08`)

Following the read-only adversarial review (`docs/PHASE3-3D2-SECURITY-REVIEW.md`), all 8 findings were remediated and verified with reproducing tests:

- **`R-01` (High — Multi-Provider Recovery Consensus):** `queryConsensusRecoveryState()` now computes per-provider `min(txOutcome, nonce, sweepRecord)` ledgers, detects conflicts (`FOUND` vs `CLEAN_NONE`, mismatched `sweep_record`, `SUCCESS` vs `FAILED`, diverging `onChainNonce`) across all responding providers at **any** ledger, ranks stronger evidence (`SUCCESS > FOUND > higher nonce > FAILED > NOT_FOUND`), and requires `allProvidersResponded && minObservedLedger > timeoutLedger + 2` before `EXPIRED_NOT_FOUND` deposit release.
- **`R-02` (High — Bounded Send Retries & `txHash` Echo Verification):** Removed hidden inner `sendTransaction` retries via single-pass `sendTransactionOnProvider()`, enforced `latestLedger + 2n < timeoutLedger` before every retry/failover with `sweep_attempts` logging (`RETRY_ABORTED_LEDGER_WINDOW_EXCEEDED`), and verified echoed `outcome.txHash === signed.txHash` (`SEND_TX_HASH_MISMATCH` escalates `SUBMITTING -> RECONCILIATION_REQUIRED`).
- **`R-03` (High — Fresh Vault Reload, TX 2 Active/Unpaused Guard & Live Post-Sweep Pause):** `runVaultSettlementCycle()` reloads `vault` inside `withTryAdvisoryLock`; `commitBatchSubmittingWriteAhead()` locks `vaults FOR UPDATE` and rejects paused/halted vaults (cleanly aborting `PREPARING` without transmitting); Step 10 reads live `vault_info().paused` instead of hardcoding `pausedOnChain: false`.
- **`R-04` (Medium — Halted Vault & Policy-Mismatch Deposit Lock):** `resolveBatchFailedRetryableAndUnlink()` locks `vaults FOR UPDATE` and rejects `HALTED` vaults with `SettlerConflictError`; `recoverActiveSweepBatch()` keeps deposits locked (`HALTED_VAULT_DEPOSITS_LOCKED`) on halted vaults and on policy-mismatch contract `txFAILED` codes (`#3/#7/#8/#9`).
- **`R-05` (Medium — `SUBMITTED` Fast-Path Authoritative Parity):** Confirmed `SUBMITTED` fast-path `SUCCESS` (and `RECONCILIATION_REQUIRED` confirmation) now require both `indexed.txHash === txHash` and live `rpcManager.readSweepRecord(batch.sweepId)` attribute parity.
- **`R-06` (Medium — Signer XDR Envelope Hardening):** `validatePreparedSweepXdr()` enforces trimmed `Networks.PUBLIC` rejection, `0 <= timeBounds.minTime <= maxTime`, and `rawEnv.v1.tx.ext` (`'v0' | 'sorobanData'`, `0 <= sorobanData.resourceFee <= txFee`).
- **`R-07` (Low — On-Chain `network_id` Cross-Check):** Step 4 verifies `vault_info().networkIdHex === sha256(vault.networkPassphrase)` and halts fail-closed (`NETWORK_ID_MISMATCH_HALTED`) on mismatch.
- **`R-08` (Low — Pre-TX-2 Signer Validation Failure Handling):** Pre-TX-2 `SignerValidationError` immediately aborts `PREPARING -> FAILED_RETRYABLE` (`tx_hash IS NULL`), halts the vault (`SIGNER_VALIDATION_REJECTED_HALTED`), and writes `VAULT_HALTED_SIGNER_VALIDATION_FAILURE` in `audit_logs`.

## 2.1 Notable SDK & Implementation Findings Caught During Verification

1. **`@stellar/stellar-sdk@17.5.0` `Api.isSimulationRestore` Hierarchy:** `SimulateTransactionRestoreResponse` extends `SimulateTransactionSuccessResponse`. `JsonRpcSettlerProvider.simulateTransaction()` checks `isSimulationError` -> `isSimulationRestore` -> `isSimulationSuccess` in that strict order so archival restoration preambles can never slip through as clean successes.
2. **`tx.hash()` `Uint8Array` Hex Encoding:** In `@stellar/stellar-sdk@17.5.0`, `Transaction.hash()` returns a plain `Uint8Array(32)` whose `.toString('hex')` ignores the `'hex'` argument. `LocalTestnetKeypairSigner` and tests strictly use `Buffer.from(tx.hash()).toString('hex')` validated by `parseHexSha256`.
3. **Raw Muxed Source Envelope Hardening:** While `TransactionBuilder.build()` blocks muxed sources on Soroban txs, `Transaction.source` normalizes a crafted raw `keyTypeMuxedEd25519` XDR envelope to the base `G...` key. `validatePreparedSweepXdr()` inspects `tx.toEnvelope().v1.tx.sourceAccount.type === 'keyTypeEd25519'` directly so crafted raw muxed envelopes are rejected with `INVALID_SOURCE_ACCOUNT`.
4. **Effective Cap Clamping:** `runVaultSettlementCycle()` clamps `effectiveMaxSingle <= effectiveWindowLimit` before `planSweepBatch()` so stricter DB window caps never trigger false invariant exceptions against higher on-chain single-sweep caps.

---

## 3. Complete Verification & Regression Results

| Check / Suite | Result |
|---|---|
| `npm run typecheck` (`tsc --noEmit`) | **PASS** (0 errors) |
| `npm run build` (`tsc`) | **PASS** (0 errors) |
| `npm run test:settler:unit` | **11/11 PASS** (config/boot guard, URL redaction, 16 adversarial XDR checks incl. `R-06`, `restorePreamble`, RPC failover & `R-01`/`R-02` consensus/retry regression suite) |
| `npm run test:settler:integration` (PostgreSQL `16.16`) | **8/8 PASS** (happy path + zero signed XDR, pre-flight gates, `restorePreamble` + `S-1`, all 6 crash points, exact-envelope retry / `G-2` `FAILED` / archival / rescue / disagreement, same-vault & shared-signer concurrency, plus full `R-01`/`R-02` & `R-03`/`R-04`/`R-05`/`R-07`/`R-08` E2E hardening suites) |
| `npm run db:migrate` (PostgreSQL `16.16`) | **PASS** (idempotent; `0001`, `0002`, `0003` already applied) |
| `npm run test:db:integration` (PostgreSQL `16.16`) | **12/12 PASS** (`migrations` 5/5 + `settler-repo` 7/7 including `getSettlementVaultById` and `R-03`/`R-04` guards) |
| `npm run test:indexer:integration` (PostgreSQL `16.16`) | **8/8 PASS** |
| `npm run test:core` | **36/36 PASS** |
| `npm run test:db:unit` | **9/9 PASS** |
| `npm run test:indexer:unit` | **15/15 PASS** |
| `npm run poc:smoke` | **PASS** |
| `npm test` (Phase 1 PoC suite) | **6/6 PASS** |
| `cargo fmt --all -- --check` | **PASS** |
| `cargo clippy --all-targets --locked --offline -- -D warnings` | **PASS** (0 code warnings) |
| `cargo test --locked --offline` | **10/10 PASS** |
| Secret scan across all changed/new files | **PASS** (`SECRET_HITS: 0`) |

---

## 4. Immutability & Dependency Verification

- **Dependencies (`package.json`):** Zero new runtime or dev dependencies added (`@stellar/stellar-sdk@17.5.0`, `pg@8.23.1`, `pino@10.4.0`, `zod@4.6.7`; dev: `@types/node`, `@types/pg`, `tsx`, `typescript`).
- **Frozen Migrations (LF-normalized SHA-256 — all unchanged):**
  - `db/migrations/0001_init.sql`: `b4f2235444216911a5777e630e1003fede464a6d3bc1baa7057e14092a27724b`
  - `db/migrations/0002_indexer_metadata.sql`: `055780a5be5fa91b658c293a63acb5a0ce3574a7d98203da54b638f8bbcb21f4`
  - `db/migrations/0003_settler_audit.sql`: `fc4b5c2e16bfccf6366b4b709ef46d6befa1185047733bb207f0c82f87c5fb5c`
- **Deployed `WFlowVault` v1 Wasm (unchanged):** `16,524` bytes, exact SHA-256 `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003` (matching `contracts/wflow-vault/wasm-manifest.json`).

---

## 5. Unresolved Limitations & Deferred Scope

1. **Deferred to Phase 3D.3 (Not Started):** Multi-vault daemon scheduler (`apps/settler/src/scheduler.ts`), process entrypoint with `SIGINT`/`SIGTERM` graceful in-flight drain (`apps/settler/src/main.ts`), `scheduler.test.ts`, and opt-in live Stellar Testnet E2E (`apps/settler/test/settler.testnet.test.ts`) against the real deployed Testnet `WFlowVault` v1 + `apps/indexer`.
2. **Testnet/Local Signer Only:** `LocalTestnetKeypairSigner` strictly refuses `Networks.PUBLIC` (Mainnet). Production deployments require a future KMS/HSM implementation of `VaultSigner`.
3. **Simulated vs. Live Hot Archive:** Archival `restorePreamble` / Hot Archive failures are verified deterministically via synthetic RPC responses; multi-month live Stellar Core Hot Archive expiration remains separate from fast deterministic integration runs.
4. **No Fee-Bump Wrapping:** v1 enforces 1:1 `Transaction` envelopes (`FeeBumpTransaction` rejected by `VaultSigner`).
5. **Not Production-Audited:** Independent third-party security audit, Tier 3 Keeper (Milestone 3E), and Control-Plane API (Milestone 3F) remain future milestones.
