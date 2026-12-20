# W-Flow Phase 3 — Sub-Milestone 3D.2 Implementation Plan
## Settlement Worker Orchestrator & Pluggable Signer Boundary (`apps/settler`)

**Date:** 2026-12-16  
**Status:** Planning Only — Awaiting Review & Implementation Approval (zero source, migration, config, contract, or Git modifications made)  
**Verified Local Baseline (`HEAD`):** `2c33106db78514292cfe0a9bb707914eeb52be36` (parent `0d6af89`, `origin/main` at `09c2579`)  
**Verified Immutable `WFlowVault` v1 Wasm:** `16,524` bytes, exact SHA-256 `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`  
**Verified Frozen Migrations:**
- `db/migrations/0001_init.sql` — `b4f2235444216911a5777e630e1003fede464a6d3bc1baa7057e14092a27724b`
- `db/migrations/0002_indexer_metadata.sql` — `055780a5be5fa91b658c293a63acb5a0ce3574a7d98203da54b638f8bbcb21f4`
- `db/migrations/0003_settler_audit.sql` — `fc4b5c2e16bfccf6366b4b709ef46d6befa1185047733bb207f0c82f87c5fb5c`

> [!NOTE]
> **Safety & Honesty Framing:** W-Flow does **not** claim "exactly-once blockchain execution" as a network primitive. Stellar RPC submission across crashes and timeouts is inherently at-least-once / outcome-ambiguous. Sub-Milestone 3D.2 engineers **at-most-once settlement execution with zero duplicate sweeps and fail-closed convergence** by composing (1) Sub-Milestone 3D.1 PostgreSQL constraints, advisory locks, and write-ahead state, (2) CAP-21 consensus-enforced `LedgerBounds` and independent signer-side XDR verification, and (3) `WFlowVault`'s on-chain `SweepNonce` + persistent `UsedSweepId` replay protection. Passing local and PostgreSQL integration tests validates deterministic engineering behavior and does **not** constitute production-readiness certification or an external security audit. No Mainnet transactions and no contract or Wasm changes are permitted.

---

## 1. Exact Responsibilities & Security Boundaries: Settler Orchestrator vs. Signer

Sub-Milestone 3D.2 strictly separates **orchestration/persistence/RPC** (`apps/settler`) from **key custody and transaction authorization** (`VaultSigner`).

| Dimension | Settler Orchestrator (`vault-settler.ts`, `tx-builder.ts`, `recovery.ts`, `rpc-client.ts`) | Signer Boundary (`signer.ts` — `VaultSigner` & `LocalTestnetKeypairSigner`) |
|---|---|---|
| **Key Material Access** | **ZERO.** Never reads `SWEEPER_SECRET_KEY`, never receives raw secret bytes, never holds `Admin` or `Pauser` keys. Knows only `signer.signerId` and `signer.publicKey` (`AccountAddress`, classic `G...`). | Holds **ONLY** the Sweeper signing capability (`LocalTestnetKeypairSigner` in dev/Testnet; future KMS/HSM adapter implements the exact same interface). |
| **Privilege Guard** | `loadSettlerConfig()` refuses to start if any `ADMIN_*`, `PAUSER_*`, `*_PRIVATE_KEY`, `MNEMONIC`, or `SEED_PHRASE` env variable is present, or if any env value matches a Stellar secret seed outside the explicitly permitted `SWEEPER_SECRET_KEY`. Pre-flight verifies `signer.publicKey === vault_info().sweeper` and `!== admin` and `!== pauser`. | `LocalTestnetKeypairSigner` unconditionally **refuses `Networks.PUBLIC` (Mainnet passphrase)**, holds its `Keypair` privately (`#keypair`), never logs/serializes secrets, and strips secret material from thrown errors. |
| **I/O & Side Effects** | Talks to PostgreSQL (strictly via `packages/db`) and Stellar RPC (`SettlerRpcProvider`). Persists write-ahead metadata, audit logs, and reconciliation runs. | **Pure cryptographic + XDR verification boundary.** Zero DB access, zero RPC/network calls, zero filesystem writes, zero `process.env` reads inside `signSweepTransaction()`. |
| **Transaction Trust Model** | Builds, simulates, inspects `restorePreamble`, assembles, and passes `preparedTransactionXdr` + `SweepSignContext` to `VaultSigner`. | **Zero trust in the orchestrator.** Independently decodes `preparedTransactionXdr` from raw base64 XDR and verifies all 11 invariants (Section 5) before signing. Any mismatch throws `SignerValidationError` without touching the key. |
| **Signed XDR Handling** | Keeps `signedTransactionXdr` **strictly in process memory** for broadcast and bounded exact-envelope retry only. **NEVER** writes signed XDR to PostgreSQL (`sweep_batches`, `sweep_attempts`, `audit_logs`) or `pino` logs. | Computes and returns `{ signedTransactionXdr, txHash }` in memory. Never persists signed envelopes. |

---

## 2. Files to Create or Modify

**New npm dependencies:** **ZERO (`0`)** — reuses `@stellar/stellar-sdk@17.5.0`, `pg@8.23.1`, `zod@4.6.7`, `pino@10.4.0`, `typescript@7.0.2`, `tsx@4.23.16`.  
**New SQL migrations:** **ZERO (`0`)** — `0001_init.sql`, `0002_indexer_metadata.sql`, and `0003_settler_audit.sql` remain 100% untouched.  
**Contract / Wasm changes:** **ZERO (`0`)** — `contracts/wflow-vault/` and `wflow_vault.wasm` (`528dde1e...7ef63003`) remain 100% untouched.

### 2.1 New Files (`apps/settler/`)
1. `apps/settler/src/config.ts` — Strict Zod env parser (`SettlerConfig`), Sweeper-only privileged-key boot guard (`ForbiddenSettlerEnvError`), `parseStrictSafeInt` + exact `U64` fee-cap parsing (`SETTLER_MAX_FEE_STROOPS`), and RPC URL redaction (`redactRpcUrlForLogging` down to `protocol//host`).
2. `apps/settler/src/signer.ts` — `SweepSignContext`, `SignedSweepTransaction`, `VaultSigner` interface, `SignerValidationError`, standalone `validatePreparedSweepXdr()` (11-point raw-XDR + CAP-46-11 auth validator), and `LocalTestnetKeypairSigner` (refusing Mainnet).
3. `apps/settler/src/rpc-client.ts` — `SettlerRpcProvider` interface, typed RPC errors (`SettlerRpcTransientError`, `SettlerRpcProtocolError`, `SettlerRpcArchivalError`), `JsonRpcSettlerProvider` (strict JSON-RPC 2.0 + SDK XDR parsing for `getHealth`, `getAccount`, `getContractWasmHash`, read-only `simulateContractRead`, write `simulateTransaction`, `sendTransaction`, `getTransaction`), and `FailoverSettlerRpcManager` (Primary/Secondary failover + multi-provider cross-check for recovery disagreement detection).
4. `apps/settler/src/tx-builder.ts` — Builds `WFlowVault::sweep()` transactions with `Memo.none()` and CAP-21 `LedgerBounds { minLedger: 0, maxLedger: timeoutLedger }`, invokes `simulateTransaction()` explicitly (**never** `prepareTransaction()`), enforces the fail-closed `restorePreamble` archival gate, extracts exact `VaultError` codes (`1..19`), assembles via `rpc.assembleTransaction()`, and verifies preserved bounds, authorization scope, and fee cap.
5. `apps/settler/src/recovery.ts` — Deterministic recovery engine for any active/ambiguous batch (`PREPARING`, `SUBMITTING`, `SUBMITTED`, `RECONCILIATION_REQUIRED`) implementing all 13 recovery scenarios from `docs/PHASE3-3D-PLAN.md` Section 6 without ever auto-unlinking deposits on halted vaults or treating archival/RPC errors as `CLEAN_NONE`.
6. `apps/settler/src/vault-settler.ts` — Single-vault settlement orchestrator (`runVaultSettlementCycle`) enforcing per-vault advisory lock, recovery-first priority, standalone pre-flight Wasm-hash/allowlist/ledger-barrier reconciliation + unreconciled `wflow_rescue` gate, deterministic batch planning, TX 1 -> per-signer lock (`getAccount` -> build -> simulate -> sign -> TX 2 -> `sendTransaction` -> TX 3) -> polling -> confirmation & post-sweep reconciliation.
7. `apps/settler/src/index.ts` — Public module exports for `apps/settler` (consumed by tests and future 3D.3 scheduler/entrypoint).
8. `apps/settler/test/config-signer.test.ts` — Offline unit & adversarial tests for config guard, URL redaction, and all 11+ signer XDR tampering vectors.
9. `apps/settler/test/tx-builder-rpc.test.ts` — Offline unit tests for `tx-builder.ts` (CAP-21 `LedgerBounds`, `u64 > 2^53` / `i128` encoding, `restorePreamble` rejection, `VaultError` extraction, fee cap) and `rpc-client.ts` (retries, failover, malformed JSON-RPC rejection, provider disagreement).
10. `apps/settler/test/settler.integration.test.ts` — Comprehensive PostgreSQL `16.16` integration suite with controllable in-memory RPC exercising eligibility, batching, concurrency, shared-signer serialization, all 6 crash points, ambiguous timeouts, finalized `FAILED` recovery, archival halts, rescue conflicts, and provider disagreement.

### 2.2 Minimal Additive Modifications to Existing Files
1. `packages/db/src/settler-repo.ts` — Add **only** 3 small read/sync helpers (zero schema change, using existing `idx_chain_events_vault_type_nonce` from `0001_init.sql`) so `apps/settler` never issues raw SQL directly:
   - `findIndexedVaultActionByNonce(queryable, vaultId, nonce)` — returns indexed `wflow_sweep` or `wflow_rescue` metadata (`eventId`, `eventType`, `sweepId`, `nonce`, `tokenContractId`, `destinationAddress`, `amountStroops`, `ledger`, `txHash`) or `null`.
   - `getMaxIndexedVaultNonce(queryable, vaultId)` — returns highest indexed `sweep_nonce` (`U64 | null`) across `wflow_sweep` and `wflow_rescue` on `vaultId` for pre-flight `onChainNonce` parity verification.
   - `syncVaultObservedPauseState(client, vaultId, pausedOnChain)` — updates `vaults.paused_on_chain` and appends `VAULT_ONCHAIN_PAUSE_OBSERVED_BY_SETTLER` audit entry when simulation or on-chain `txFAILED` returns `VaultPaused (#4)`.
2. `packages/db/test/settler-repo.integration.test.ts` — Add targeted integration assertions for the 3 new `settler-repo.ts` helpers.
3. `package.json` — Add two deterministic test scripts (preserving all existing Phase 1/2/3A/3B/3C/3D.1 scripts unchanged):
   - `"test:settler:unit": "tsx --test apps/settler/test/config-signer.test.ts apps/settler/test/tx-builder-rpc.test.ts"`
   - `"test:settler:integration": "tsx --test apps/settler/test/settler.integration.test.ts"`

*(Note: `tsconfig.json` already includes `"apps/**/*.ts"` and `"packages/**/*.ts"`, so zero TypeScript config edits are required.)*

---

## 3. Core Interfaces & Data Flow Against the Existing 3D.1 Repository

### 3.1 Key Interfaces

```ts
// apps/settler/src/signer.ts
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

export interface SignedSweepTransaction {
  readonly signedTransactionXdr: string;
  readonly txHash: HexSha256;
}

export interface VaultSigner {
  readonly signerId: string;
  readonly publicKey: AccountAddress;
  signSweepTransaction(
    preparedTransactionXdr: string,
    context: SweepSignContext,
  ): Promise<SignedSweepTransaction>;
}

// apps/settler/src/rpc-client.ts
export type SimulationOutcome =
  | {
      readonly kind: 'SUCCESS';
      readonly rawResponse: rpc.Api.SimulateTransactionSuccessResponse;
      readonly minResourceFeeStroops: U64;
      readonly latestLedger: LedgerSeq;
      readonly returnValueXdr: string | null;
    }
  | {
      readonly kind: 'RESTORE_REQUIRED';
      readonly latestLedger: LedgerSeq;
      readonly minRestoreFeeStroops: U64 | null;
      readonly restoreLedgerKeys: readonly string[];
      readonly detail: string;
    }
  | {
      readonly kind: 'ERROR';
      readonly latestLedger: LedgerSeq;
      readonly errorMessage: string;
      readonly vaultErrorCode: VaultErrorCode | null;
    };

export type SendTransactionOutcome =
  | { readonly status: 'PENDING' | 'DUPLICATE'; readonly txHash: HexSha256; readonly latestLedger: LedgerSeq }
  | { readonly status: 'TRY_AGAIN_LATER'; readonly txHash: HexSha256; readonly latestLedger: LedgerSeq }
  | {
      readonly status: 'ERROR';
      readonly txHash: HexSha256;
      readonly latestLedger: LedgerSeq;
      readonly errorResultXdr: string | null;
      readonly errorSummary: string;
    };

export type GetTransactionOutcome =
  | {
      readonly status: 'SUCCESS';
      readonly ledger: LedgerSeq;
      readonly latestLedger: LedgerSeq;
      readonly oldestLedger: LedgerSeq | null;
      readonly returnValueXdr: string | null;
    }
  | {
      readonly status: 'FAILED';
      readonly ledger: LedgerSeq;
      readonly latestLedger: LedgerSeq;
      readonly oldestLedger: LedgerSeq | null;
      readonly resultXdr: string | null;
      readonly vaultErrorCode: VaultErrorCode | null;
    }
  | {
      readonly status: 'NOT_FOUND';
      readonly latestLedger: LedgerSeq;
      readonly oldestLedger: LedgerSeq | null;
    };

export interface SettlerRpcProvider {
  readonly providerId: string;
  getHealth(): Promise<SettlerRpcHealth>;
  getAccount(accountId: AccountAddress): Promise<{ readonly accountId: AccountAddress; readonly sequence: string }>;
  getContractWasmHash(contractId: ContractId): Promise<{ readonly wasmHash: HexSha256; readonly latestLedger: LedgerSeq }>;
  simulateTransaction(transactionXdr: string): Promise<SimulationOutcome>;
  sendTransaction(signedTransactionXdr: string): Promise<SendTransactionOutcome>;
  getTransaction(txHash: HexSha256): Promise<GetTransactionOutcome>;
}
```

### 3.2 End-to-End Single-Vault Data Flow (`vault-settler.ts` -> `packages/db/src/settler-repo.ts`)

```text
withTryAdvisoryLock(pool, deriveVaultSettlerLockKey(vault.vaultId))
  │
  ├─ 1. findActiveSweepBatchForVault(client, vaultId)
  │     └─ If ANY row in (PREPARING, SUBMITTING, SUBMITTED, RECONCILIATION_REQUIRED):
  │        └─ Delegate exclusively to recoverActiveSweepBatch() [Section 7/8] and RETURN.
  │           (Safeguard S-3: ZERO new batch or replacement sweep_id allowed!)
  │
  ├─ 2. Pre-Flight Gate (per sweep-enabled token via listVaultTokensForSettlement)
  │     ├─ getHealth() -> snapshotLedger
  │     ├─ getVaultStreamHealthSnapshot(client, vaultId) -> verify VAULT_CONTRACT + SAC_TOKEN RUNNING & lag <= maxLag
  │     ├─ findUnreconciledRescueForVault(client, vaultId) -> if present: haltVaultForSettlerSafety('OUT_OF_BAND_RESCUE_RECONCILIATION_REQUIRED') & RETURN
  │     ├─ getContractWasmHash(vault.contractId) -> verify === vault.expectedWasmHash === pinned manifest hash
  │     ├─ Simulate read-only: vault_info(), token_config(sac), is_destination_allowed(dest),
  │     │  vault_balance(sac), window_spent(sac, bucket), total_swept(sac), total_rescued(sac)
  │     │  (NOTE: any RESTORE_REQUIRED or RPC error fails closed -> haltVaultForSettlerSafety('ARCHIVAL_OR_RPC_ERROR_HALTED'))
  │     ├─ Verify vault_info(): protocol_tag='WFLOWVLT', version=1, sweeper===signer.publicKey, !==admin, !==pauser
  │     ├─ Verify onChainNonce vs getMaxIndexedVaultNonce(client, vaultId):
  │     │  • If indexed stream behind onChainNonce -> DEFER (wait for Phase 3C Stream B catch-up!)
  │     ├─ getTokenAccountingSummary(client, vaultId, sac) + evaluateReconciliation(...)
  │     ├─ recordPreflightHealthAndReconciliation(client, ...) (auto-halts vault on DRIFT_HALTED / WASM_MISMATCH_HALTED)
  │     ├─ If vault_info.totalRescued > indexedRescuedOut -> haltVaultForSettlerSafety('OUT_OF_BAND_RESCUE_RECONCILIATION_REQUIRED') & RETURN
  │     └─ evaluateVaultEligibility(...) -> must have canCreateNewSweep === true
  │
  ├─ 3. Deterministic Batch Preparation (TX 1)
  │     ├─ resolveVaultTokenDestination(client, vaultId, sac)  [Safeguard S-1]
  │     ├─ listEligibleDepositsForToken(client, vaultId, sac, maxDepositsPerBatch)
  │     ├─ planSweepBatch(...) with clamped caps [Section 4]
  │     └─ createPreparingSweepBatch(client, ...) -> persists PREPARING + sweep_batch_deposits + membership_hash
  │
  ├─ 4. Signer-Serialized Build, Simulate, Sign, Write-Ahead TX 2, Broadcast & TX 3
  │     └─ withTryAdvisoryLock(pool, deriveSignerAccountLockKey(signer.publicKey))
  │          ├─ verifyBatchMembershipIntegrity(client, batch.sweepBatchId)  [Safeguard S-2]
  │          ├─ getAccount(signer.publicKey) -> fresh classic source_account_seq
  │          ├─ buildAndSimulateSweepTransaction(...)  [explicit simulateTransaction + restorePreamble reject]
  │          │   └─ On simulation ERROR / fee cap / restorePreamble:
  │          │      • abortPreparingBatchToRetryable(...) (tx_hash IS NULL -> safe unlink)
  │          │      • On restorePreamble or auth/allowlist/pause error -> halt/pause vault as appropriate
  │          ├─ signer.signSweepTransaction(preparedTxXdr, context)  [11-point independent XDR validation]
  │          ├─ commitBatchSubmittingWriteAhead(client, ...)  [TX 2: PREPARING -> SUBMITTING, tx_hash durable]
  │          ├─ sendTransaction(signedTransactionXdr)  [bounded in-memory exact-envelope retry only]
  │          └─ PENDING/DUPLICATE -> transitionBatchToSubmitted (TX 3)
  │             ERROR / timeout / exhausted retries -> transitionBatchToReconciliationRequired -> recoverActiveSweepBatch()
  │
  └─ 5. Bounded Confirmation Poll & Post-Sweep Reconciliation (outside signer lock!)
        ├─ Poll getTransaction(txHash) up to configured inline poll budget
        ├─ SUCCESS -> check findIndexedVaultActionByNonce() -> if indexed & parity matches:
        │              confirmSweepBatchWithEvent(...) + post-sweep recordPreflightHealthAndReconciliation(...)
        │              (if Stream B has not yet indexed it within inline budget, leave SUBMITTED for next tick / Stream B)
        └─ FAILED / expired / error -> transitionBatchToReconciliationRequired -> recoverActiveSweepBatch()
```

---

## 4. Batch Preparation, Eligibility, Immutable Membership & Nonce Management

1. **Pre-Flight Eligibility & Parity Checks:**
   - **Indexer Catch-Up Barrier (`G-3`):** Every `VAULT_CONTRACT` and `index_enabled` `SAC_TOKEN` stream must have `status === 'RUNNING'` (zero `BACKFILLING`, `ERROR_HALTED`, `RETENTION_GAP_HALTED`, or uninitialized streams), `lastProcessedLedger >= snapshotLedger - maxIndexerLagLedgers`, and `maxIndexedVaultNonce` consistent with `onChainNonce` (`expectedNextIndexedNonce === onChainNonce`, where `expectedNextIndexedNonce = maxIndexed === null ? 0n : maxIndexed + 1n`). If `onChainNonce > expectedNextIndexedNonce`, defer cleanly so Stream B indexes the missing `wflow_sweep` or `wflow_rescue` before any new sweep is planned.
   - **Unreconciled `wflow_rescue` Gate (Approved Decision 4):** Checked both via `findUnreconciledRescueForVault()` (DB) and via `onChainTotalRescued > indexedRescuedOut` (chain). Any unreconciled rescue halts the vault (`OUT_OF_BAND_RESCUE_RECONCILIATION_REQUIRED`) even when `delta === 0n`.
   - **Wasm Hash & Role Parity:** Live `getContractWasmHash()` must equal both `vault.expectedWasmHash` and `contracts/wflow-vault/wasm-manifest.json` (`528dde1e...7ef63003`). Live `vault_info()` must pass `assertExpectedVaultInfoMetadata()`, match `vault.adminAddress`, `vault.pauserAddress`, `vault.sweeperAddress === signer.publicKey`, and `signer.publicKey !== admin && !== pauser`.
   - **Token & Destination Parity:** Both DB (`vault_tokens.sweep_enabled`, `vault_destinations.enabled`) and live contract (`token_config(sac)?.enabled === true`, `is_destination_allowed(dest) === true`) must allow the pair, with `dest !== vaultContractId`.
2. **Effective Cap Clamping & Oldest-First Sizing:**
   - `effectiveBalanceCap = min(onChainVaultBalance, max(0n, accountingSummary.conservativeNetAvailableEstimate))` (deducting `clawbackOut` and `rescuedOut`).
   - `effectiveWindowLimit = min(dbToken.windowLimit, onChainTokenConfig.windowLimit)`.
   - `effectiveMaxSingle = min(dbToken.maxSingleSweep, onChainTokenConfig.maxSingleSweep, effectiveWindowLimit)` *(clamping `<= effectiveWindowLimit` avoids spurious `planSweepBatch` `InvariantViolationError` when DB `windowLimit` is stricter than on-chain `maxSingleSweep`)*.
   - Window bucket: `computeWindowBucket(snapshotLedger, onChainTokenConfig.windowLedgers)`.
   - All arithmetic uses exact `BigInt` (`U64`, `I128`, `PositiveI128`, `NonNegativeI128`); zero `Number` conversion.
3. **Immutable Membership Verification (`S-2`) & Destination Snapshot (`S-1`):**
   - `createPreparingSweepBatch()` (`TX 1`) atomically snapshots `destination_id`, `destination_address`, `network_passphrase`, `vault_contract_id`, `expected_nonce`, `sweep_id`, `membership_hash`, and immutable `sweep_batch_deposits` rows.
   - Immediately before transaction assembly/signing (and during recovery confirmation), `vault-settler.ts` calls `verifyBatchMembershipIntegrity(client, batch.sweepBatchId)` (which recomputes `computeBatchMembershipHash` and exact `BigInt` sum over `sweep_batch_deposits` and confirms match against `sweep_batches.membership_hash` and `amount_stroops`). Any mismatch immediately halts the vault (`BATCH_MEMBERSHIP_INTEGRITY_VIOLATION`).
   - Transaction construction reads **only** from the snapshotted `SweepBatchEntity` — never re-querying `vault_tokens.default_destination_id`.
4. **Nonce & Concurrency Ordering (Deadlock-Free):**
   - **Vault-level lock:** `deriveVaultSettlerLockKey(vaultId)` serializes the entire single-vault cycle (`WFlowVault::SweepNonce`).
   - **Signer-level lock:** `deriveSignerAccountLockKey(signer.publicKey)` wraps **only** the short classic-account sequence critical section (`getAccount -> build/simulate -> sign -> TX 2 -> sendTransaction -> TX 3`). It is **always acquired strictly inside** the vault lock (canonical order: `vault lock -> signer lock`) and released **before** polling `getTransaction()`, preventing both `tx_bad_seq` collisions when multiple vaults share a Sweeper `G...` account and lock-order deadlocks.
   - **Separate Nonce Semantics:** `source_account_seq` is fetched fresh via `getAccount(signer.publicKey)` on every new attempt and never conflated with `WFlowVault::SweepNonce`.

---

## 5. Independent XDR Validation by the Signer (`validatePreparedSweepXdr` — Safeguard S-4)

Before touching the signing key, `VaultSigner.signSweepTransaction(preparedTransactionXdr, context)` parses the raw XDR via `TransactionBuilder.fromXDR(preparedTransactionXdr, context.networkPassphrase)` and enforces all **11 independent checks** (throwing `SignerValidationError` on the first violation):

1. **Envelope Type:** `parsed instanceof Transaction` (unconditionally rejects `FeeBumpTransaction` / `'innerTransaction' in parsed`).
2. **Mainnet Guard:** `LocalTestnetKeypairSigner` rejects `context.networkPassphrase === Networks.PUBLIC` (and empty/non-matching network passphrase).
3. **Source Account & Extra Signers:** `tx.source === this.publicKey` (classic `G...` only; rejects muxed `M...`), `tx.extraSigners.length === 0`, and `op.source === undefined || op.source === this.publicKey` (blocks operation-level source account hijacking).
4. **Exact Fee Cap:** `parseU64(tx.fee) <= context.maxFeeStroops` (exact `BigInt`, zero JS `Number`).
5. **Memo:** `tx.memo.type === 'none'` (`Memo.none()` strictly).
6. **Consensus-Enforced Preconditions (CAP-21):**
   - `tx.ledgerBounds` MUST exist with `minLedger === 0` and `BigInt(tx.ledgerBounds.maxLedger) === context.maxLedger` (`> 0n`; rejects missing or unbounded `maxLedger === 0`).
   - `tx.timeBounds` MUST exist with finite `BigInt(tx.timeBounds.maxTime) > 0n`.
   - `tx.minAccountSequence` / `minAccountSequenceAge` / `minAccountSequenceLedgerGap` must be absent (no unexpected preconditions).
7. **Single Soroban Contract Invocation:** `tx.operations.length === 1`, `op.type === 'invokeHostFunction'`, and `op.func.switch().name === 'hostFunctionTypeInvokeContract'` (rejects payment, pathPayment, changeTrust, uploadWasm, createContract, extendFootprintTtl, restoreFootprint, multi-op transactions).
8. **Exact Contract & Function Name:** Target contract decoded from `invokeContract.contractAddress()` equals `context.vaultContractId` and `functionName().toString('utf8') === 'sweep'` (explicitly rejects `rescue_token`, `set_sweeper`, `set_pauser`, `propose_admin`, `accept_admin`, `pause`, `unpause`, `set_token_config`, `set_destination`).
9. **Complete 5-Argument Parity from Raw `xdr.ScVal`s:**
   - `args.length === 5`
   - `args[0]` (`scvU64`): exact `BigInt` === `context.expectedNonce`
   - `args[1]` (`scvBytes`, 32 bytes): lowercase hex === `context.sweepId` === `deriveSweepId({ vaultContractId, expectedNonce, sweepBatchId })` (signer independently recomputes `deriveSweepId`!)
   - `args[2]` (`scvAddress`): `StrKey` contract ID === `context.sacContractId`
   - `args[3]` (`scvAddress`): `StrKey` address === `context.destinationAddress` AND `!== context.vaultContractId`
   - `args[4]` (`scvI128`): exact `BigInt` === `context.amountStroops` (`> 0n`)
10. **CAP-46-11 / Protocol 30 Soroban Authorization Scope (`op.auth`):**
    - `op.auth.length <= 1` (rejects `>= 2` auth entries).
    - If `op.auth.length === 1`:
      - `entry.credentials().switch().name === 'sorobanCredentialsSourceAccount'` (rejects `sorobanCredentialsAddress`, `sorobanCredentialsAddressV2`, `sorobanCredentialsAddressWithDelegates`).
      - `entry.rootInvocation().function().switch().name === 'sorobanAuthorizedFunctionTypeContractFn'`.
      - `contractFn` contract address === `context.vaultContractId`, function name === `'sweep'`, and all 5 arguments match `context` identically.
      - **`entry.rootInvocation().subInvocations().length === 0`** (blocks injected nested sub-invocations attempting to drain the Sweeper account's own token balances via `sac.transfer(sweeper, attacker, ...)`).
11. **Zero Pre-Existing Signatures & Deterministic Hash:** Asserts `tx.signatures.length === 0` before signing; signs in memory; returns `{ signedTransactionXdr: tx.toXDR(), txHash: parseHexSha256(tx.hash().toString('hex')) }`.

---

## 6. Simulation & Restoration Handling (`tx-builder.ts` & `rpc-client.ts`)

1. **Explicit `simulateTransaction()` Only (Never `server.prepareTransaction()`):**
   - Verified against `@stellar/stellar-sdk@17.5.0`: `rpc.Server.prepareTransaction()` silently assembles transactions even when `restorePreamble` (`Api.isSimulationRestore`) is present.
   - Therefore `tx-builder.ts` ALWAYS calls `rpcManager.simulateTransaction(rawTxXdr)` explicitly and checks outcomes in strict order:
     1. **`RESTORE_REQUIRED` (`Api.isSimulationRestore(sim)` / `sim.restorePreamble !== undefined`):** **Fail closed immediately.** Never call `rpc.assembleTransaction()`, never sign, never auto-submit `RestoreFootprintOp`. Record `sweep_attempts (phase = 'SIMULATE', outcome = 'ARCHIVAL_RESTORE_REQUIRED')`, abort `PREPARING -> FAILED_RETRYABLE` (`tx_hash IS NULL`, safe unlink), and call `haltVaultForSettlerSafety(vaultId, 'ARCHIVAL_OR_RPC_ERROR_HALTED', ...)`.
     2. **`ERROR` (`Api.isSimulationError(sim)`):** Parse Soroban `HostError` / `Error(Contract, #N)` into `VaultErrorCode` via `parseVaultErrorCode()`. Record `sweep_attempts (phase = 'SIMULATE', vault_error_code = N)`. Abort `PREPARING -> FAILED_RETRYABLE` (`tx_hash IS NULL`). Additionally:
        - `#4 VaultPaused`: sync `vaults.paused_on_chain = TRUE`.
        - `#3 Unauthorized`, `#7 TokenNotAllowed`, `#8 DestinationNotAllowed`, `#9 SelfDestinationNotAllowed`: halt vault (`SIMULATION_CONTRACT_POLICY_MISMATCH_HALTED`) so operator reconciles DB vs on-chain config.
        - `#14 InvalidNonce` / `#15 SweepIdAlreadyUsed`: defer/halt if unexpected vs indexed state (triggering catch-up/reconciliation).
     3. **`SUCCESS`:** Assemble strictly via `rpc.assembleTransaction(rawTx, sim.rawResponse).build()`.
2. **Post-Assembly Sanity Checks (Before Passing to `VaultSigner`):**
   - Verify `assembledTx.ledgerBounds?.maxLedger === Number(timeoutLedger)` (preserved across `assembleTransaction`).
   - Verify `parseU64(assembledTx.fee) <= config.maxFeeStroops` (reject & abort `PREPARING -> FAILED_RETRYABLE` with `outcome = 'FEE_EXCEEDS_CAP'` before signing if exceeded).
   - Verify `assembledTx` Soroban data footprint does not carry unexpected `restorePreamble` or empty footprint.
3. **Read-Only Contract Simulations (Pre-Flight & Recovery):**
   - Read-only calls (`vault_info`, `sweep_nonce`, `vault_balance`, `token_config`, `is_destination_allowed`, `window_spent`, `total_swept`, `total_rescued`, `sweep_record`) use a valid read-only simulation source account (`signer.publicKey`, zero signing) and **also** treat any `RESTORE_REQUIRED` or `ERROR` response as `SettlerRpcArchivalError` / `SettlerRpcProtocolError` — **NEVER** coercing an archival or simulation error on `sweep_record(sweep_id)` into `null` (`CLEAN_NONE`)!

---

## 7. Write-Ahead Persistence & Submission Recovery

### 7.1 Strict Ordering & Crash-Window Containment
1. **TX 1 (`createPreparingSweepBatch`):** Persists `PREPARING`, `tx_hash = NULL`, `sweep_batch_deposits`, `membership_hash`, and locks deposits `SWEEP_QUEUED`. Crash before TX 2 leaves `tx_hash IS NULL` -> next restart proves zero network broadcast occurred and safely runs `abortPreparingBatchToRetryable()`.
2. **TX 2 (`commitBatchSubmittingWriteAhead` — Strictly BEFORE `sendTransaction`):** Persists `SUBMITTING`, `tx_hash`, `signer_public_key`, `source_account_seq`, `timeout_ledger`, `fee_stroops`, and `sweep_attempts (phase = 'SUBMITTING')`. Signed XDR stays strictly in RAM and **never** leaves the process until TX 2 `COMMIT` succeeds.
3. **`sendTransaction(signedTransactionXdr)` + Bounded Exact-Envelope In-Memory Retry:**
   - If `sendTransaction` returns `TRY_AGAIN_LATER` or throws `SettlerRpcTransientError` (HTTP 429/5xx, TCP reset, request timeout) **AND** current `latestLedger < timeoutLedger - 2n`, retry submitting the **exact same in-memory `signedTransactionXdr`** up to `maxSendRetries` (default `2`, with Secondary RPC failover). Because the envelope carries the identical `tx_hash`, `source_account_seq`, and `LedgerBounds.maxLedger`, re-broadcasting it is protocol-idempotent (`DUPLICATE` if already in mempool).
   - **NEVER** re-build, re-sign, or allocate a new `sweep_id` on timeout or error!
4. **TX 3 (`transitionBatchToSubmitted` or `transitionBatchToReconciliationRequired`):**
   - `PENDING` or `DUPLICATE` -> `SUBMITTING -> SUBMITTED`.
   - `ERROR`, exhausted transient retries, or process crash after TX 2 -> `SUBMITTING -> RECONCILIATION_REQUIRED` and enter `recoverActiveSweepBatch()`.

### 7.2 Deterministic Recovery Engine (`recovery.ts`)

Every cycle begins with `findActiveSweepBatchForVault()`. If a row exists, `recoverActiveSweepBatch()` executes:

| Persisted State | Recovery Logic | Convergence / Terminal Result |
|---|---|---|
| `PREPARING` (`tx_hash IS NULL`) | Signed tx was never broadcast. Call `abortPreparingBatchToRetryable()` -> unlinks deposits `SWEEP_QUEUED -> CONFIRMED`. | `FAILED_RETRYABLE` |
| `PREPARING` (`tx_hash IS NOT NULL`) | Invariant violation (cannot occur through repo). Halt vault fail-closed (`CORRUPT_PREPARING_BATCH_WITH_TX_HASH`). | `HALTED` |
| `SUBMITTING` | Transition `SUBMITTING -> RECONCILIATION_REQUIRED` (`CRASH_OR_AMBIGUOUS_AFTER_TX2`) and fall through to `RECONCILIATION_REQUIRED` probe below. | Converges via probe |
| `SUBMITTED` | Poll `getTransaction(txHash)`:<br>• `SUCCESS`: verify indexed `wflow_sweep` at `expected_nonce` (matching `sweep_id`, token, dest, amount) -> `confirmSweepBatchWithEvent()` + post-sweep reconciliation; if Stream B has not yet indexed it, keep `SUBMITTED` and wait.<br>• `FAILED`: transition `SUBMITTED -> RECONCILIATION_REQUIRED` and fall through to finalized-`FAILED` probe.<br>• `NOT_FOUND` with `latestLedger <= timeoutLedger + 2n`: keep `SUBMITTED` (still in consensus window).<br>• `NOT_FOUND` with `latestLedger > timeoutLedger + 2n` or RPC error: transition `SUBMITTED -> RECONCILIATION_REQUIRED` and fall through. | `CONFIRMED` or `RECONCILIATION_REQUIRED` |
| `RECONCILIATION_REQUIRED` | Run **Cross-Provider Verification Probe** (`getTransaction(txHash)`, `getHealth()`, `vault.sweep_nonce()`, `vault.sweep_record(batch.sweepId)`):<br>**1. Archival / RPC error (`SettlerRpcArchivalError` or `RESTORE_REQUIRED`)** -> Record `sweep_attempts`, halt vault (`ARCHIVAL_OR_RPC_ERROR_HALTED`), stay `RECONCILIATION_REQUIRED`, **never unlink**.<br>**2. Multi-provider disagreement** (when Secondary configured and providers disagree on finalized `txStatus`, `onChainNonce`, or `sweepRecord` past `timeoutLedger + 2n`) -> Record both payloads in `sweep_attempts`, halt vault (`RPC_PROVIDER_DISAGREEMENT_HALTED`), stay `RECONCILIATION_REQUIRED`, **never unlink**.<br>**3. `onChainNonce > batch.expectedNonce`:** Inspect `findIndexedVaultActionByNonce(vaultId, batch.expectedNonce)` AND `sweep_record(batch.sweepId)`:<br>• Matching `wflow_sweep` (`sweep_id`, token, dest, amount, `is_rescue = false`) -> `confirmSweepBatchWithEvent()` (`CONFIRMED`, deposits `SWEPT`).<br>• Different `sweep_id` proven in `chain_events` AND `sweep_record(batch.sweepId) === CLEAN_NONE`: if `eventType === 'wflow_rescue'` or vault `status === 'HALTED'`, record audit proof, keep vault `HALTED` and deposits locked (`unlinkDeposits = false`); if non-rescue competing sweep on an unhalted vault, call `resolveBatchFailedTerminal(..., unlinkDeposits: true)`.<br>• Event not yet indexed or attributes diverge -> stay `RECONCILIATION_REQUIRED` (halt on attribute mismatch).<br>**4. `onChainNonce === batch.expectedNonce` AND `sweep_record(batch.sweepId) === CLEAN_NONE`:**<br>• If `txStatus === 'FAILED'` (`G-2` finalized failure): call `resolveBatchFailedRetryableAndUnlink(...)` (and sync pause/halt on `#4`/`#3`/`#7`/`#8`).<br>• If `txStatus === 'NOT_FOUND'` AND `latestLedger > batch.timeoutLedger + 2n`: call `resolveBatchFailedRetryableAndUnlink(...)`.<br>• If `txStatus === 'NOT_FOUND'` AND `latestLedger <= batch.timeoutLedger + 2n`: keep `RECONCILIATION_REQUIRED` and retry next tick.<br>**5. `onChainNonce === batch.expectedNonce` BUT `sweep_record(batch.sweepId) !== null` (impossible on healthy contract):** Halt vault (`ONCHAIN_INVARIANT_VIOLATION_HALTED`), never unlink. | `CONFIRMED`, `FAILED_RETRYABLE`, `FAILED_TERMINAL`, or halted `RECONCILIATION_REQUIRED` |

---

## 8. RPC Errors, Retries, Timeouts, Ambiguous Outcomes & Finalized Failures

1. **Strict Error Taxonomy (`apps/settler/src/rpc-client.ts`):**
   - `SettlerRpcTransientError`: HTTP 429 / 5xx, network/socket error, `AbortController` timeout. Eligible for bounded exponential backoff (with jitter) and Primary -> Secondary failover on read-only probes and on in-memory exact-envelope `sendTransaction` while `latestLedger < timeoutLedger - 2n`.
   - `SettlerRpcProtocolError`: HTTP 4xx (other than 429), invalid JSON-RPC envelope, missing required fields (`latestLedger`, `status`, malformed XDR). **Never** retried blindly on the same provider; **never** coerced into `NOT_FOUND` or `CLEAN_NONE`.
   - `SettlerRpcArchivalError`: `Api.isSimulationRestore` / `restorePreamble` / archival-entry unreadable / missing `ContractInstance` ledger entry. **Never** retried as a transient error; **always** triggers fail-closed halt (`ARCHIVAL_OR_RPC_ERROR_HALTED`).
2. **Multi-Provider Agreement Rule (When `SECONDARY_RPC_URL` Is Configured):**
   - During recovery decisions that can release deposits (`RECONCILIATION_REQUIRED -> FAILED_RETRYABLE` or `FAILED_TERMINAL`), `FailoverSettlerRpcManager.queryConsensusRecoveryState()` queries **both** Primary and Secondary (when healthy):
     - If one reports `SUCCESS` and the other is lagging (`NOT_FOUND` with lower `latestLedger`), wait/corroborate via indexed `VAULT_CONTRACT` event and `onChainNonce`.
     - If both report `latestLedger > timeoutLedger + 2n` yet disagree on `txStatus`, `onChainNonce`, or `sweepRecord`, **fail closed**: keep `RECONCILIATION_REQUIRED`, halt vault (`RPC_PROVIDER_DISAGREEMENT_HALTED`), and never unlink deposits.
3. **Finalized `txFAILED` Semantics (`G-2`):**
   - Because `#14 InvalidNonce` and `#15 SweepIdAlreadyUsed` also finalize on-chain as `txFAILED` while consuming `source_account_seq`, `txStatus === 'FAILED'` **never** alone unlocks deposits. Recovery strictly requires `onChainNonce === expectedNonce`, `sweep_record(sweep_id) === CLEAN_NONE`, and zero archival/RPC errors before `resolveBatchFailedRetryableAndUnlink()` (enforced independently by both `recovery.ts` and `packages/core::assertSweepBatchTransition`).

---

## 9. Deterministic Test Strategy (Adversarial, Concurrency, Restart & Fault Injection)

All Phase 3D.2 tests run offline or against local Docker `postgres:16.16-alpine` with zero network/Mainnet dependencies and deterministic assertions:

| Suite | File | Concrete Cases Verified |
|---|---|---|
| **1. Config & Adversarial Signer Validation** | `apps/settler/test/config-signer.test.ts` | • Boot guard rejects `ADMIN_SECRET_KEY`, `PAUSER_SECRET_KEY`, `*_PRIVATE_KEY`, `MNEMONIC`, `SEED_PHRASE`, stray `S...` seed in unrelated env var, invalid `parseStrictSafeInt` bounds, duplicate provider IDs.<br>• `redactRpcUrlForLogging()` strips credentials, path tokens, and query keys.<br>• `LocalTestnetKeypairSigner` rejects `Networks.PUBLIC` (Mainnet).<br>• **14 adversarial XDR tampering tests:** `FeeBumpTransaction`, wrong `tx.source` / muxed `M...` source, non-empty `extraSigners`, hijacked `op.source`, `fee > maxFeeStroops` (including `> 2^53` boundary), non-`none` `Memo`, missing `ledgerBounds`, unbounded `maxLedger = 0`, wrong `maxLedger`, missing/zero `timeBounds`, 2 operations / non-`invokeContract` op, wrong contract ID, non-`sweep` method (`rescue_token` / `set_sweeper` / `pause`), tampered arg (`nonce`, `sweep_id`, `token`, `destination`, `destination === vault`, `amount`), `op.auth` with injected `subInvocations` draining sweeper, `op.auth` with `sorobanCredentialsAddress`, pre-signed envelope (`signatures.length > 0`).<br>• Positive test: valid assembled `WFlowVault::sweep` XDR with `u64 > Number.MAX_SAFE_INTEGER` nonce signs cleanly and returns deterministic `txHash`. |
| **2. TX Builder, Simulation & RPC Client** | `apps/settler/test/tx-builder-rpc.test.ts` | • Builds exact `WFlowVault::sweep` XDR preserving CAP-21 `LedgerBounds { minLedger: 0, maxLedger }` through `rpc.assembleTransaction()`.<br>• Encodes `expected_nonce > Number.MAX_SAFE_INTEGER` (`9007199254740999n`) and large `i128` amounts without `Number` loss.<br>• **Archival restoration gate:** `Api.isSimulationRestore` (`restorePreamble` present) aborts **before** assembly and never invokes `VaultSigner`.<br>• Simulation `ERROR` extracts exact `VaultErrorCode` (`#4`, `#7`, `#8`, `#13`, `#14`, `#15`, `#16`).<br>• Assembled fee exceeding `maxFeeStroops` aborts before signing.<br>• `JsonRpcSettlerProvider` retries HTTP 429/503, aborts on timeout (`SettlerRpcTransientError`), fails over to Secondary, never retries deterministic `SettlerRpcProtocolError`, never coerces malformed responses into `NOT_FOUND`/`CLEAN_NONE`. |
| **3. PostgreSQL `16.16` End-to-End Orchestrator, Concurrency, Restart & Fault Injection** | `apps/settler/test/settler.integration.test.ts` | Using live `postgres:16.16-alpine` (`0001`+`0002`+`0003`) + deterministic controllable `InMemorySettlerRpcProvider` + `LocalTestnetKeypairSigner`:<br>1. **Happy Path & Eligibility Exclusion:** Sweeps only `ATTRIBUTED`/`CONFIRMED` deposits oldest-first within clamped single-sweep, fixed-window, and vault-balance caps; never touches `QUARANTINED`, `UNATTRIBUTED_*`, `DISABLED_ADDRESS_DEPOSIT`, `MANUALLY_RESOLVED`, or clawed-back amounts; confirms via indexed `wflow_sweep` -> `CONFIRMED` + `SWEPT` + fresh `MATCH` `reconciliation_runs`; verifies zero signed XDR persisted anywhere in PostgreSQL.<br>2. **Pre-Flight Fail-Closed Gates:** Paused vault, Wasm-hash mismatch, `BACKFILLING`/halted/lagging indexer stream, missing/ambiguous destination, stale/drifted reconciliation, and unreconciled `wflow_rescue` (even with `delta === 0n`) all create `0` batches and halt where required.<br>3. **Immutable Destination Snapshot (`S-1`) & Membership Integrity (`S-2`):** Updating `vault_tokens.default_destination_id` after `TX 1` does not redirect an in-flight batch; corrupted membership fails closed.<br>4. **All 6 Crash & Restart Boundaries:** Fault injection before TX 1, after TX 1 (`PREPARING`), after sign before TX 2, after TX 2 (`SUBMITTING`) before `sendTransaction`, after `sendTransaction` before TX 3 (`SUBMITTED`), and after on-chain `SUCCESS` before DB confirm -> restart converges cleanly with **0 duplicate sweeps and 0 lost deposits**.<br>5. **Submission Timeout & Exact-Envelope Retry:** Transient `TRY_AGAIN_LATER` / timeout retries the exact same `tx_hash` in memory (`DUPLICATE` converges cleanly); persistent timeout transitions `SUBMITTING -> RECONCILIATION_REQUIRED` with zero replacement `sweep_id` (`S-3`).<br>6. **Ambiguity, Expiry & Finalized `FAILED` (`G-2`):** `NOT_FOUND` before `timeoutLedger + 2` stays locked; `NOT_FOUND` past `timeoutLedger + 2` + unchanged nonce + `CLEAN_NONE` transitions `FAILED_RETRYABLE` and unlinks; finalized `txFAILED` (`#13`/`#4`) + unchanged nonce + `CLEAN_NONE` transitions `FAILED_RETRYABLE` (syncing pause on `#4`); simulated archival error on `sweep_record()` halts vault (`ARCHIVAL_OR_RPC_ERROR_HALTED`) and **never** unlinks.<br>7. **Nonce Conflict, Rescue & Provider Disagreement:** Competing `wflow_rescue` advancing `SweepNonce` keeps vault `HALTED` and deposits locked `SWEEP_QUEUED`; Primary vs Secondary disagreement past `timeoutLedger + 2` halts vault (`RPC_PROVIDER_DISAGREEMENT_HALTED`) without unlinking.<br>8. **Real Concurrency & Shared-Signer Serialization:** Two concurrent `runVaultSettlementCycle()` calls on the same vault -> one wins, second returns `LOCK_CONTENDED` with zero duplicate batches; two distinct vaults sharing one Sweeper `G...` account run concurrently with `deriveSignerAccountLockKey` -> zero `tx_bad_seq` collisions and both converge cleanly. |

---

## 10. Explicit Acceptance Criteria & Deferred Items

### 10.1 Measurable Phase 3D.2 Acceptance Criteria
Sub-Milestone 3D.2 is complete **only when ALL of the following pass**:
1. `npm run typecheck` (`tsc --noEmit`) and `npm run build` (`tsc`) pass with `0` errors.
2. `npm run test:settler:unit` passes 100% (covering all 11+ signer adversarial XDR checks, boot guards, URL redaction, `restorePreamble` rejection, `LedgerBounds`, and RPC error taxonomy).
3. `npm run test:settler:integration` passes 100% against real `postgres:16.16-alpine` (covering all 6 crash points, concurrency, shared-signer serialization, archival halt, rescue halt, provider disagreement, finalized `FAILED`, and zero signed-XDR persistence).
4. **Full regression suite passes 100%:** `npm run test:core` (36/36), `npm run test:db:unit` (9/9), `npm run test:db:integration` (12/12 + new helper assertions), `npm run test:indexer:unit` (15/15), `npm run test:indexer:integration` (8/8), `npm run poc:smoke`, `npm test` (6/6), and Rust `cargo fmt --check`, `cargo clippy -D warnings`, `cargo test` (10/10).
5. **Immutability checks hold exactly:**
   - `0001_init.sql` (`b4f22354...724b`), `0002_indexer_metadata.sql` (`055780a5...21f4`), and `0003_settler_audit.sql` (`fc4b5c2e...fb5c`) checksums are **unchanged**.
   - `wflow_vault.wasm` remains `16,524` bytes with exact SHA-256 `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`.
   - `packages/core` retains zero DB, RPC, HTTP, `process.env`, or signing-key imports.
   - `package.json` adds zero new dependencies.
   - Secret scan across all modified/new files reports `0` hits.

### 10.2 Explicitly Deferred Items (Out of Scope for Phase 3D.2)
- **Deferred to Phase 3D.3:**
  - Multi-vault polling daemon `apps/settler/src/scheduler.ts` (bounded multi-vault loop, transient DB discovery retry, health/readiness metrics).
  - Process entrypoint `apps/settler/src/main.ts` (`SIGINT`/`SIGTERM` graceful in-flight drain, `settler:start` script).
  - Scheduler tests (`apps/settler/test/scheduler.test.ts`).
  - Opt-in live Stellar Testnet E2E test (`apps/settler/test/settler.testnet.test.ts`) against deployed hardened `WFlowVault` v1 + `apps/indexer` + disposable Friendbot accounts.
  - Final Phase 3D verification report (`docs/PHASE3-3D-RESULTS.md`) and pre-push audit.
- **Deferred Beyond Milestone 3D:**
  - Production KMS/HSM `VaultSigner` adapters (AWS KMS, GCP KMS, HSM) and Mainnet execution.
  - Tier 3 Keeper daemon & permissionless TTL bumper (Milestone 3E).
  - Control-Plane HTTP API (`apps/api`, Milestone 3F) and frontend dashboard.
  - Fee-bump (`FeeBumpTransaction`) wrapping.
