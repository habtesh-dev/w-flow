# W-Flow Phase 3 — Milestone 3B Implementation Plan: Shared Domain & Core Business Logic (`packages/core`)

**Date:** 2026-12-16  
**Status:** Planning Proposal — **Awaiting Review & Approval** (planning-only; no code modified, no dependencies installed, nothing committed or pushed)  
**Verified Baseline:** `main` at `6c88d47d883e895d213b76f68d95118d28385352` (clean working tree)  
**Pinned Contract Baseline:** Immutable `WFlowVault` v1 (`soroban-sdk =30.0.0`, `contracts/wflow-vault/wasm-manifest.json`, `16,524` bytes, SHA-256 `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`) — **strictly frozen**  
**Runtime Baseline:** Node.js 24 LTS (`.nvmrc` / `package.json`), strict TypeScript ESM (`tsconfig.base.json`), `@stellar/stellar-sdk@17.5.0`

**Explicit Non-Goals (Out of Scope for Milestone 3B):**
- No `apps/api`, `apps/indexer`, `apps/settler`, or `apps/keeper` runtime services.
- No live RPC network calls or PostgreSQL queries inside `packages/core` (pure, deterministic domain logic only).
- No changes to `contracts/wflow-vault/` source or compiled Wasm.
- No changes to Phase 1/2 `poc/` scripts or tests.
- No dashboard/UI, wallet connections, signing keys, multi-chain support, fiat rails, or AI features.
- No production-readiness or external security-audit claims.

---

## 0. Architectural Positioning & Dependency Direction

Milestone 3B establishes `packages/core` as the **pure, zero-I/O domain kernel** shared across `packages/db` and the four future Phase 3 service entrypoints (`apps/api`, `apps/indexer`, `apps/settler`, `apps/keeper`):

```text
packages/core   (pure domain, codecs, invariants, state machines — ZERO DB/RPC/HTTP/keys)
      ▲
packages/db     (PostgreSQL pool, migrator, repositories — re-exports core numeric types)
      ▲
apps/{api, indexer, settler, keeper}   (future Milestones 3C–3F)
```

**Core Security Boundary:** `packages/core` MUST NOT import `pg`, `node:http`, `fetch`, `process.env`, or any Stellar secret-key/signing primitive (`Keypair.fromSecret`). Every module is deterministic (with CSPRNG randomness injected cleanly via an optional `randomBytes` provider for testability).

---

## 1. Exact Proposed File Structure

```text
packages/
  core/
    src/
      index.ts              # Public barrel exports for @wflow/core (internal workspace package)
      errors.ts             # Typed fail-closed domain error hierarchy (zero silent fallbacks)
      numeric.ts            # Canonical U64, NonZeroU64, I128, PositiveI128, NonNegativeI128, checked arithmetic & Zod string-only schemas
      addresses.ts          # Stellar StrKey validators (C..., G..., W...) & self-address role guards
      waddress.ts           # CAP-84 / SEP-23 W-address encode, decode, validation, round-trip provisioning & full u64 boundary handling
      types.ts              # Shared domain entities, enums, DTOs (decimal-string JSON boundary) & WFlowVault v1 types/errors (1..19)
      identifiers.ts        # Deterministic deposit_id (UUID), sweep_id (BytesN<32>), filter_fingerprint, request_hash & advisory lock keys
      manifest.ts           # Pinned wasm-manifest.json schema loader & primary Wasm-hash identity verifier
      vault-codec.ts        # Pure XDR/ScVal codecs for WFlowVault v1 (TokenConfig, VaultInfo, SweepRecord, ContractInstance wasmHash)
      events.ts             # Verified Protocol 30 SAC (transfer/mint/clawback) & WFlowVault (wflow_sweep/wflow_rescue/wflow_pause) filters & strict decoders
      attribution.ts        # Pure deposit classification & quarantine router (ATTRIBUTED / DISABLED / UNATTRIBUTED / OTHER_INCOMING_CREDIT)
      state-machines.ts     # Deposit lifecycle & SweepBatch recovery state machines (exhaustive transition guards + archival fail-closed rule)
      idempotency.ts        # HTTP Idempotency-Key evaluator & page-level event deduplication / client-side endLedger cursor rules
      accounting.ts         # Fixed discrete ledger window sweep sizer & expanded reconciliation balance formula
      eligibility.ts        # Pure Vault Health / Pause / Issuance / Settlement Eligibility Matrix evaluator
    test/
      numeric.test.ts       # Unit + boundary + negative tests for u64/i128, checked arithmetic, JS Number rejection
      waddress.test.ts      # Unit + boundary + corruption + deterministic property-based tests for CAP-84 W-addresses
      identifiers.test.ts   # Determinism, domain separation, collision checks, advisory lock key bounds
      events.test.ts        # SAC (4-topic transfer, CAP-67 3-topic mint/clawback) & WFlowVault (3-topic sweep/rescue, 1-topic pause) + malformed rejection
      attribution.test.ts   # All 5 deposit classifications, disabled-address quarantine, issuer-mint muxed handling
      state-machines.test.ts# Exhaustive Cartesian transition matrix tests (all valid + all forbidden pairs) & archival error fail-closed rule
      idempotency.test.ts   # Idempotency replay/conflict + cursor Case A/B/C & duplicate suppression tests
      accounting.test.ts    # Fixed-window rollover, sweep sizing, reconciliation formula + conservation property tests
      vault-codec.test.ts   # WFlowVault ScVal codecs, VaultError 1..19 mapping, wasm-manifest validation & mismatch rejection
      eligibility.test.ts   # Complete Eligibility Matrix truth-table tests across all vault/pause/health/stream states

packages/
  db/
    src/
      numeric.ts            # Thin re-export of packages/core/src/numeric.ts (preserves 100% backwards compatibility with Milestone 3A)
```

*(Note: `tsconfig.json` already includes `packages/**/*.ts`, so `packages/core` compiles automatically under strict TypeScript ESM without restructuring the build pipeline. Only `package.json` gets a new `"test:core"` script.)*

---

## 2. Detailed Component Design

### 2.1 CAP-84 `W`-Address Generation, Decoding, Validation & Full `u64` Boundary Handling (`waddress.ts`, `addresses.ts`)
- **Binary & StrKey Specification (SEP-23 / CAP-0084):**
  - 40-byte payload: `[32-byte raw base C-address][8-byte big-endian unsigned u64]` encoded with version byte `0xb0` (`22 << 3`) + 2-byte little-endian CRC16-XModem -> 69-char Base32 matching `^W[A-Z2-7]{68}$`.
  - Uses `@stellar/stellar-sdk@17.5.0` (`StrKey.encodeMuxedContract`, `StrKey.decodeMuxedContract`, `StrKey.isValidMuxedContract`, `StrKey.isValidContract`, `StrKey.decodeContract`, `StrKey.encodeContract`) and `DataView.setBigUint64(32, id, false)` / `DataView.getBigUint64(32, false)`.
- **Full `u64` Boundary Handling (`[0n, 18446744073709551615n]`):**
  - `encodeWAddress(baseContractId: ContractId, customerId: U64): WAddress` and `decodeWAddress(wAddress: string): DecodedWAddress` support the **complete** mathematical `u64` range including `0n`, `1n`, `2^32 - 1`, `2^32`, `2^53 - 1`, `2^53`, `9007199254740993n` (`2^53 + 1`), `2^63 - 1`, `2^63`, and `18446744073709551615n` (`u64::MAX`).
  - Why `decodeWAddress` allows `0n` while provisioning forbids `0n`: an external payer could craft a valid CAP-84 `W`-address with `id = 0n`. Decoding it cleanly allows attribution to route it to `UNATTRIBUTED_UNKNOWN_ID` (`QUARANTINED`) rather than halting the indexer on a valid on-chain transfer.
- **Safe Provisioning Helper (`provisionWAddress`):**
  - Enforces `NonZeroU64` (`muxed_id >= 1n`, matching `db/migrations/0001_init.sql` `CHECK (muxed_id >= 1 AND muxed_id <= 18446744073709551615)`).
  - `generateRandomMuxedId(randomBytesFn = crypto.randomBytes): NonZeroU64` draws 8 CSPRNG bytes, decodes big-endian `u64`, and retries if `0n`.
  - **Mandatory Round-Trip Assertion:** Every call to `provisionWAddress` encodes `wAddress`, immediately decodes it via `decodeWAddress`, and asserts `decoded.baseContractId === baseContractId && decoded.customerId === muxedId` before returning.
- **Strict Negative Validation (`addresses.ts`):**
  - `parseContractId` (`^C[A-Z2-7]{55}$` + `StrKey.isValidContract`), `parseAccountAddress` (`^G[A-Z2-7]{55}$` + `StrKey.isValidEd25519PublicKey`), `parseStellarAddress` (`G...` or `C...`), `parseWAddress` (`^W[A-Z2-7]{68}$` + `StrKey.isValidMuxedContract`).
  - Rejects `M...` muxed G-accounts, `S...` secret seeds, lowercase/whitespace, wrong lengths, and corrupted CRC16 checksums.

### 2.2 Shared Domain Types, Entities & `WFlowVault` Mirror (`types.ts`, `errors.ts`)
- **Strict 1:1 alignment with `db/migrations/0001_init.sql`:**
  - `VaultStatus`: `'PENDING_ACTIVATION' | 'ACTIVE' | 'PAUSED' | 'HALTED' | 'RETIRED'`
  - `CustomerStatus`: `'ACTIVE' | 'SUSPENDED'`
  - `DepositAddressStatus`: `'ACTIVE' | 'DISABLED'`
  - `StreamKind`: `'SAC_TOKEN' | 'VAULT_CONTRACT'`
  - `CheckpointStatus`: `'RUNNING' | 'RETENTION_GAP_HALTED' | 'BACKFILLING' | 'ERROR_HALTED'`
  - `ChainEventType`: `'transfer' | 'mint' | 'clawback' | 'wflow_sweep' | 'wflow_rescue' | 'wflow_pause'`
  - `DepositClassification`: `'ATTRIBUTED' | 'DISABLED_ADDRESS_DEPOSIT' | 'UNATTRIBUTED_NO_MUXED_ID' | 'UNATTRIBUTED_UNKNOWN_ID' | 'OTHER_INCOMING_CREDIT'`
  - `DepositStatus`: `'CONFIRMED' | 'QUARANTINED' | 'SWEEP_QUEUED' | 'SWEPT' | 'MANUALLY_RESOLVED'`
  - `SweepBatchState`: `'PREPARING' | 'SUBMITTING' | 'SUBMITTED' | 'CONFIRMED' | 'FAILED_RETRYABLE' | 'FAILED_TERMINAL' | 'RECONCILIATION_REQUIRED'`
  - `ReconciliationStatus`: `'MATCH' | 'DRIFT_HALTED' | 'WASM_MISMATCH_HALTED'`
  - `ApiKeyRole`: `'provisioner' | 'reader' | 'operator'`
- **Exact `WFlowVault` v1 Contract Mirror (`contracts/wflow-vault/src/types.rs`):**
  - Constants: `VAULT_PROTOCOL_TAG = 'WFLOWVLT'`, `VAULT_VERSION = 1`, `MAX_ALLOWED_TOKENS = 16`, `MAX_ALLOWED_DESTINATIONS = 16`, `LEDGERS_PER_DAY_APPROX = 17_280`.
  - `VaultErrorCode` enum mapping exact codes `1` (`AlreadyInitialized`) through `19` (`SelfRoleNotAllowed`).
- **Dual Internal vs. JSON/API DTO Types:**
  - Internal domain entities hold exact `bigint` (`U64`, `NonZeroU64`, `I128`, `PositiveI128`, `LedgerSeq`).
  - Serialized DTOs hold branded decimal strings (`DecimalU64String`, `DecimalI128String`) via explicit `toDepositDto` / `toSweepBatchDto` / `toReconciliationDto` mappers — zero accidental `JSON.stringify(bigint)` crashes and zero JS `Number` coercion.
- **Typed Domain Error Hierarchy (`errors.ts`):**
  - Base `WFlowDomainError(code, message, details?)` with subclasses: `NumericPrecisionError`, `InvalidAddressError`, `InvalidStateTransitionError`, `EventDecodeError`, `InvariantViolationError`, `WasmManifestError`, `IdempotencyConflictError`.

### 2.3 Exact `bigint` Amount, Identifier & Arithmetic Handling (`numeric.ts`, `accounting.ts`)
- **Zero JS `Number` Policy:**
  - `parseU64`, `parseNonZeroU64`, `parseI128`, `parsePositiveI128`, `parseNonNegativeI128`, and Zod schemas `zDecimalU64`, `zDecimalNonZeroU64`, `zDecimalI128`, `zDecimalPositiveI128` unconditionally reject `typeof value === 'number'`, non-canonical leading zeros (`"01"`), whitespace, scientific notation (`"1e7"`), decimals (`"1.0"`), and out-of-range values.
  - `LedgerSeq`: branded `bigint` bounded `[0n, 4294967295n]` (Soroban `u32` ledger sequence). Accepts `bigint` or canonical decimal `string` (plus explicit `parseRpcLedgerSeq(n: number)` ONLY for Stellar RPC's JSON `u32` ledger field, validating `Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff` and immediately converting to `bigint`).
- **Checked `i128` Arithmetic (`numeric.ts`):**
  - `checkedAddI128(a, b)`, `checkedSubI128(a, b)`, `sumI128(values)` throw `NumericPrecisionError` on overflow outside `[MIN_I128, MAX_I128]`.
- **Fixed Discrete Ledger Window Sizing & Reconciliation (`accounting.ts`):**
  - `computeWindowBucket(ledgerSeq: LedgerSeq, windowLedgers: number): U64` -> `ledgerSeq / BigInt(windowLedgers)` (explicitly modeling `WFlowVault`'s fixed discrete bucket, NOT a sliding 24h window).
  - `planSweepBatch({ eligibleDeposits, vaultBalance, maxSingleSweep, windowLimit, windowSpent, minSweepThreshold })`:
    - Pure greedy oldest-first selector enforcing `selectedTotal <= min(vaultBalance, maxSingleSweep, max(0n, windowLimit - windowSpent))`.
    - Returns `{ action: 'DEFER', reason, availableCap }` if `selectedTotal < minSweepThreshold` or `availableCap <= 0n`; otherwise returns `{ action: 'CREATE_BATCH', selectedDepositIds, totalAmount }`.
    - Rejects any deposit whose `classification !== 'ATTRIBUTED'` or `status !== 'CONFIRMED'` or `sweepBatchId !== null` with `InvariantViolationError`.
  - `evaluateReconciliation(inputs: AccountingInputs): ReconciliationResult`:
    - Computes $\text{ExpectedBalance} = B_0 + D_{\text{attributed}} + D_{\text{unattributed}} + I_{\text{other}} - S_{\text{swept}} - R_{\text{rescued}} - C_{\text{clawback}}$ using checked `i128` arithmetic.
    - Computes `deltaStroops = onChainBalance - expectedBalance`, cross-checks `onChainTotalSwept === sweptOut` and `onChainTotalRescued === rescuedOut`, and returns status `'MATCH' | 'DRIFT_HALTED' | 'WASM_MISMATCH_HALTED'`.

### 2.4 Deposit Lifecycle & Settlement Batch State Machines (`state-machines.ts`)

**Deposit Lifecycle State Machine:**

| From State | Permitted To State | Mandatory Guard Conditions |
|---|---|---|
| *(creation)* | `CONFIRMED` | `classification === 'ATTRIBUTED'` AND `customerId !== null` AND `depositAddressId !== null` |
| *(creation)* | `QUARANTINED` | `classification IN ('DISABLED_ADDRESS_DEPOSIT','UNATTRIBUTED_NO_MUXED_ID','UNATTRIBUTED_UNKNOWN_ID','OTHER_INCOMING_CREDIT')` |
| `CONFIRMED` | `SWEEP_QUEUED` | `classification === 'ATTRIBUTED'` AND non-null `sweepBatchId` |
| `SWEEP_QUEUED` | `SWEPT` | Linked `sweepBatch.state === 'CONFIRMED'` AND non-null `vaultEventId` |
| `SWEEP_QUEUED` | `CONFIRMED` | Linked `sweepBatch.state IN ('FAILED_RETRYABLE','FAILED_TERMINAL')` (unlink & clear `sweepBatchId`) |
| `QUARANTINED` | `MANUALLY_RESOLVED` | Non-empty `resolutionNote` AND non-null `actorKeyId` |

- **Strictly Forbidden (throw `InvalidStateTransitionError`):**
  - `QUARANTINED -> SWEEP_QUEUED` or `QUARANTINED -> SWEPT` (quarantined funds can never enter automated sweeping).
  - `CONFIRMED -> SWEPT` (cannot skip write-ahead `SWEEP_QUEUED`).
  - Any transition out of terminal states `SWEPT` or `MANUALLY_RESOLVED`.
  - Any self-transition (e.g. `CONFIRMED -> CONFIRMED`).

**Settlement Batch (`sweep_batches`) State Machine:**

| From State | Permitted To State | Mandatory Guard Conditions |
|---|---|---|
| `PREPARING` | `SUBMITTING` | Non-null `txHash` (`HexSha256`) AND non-null `timeoutLedger` |
| `PREPARING` | `FAILED_RETRYABLE` | `txHash === null` (pre-sign failure before any tx was constructed) |
| `SUBMITTING` | `SUBMITTED` | Non-null `txHash` |
| `SUBMITTING` | `RECONCILIATION_REQUIRED` | Non-null `txHash` |
| `SUBMITTED` | `CONFIRMED` | Non-null `vaultEventId` AND non-null `confirmedLedger` |
| `SUBMITTED` | `RECONCILIATION_REQUIRED` | Non-null `txHash` |
| `RECONCILIATION_REQUIRED` | `CONFIRMED` | `onChainNonce > expectedNonce` AND matching `wflow_sweep` `vaultEventId` |
| `RECONCILIATION_REQUIRED` | `FAILED_TERMINAL` | `onChainNonce > expectedNonce` AND nonce consumed by a different `sweep_id` |
| `RECONCILIATION_REQUIRED` | `FAILED_RETRYABLE` | `archivalOrRpcError === false` AND `latestLedger > timeoutLedger + 2n` AND `txStatus === 'NOT_FOUND'` AND `onChainNonce === expectedNonce` AND `sweepRecordState === 'CLEAN_NONE'` |

- **Archival Fail-Closed Rule:** Attempting `RECONCILIATION_REQUIRED -> FAILED_RETRYABLE` when `archivalOrRpcError === true` or `sweepRecordState !== 'CLEAN_NONE'` throws `InvalidStateTransitionError` unconditionally — never treating an archival/RPC read error as an unused `sweep_id`.

### 2.5 Deterministic Event, Deposit & Settlement Identifiers (`identifiers.ts`)
- **`validateEventId(id: string): EventId`:** Non-empty trimmed Stellar RPC event ID (`event.id`). Keying on `tx_hash` alone is forbidden.
- **`deriveDepositId(networkPassphrase: string, eventId: EventId): string`:** Deterministic RFC 4122 UUID derived from `sha256("wflow:deposit:v1:" || networkPassphrase || ":" || eventId)` (version nibble `5` / variant bits `10xx`). Guarantees idempotent replays/backfills produce identical UUIDs.
- **`deriveSweepId({ vaultContractId, expectedNonce, sweepBatchId }): HexSha256`:** `sha256("wflow:sweep:v1:" || vaultContractId || ":" || expectedNonce.toString(10) || ":" || sweepBatchId)` -> 64-char lowercase hex (`BytesN<32>`).
- **`computeFilterFingerprint(filter): HexSha256`:** SHA-256 of canonical deterministic JSON representation of a stream's RPC filter (for `indexer_checkpoints.filter_fingerprint`).
- **`computeRequestHash(method, path, body): HexSha256`:** SHA-256 of canonical HTTP method + normalized path + recursively key-sorted JSON body (for `idempotency_keys.request_hash`).
- **`deriveVaultSettlerLockKey(vaultId)` & `deriveStreamLockKey(vaultId, streamKind, targetContractId)`:** Domain-separated SHA-256 -> big-endian signed 64-bit `bigint` for PostgreSQL `pg_try_advisory_lock`, explicitly guaranteed distinct from `WFLOW_MIGRATION_LOCK_KEY`.

### 2.6 Strict Event Decoders, Attribution & Idempotency (`events.ts`, `attribution.ts`, `idempotency.ts`)
- **Verified Protocol 30 Event Filters & Decoders (`events.ts`):**
  - `buildSacTokenEventFilter({ sacContractId, vaultContractId })`: `1` filter, `contractIds: [sacContractId]`, `3` topic arrays:
    1. `[scvSymbol("transfer"), "*", scVal(vaultContractId), "*"]`
    2. `[scvSymbol("mint"), scVal(vaultContractId), "*"]` *(CAP-67 3-topic)*
    3. `[scvSymbol("clawback"), scVal(vaultContractId), "*"]` *(CAP-67 3-topic)*
  - `buildVaultContractEventFilter({ vaultContractId })`: `1` filter, `contractIds: [vaultContractId]`, `3` topic arrays:
    1. `[scvSymbol("wflow_sweep"), "*", "*"]` *(3-topic)*
    2. `[scvSymbol("wflow_rescue"), "*", "*"]` *(3-topic)*
    3. `[scvSymbol("wflow_pause")]` *(exact 1-topic per `types.rs`)*
  - `decodeSacEvent(rawEvent, { expectedSacContractId, expectedVaultContractId, expectedAssetDescriptor })`:
    - Strictly validates contract ID, exact topic count (`4` for `transfer`, `3` for `mint`/`clawback`), `asset_descriptor`, `amount > 0n` (`PositiveI128`), and exact `U64` `to_muxed_id` when `ScMap` is present (supporting CAP-67 muxed maps on both `transfer` and issuer-originated `mint`).
    - Explicitly classifies self-transfers (`from === vaultContractId && to === vaultContractId`) as `isSelfTransfer: true` (never credited as a customer deposit!).
    - Any unknown topic, wrong contract, mismatched asset, `amount <= 0n`, non-`bigint` map field, or malformed XDR throws `EventDecodeError` (zero silent skips!).
  - `decodeVaultContractEvent(rawEvent, { expectedVaultContractId })`:
    - Strictly decodes `wflow_sweep`, `wflow_rescue`, and `wflow_pause` matching `contracts/wflow-vault/src/types.rs`.
- **Pure Attribution (`attribution.ts`):**
  - Maps decoded incoming SAC events + `DepositAddressLookup | null` into exact `{ classification, status, customerId, depositAddressId, toMuxedId, amountStroops }` matching Architecture Section 4 (`ATTRIBUTED`, `DISABLED_ADDRESS_DEPOSIT`, `UNATTRIBUTED_NO_MUXED_ID`, `UNATTRIBUTED_UNKNOWN_ID`, `OTHER_INCOMING_CREDIT`).
  - Defaults CAP-67 issuer `mint` events (even with `to_muxed_id`) to `OTHER_INCOMING_CREDIT` / `QUARANTINED` while preserving `to_muxed_id` for operator inspection.
- **Pure Idempotency & Cursor Planning (`idempotency.ts`):**
  - `evaluateIdempotency(existingRecord, incomingRequestHash)` -> `'PROCEED_NEW' | 'REPLAY_CACHED' | 'CONFLICT'`.
  - `planPageIngestion({ events, seenEventIds, previousCheckpoint, responseCursor, responseLatestLedger, pageLimit, endLedger })`:
    - Pure implementation of Architecture Section 3.3 Cases A (non-empty page), B (empty tip page), and C (mid-page client-side `endLedger` truncation) + duplicate separation.

### 2.7 `WFlowVault` Codecs, Manifest Verification & Eligibility Matrix (`vault-codec.ts`, `manifest.ts`, `eligibility.ts`)
- **`manifest.ts`:** Zod-validated loader for `contracts/wflow-vault/wasm-manifest.json` + `assertObservedWasmHashMatches(observedHex, expectedHex)` throwing `WasmManifestError` on any mismatch.
- **`vault-codec.ts`:** Pure ScVal/XDR helpers promoted from `poc/verify-vault-testnet.mjs`: `encodeTokenConfigScVal`, `decodeVaultInfoScVal`, `decodeTokenConfigScVal`, `decodeSweepRecordScVal`, `extractExecutableWasmHashHex`, `parseVaultErrorCode(1..19)`, and invariant validators (`assertValidTokenConfig`, `assertNotSelfAddress`, `assertWithinAllowlistCap`).
- **`eligibility.ts`:** Pure function implementing the full Section 8.1 Eligibility Matrix across `vault.status`, `pausedOnChain`, `lastVerifiedWasmHash === expectedWasmHash`, `healthAgeSeconds <= maxHealthAgeSeconds`, `reconStatus === 'MATCH'`, `reconAgeSeconds <= maxReconAgeSeconds`, `indexerLag <= maxIndexerLag`, `streamStatuses`, and `token.sweepEnabled`.

---

## 3. Acceptance Criteria by Component

| Component | Acceptance Criteria |
|---|---|
| `numeric.ts` | Rejects JS `Number` at compile time and runtime; passes exact round-trips for `0n`, `2^53+1`, `u64::MAX`, `MIN_I128`, `MAX_I128`; checked arithmetic detects `i128` overflow/underflow. |
| `addresses.ts` & `waddress.ts` | Reproduces Phase 1 Testnet `W`-addresses byte-for-byte; passes 1,000+ random `u64` property round-trips and single-char CRC16 corruption tests; `provisionWAddress` rejects `0n` and asserts decode round-trip. |
| `types.ts` & `errors.ts` | 100% enum/constraint alignment with `db/migrations/0001_init.sql` and `contracts/wflow-vault/src/types.rs` (`VaultError 1..19`); DTO serializers emit only decimal strings for `u64`/`i128`. |
| `identifiers.ts` | Deterministic across repeated invocations; domain-separated prefixes prevent cross-type hash collisions; `deriveSweepId` matches Section 7.1 formula; advisory lock keys fit signed `int64` and do not collide with migration lock key. |
| `events.ts` | Decodes real Phase 1/2 XDR fixtures (`transfer` muxed & bare `i128`, `wflow_sweep`) plus synthetic CAP-67 3-topic `mint`/`clawback`, `wflow_rescue`, and 1-topic `wflow_pause`; throws `EventDecodeError` on every malformed/spoofed input. |
| `attribution.ts` | Correctly routes all 5 classifications; never marks disabled-address, unknown-ID, bare-`i128`, or `mint` events as sweep-eligible `CONFIRMED`. |
| `state-machines.ts` | Exhaustive Cartesian tests confirm 100% of permitted transitions succeed and 100% of forbidden transitions throw `InvalidStateTransitionError`; archival/RPC errors strictly block `RECONCILIATION_REQUIRED -> FAILED_RETRYABLE`. |
| `idempotency.ts` | Handles new/replay/conflict idempotency states and cursor Cases A, B, C (including `events.length === limit` NOT jumping to `latestLedger` and `endLedger` truncation NOT saving `response.cursor`). |
| `accounting.ts` | Enforces fixed discrete ledger window rollover (`ledger / window_ledgers`), respects `min(vaultBal, maxSingleSweep, remainingWindow)`, defers below `minSweepThreshold`, and preserves accounting conservation across random sequences. |
| `vault-codec.ts` & `manifest.ts` | Loads real `contracts/wflow-vault/wasm-manifest.json` (`528dde1e...7ef63003`), rejects hash mismatch, and encodes/decodes `TokenConfig`, `VaultInfo`, `SweepRecord`, and `ContractInstance` Wasm hash accurately. |
| `eligibility.ts` | Matches every row and column of Architecture Section 8.1 Eligibility Matrix (fail-closed on stale health, stale recon, paused, halted, or Wasm mismatch while keeping passive indexing allowed when paused). |
| **Repo-Wide Gates** | `npm run typecheck`, `npm run build`, `npm run test:core`, `npm run test:db:unit`, `npm run test:db:integration`, `npm run poc:smoke`, `npm test`, `cargo fmt/clippy/test`, and Wasm SHA-256 (`528dde1e...7ef63003`) ALL pass with zero regressions. |

---

## 4. Comprehensive Test Matrix

| Test Suite | Normal Cases | Boundary Cases | Duplicate / Replay Cases | Malformed / Negative Cases | Failure / Property-Based Cases |
|---|---|---|---|---|---|
| `numeric.test.ts` | Valid `u64`/`i128` strings & `bigint`s, checked add/sub | `0n`, `1n`, `2^53-1`, `2^53`, `2^53+1`, `2^63-1`, `2^63`, `u64::MAX`, `MIN_I128`, `MAX_I128` | Idempotent `parse(format(x)) === x` | JS `Number`, `"01"`, `"-0"`, `"1.5"`, `"1e5"`, `u64::MAX+1`, `MAX_I128+1`, `0n` for `PositiveI128`/`NonZeroU64` | `i128` overflow/underflow throws `NumericPrecisionError` |
| `waddress.test.ts` | Known Phase 1/2 Testnet vectors (`9007199254740993n`, `9007199254740999n`), `provisionWAddress` | `id = 0n` (decode OK, provision rejected), `1n`, `2^32`, `2^53+1`, `u64::MAX` | Re-encoding same `(C, id)` yields bit-identical 69-char `W`-address | `G...`, `M...`, `S...`, wrong length (`68`/`70`), lowercase, whitespace, single-char CRC flip | **Property (1,000 cases):** random `(C, u64)` round-trip + every index char mutation rejected; mocked CSPRNG returning `0n` then non-zero retries cleanly |
| `identifiers.test.ts` | `deriveDepositId`, `deriveSweepId`, `computeFilterFingerprint`, `computeRequestHash`, lock keys | `expectedNonce = 0n`, `u64::MAX`; nested JSON key reordering yields same `request_hash` | Repeated calls produce identical hex/UUID | Empty `eventId`, invalid `vaultContractId`, negative nonce | **Property:** 500 distinct `(nonce, batchId)` produce 500 unique `sweep_id`s; lock keys always within signed `int64` and `!== WFLOW_MIGRATION_LOCK_KEY` |
| `events.test.ts` | Muxed `transfer`, bare-`i128` `transfer`, CAP-67 `mint` (bare & muxed), `clawback`, `wflow_sweep`, `wflow_rescue`, 1-topic `wflow_pause` | `to_muxed_id = 0n`, `9007199254740999n`, `u64::MAX`; `amount = 1n`, `MAX_I128`; self-transfer `VAULT_C -> VAULT_C` | Identical raw event decoded twice yields identical normalized output | Wrong `contractId`, wrong `asset_descriptor`, wrong topic count (e.g. 2-topic `wflow_pause` or 3-topic `transfer`), `amount <= 0n`, corrupt base64 XDR, non-bigint `to_muxed_id`, unknown event name | Every negative input throws `EventDecodeError` (never returns `null` or skips) |
| `attribution.test.ts` | Active `W`-address -> `ATTRIBUTED`/`CONFIRMED`; bare `i128` -> `UNATTRIBUTED_NO_MUXED_ID`/`QUARANTINED` | `to_muxed_id = 0n` -> `UNATTRIBUTED_UNKNOWN_ID`; disabled `W`-address -> `DISABLED_ADDRESS_DEPOSIT`; issuer `mint` with `to_muxed_id` -> `OTHER_INCOMING_CREDIT` (preserves `to_muxed_id`) | Re-classifying same event with same lookup yields identical record | Self-transfer rejected from customer deposit creation | Verifies zero non-`ATTRIBUTED` path ever yields `status = 'CONFIRMED'` |
| `state-machines.test.ts` | Full Deposit happy path (`CONFIRMED -> SWEEP_QUEUED -> SWEPT`) & Sweep happy path (`PREPARING -> SUBMITTING -> SUBMITTED -> CONFIRMED`) | Recovery unlink (`SWEEP_QUEUED -> CONFIRMED`), `FAILED_TERMINAL` on out-of-band `rescue_token`, `QUARANTINED -> MANUALLY_RESOLVED` | Rejects self-transitions (`SWEPT -> SWEPT`, `CONFIRMED -> CONFIRMED`) | `QUARANTINED -> SWEEP_QUEUED`, `CONFIRMED -> SWEPT`, `PREPARING -> SUBMITTING` without `txHash`, `RECONCILIATION_REQUIRED -> FAILED_RETRYABLE` before `timeoutLedger + 2` | **Exhaustive property:** tests ALL `5×5` Deposit pairs and ALL `7×7` SweepBatch pairs; verifies `archivalOrRpcError = true` ALWAYS throws on `FAILED_RETRYABLE` |
| `idempotency.test.ts` | New key (`PROCEED_NEW`), matching replay (`REPLAY_CACHED`), cursor Case A (normal page) & Case B (empty tip page) | `events.length === limit` keeps `lastProcessedLedger = lastEvent.ledger` (NOT `latestLedger`); Case C `endLedger` mid-page truncation keeps `lastCommittedEvent.pagingToken` | Duplicate `event_id` within same page and across overlapping pages suppressed cleanly | Same `Idempotency-Key` with altered payload -> `CONFLICT` | Out-of-order/mixed ledger page with `endLedger` cutoff never advances cursor past cutoff |
| `accounting.test.ts` | Greedy oldest-first sweep batch selection, exact balance match (`delta = 0n`) | Exact boundary `selected === maxSingleSweep`, `selected === remainingWindow`, fixed window rollover `(17279 / 17280) === 0` vs `(17280 / 17280) === 1`, below `minSweepThreshold` defers | Zero-deposit list defers cleanly | Passing `QUARANTINED` or already-linked deposit to sweep planner throws `InvariantViolationError`; negative `windowSpent` rejected | **Property (200 random ledgers):** random inflows/outflows/clawbacks maintain exact conservation `delta === 0n`; injecting `±1` stroop drift yields `DRIFT_HALTED` |
| `vault-codec.test.ts` | Loads real `contracts/wflow-vault/wasm-manifest.json`, encodes `TokenConfig`, decodes `VaultInfo`/`SweepRecord`, maps `VaultError 1..19` | `MAX_ALLOWED_TOKENS = 16`, `MAX_ALLOWED_DESTINATIONS = 16` accepted; `17` rejected | Deterministic XDR output on repeated encodes | Wrong Wasm hash throws `WasmManifestError`; non-Wasm executable (`StellarAsset`) rejected; self-role/self-destination rejected; unknown `VaultError` code `99` handled explicitly | Corrupted manifest JSON / bad hex length rejected fail-closed |
| `eligibility.test.ts` | Active + fresh health + fresh recon + unpaused -> all 4 actions allowed | Exact boundary `healthAge === maxHealthAgeSeconds` (allowed) vs `+1s` (blocked) | Re-evaluating unchanged snapshot is pure & deterministic | `pausedOnChain = true` blocks issuance & new sweeps while **allowing** passive indexing & in-flight confirmation; `HALTED` blocks issuance & new sweeps | Stale health, stale recon, Wasm mismatch, or any `ERROR_HALTED`/`RETENTION_GAP_HALTED` stream fails closed |

---

## 5. Integration Points with Existing PostgreSQL Schema & `packages/db`

| `packages/core` Module | PostgreSQL Table / Constraint (`db/migrations/0001_init.sql`) | Integration Contract |
|---|---|---|
| `numeric.ts` | `NUMERIC(20,0)` (`0..18446744073709551615`), `NUMERIC(39,0)` (`i128`), `BIGINT` (`ledger`) | Single canonical source in `packages/core/src/numeric.ts`; `packages/db/src/numeric.ts` re-exports it verbatim so existing Milestone 3A imports and tests remain 100% intact. |
| `waddress.ts` / `addresses.ts` | `deposit_addresses.muxed_id >= 1`, `w_address ~ '^W[A-Z2-7]{68}$'`, `contract_id ~ '^C[A-Z2-7]{55}$'` | Core validates before any DB write; prevents SQL constraint errors from leaking as 500s. |
| `identifiers.ts` | `deposits.deposit_id UUID`, `sweep_batches.sweep_id CHAR(64) UNIQUE`, `indexer_checkpoints.filter_fingerprint CHAR(64)`, `idempotency_keys.request_hash CHAR(64)` | Exact format match (`^[0-9a-f]{64}$` lowercase hex, RFC 4122 UUID, signed `int64` advisory lock keys). |
| `events.ts` & `attribution.ts` | `chain_events.event_type`, `deposits.classification`, `deposits.status` | Exact 1:1 union string literals matching SQL `CHECK` constraints. |
| `state-machines.ts` | `deposits.status`, `sweep_batches.state`, `uq_sweep_batches_active_nonce` | Enforces permitted transitions in application domain before `UPDATE`; DB partial unique index acts as second defense layer. |
| `accounting.ts` | `reconciliation_runs` (`opening_balance`, `attributed_in`, `unattributed_in`, `other_in`, `swept_out`, `rescued_out`, `clawback_out`, `expected_balance`, `on_chain_balance`, `delta_stroops`, `status`) | Direct 1:1 field match with `reconciliation_runs` table. |

---

## 6. Dependency & Migration Impact Assessment

- **New npm dependencies required:** **ZERO (`0`).**
  - Uses only already-installed `@stellar/stellar-sdk@17.5.0`, `zod@4.6.7`, Node.js built-ins (`node:crypto`, `node:fs`, `node:test`, `node:assert/strict`), and existing `typescript@7.0.2` + `tsx@4.23.16`.
  - Property-based tests use a lightweight deterministic seeded PRNG (`mulberry32` / `splitmix64` in test helper, ~20 lines) instead of adding `fast-check` or other external packages.
- **Database migration impact:** **ZERO (`0`) new SQL migrations required.**
  - `db/migrations/0001_init.sql` (SHA-256 `b4f2235444216911a5777e630e1003fede464a6d3bc1baa7057e14092a27724b`) already contains every table, enum value, `CHECK` constraint, `filter_fingerprint`, `clawback_out`, and `sweep_batches` state needed by `packages/core`. Forward-only checksum immutability stays untouched.
- **Rust contract & Wasm impact:** **ZERO (`0`).**
  - `contracts/wflow-vault/` is untouched; compiled Wasm SHA-256 stays `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`.
- **Phase 1/2 PoC impact:** **ZERO (`0`).**
  - `poc/` remains untouched as preserved historical verification scripts.

---

## 7. Security Boundaries, Failure Handling & Explicit Risks

### 7.1 Security Boundaries & Fail-Closed Guarantees
1. **Zero secret material in `packages/core`:** No signing keys, env readers, or secret parsers live here; `apps/api` and `apps/indexer` can safely depend on all of `packages/core` without gaining signing capability.
2. **Fail-closed decoding:** Malformed or spoofed events always throw `EventDecodeError` so the caller (future `apps/indexer`) aborts its DB transaction and halts the stream instead of silently skipping an event.
3. **Fail-closed archival recovery:** State transition `RECONCILIATION_REQUIRED -> FAILED_RETRYABLE` requires explicit proof (`archivalOrRpcError === false && sweepRecordState === 'CLEAN_NONE' && latestLedger > timeoutLedger + 2n`).
4. **No security-audit / production-readiness claim:** Passing Milestone 3B unit and property tests validates deterministic domain invariants in isolation; it does not constitute a formal security audit or production certification.

### 7.2 Risks & Mitigations

| Risk | Severity | Mitigation |
|---|---|---|
| **Drift between `packages/core` unions and `db/migrations/0001_init.sql` `CHECK` constraints** | Medium | Maintain 1:1 literal alignment and add a cross-check test in Milestone 3C/3B ensuring every core enum value is accepted by Postgres constraints. |
| **`packages/db/src/numeric.ts` refactor breaking Milestone 3A imports** | Low | Re-export all symbols from `packages/core/src/numeric.ts` inside `packages/db/src/numeric.ts` and re-run both `test:db:unit` and `test:db:integration`. |
| **CAP-67 `mint` event edge cases on real Stellar assets** | Medium | Support both bare `i128` and `{ amount, to_muxed_id }` map shapes on 3-topic `mint`, routing to `OTHER_INCOMING_CREDIT` / `QUARANTINED` by default so funds are never misattributed or silently dropped. |
| **`@stellar/stellar-sdk@17.5.0` `scValToNative` return-shape nuances** (observed in Phase 1) | Medium | Test `events.ts` and `vault-codec.ts` against real serialized base64 XDR fixtures captured from Phase 1/2 Testnet runs (in addition to freshly constructed SDK XDR objects). |

---

## 8. Unresolved Decisions for Review Before Implementing Milestone 3B

1. **Quarantined Deposit Re-Attribution Path:** In `state-machines.ts`, should `QUARANTINED` only transition to terminal `MANUALLY_RESOLVED` (strictest, safest default — operator settles/refunds out-of-band or via manual accounting), OR should an operator also be allowed to transition `QUARANTINED -> CONFIRMED` (making a previously unattributed deposit eligible for automated sweeping after attaching a verified `customerId` + `depositAddressId` + `resolutionNote`)?
   - **Recommendation:** Keep `QUARANTINED -> MANUALLY_RESOLVED` only in v1 (prevents any operator typo from triggering an automated sweep of disputed/unattributed funds).
2. **`numeric.ts` Consolidation:** Confirm moving canonical `numeric.ts` into `packages/core/src/numeric.ts` with `packages/db/src/numeric.ts` as a 100%-compatible re-export barrel (ensuring acyclic `core <- db <- apps` layering).
3. **Property-Based Testing Implementation:** Confirm using zero-dependency deterministic seeded PRNG property loops inside `node:test` (preserving zero new npm dependencies in Milestone 3B) rather than adding `fast-check`.
4. **Milestone 3B Estimated Effort:** **~2 engineering days** once approved.
