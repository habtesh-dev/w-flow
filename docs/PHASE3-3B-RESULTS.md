# W-Flow Phase 3 — Milestone 3B Implementation & Verification Report

**Date:** 2026-12-16  
**Status:** Milestone 3B Complete — **Awaiting Review & Commit Approval** (nothing committed or pushed)  
**Verified Base Commit:** `6c88d47d883e895d213b76f68d95118d28385352` (`main`)  
**Scope:** `packages/core` (shared pure domain kernel, codecs, state machines, accounting, eligibility, and 10 test suites) + `packages/db/src/numeric.ts` re-export consolidation.

> [!NOTE]
> Passing these deterministic unit, boundary, integration, and property tests verifies Milestone 3B domain invariants in isolation. This report does **not** constitute a production-readiness certification or external security audit.

---

## 1. Approved Decisions Enforced
1. **Quarantined Deposits Lock (Decision 1):** `QUARANTINED -> MANUALLY_RESOLVED` is the **only** permitted transition out of `QUARANTINED` in v1 (requiring a non-empty `resolutionNote` and `actorKeyId`). `QUARANTINED -> CONFIRMED`, `QUARANTINED -> SWEEP_QUEUED`, `QUARANTINED -> SWEPT`, and any transition out of `MANUALLY_RESOLVED` are rejected with `InvalidStateTransitionError`.
2. **Numeric Consolidation (Decision 2):** Canonical exact-`bigint` `U64`, `NonZeroU64`, `I128`, `NonNegativeI128`, `PositiveI128`, `LedgerSeq`, checked arithmetic, and string-only Zod schemas live in `packages/core/src/numeric.ts`. `packages/db/src/numeric.ts` is now a 4-line re-export barrel preserving strict acyclic layering (`packages/core <- packages/db`) and 100% Milestone 3A compatibility.
3. **Deterministic Seeded Property Tests (Decision 3):** Implemented using a deterministic `splitmix64` PRNG inside Node's built-in `node:test` runner with **zero** new external packages (`0` new dependencies added, `package-lock.json` untouched).
4. **Zero-I/O Security Boundary:** Verified programmatically via a static test in `packages/core/test/vault-codec.test.ts` scanning all 15 files in `packages/core/src/` for zero `pg`, `rpc.Server`, `fetch(`, `node:http(s)`, `process.env`, `Keypair`, or `fromSecret` references.

---

## 2. Files Changed & Created

### Modified Existing Files (`2` files, `+5 / -167` lines)
- `package.json` — added `"test:core": "tsx --test packages/core/test/*.test.ts"` only; all Phase 1/2/3A scripts and pinned dependencies (`@stellar/stellar-sdk@17.5.0`) unchanged.
- `packages/db/src/numeric.ts` — replaced duplicate numeric definitions with re-export of `../../core/src/numeric.js`.

### New Implementation Files (`15` files in `packages/core/src/`)
- `packages/core/src/errors.ts` — typed fail-closed domain error hierarchy (`NumericPrecisionError`, `InvalidAddressError`, `InvalidStateTransitionError`, `EventDecodeError`, `InvariantViolationError`, `WasmManifestError`, `IdempotencyConflictError`).
- `packages/core/src/numeric.ts` — canonical exact `bigint` `u64`/`i128`/`u32` ledger codecs, checked `i128` arithmetic, JS `Number` rejection, and decimal-string Zod schemas.
- `packages/core/src/addresses.ts` — strict StrKey validators (`C...`, `G...`, `W...`), 64-char hex SHA-256 validator, and `assertNotSelfAddress`.
- `packages/core/src/waddress.ts` — CAP-84 / SEP-23 `encodeWAddress`, `decodeWAddress` (full `u64` `[0n, 2^64-1]`), CSPRNG `generateRandomMuxedId` (rejecting `0n`), and `provisionWAddress` with mandatory encode->decode round-trip verification.
- `packages/core/src/types.ts` — shared entities, schema-aligned enums, `WFlowVault` v1 constants & `VaultErrorCode` (`1..19`), and decimal-string JSON DTO mappers (`toDepositDto`, `toSweepBatchDto`).
- `packages/core/src/identifiers.ts` — deterministic RFC 4122 `deriveDepositId`, nonce-bound `deriveSweepId`, `canonicalizeJson`, `computeFilterFingerprint`, `computeRequestHash`, and signed `int64` PostgreSQL advisory lock keys (`deriveVaultSettlerLockKey`, `deriveStreamLockKey`).
- `packages/core/src/manifest.ts` — pinned `wasm-manifest.json` Zod parser/loader and primary Wasm-hash verifier (`assertObservedWasmHashMatches`).
- `packages/core/src/vault-codec.ts` — pure `WFlowVault` v1 ScVal/XDR codecs (`TokenConfig`, `VaultInfo`, `SweepRecord`, `ContractInstance` Wasm hash extraction) and `VaultErrorCode` (`1..19`) helpers.
- `packages/core/src/events.ts` — verified Protocol 30 SAC (`transfer` 4-topic, CAP-67 `mint` 3-topic bare/muxed, CAP-67 `clawback` 3-topic) and `WFlowVault` (`wflow_sweep` 3-topic, `wflow_rescue` 3-topic, `wflow_pause` 1-topic) filters and strict fail-closed decoders.
- `packages/core/src/attribution.ts` — pure deposit attribution & quarantine router across all 5 classifications + self-transfer exclusion.
- `packages/core/src/state-machines.ts` — exhaustive Deposit (`5×5`) and SweepBatch (`7×7`) state machines enforcing Decision 1 quarantine lock and fail-closed archival recovery (`archivalOrRpcError` always blocks `RECONCILIATION_REQUIRED -> FAILED_RETRYABLE`).
- `packages/core/src/idempotency.ts` — HTTP `Idempotency-Key` evaluator and pure page-level deduplication / cursor advancement planner (Architecture Section 3.3 Cases A, B, and C).
- `packages/core/src/accounting.ts` — fixed discrete ledger window bucket calculator, oldest-first sweep batch sizer, and expanded accounting reconciliation evaluator ($B_0 + D_{\text{attributed}} + D_{\text{unattributed}} + I_{\text{other}} - S_{\text{swept}} - R_{\text{rescued}} - C_{\text{clawback}}$).
- `packages/core/src/eligibility.ts` — pure evaluator of Architecture Section 8.1 Operational Eligibility Matrix.
- `packages/core/src/index.ts` — public barrel exports.

### New Test Files (`10` suites in `packages/core/test/`)
- `accounting.test.ts`, `attribution.test.ts`, `eligibility.test.ts`, `events.test.ts`, `idempotency.test.ts`, `identifiers.test.ts`, `numeric.test.ts`, `state-machines.test.ts`, `vault-codec.test.ts`, `waddress.test.ts`.

### Unchanged Areas
- **New npm dependencies:** `0` (`package-lock.json` unmodified)
- **New SQL migrations:** `0` (`db/migrations/0001_init.sql` unmodified)
- **Vault contract / Wasm:** `contracts/wflow-vault/` unmodified
- **Phase 1/2 PoC scripts:** `poc/` unmodified

---

## 3. Full Verification Results

| Check | Command | Result | Details |
|---|---|---|---|
| **TypeScript Typecheck** | `npm run typecheck` | **PASS** | `0` errors under strict TypeScript `7.0.2` ESM |
| **TypeScript Build** | `npm run build` | **PASS** | Clean emit to gitignored `dist/` |
| **Milestone 3B Core Tests** | `npm run test:core` | **PASS (35/35)** | `10` suites, `0` failed, `0` skipped — includes `1,000`-case `W`-address round-trip (`seed=0x57464c4f57334201`), `69`-position CRC16 corruption sweep, `200`-case accounting conservation (`seed=0x57464c4f57334202`), exhaustive `5×5` & `7×7` transition matrices, and static zero-I/O security-boundary check |
| **DB Unit Tests** | `npm run test:db:unit` | **PASS (5/5)** | Confirms `packages/db/src/numeric.ts` re-export compatibility |
| **PostgreSQL 16.16 Integration** | `npm run test:db:integration` | **PASS (5/5)** | Live `postgres:16.16-alpine` container (`data_checksums=on`), migration checksums, `u64::MAX`/`MAX_I128` round-trip, partial unique nonce index, advisory locks |
| **Phase 1 SDK Smoke Test** | `npm run poc:smoke` | **PASS** | `SMOKE TEST PASSED` |
| **Phase 1 PoC Unit Tests** | `npm test` | **PASS (6/6)** | Zero regressions |
| **Rust Formatting** | `cargo fmt --all -- --check` | **PASS** | Clean |
| **Rust Clippy Lint** | `cargo clippy --all-targets --locked --offline -- -D warnings` | **PASS** | `0` warnings |
| **Rust Vault Tests** | `cargo test --locked --offline` | **PASS (10/10)** | Zero regressions |
| **Wasm Hash Verification** | `stellar contract build` + SHA-256 | **EXACT MATCH** | `16,524` bytes, SHA-256 `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`, `24` exported functions unchanged |
| **Secret Scan** | Bounded regex across all `66` non-ignored files | **PASS** | `SECRET_SCAN_OK` — zero Stellar `S...` keys, private keys, or local `.env` secrets |

---

## 4. Next Steps
- Repository remains on `main` at `6c88d47d883e895d213b76f68d95118d28385352` with Milestone 3B files uncommitted and unpushed.
- Waiting for review and separate authorization before committing Milestone 3B or planning Milestone 3C (`apps/indexer`).
