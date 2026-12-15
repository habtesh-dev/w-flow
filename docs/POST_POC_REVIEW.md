# W-Flow Post-PoC Engineering Review

**Date:** 2026-12-15  
**Repository:** https://github.com/habtesh-dev/w-flow (`main` at `f8e8fc2`)  
**Scope:** Independent engineering audit of the Option A CAP-84 Testnet PoC ([`docs/FEASIBILITY.md`](FEASIBILITY.md), [`docs/POC-RESULTS.md`](POC-RESULTS.md), and all `poc/` source/test/package files), verification of saved and live RPC evidence, classification of the `CA7...` contract, Phase 2 vault deployment architecture, security risk review, and proposed commit preparation.  
**Status:** Vault implementation **NOT started**; no `git commit` or `git push` executed — awaiting review and approval.

---

## 1. Document & Code Audit Summary

### Documentation Reviewed
- **[`docs/FEASIBILITY.md`](FEASIBILITY.md):** Accurate pre-PoC technical baseline. Open Verification Item #3 (whether SAC requires a deployed target `C...` contract) has now been empirically answered by the PoC (`simulationSucceeded: true` on an undeployed `C...`, elevating undeployed/non-sweepable contract stranding to a **Critical** security risk). Section 9 retains its pre-execution proposal banner as a historical record, now superseded by `docs/POC-RESULTS.md` and this review.
- **[`docs/POC-RESULTS.md`](POC-RESULTS.md):** Every recorded hash, event ID, `W`-address, customer ID, ledger number, cursor, and balance matches 100% against both the raw PoC execution log and live Testnet RPC re-verification (Section 2 below). One important clarification added by this review: Section 3 correctly notes the base `C`-address was created via `Operation.createStellarAssetContract`, and this review makes explicit that `CA7...` is a **non-sweepable token SAC**, not a vault (Sections 3–4 below).

### Source & Configuration Files Reviewed
| File | Assessment | Production Hardening Gaps (Deferred Beyond PoC) |
|---|---|---|
| [`poc/smoke-test.mjs`](../poc/smoke-test.mjs) | Clean, minimal SDK v17.5.0 compatibility check (`StrKey`, `Address`, `XDR`, native XLM SAC). | None for PoC scope. |
| [`poc/lib/wflow-poc.mjs`](../poc/lib/wflow-poc.mjs) | Solid `BigInt`-strict `u64` validation, 4-topic SAC filter (`"**"`), contract allowlist check, polymorphic `ScMap`/bare-`i128` decoder, fail-closed `oldestLedger` check, client-side `endLedger` stop. | Before production: (1) reject `amount <= 0n` and self-transfers (`from === expectedBaseContractId`); (2) validate `topic[3]` asset descriptor when watching multiple SACs; (3) replace in-memory `DepositIngestionState` with ACID PostgreSQL (`UNIQUE(event_id)` + atomic checkpoint); (4) on multi-RPC provider failover, resume from `startLedger = lastLedger` instead of reusing an opaque cursor from another RPC node. |
| [`poc/poc.test.mjs`](../poc/poc.test.mjs) | 6/6 tests passing covering official SAC IDs, `u64 > 2^53` round-trips, unsafe JS `Number` rejection, filter shape, `ScMap` vs bare `i128`, spoofed contract rejection, duplicates, cursor recovery, `endLedger`, and retention guard. | Add negative tests in Phase 2/3 for `amount <= 0n`, `from === to`, and cross-provider cursor failover. |
| [`poc/run-testnet-poc.mjs`](../poc/run-testnet-poc.mjs) | Reproducible zero-Rust Testnet runner; disposable Friendbot keypair strictly in memory; asserts `Memo.none()` on all 3 transfers; verifies live balance delta and 4-pass duplicate/cursor recovery. | Hardcoded base fee `'100000'` is fine for Testnet PoC; production settlement needs dynamic fee estimation and retry/bump logic. |
| [`package.json`](../package.json), [`.nvmrc`](../.nvmrc), [`.gitignore`](../.gitignore) | Sole dependency `@stellar/stellar-sdk@17.5.0`; Node 24 LTS pinned via `.nvmrc` (`24`) and `engines.node` (`^24.0.0`); secret/key/env ignore rules in place. | None. |

---

## 2. Independent Verification of All Recorded Evidence

Every artifact in [`docs/POC-RESULTS.md`](POC-RESULTS.md) was cross-verified via two independent checks:
1. **Saved raw RPC execution log comparison** (automated assertion script comparing all 15 identifiers + cryptographic `W`-address recomputation + stroop arithmetic -> **15/15 exact matches**).
2. **Live read-only re-query of `https://soroban-testnet.stellar.org`** (`getLedgerEntries`, `getTransaction` for all 4 tx hashes, and `simulateTransaction` on `XLM_SAC.balance(CA7...)`).

| Artifact | Recorded in `docs/POC-RESULTS.md` | Saved Log Match | Live Testnet RPC Verification |
|---|---|---|---|
| **Base `C`-address** | `CA7STSFPR7LPBXD4ZFYUB7SMJFPC4DSQQKM3QZJB6IQ7CQPW6DKXNK4V` | Match | `getLedgerEntries(ContractInstance)` -> **`executable: "stellar_asset"`** |
| **Deploy Tx (`createStellarAssetContract`)** | `ebbfe1c26760c9ff0aed7182c52521bbad56e17c21b0d71a59714f608113ed6e` (ledger `6259800`) | Match | `getTransaction` -> `status: SUCCESS`, `ledger: 6259800` |
| **Tx 1 (`W`-address Customer `9007199254740993`)** | `a1db06c3d3bedc4f7d5ba6c7d2caba986e5aaea36185d018f24070d1fa885a6e` (ledger `6259803`) | Match | `getTransaction` -> `status: SUCCESS`, `ledger: 6259803` |
| **Tx 1 `W`-address & Event ID** | `WA7STSFPR7LPBXD4ZFYUB7SMJFPC4DSQQKM3QZJB6IQ7CQPW6DKXMABAAAAAAAAAAHJ62` / `0026885649164509184-0000000000` | Match | Re-derived via `encodeWAddress(CA7..., 9007199254740993n)` -> exact match |
| **Tx 2 (`W`-address Customer `9007199254740994`)** | `10b08c109cdc83f901c238ff4343715feb95f9c4e8917122f43c765738f02eef` (ledger `6259804`) | Match | `getTransaction` -> `status: SUCCESS`, `ledger: 6259804` |
| **Tx 2 `W`-address & Event ID** | `WA7STSFPR7LPBXD4ZFYUB7SMJFPC4DSQQKM3QZJB6IQ7CQPW6DKXMABAAAAAAAAAAKYN2` / `0026885653459427328-0000000000` | Match | Re-derived via `encodeWAddress(CA7..., 9007199254740994n)` -> exact match |
| **Tx 3 (Control plain `C`-address)** | `4d380152259bb830e1b8c04b029346d161237b34c8e473ac26c725f6398f7cef` (ledger `6259805`) | Match | `getTransaction` -> `status: SUCCESS`, `ledger: 6259805` |
| **Tx 3 Event ID** | `0026885657754382336-0000000000` (`to_muxed_id: null`) | Match | Confirmed from saved RPC log |
| **XLM SAC Balance of `CA7...`** | `0` -> `17,000,000` stroops (`+1.7 XLM`) | Match | Live `XLM_SAC.balance(CA7...)` -> **`17000000`** |
| **Saved Recovery Cursor** | `0026885649164509184-0000000000` | Match | Confirmed from saved RPC log (`uniqueDepositsAccepted: 3`, `totalDuplicatesSuppressed: 4`) |

---

## 3. What `Operation.createStellarAssetContract` Created & Why It Worked for the PoC

### Exact On-Chain Mechanism
`Operation.createStellarAssetContract({ asset: new Asset('WFLOWPOC', 'GDA3ZMSFUIEYYQEJF44SXBRC7D4HSFNNCEWJ5Z2CJ3HN24EHOFU7SA27') })` executed a native Soroban `InvokeHostFunction` (`HOST_FUNCTION_TYPE_CREATE_CONTRACT`) with:
- **Preimage:** `CONTRACT_ID_PREIMAGE_FROM_ASSET` (`WFLOWPOC:GDA3ZMSFUIEYYQEJF44SXBRC7D4HSFNNCEWJ5Z2CJ3HN24EHOFU7SA27` + Testnet network ID hash).
- **Executable:** `CONTRACT_EXECUTABLE_STELLAR_ASSET` — verified directly on-chain via `getLedgerEntries` (`executable: "stellar_asset"`).
- **Resulting Ledger Entry:** A real, on-chain Soroban contract instance at `CA7STSFPR7LPBXD4ZFYUB7SMJFPC4DSQQKM3QZJB6IQ7CQPW6DKXNK4V` backed by Stellar Core's built-in native Stellar Asset Contract runtime (zero custom Wasm deployed).

### Why `CA7...` Was Suitable Strictly as a PoC Base `C`-Address
For Option A (isolated zero-Rust CAP-84 deposit-identification PoC), `CA7...` was suitable **only** because:
1. It is a genuine, reproducible, on-chain `SCAddress::Contract` (`C...`) deployed natively via `@stellar/stellar-sdk` with zero Rust/Wasm toolchain dependencies.
2. CAP-84 `W`-addresses wrap **any** 32-byte contract ID (`SC_ADDRESS_TYPE_MUXED_CONTRACT`), and native XLM SAC `transfer(from, to: W..., amount)` credits `DataKey::Balance(Contract(CA7...))` inside the **native XLM SAC's own storage** without invoking any method on `CA7...`.
3. This allowed end-to-end verification of `W`-address encoding, `Memo.none()` SAC transfers, 4-topic `transfer` events, `to_muxed_id` extraction, balance deltas, duplicate suppression, and RPC cursor recovery on live Testnet.

---

## 4. Contract Type Classification (Critical Distinction)

| Question | Verified Classification |
|---|---|
| **Contract type of `CA7STSFPR7LPBXD4ZFYUB7SMJFPC4DSQQKM3QZJB6IQ7CQPW6DKXNK4V`** | **Built-in Token SAC (`CONTRACT_EXECUTABLE_STELLAR_ASSET`)** wrapping `WFLOWPOC:GDA3ZMSF...`. |
| **Is it a custom application contract?** | **No.** It executes Stellar Core's built-in SAC runtime, not custom Wasm. |
| **Is it a secure vault?** | **NO — unequivocally NOT a vault.** It implements zero vault, treasury, or withdrawal logic. |
| **Can the `1.7 XLM` deposited to `CA7...` be swept/withdrawn?** | **NO.** A token SAC only exposes SEP-41/SAC token functions for *its own* wrapped asset (`WFLOWPOC`); it has no function that can call `XLM_SAC.transfer(from: CA7..., to: treasury, amount)` with `CA7...` authorizing `from`. The `1.7 XLM` of disposable Friendbot Testnet XLM is **permanently locked/non-sweepable**. |

**Takeaway:** Using a token SAC as the base `C`-address was an intentional, zero-Rust PoC vehicle for disposable Testnet funds. **It must NEVER be used in staging or production.**

---

## 5. Phase 2 Architecture: Deploying a Genuine Sweepable Soroban Vault

To turn W-Flow from deposit identification into secure settlement infrastructure, Phase 2 will deploy a dedicated, minimal, custom Soroban smart contract (`WFlowVault`) written in Rust:

### 5.1 Toolchain Prerequisites (Phase 2 Only)
- Rust `1.84+` with `wasm32v1-none` target
- `soroban-sdk = "30.0.0"` (Protocol 30)
- `stellar-cli >= 30.0.0` (required to compile `soroban-sdk v30` Wasm)

### 5.2 Core Vault Contract Capabilities
1. **Immutable / Governed Initialization (`__constructor`):**
   - Binds `admin` / `authority` (multi-sig account or smart-account signer), `allowed_tokens` (explicit SAC contract IDs like XLM/USDC), `allowed_destinations` (treasury settlement addresses), optional per-sweep / rolling-window caps, and `paused` flag.
2. **Receiving SAC Deposits via `W`-Addresses:**
   - External payers still send standard SAC `transfer(from, to: W_ADDR, amount)` targeting `W`-addresses derived from the vault's base `C...` contract ID.
   - No deposit entrypoint or receiver hook is required; the native/issued SAC credits `DataKey::Balance(Contract(VAULT_C))` and emits `to_muxed_id`.
   - **CAP-84 storage rule:** The vault contract never uses `MuxedAddress`/`W...` in storage keys; per-customer virtual balances live in W-Flow's off-chain ACID ledger reconciled against on-chain `SAC.balance(VAULT_C)`.
3. **Authorized Sweeps (`sweep(env, token_sac, destination, amount)`):**
   - Enforces `!paused`, `amount > 0`, `token_sac` in `allowed_tokens`, `destination` in `allowed_destinations`, and rate/cap limits.
   - Calls `authority.require_auth()` (multi-sig or hardware-backed treasury key; optional future CAP-87 ML-DSA post-quantum verifier upgrade path).
   - Executes `token::Client::new(&env, &token_sac).transfer(&env.current_contract_address(), &destination, &amount)`. Because the vault contract itself is executing, Soroban natively authorizes `from = VAULT_C` to transfer its pooled SAC balance out to `destination`.
   - Emits an explicit `sweep` contract event for end-to-end audit reconciliation (`deposits_in - sweeps_out == on_chain_vault_balance`).
4. **Mandatory Pre-Issuance On-Chain Verification Gate:**
   - Before W-Flow's API ever derives or publishes a `W`-address for a vault `C...`:
     1. Query `getLedgerEntries` on `VAULT_C` and assert `ContractInstance.executable` is **`Wasm`** (explicitly rejecting `stellar_asset` or missing entries!).
     2. Assert the deployed `wasm_hash` matches the exact pinned, audited release SHA-256 hash.
     3. Verify `VAULT_C` responds to a read-only metadata/config query matching expected network, admin, and treasury allowlist.
     4. On Testnet/staging, execute an automated round-trip smoke test: `W`-address deposit -> RPC event detection -> authorized `sweep` back to treasury -> confirm vault balance returns to `0`.

---

## 6. Security Risk Review (Focus: Undeployed & Non-Sweepable Contract Stranding)

| Risk | Severity | Verified Evidence / Mechanism | Required Control in W-Flow |
|---|---|---|---|
| **Accidental Deposit to Undeployed `C`-Address** | **Critical** | **Empirically proven in PoC:** `XLM_SAC.transfer` simulation to undeployed `CCKBT5...` (`WCKBT5...`) succeeded (`simulationSucceeded: true`). SAC does not check contract existence; funds are permanently stranded unless the exact deploy preimage is controlled. | Hard pre-issuance gate requiring on-chain `getLedgerEntries` proof that `BASE_C` exists before generating any `W`-address. Never derive `W`-addresses from unverified/offline contract hashes. |
| **Accidental Deposit to Non-Sweepable Deployed Contract** | **Critical** | **Directly demonstrated by PoC `CA7...`:** Even a *deployed* `C...` contract (such as a token SAC, oracle, DEX pool, or bricked contract) accepts SAC transfers and permanently locks funds if it lacks an authorized `sweep` calling `token.transfer(current_contract_address, ...)`. | Verify `ContractInstance.executable === Wasm` **and** pin exact audited `wasm_hash` + run live sweep capability verification before activating any `BASE_C` in config/DB. |
| **Wrong-Network / Misconfigured `BASE_C`** | **Critical** | StrKey `C...` and `W...` encodings do not carry a network byte; using a Testnet `C...` on Mainnet (or vice versa) targets an undeployed/foreign address on the other network. | Bind `(network_passphrase, base_c, expected_wasm_hash, allowed_sac_ids)` as a signed startup config bundle verified against `getNetwork` + `getLedgerEntries` at boot. |
| **Spoofed Transfer Events** | **Critical** | Any contract can emit `["transfer", from, BASE_C, "native"]` with `{ amount, to_muxed_id }`. | Filter and validate `event.contractId` strictly against an explicit SAC allowlist (already implemented in `poc/lib/wflow-poc.mjs`; add `topic[3]` asset validation in Phase 2/3). |
| **Pooled Vault Key Compromise** | **Critical** | All `W`-address deposits pool into one `BASE_C`. | Strict separation between read-only deposit watcher (zero signing keys) and settlement signer; multi-sig + on-chain destination allowlist + rate limits + pause switch in `WFlowVault`. |
| **Unattributed (`bare i128`) or Unknown `to_muxed_id` Deposits** | **High** | Confirmed by Tx 3 (`4d380152...`): transfers to plain `C...` emit bare `i128` (`to_muxed_id: null`). | Never drop or crash on bare `i128` or unknown `to_muxed_id`; route to a quarantine/suspense ledger for manual reconciliation/refund. |
| **`u64` / `i128` Numeric Truncation** | **High** | Confirmed using `9007199254740993n` (`> 2^53 - 1`): JS `Number` corrupts high `u64` customer IDs. | Strictly use `BigInt` in JS/TS and `NUMERIC`/`TEXT` in PostgreSQL; forbid JSON numeric serialization for `customerId` and `amount`. |
| **RPC Retention Expiry & Multi-Provider Cursor Mismatch** | **High** | Testnet RPC retention confirmed at `120,960` ledgers (~7 days). Opaque cursors are not guaranteed portable across RPC providers. | Keep fail-closed `oldestLedger` check + archival backfill path (Galexie/Data Lake); on RPC failover, resume via `startLedger = lastLedger` + `UNIQUE(event_id)` deduplication. |
| **Zero/Negative/Self-Transfer Accounting Noise** | **Medium** | Not yet filtered in PoC decoder. | Enforce `amount > 0n`, separate inflow (`to === BASE_C && from !== BASE_C`) from sweep outflow (`from === BASE_C`), and reconcile `SUM(in) - SUM(out) === SAC.balance(BASE_C)`. |

---

## 7. Git Status & Secret Hygiene Audit

### Current `git status -uall`
- **Already committed in `f8e8fc2 Initial commit`:** `LICENSE`
- **Modified tracked file (unintended whitespace change):**
  - `LICENSE` — `git diff LICENSE` shows a single accidental leading blank line inserted at line 1. **Recommendation:** restore with `git checkout -- LICENSE` before committing so the Apache-2.0 license stays unmodified.
- **Untracked intended project files (not yet committed):**
  - `.gitignore`
  - `.nvmrc`
  - `package.json`
  - `package-lock.json`
  - `docs/FEASIBILITY.md`
  - `docs/POC-RESULTS.md`
  - `docs/POST_POC_REVIEW.md` *(this review)*
  - `poc/lib/wflow-poc.mjs`
  - `poc/poc.test.mjs`
  - `poc/run-testnet-poc.mjs`
  - `poc/smoke-test.mjs`
- **Ignored local artifacts (properly excluded by `.gitignore`):**
  - `node_modules/`

### Secret & Sensitive Artifact Scan Results
Scanned all tracked and untracked workspace files (excluding `.git/` and `node_modules/`):
- **Stellar secret keys (`S[A-Z2-7]{55}`):** `0` matches.
- **PEM / private key headers:** `0` matches.
- **Sensitive filenames (`.env*`, `*.key`, `*.pem`, `*secret*`, `*mnemonic*`, `*seed*`):** `0` matches.
- **Disposable Testnet sender key:** Never persisted to disk or printed anywhere; only the public address `GDA3ZMSFUIEYYQEJF44SXBRC7D4HSFNNCEWJ5Z2CJ3HN24EHOFU7SA27` appears in docs.

---

## 8. Proposed Commit Plan (Not Yet Committed or Pushed)

> **Action taken:** Prepared only — **no `git commit` and no `git push` have been executed**. Waiting for your approval.

### Step 1 — Clean accidental `LICENSE` blank line
(`LICENSE` is already committed in `f8e8fc2`; restoring keeps it cleanly included in the repository without spurious whitespace noise.)
```powershell
git checkout -- LICENSE
```

### Step 2 — Stage intended files
```powershell
git add .gitignore .nvmrc package.json package-lock.json docs/FEASIBILITY.md docs/POC-RESULTS.md docs/POST_POC_REVIEW.md poc/smoke-test.mjs poc/lib/wflow-poc.mjs poc/poc.test.mjs poc/run-testnet-poc.mjs
```

### Step 3 — Proposed Commit Message
```text
feat(poc): complete Protocol 30 / CAP-84 W-address Testnet PoC and post-PoC review

- Add Protocol 30 / CAP-84 feasibility audit (docs/FEASIBILITY.md)
- Add isolated zero-Rust Node.js PoC with @stellar/stellar-sdk@17.5.0
  verifying W-address derivation, real Testnet XLM SAC transfers (Memo.none()),
  4-topic getEvents to_muxed_id decoding, duplicate suppression, and cursor recovery
- Add unit tests (poc/poc.test.mjs) and SDK compatibility smoke test (poc/smoke-test.mjs)
- Pin reproducible runtime to Node.js 24 LTS via .nvmrc and package.json engines
- Add .gitignore protections for secrets, keys, env files, and node_modules
- Record real Testnet transaction/event evidence (docs/POC-RESULTS.md)
  and post-PoC engineering review (docs/POST_POC_REVIEW.md)
```

*(Note: `LICENSE` remains cleanly committed from `f8e8fc2` alongside all files above. `git push` will not be run unless you explicitly approve.)*
