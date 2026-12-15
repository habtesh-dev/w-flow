# W-Flow Phase 2 Pre-Commit Hardening & Live Testnet Verification Report

**Executed At:** `2026-12-15T20:12:27.614Z`  
**Network:** Stellar Testnet (`Test SDF Network ; September 2015`) — Protocol 30 ("Bell")  
**Stellar RPC Endpoint:** `https://soroban-testnet.stellar.org` (`healthy`, `latestLedger: 6268351`, `oldestLedger: 6147392`, `ledgerRetentionWindow: 120960`)  
**Scope:** Pre-commit hardening pass fixing **F-1, F-2, F-3, F-4, F-5, F-7**, and the **critical self-address guards from F-8** ([`docs/PHASE2-SECURITY-AUDIT.md`](PHASE2-SECURITY-AUDIT.md)), followed by complete live Testnet verification of the hardened Wasm (`528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`) and a dedicated `UsedSweepId` archival/restoration audit.  
**Git Status:** No commit or push executed.

---

## 1. Summary of Applied Hardening Fixes

| Audit ID | Severity | Status | Verified Resolution |
|---|---|---|---|
| **F-1** | **High** | **FIXED & LIVE VERIFIED** | Added committed [`contracts/wflow-vault/wasm-manifest.json`](../contracts/wflow-vault/wasm-manifest.json) pinning exact `expectedWasmSha256` (`528dde1e...7ef63003`) and `expectedWasmSizeBytes` (`16524`). [`poc/verify-vault-testnet.mjs`](../poc/verify-vault-testnet.mjs) asserts `localWasmHash === pinnedManifestHash === onChainWasmHash` (`primaryGateAllThreeMatch: true`). |
| **F-2** | **Medium** | **FIXED & VERIFIED** | Expanded [`contracts/wflow-vault/src/lib.rs`](../contracts/wflow-vault/src/lib.rs) tests from 6 to **9** (zero `mock_all_auths`): added unmocked & wrong-signer auth tests for `pause(&pauser)`, `pause(&admin)`, `set_sweeper`, `set_pauser`, `propose_admin`, `set_token_config`, `remove_token`, `unpause`, and `rescue_token`, plus `stage_f2_role_rotation_revokes_previous_sweeper_and_pauser`. |
| **F-3** | **Medium** | **FIXED & LIVE VERIFIED** | Verified live on Testnet: (a) unauthorized `sweep` signed only by `depositorKp` (omitting `sweeperKp`) **FAILED ON-CHAIN** (tx `168e2439...76dab06`, ledger `6268375`) leaving `sweep_nonce == 0` and `vault_balance == 25,000,000`; (b) decoded and asserted every field of the emitted `wflow_sweep` event (`eventName`, `token`, `destination`, `sweepIdHex`, `amount`, `nonce`, `ledger`, `txHash`). |
| **F-4** | **Medium** | **FIXED & VERIFIED** | Added permissionless `bump_token_accounting(token)` and `bump_sweep_record(sweep_id) -> bool` in [`lib.rs`](../contracts/wflow-vault/src/lib.rs) and [`storage.rs`](../contracts/wflow-vault/src/storage.rs); verified locally in `stage_f5_persistent_ttl_bumps_and_ledger_advancement_replay_safety` and live on Testnet (`bumpSweepRecordConfirmed: true`). See Section 5 for full archival/restoration audit. |
| **F-5** | **Medium** | **REPO PINNED** *(see Section 6)* | Pinned [`rust-toolchain.toml`](../rust-toolchain.toml) (`channel = "1.100.1"`, `profile = "minimal"`, `components = ["rustfmt", "clippy"]`, `targets = ["wasm32v1-none"]`) and [`Cargo.toml`](../Cargo.toml) (`soroban-sdk = "=30.0.0"`). |
| **F-7** | **Low** | **FIXED & VERIFIED** | `cargo fmt --all -- --check` exits `0`; `cargo clippy --all-targets --locked --offline -- -D warnings` exits `0` (zero lint warnings). |
| **F-8 (Guards)** | **Low (Critical Guards)** | **FIXED & VERIFIED** | Added `VaultError::SelfRoleNotAllowed = 19` in [`types.rs`](../contracts/wflow-vault/src/types.rs). Enforced `addr != env.current_contract_address()` in `__constructor`, `set_sweeper`, `set_pauser`, and `propose_admin`, and `token != vault_addr` (`InvalidConfig`) in `rescue_token`, all unit-tested. |

---

## 2. Hardened Release Wasm Artifact & Identity Proof

| Property | Verified Value |
|---|---|
| **Release Wasm File** | `target/wasm32v1-none/release/wflow_vault.wasm` (`16,524` bytes optimized via `stellar 30.0.1`, `rustc 1.100.1`) |
| **Pinned Manifest SHA-256** | `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003` |
| **Local Build SHA-256 (×2 deterministic)** | `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003` (`deterministic=True`) |
| **On-Chain `ContractInstance` Wasm Hash** | `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003` (**EXACT 3-WAY MATCH**) |
| **Deployed Hardened `WFlowVault` `C`-Address** | `CABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34HS3K` |
| **Exported Functions** | `24` (zero upgrade / `update_current_contract_wasm` entrypoint) |
| **Supplementary `vault_info()` Check** | `protocol_tag = WFLOWVLT`, `version = 1`, Testnet `network_id`, `paused = false`, `max_allowed_tokens = 16`, `max_allowed_destinations = 16` |

---

## 3. Live Stellar Testnet Execution Evidence (Hardened Wasm `528dde1e...7ef63003`)

All 5 Testnet accounts were disposable in-memory Friendbot accounts (`admin`: `GBC5YZ2S...EVQYJQ`, `sweeper`: `GCYJU2GV...RRNAOF`, `pauser`: `GBCSKP35...NWAB3G`, `treasury`: `GDY6CMIC...PZ6VJ`, `depositor`: `GCW75PVN...QES4AA`). Zero secret keys were printed or saved.

### Transactions & Events
| Step | Action | Ledger | Transaction Hash & Stellar Expert Link | Verified Outcome |
|---|---|---:|---|---|
| **1** | Upload `wflow_vault.wasm` | `6268367` | [`edcb0749ab26eeeb9d270b476158f60f8bde8d11ec65f1bb8ddfc697106730c2`](https://stellar.expert/explorer/testnet/tx/edcb0749ab26eeeb9d270b476158f60f8bde8d11ec65f1bb8ddfc697106730c2) | `SUCCESS` (`16,524` bytes, `528dde1e...7ef63003`) |
| **2** | Deploy `WFlowVault` (`__constructor`) | `6268369` | [`e9c7749c1411701521d038222eacd855ccf34097bad761b17e638c68790b27b2`](https://stellar.expert/explorer/testnet/tx/e9c7749c1411701521d038222eacd855ccf34097bad761b17e638c68790b27b2) | `SUCCESS` (`CABMEM3P...ED34HS3K`) |
| **3** | Admin `set_token_config` (XLM SAC) | `6268370` | [`20b282b3c1649da64c3dadc9f36a3142d739dc176c8ac608d45bf4b044e3f72b`](https://stellar.expert/explorer/testnet/tx/20b282b3c1649da64c3dadc9f36a3142d739dc176c8ac608d45bf4b044e3f72b) | `SUCCESS` (`CDLZ...GCYSC` allowlisted) |
| **4** | Admin `set_destination` (Treasury) | `6268371` | [`1f6d40bc239d69fc3dfb852b12b48a167f4416b4f6b318db7421ca5804cbfa70`](https://stellar.expert/explorer/testnet/tx/1f6d40bc239d69fc3dfb852b12b48a167f4416b4f6b318db7421ca5804cbfa70) | `SUCCESS` (`GDY6...PZ6VJ` allowlisted) |
| **5** | **`W`-Address Deposit (`Memo.none()`)** | `6268373` | [`6cbcb04832698897e0ea69fcf250c6289bf61574d835648d6d7cbf0edea52672`](https://stellar.expert/explorer/testnet/tx/6cbcb04832698897e0ea69fcf250c6289bf61574d835648d6d7cbf0edea52672) | `SUCCESS` — `25,000,000` stroops (`2.5 XLM`) to `WABMEM3PLRRPYKV2H56J7FIT5OWVHHTAABTILZRLIPEHWUISED34GABAAAAAAAAAA5AKU`<br>RPC Event: `0026922457034178560-0000000000` \| Decoded `to_muxed_id`: **`9007199254740999`** (exact match) |
| **6** | **Live Unauthorized-Signer Sweep** | `6268375` | [`168e24391e23556f1a1b21689cf8d0aed671ad93ad2084f006fdea5af76dab06`](https://stellar.expert/explorer/testnet/tx/168e24391e23556f1a1b21689cf8d0aed671ad93ad2084f006fdea5af76dab06) | **`FAILED` ON-CHAIN** (signed only by `depositorKp`, missing `sweeperKp`). Verified `sweep_nonce == 0` and `vault_balance == 25,000,000` unchanged. |
| **7** | **Authorized `sweep()` by Sweeper** | `6268377` | [`c5b701a265a9b636f7a07c8ef270451c7cd10d8f7b99002cf7943ff3c6b08cad`](https://stellar.expert/explorer/testnet/tx/c5b701a265a9b636f7a07c8ef270451c7cd10d8f7b99002cf7943ff3c6b08cad) | `SUCCESS` — `25,000,000` stroops -> Treasury (`GDY6...PZ6VJ`)<br>Decoded `wflow_sweep` Event `0026922474214150144-0000000001`: `eventName=wflow_sweep`, `token=CDLZ...GCYSC`, `destination=GDY6...PZ6VJ`, `sweep_id=3ed62ba5...bfb455cf`, `amount=25000000`, `nonce=0`, `ledger=6268377` |

### Verified Balances & Replay/Negative Checks
- **Treasury XLM SAC Balance:** `100,000,000,000` -> `100,025,000,000` stroops (**`+25,000,000` stroops = `+2.5 XLM` exact**)
- **Vault XLM SAC Balance:** `0` -> `25,000,000` -> **`0`** (`total_swept = 25,000,000`, `total_rescued = 0`, `sweep_nonce = 1`, `bump_sweep_record(sweep_id) = true`)
- **Stale Nonce Replay (`expected_nonce = 0`):** Rejected with **`HostError: Error(Contract, #14)`** (`VaultError::InvalidNonce`)
- **Reused `sweep_id` Replay (`expected_nonce = 1`):** Rejected with **`HostError: Error(Contract, #15)`** (`VaultError::SweepIdAlreadyUsed`)
- **Unallowlisted Destination (`depositor`):** Rejected with **`HostError: Error(Contract, #8)`** (`VaultError::DestinationNotAllowed`)

---

## 4. All Automated Checks Executed & Exact Results

| Check / Command | Exit Code | Actual Result |
|---|---:|---|
| `cargo fmt --all -- --check` | `0` | **PASSED** (0 diffs) |
| `cargo clippy --all-targets --locked --offline -- -D warnings` | `0` | **PASSED** (0 code/lint warnings) |
| `cargo test --locked --offline` | `0` | **PASSED** — **`9 passed; 0 failed; 0 ignored`** (`0.34s`) |
| `stellar contract build` (×2) | `0` | **PASSED** — `16,524` bytes, SHA-256 `528dde1e...7ef63003`, `deterministic=True` |
| `npm run poc:smoke` | `0` | **PASSED** — `SMOKE TEST PASSED` |
| `npm test` | `0` | **PASSED** — **`6 pass, 0 fail`** |
| `node poc/verify-vault-testnet.mjs` (live Testnet) | `0` | **PASSED** (`2m21s`, all assertions including live unauthorized-signer rejection and decoded `wflow_sweep` event) |
| Secret & sensitive artifact scan | `0` | **`SECRET_SCAN_OK`** (`0` secrets, private keys, or `.env` files) |

---

## 5. Dedicated Audit: `UsedSweepId` Archival & Restoration Proof

### Question: Can an expired or archived `UsedSweepId` ever be reused?
**Answer: NO on Stellar Protocol 23–30 Testnet/Mainnet**, guaranteed by two independent layers — with specific test/operational limitations transparently noted below.

### Protocol & Contract Proof (4 Exhaustive Cases)
`DataKey::UsedSweepId(BytesN<32>)` is stored in **`env.storage().persistent()`** ([`storage.rs:190-200`](../contracts/wflow-vault/src/storage.rs#L190-L200)), **never** in `temporary()` storage. Unlike `temporary()` entries (which are permanently deleted upon expiration), expired `persistent()` entries are moved into Stellar's **Hot Archive** and retain their stored value indefinitely under Protocol 23–30:

1. **Case 1 — Replay with historical `expected_nonce < current_nonce`:**
   - `SweepNonce` lives in **instance storage** (which must be live for any contract call to execute).
   - `lib.rs:208` (`sweep`) and `lib.rs:283` (`rescue_token`) check `if expected_nonce != current_nonce { return Err(VaultError::InvalidNonce); }` **before** touching `UsedSweepId`.
   - **Result:** Unconditionally rejected (`#14`), regardless of whether `UsedSweepId` is live or archived.
2. **Case 2 — Reuse of archived `sweep_id` with current `expected_nonce == current_nonce`, WITHOUT restoring the key:**
   - Stellar Core checks the transaction footprint against both the live BucketList and the Hot Archive during pre-execution apply validation.
   - Accessing an archived persistent entry not listed in the transaction's restore list **fails the transaction prior to contract execution**. It is protocol-impossible for `env.storage().persistent().has(&DataKey::UsedSweepId(sweep_id))` to silently return `false` for an archived entry.
   - **Result:** Transaction fails pre-execution; sweep cannot execute.
3. **Case 3 — Reuse of archived `sweep_id` with current `expected_nonce == current_nonce`, WITH Protocol 23+ automatic restoration or `RestoreFootprintOp`:**
   - Stellar Core restores the original archived `SweepRecord` back into live persistent storage **before** invoking `WFlowVault::sweep` / `rescue_token`.
   - Inside contract execution, `storage::has_sweep_id(&env, &sweep_id)` returns **`true`**.
   - **Result:** Immediately reverts with **`VaultError::SweepIdAlreadyUsed` (`#15`)**; sweep cannot execute.
4. **Case 4 — Transaction omits `UsedSweepId(sweep_id)` from its footprint:**
   - Soroban enforces strict footprint access control; calling `has(&UsedSweepId(sweep_id))` traps the host with a footprint violation.
   - **Result:** Transaction traps and reverts; sweep cannot execute.

### Residual Limitations & Safe Recommended Fixes (Transparently Reported)
1. **Local Unit Test Does Not Yet Force Post-Expiration Archival:**
   - `stage_f5_persistent_ttl_bumps_and_ledger_advancement_replay_safety` advances `sequence_number` by `17_280 * 20` ledgers (~20 days), which is shorter than `PERSISTENT_BUMP_TARGET` (`17_280 * 180` = ~180 days) / `env.storage().max_ttl()`. It verifies TTL extension while live, **not** post-TTL expiration archival in the local Soroban host test harness.
   - **Safe fix (Phase 3 / next test pass):** Add a host test advancing `sequence_number` past `live_until_ledger` for a `UsedSweepId` entry to assert the Soroban test host refuses un-restored access rather than returning `false`.
2. **Off-Chain Client Misinterpretation Risk on Archived Reads:**
   - If an off-chain settlement service calls read-only `sweep_record(archived_id)` without restoration and treats an RPC/archival error as "unused", it could allocate a fresh `expected_nonce` with an old `sweep_id` (which the chain will still safely reject with `#15` after auto-restore, but wasting fees and stalling the batch).
   - **Safe fix (Phase 3 settlement worker):** Always derive `sweep_id = sha256(vault_contract_id || expected_nonce || settlement_batch_id)` off-chain, treat `sweep_nonce()` + indexed `wflow_sweep` events as the authoritative reconciliation source, and never interpret an archival/RPC error as "unused".
3. **Future Protocol Evolution Assumption:**
   - Layer 2 relies on Stellar's Hot Archive preserving evicted persistent keys indefinitely (true in Protocol 23–30). Layer 1 (monotonic instance `SweepNonce`) plus `expected_nonce`-bound `sweep_id` derivation ensures replay protection remains airtight even if a future protocol ever introduced post-archive pruning.

---

## 6. Remaining Operational Notes (Not Hidden)

- **`static.rust-lang.org` TLS Reset During Local `1.100.1` Install:** `rust-toolchain.toml` is pinned to `channel = "1.100.1"`, while local Rust commands executed via `$env:RUSTUP_TOOLCHAIN = "stable-x86_64-pc-windows-gnu"` (which is the identical `rustc 1.100.1 (20ddd0171 2026-11-25)` binary already installed locally) because `static.rust-lang.org` reset TLS downloads (`os error 10054`) during the hardening pass.
- **Intentionally Deferred Items:** `F-6` (Phase 3 persistent indexer), non-guard `F-8` (governance events / `cancel_admin_proposal`), `F-9` (fee-on-transfer SEP-41 delta check), and `F-10` (informational).
- **Production Readiness Disclaimer:** `WFlowVault` v1 has passed all Phase 2 local and live Testnet hardening checks, **but remains an unaudited Testnet prototype and is NOT production-ready without an external third-party security audit.**
