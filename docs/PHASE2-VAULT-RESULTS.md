# W-Flow Phase 2 Vault Testnet Verification Results (`WFlowVault` v1)

**Executed At:** `2026-12-15T18:26:31.285Z`  
**Network:** Stellar Testnet (`Test SDF Network ; September 2015`) — Protocol 30 ("Bell")  
**Stellar RPC Endpoint:** `https://soroban-testnet.stellar.org` (`healthy`, `latestLedger: 6267097`, `oldestLedger: 6146138`, `ledgerRetentionWindow: 120960`)  
**Scope:** End-to-end verification of the immutable Rust Soroban `WFlowVault` v1 contract: Tier 1 exact-Wasm-hash Deployment Activation Gate, real CAP-84 `W`-address deposit (`Memo.none()`), customer `u64` attribution via RPC `getEvents`, authorized treasury `sweep()`, exact treasury balance increase, expanded accounting reconciliation, and on-chain replay & allowlist rejection.

---

## 1. Exact Artifact & Contract Identity Proof

| Property | Verified Value |
|---|---|
| **Release Wasm File** | `target/wasm32v1-none/release/wflow_vault.wasm` (`15,626` bytes optimized via `stellar contract build` v30.0.1) |
| **Pinned Release SHA-256 Wasm Hash** | `415d513fe0dc45df93ed41c7bdadde3123638bbc311300d6d8be7e22281452c3` |
| **On-Chain `ContractInstance` Executable** | `contractExecutableWasm` — **`415d513fe0dc45df93ed41c7bdadde3123638bbc311300d6d8be7e22281452c3`** (**EXACT MATCH — PRIMARY IDENTITY PROOF PASSED**) |
| **Deployed `WFlowVault` `C`-Address** | `CBKQAL3UJHQIC23NV72VX5QBBSERBKG7XIRDMA2IJYJQOMVXENAJ5446` |
| **Immutability** | 22 exported functions; **no** upgrade / `update_current_contract_wasm` entrypoint |
| **Supplementary `vault_info()` Check** | `protocol_tag = WFLOWVLT`, `version = 1`, exact Testnet `network_id`, `paused = false`, `token_count = 1`, `destination_count = 1`, `max_allowed_tokens = 16`, `max_allowed_destinations = 16` |
| **Official Testnet Native XLM SAC** | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |

---

## 2. Disposable Testnet Accounts (In-Memory Only, Zero Secrets Persisted)

All five accounts were created in memory via `Keypair.random()` and funded via Testnet Friendbot (`https://friendbot.stellar.org`). No secret keys were logged, saved, or committed.

| Role | Public Key |
|---|---|
| **Admin** | `GCPJMZGIJAV2GTK6IIU6ETZZHX4OXX7QBJB6NEBMJQNJWVJQG4XS5XX3` |
| **Sweeper** | `GCSSF76OE2LKK4DKPZUXUMEZBYHONOPACJMPLO5NUEBE7EXIBRYVOTP4` |
| **Pauser** | `GDHUWR577XQQL5GX5DWT6YCO4I2P4O77EA67VWILH2FVKLDGDVCS6E26` |
| **Treasury (Allowlisted)** | `GAKE2VCZXKO5WKHXJHUEFIC42ROGSAVXKUE6QQQ7TAPHF42GWLL3AS27` |
| **Depositor** | `GCTSQAQRLSWLL4PKXD6WKVR2GI7BTBPAXDAJCV4BSL5IGYV3R4C6MZQP` |

---

## 3. Real Testnet Transactions & Event Evidence

| Step | Action | Ledger | Transaction Hash & Stellar Expert Link | Key Verified Details |
|---|---|---:|---|---|
| **1** | Upload `wflow_vault.wasm` | `6267099` | [`51424b17853bf2d62360db423929de6286a5cdc8a39732ab956aa0fcbd757828`](https://stellar.expert/explorer/testnet/tx/51424b17853bf2d62360db423929de6286a5cdc8a39732ab956aa0fcbd757828) | Wasm hash `415d513f...1452c3` (`15,626` bytes) |
| **2** | Deploy `WFlowVault` (`__constructor`) | `6267100` | [`4b8d3163dba8876d7346904a6f88f3822add15d7190a8d0a73c1b33fa2500c5d`](https://stellar.expert/explorer/testnet/tx/4b8d3163dba8876d7346904a6f88f3822add15d7190a8d0a73c1b33fa2500c5d) | Vault `CBKQAL3UJHQIC23NV72VX5QBBSERBKG7XIRDMA2IJYJQOMVXENAJ5446` |
| **3** | Admin `set_token_config` (XLM SAC) | `6267101` | [`c6f72429e60d076322cd2bb0bb6e16294a03831e60db0aed09b6f999c31e42d6`](https://stellar.expert/explorer/testnet/tx/c6f72429e60d076322cd2bb0bb6e16294a03831e60db0aed09b6f999c31e42d6) | `max_single_sweep = 50M`, fixed `window_ledgers = 17,280`, `window_limit = 100M` |
| **4** | Admin `set_destination` (Treasury) | `6267102` | [`65343c035b5335f9cd409eab10e028db00a8293911e68b1a96c9753595a46a10`](https://stellar.expert/explorer/testnet/tx/65343c035b5335f9cd409eab10e028db00a8293911e68b1a96c9753595a46a10) | Allowlisted `GAKE2VCZXKO5WKHXJHUEFIC42ROGSAVXKUE6QQQ7TAPHF42GWLL3AS27` |
| **5** | **`W`-Address Deposit (`Memo.none()`)** | `6267104` | [`921814d9357e7acadef104e59a67250721fc765e5ad9456b6a493bd58e4d4e30`](https://stellar.expert/explorer/testnet/tx/921814d9357e7acadef104e59a67250721fc765e5ad9456b6a493bd58e4d4e30) | `W`-addr: `WBKQAL3UJHQIC23NV72VX5QBBSERBKG7XIRDMA2IJYJQOMVXENAJ4ABAAAAAAAAAA6ACE`<br>Amount: `25,000,000` stroops (`2.5 XLM`)<br>RPC Event ID: `0026917006720696320-0000000000`<br>Decoded `to_muxed_id`: **`9007199254740999`** (**EXACT MATCH**) |
| **6** | **Authorized `sweep()` by Sweeper** | `6267106` | [`f94b7f6174d8b6fb447777da514be94424a3c188b02f9987a9b47ab11f496f71`](https://stellar.expert/explorer/testnet/tx/f94b7f6174d8b6fb447777da514be94424a3c188b02f9987a9b47ab11f496f71) | `expected_nonce: 0`, `sweep_id: 3ed62ba560e7add733d7a5951315db4ce90ade2285e862e5ca0cba74bfb455cf`<br>Amount: `25,000,000` stroops (`2.5 XLM`) -> Treasury<br>`wflow_sweep` Event ID: `0026917015310630912-0000000001` |

---

## 4. On-Chain Accounting & Balance Verification

| Metric | Verified On-Chain Value (stroops) |
|---|---:|
| `vault_balance(XLM_SAC)` before deposit ($B_0$) | `0` |
| Attributed `W`-address deposit ($D_{\text{attributed}}$) | `25,000,000` (`2.5 XLM`) |
| `vault_balance(XLM_SAC)` after deposit | `25,000,000` |
| `treasury` XLM SAC balance before sweep | `100,000,000,000` |
| `treasury` XLM SAC balance after sweep | `100,025,000,000` |
| **Verified Treasury Delta** | **`+25,000,000`** (`+2.5 XLM`) |
| `vault.total_swept(XLM_SAC)` ($S_{\text{swept}}$) | `25,000,000` |
| `vault.total_rescued(XLM_SAC)` ($R_{\text{rescued}}$) | `0` |
| `vault.sweep_nonce()` after sweep | `1` |
| `vault_balance(XLM_SAC)` after sweep | **`0`** (`0 + 25M - 25M - 0 == 0`) |

---

## 5. On-Chain Replay & Negative Control Verification

Executed live against deployed `CBKQAL3UJHQIC23NV72VX5QBBSERBKG7XIRDMA2IJYJQOMVXENAJ5446` on Stellar Testnet:

| Negative Test | Expected Error | Observed Testnet RPC Result |
|---|---|---|
| Replay with stale `expected_nonce = 0` + reused `sweep_id` | `VaultError::InvalidNonce` (`#14`) | `HostError: Error(Contract, #14)` (**REJECTED**) |
| Replay with current `expected_nonce = 1` + reused `sweep_id` | `VaultError::SweepIdAlreadyUsed` (`#15`) | `HostError: Error(Contract, #15)` (**REJECTED**) |
| Sweep to unallowlisted destination (`depositor`) | `VaultError::DestinationNotAllowed` (`#8`) | `HostError: Error(Contract, #8)` (**REJECTED**) |

---

## 6. Automated Test Suite Summary

- **Rust contract tests (`cargo test --offline`):** **6 / 6 PASSED**, `0` failures, `0` compiler warnings (all authorization tests use exact scoped `MockAuth` with `sub_invokes: &[]` and real `register_stellar_asset_contract_v2` SAC instances — no `mock_all_auths`).
- **Node.js PoC unit tests (`npm test`):** **6 / 6 PASSED**, `0` failures.
- **Live Testnet verification (`npm run vault:verify-testnet`):** **PASSED** (exit code `0`, `1m1s`).
