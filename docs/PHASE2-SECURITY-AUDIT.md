# W-Flow Phase 2 Independent Security & Correctness Audit

**Date:** 2026-12-15  
**Audit Scope:** Complete Phase 2 `WFlowVault` v1 Rust contract (`contracts/wflow-vault/src/{lib.rs,storage.rs,types.rs}`), workspace/toolchain configuration (`Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`), Testnet verification script (`poc/verify-vault-testnet.mjs`), and off-chain PoC utilities (`poc/lib/wflow-poc.mjs`).  
**Audit Verdict:** **CONDITIONAL PASS** — Core custody, immutability, authorization separation, monotonic nonce, and allowlist bounds in `WFlowVault` have **0 Critical** issues, but **1 High** issue (`F-1` in the activation gate script) plus **5 Medium** and **3 Low** issues (including `cargo fmt --check` failure and authorization test blind spots) must be resolved before committing Phase 2.  
**Important Disclaimer:** This is an internal engineering audit of a Testnet prototype. **`WFlowVault` is NOT production-ready and has NOT undergone a third-party external security audit.**

---

## 1. Test & Check Execution Results (Pre-Hardening Baseline)

| Check / Command | Exit Code | Result |
|---|---:|---|
| `cargo fmt --all -- --check` | **`1`** | **FAILED** — 4 formatting diffs (`lib.rs`, `storage.rs`, `types.rs`) |
| `cargo clippy --all-targets --offline` | `0` | **PASSED with 5 warnings** (all 5 in `lib.rs` `#[cfg(test)]`; 0 warnings in non-test contract code) |
| `cargo test --offline` | `0` | **PASSED** — `6 passed; 0 failed; 0 ignored` |
| `stellar contract build` + SHA-256 check | `0` | **PASSED** — `15,626` bytes, 22 exports (no upgrade fn), bit-for-bit reproducible: `415d513fe0dc45df93ed41c7bdadde3123638bbc311300d6d8be7e22281452c3` |
| `npm run poc:smoke` | `0` | **PASSED** — `SMOKE TEST PASSED` |
| `npm test` | `0` | **PASSED** — `6 pass, 0 fail` |

**Test Confirmation:** Functional Rust tests (`6/6`), Node unit tests (`6/6`), SDK smoke test, and reproducible local Wasm build passed; **`cargo fmt --check` failed** and `cargo clippy` produced 5 test warnings.

---

## 2. Critical & High-Severity Issues

- **Critical Issues:** **0**
- **High Issues:** **1**

### F-1 — [High] Tautological Wasm Hash Check in Activation Gate Script
- **File & Function:** `poc/verify-vault-testnet.mjs` (`main`, lines 142–144 and 276–285)
- **What is wrong & why it matters:** `expectedWasmHashHex` is computed dynamically at runtime from the same local `target/wasm32v1-none/release/wflow_vault.wasm` file that line 185 uploads, then asserted equal to the on-chain hash. Local tampering or wrong-artifact builds would still pass the gate.
- **Evidence:** `const expectedWasmHashHex = crypto.createHash('sha256').update(wasmBytes).digest('hex');` compared against `onChainWasmHashHex` from the same run.
- **Recommended correction:** Pin the expected SHA-256 hash in a committed release manifest (`contracts/wflow-vault/wasm-manifest.json`) or explicit CLI parameter, and assert `localWasmHash === manifestHash === onChainWasmHash`.

---

## 3. Medium, Low & Informational Findings

### F-2 — [Medium] Missing Unmocked `pause` Auth Test & Untested Governance Entrypoints
- **File & Function:** `contracts/wflow-vault/src/lib.rs` (`set_sweeper`, `set_pauser`, `pause`, `propose_admin`, `set_token_config`, `remove_token`, `mod test`)
- **What is wrong & why it matters:** `pause` has no unmocked test with `caller = pauser` or `caller = admin` (removing `caller.require_auth()` at line 129 would not fail any existing test); `set_sweeper` and `set_pauser` have 0% test coverage; `propose_admin`, `set_token_config`, and `remove_token` lack negative auth tests.
- **Recommended correction:** Add unmocked and wrong-signer negative auth tests for every privileged entrypoint plus positive role-rotation tests for `set_sweeper` and `set_pauser`.

### F-3 — [Medium] Testnet Verification Script Omits Live Unauthorized-Signer Test & `wflow_sweep` Event Payload Decoding
- **File & Function:** `poc/verify-vault-testnet.mjs` (`main`, lines 433–484; `simulateSweepExpectFail`)
- **What is wrong & why it matters:** Negative checks only run `simulateTransaction` (which does not verify signatures), never testing a live unauthorized-signer transaction on Testnet; `wflow_sweep` event verification only checks `events.length >= 1` without decoding `token`, `destination`, `sweep_id`, `amount`, or `nonce`.
- **Recommended correction:** Decode and assert all `wflow_sweep` event fields, and submit a real Testnet `sweep` transaction signed by an unauthorized keypair to verify on-chain auth rejection.

### F-4 — [Medium] Persistent Storage TTL Management & Archival/Restoration Untested
- **File & Function:** `contracts/wflow-vault/src/storage.rs` (`extend_persistent_key`, lines 15–20, 184–247), `contracts/wflow-vault/src/lib.rs` (`bump_instance`, lines 29–31)
- **What is wrong & why it matters:** Persistent accounting entries (`TotalSwept`, `TotalRescued`) and `UsedSweepId` have no permissionless TTL-bump helper and no archival/TTL-advancement test coverage. (Monotonic instance-stored `SweepNonce` still blocks historical replays.)
- **Recommended correction:** Add permissionless `bump_token_accounting(token)` and `bump_sweep_record(sweep_id)` helpers plus ledger-advancement tests verifying TTL extension and replay resistance.

### F-5 — [Medium] Floating Rust Toolchain & Caret SDK Constraint Risk Wasm Reproducibility
- **File & Function:** `rust-toolchain.toml` (`channel = "stable"`), `Cargo.toml` (`soroban-sdk = "30.0.0"`)
- **What is wrong & why it matters:** Future `rustc` releases or semver-compatible `soroban-sdk` updates will change the compiled Wasm hash, breaking cross-machine Wasm-hash verification.
- **Recommended correction:** Pin `channel = "1.100.1"` in `rust-toolchain.toml` and `soroban-sdk = "=30.0.0"` in `Cargo.toml`.

### F-6 — [Medium] Off-Chain PoC Watcher Incomplete vs. Expanded Accounting Spec
- **File & Function:** `poc/lib/wflow-poc.mjs` (`decodeSacTransferEvent`, `DepositIngestionState`)
- **What is wrong & why it matters:** Does not yet reject `amount <= 0n`, self-transfers (`from === to`), mismatched `topic[3]` asset descriptors, or ingest non-`transfer` unified CAP-67 credits (`mint`). (Deferred to Phase 3 persistent indexer.)

### F-7 — [Low] `cargo fmt --check` Fails & `cargo clippy` Emits 5 Test Warnings
- **File & Function:** `contracts/wflow-vault/src/{lib.rs,storage.rs,types.rs}`
- **What is wrong & why it matters:** 4 formatting diffs and 5 clippy warnings in tests (`bool_assert_comparison`, `identity_op`).
- **Recommended correction:** Run `cargo fmt --all` and fix all 5 clippy warnings.

### F-8 — [Low] Missing Governance Events, Self-Address Role Guards & `rescue_token` Self-Token Guard
- **File & Function:** `contracts/wflow-vault/src/lib.rs` (`__constructor`, `set_sweeper`, `set_pauser`, `propose_admin`, `rescue_token`, governance setters)
- **What is wrong & why it matters:** Role/allowlist changes emit no contract events; `__constructor`, `set_sweeper`, `set_pauser`, and `propose_admin` do not reject `env.current_contract_address()` as a role address; `rescue_token` does not explicitly reject `token == env.current_contract_address()`.
- **Recommended correction:** Add self-address guards to `__constructor`, `set_sweeper`, `set_pauser`, `propose_admin`, and `rescue_token`; consider governance events in Phase 3.

### F-9 — [Low] Outflow Accounting Assumes Exact-Transfer SAC Semantics
- **File & Function:** `contracts/wflow-vault/src/lib.rs` (`sweep`, `rescue_token`)
- **What is wrong & why it matters:** `TotalSwept`/`TotalRescued` record requested `amount` rather than verifying `balance_before - balance_after == amount`. Exact for canonical SACs; risky only if fee-on-transfer custom SEP-41 tokens are ever used.

### F-10 — [Informational] Unused `AlreadyInitialized` Error, Global Nonce Serialization & Fixed-Window 2× Burst
- **File & Function:** `contracts/wflow-vault/src/types.rs:21`, `contracts/wflow-vault/src/lib.rs:197, 207, 282`
- **Details:** `VaultError::AlreadyInitialized` is unused (`__constructor` is single-use at host level); shared `SweepNonce` requires serialized off-chain nonce allocation; fixed ledger window permits up to `2 × window_limit` across a bucket boundary.

---

## 4. Commit Readiness Assessment (Pre-Hardening)
**CONDITIONAL PASS — Not recommended to commit without addressing F-1, F-2, F-3, F-4, F-5, F-7, and the self-address guards from F-8 first.**
