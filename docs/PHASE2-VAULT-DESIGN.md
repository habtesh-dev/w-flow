# W-Flow Phase 2 Vault Design Specification (`WFlowVault` v1)

**Date:** 2026-12-15  
**Target Protocol:** Stellar Protocol 30 ("Bell") / CAP-0084 (`W`-addresses)  
**Contract Immutability:** **Strictly immutable v1** (no `update_current_contract_wasm` / upgrade entrypoint)  
**Scope:** Genuine Rust Soroban vault contract capable of passively receiving CAP-84 `W`-address SAC transfers and securely authorizing bounded treasury sweeps and emergency recoveries. Dashboard and extra application features are explicitly out of scope for Phase 2.

---

## 1. Recorded Verified Toolchain & Runtime Versions

| Tool / Package | Verified Exact Version | Notes |
|---|---|---|
| **`rustc`** | `rustc 1.100.1 (20ddd0171 2026-11-25)` | Host: `x86_64-pc-windows-gnu` (bundled MinGW linker; no Visual Studio C++ Build Tools required) |
| **`cargo`** | `cargo 1.100.1 (3acc79c0c 2026-11-05)` | Matches `rustc 1.100.1` |
| **`rustup`** | `rustup 1.29.3 (edbc831ce 2026-11-02)` | Installed targets: `wasm32v1-none`, `x86_64-pc-windows-gnu` |
| **`stellar-cli`** | `stellar 30.0.1 (f2a7b74175c34585f3b30a1abf42a2d41cbcc390)` | `stellar-xdr 30.0.0 (3c2aa43d2ab54d429ae44aa5143d805bf5dba7e2)` |
| **Windows VC++ Runtime** | `Microsoft.VCRedist.2015+.x64 14.52.37029.0` | Upgraded from 2019 `MSVCP140.dll 14.22.27821.0` to resolve `0xc0000005` startup crash in `stellar.exe` |
| **`soroban-sdk`** | `30.0.0` | Protocol 30 contract SDK (`rust-version = "1.84"`) |
| **Node.js / npm** | `v25.9.0` / `11.12.1` (reproducible target pinned to Node 24 LTS via `.nvmrc` & `package.json`) | Used for off-chain RPC verification & Testnet gate scripts |
| **`@stellar/stellar-sdk`** | `17.5.0` | Protocol 30 XDR + CAP-84 `W` StrKey support |

---

## 2. Architecture, Hard Bounds & Storage Layout

### Hard Compile-Time Allowlist Bounds
To guarantee bounded instance storage footprint, predictable rent/TTL costs, and immunity from unbounded state-growth DoS:
- **`MAX_ALLOWED_TOKENS: u32 = 16`**
- **`MAX_ALLOWED_DESTINATIONS: u32 = 16`**

Adding a new token or destination when `count >= MAX_*` reverts with `Error::TokenAllowlistFull` / `Error::DestinationAllowlistFull`. Disabling/removing an existing entry decrements the active count cleanly.

### CAP-84 Storage Key Rule
- **`W`-addresses / `MuxedAddress` are NEVER used in any contract storage key or stored state.** All on-chain addresses in storage and parameters are strictly non-muxed `Address` values (`G...` or `C...`).
- Off-chain customer deposit identifiers use exact unsigned 64-bit integers (`u64` in Rust / `BigInt` in JS/TS).

### Storage Separation & TTL Policy
- **Instance storage** (small bounded configuration, co-located with the contract instance and extended via `extend_ttl(INSTANCE_BUMP_THRESHOLD, INSTANCE_BUMP_AMOUNT)` on every mutating call plus permissionless `bump_instance()`):
  - `DataKey::Admin` -> `Address`
  - `DataKey::PendingAdmin` -> `Option<Address>`
  - `DataKey::Sweeper` -> `Address`
  - `DataKey::Pauser` -> `Address`
  - `DataKey::Paused` -> `bool`
  - `DataKey::SweepNonce` -> `u64` (strictly monotonic; starts at `0`)
  - `DataKey::TokenCount` -> `u32` (invariant: `<= MAX_ALLOWED_TOKENS`)
  - `DataKey::DestinationCount` -> `u32` (invariant: `<= MAX_ALLOWED_DESTINATIONS`)
  - `DataKey::TokenConfig(Address)` -> `TokenConfig { enabled: bool, max_single_sweep: i128, window_ledgers: u32, window_limit: i128 }`
  - `DataKey::AllowedDestination(Address)` -> `bool`
- **Persistent storage** (per-sweep, per-window, and cumulative accounting entries; extended via `extend_ttl` on every write):
  - `DataKey::UsedSweepId(BytesN<32>)` -> `SweepRecord { nonce: u64, ledger: u32, amount: i128 }` (extended to maximum practical TTL)
  - `DataKey::TokenWindowSpent(Address, u64 /* window_bucket */)` -> `i128`
  - `DataKey::TotalSwept(Address)` -> `i128`
  - `DataKey::TotalRescued(Address)` -> `i128`

---

## 3. Durable Sweep Replay Protection (Nonce + Persistent `sweep_id` + Archival Policy)

`WFlowVault` **never** relies solely on `persistent().has(&UsedSweepId(id))` without nonce enforcement, and **never treats an archived `sweep_id` as unused**:

1. **Primary Replay Defense — Strict Monotonic Instance `SweepNonce`:**
   - Every `sweep(...)` and `rescue_token(...)` call requires `expected_nonce: u64`.
   - The contract asserts `expected_nonce == current_nonce` (reverting with `Error::InvalidNonce` on any mismatch) and atomically increments `SweepNonce = current_nonce.checked_add(1)` inside **instance storage**.
   - Because `SweepNonce` lives in instance storage (always live whenever the vault is executable), **no previously executed call can ever be replayed**, even if a historical `UsedSweepId` entry were archived years later.
2. **Secondary Idempotency & Audit Defense — Persistent `UsedSweepId(BytesN<32>)`:**
   - Every `sweep` / `rescue_token` also requires a caller-supplied deterministic `sweep_id: BytesN<32>` (e.g., `sha256(settlement_batch_id)`).
   - If `UsedSweepId(sweep_id)` already exists, the call reverts with `Error::SweepIdAlreadyUsed`.
   - On success, `UsedSweepId(sweep_id)` is written to **persistent storage** and extended to long TTL (`PERSISTENT_BUMP_AMOUNT`).
3. **Archival & Restoration Rule:**
   - Under Soroban state archival, an expired **persistent** entry enters archival rather than vanishing silently; transactions referencing an archived persistent key fail simulation until explicitly restored via `RestoreFootprintOp`.
   - Off-chain settlement operators **must never** treat an archived or unreadable `UsedSweepId` entry as unused. Before retrying any uncertain sweep, the operator must (a) inspect `vault.sweep_nonce()` and historical `wflow_sweep` / `wflow_rescue` events, (b) restore any archived `UsedSweepId` entry via `RestoreFootprintOp` if querying historical proof, and (c) only submit a new sweep after confirming whether `expected_nonce` was already consumed.

---

## 4. Fixed Ledger Window Rate Limiting (Not a True Rolling 24-Hour Clock)

- Each allowlisted token defines:
  - `max_single_sweep: i128` (`> 0`)
  - `window_ledgers: u32` (`> 0`, e.g., `17_280` ledgers)
  - `window_limit: i128` (`>= max_single_sweep`)
- The current window bucket is computed as **`window_bucket = (env.ledger().sequence() as u64) / (window_ledgers as u64)`**.
- **Explicit Design Clarification:** `17_280` ledgers is a **fixed discrete ledger window** (approximately 24 hours assuming ~5 seconds/ledger, though actual close times vary under SCP and CAP-88). It is **NOT** a true sliding/rolling 24-hour wall-clock window.
- **Known Boundary Property:** Up to `2 * window_limit` can execute across a window boundary (e.g., `window_limit` at ledger `k * 17_280 - 1` and `window_limit` at ledger `k * 17_280`). Operators must size `window_limit` with this 2× boundary factor in mind.

---

## 5. Comprehensive Accounting & Reconciliation Formula

Because `VAULT_C` passively receives all SAC transfers targeting `VAULT_C` (muxed or non-muxed), off-chain reconciliation must account for **every** incoming and outgoing balance change per token:

$$
\text{SAC.balance}(\text{VAULT\_C}, T) = B_0(T) + D_{\text{attributed}}(T) + D_{\text{unattributed}}(T) + I_{\text{other}}(T) - S_{\text{swept}}(T) - R_{\text{rescued}}(T)
$$

Where:
- $B_0(T)$: verified opening SAC balance of `VAULT_C` at activation (must be `0` for a fresh deployment).
- $D_{\text{attributed}}(T)$: sum of verified allowlisted SAC `transfer` events to `VAULT_C` with a known `to_muxed_id` (`u64`).
- $D_{\text{unattributed}}(T)$: sum of bare-`i128` transfers to plain `VAULT_C` (`to_muxed_id == null`) plus muxed transfers with unknown/unissued `to_muxed_id` (quarantined in suspense ledger).
- $I_{\text{other}}(T)$: any other incoming SAC credits to `VAULT_C` (e.g., SAC `mint` events or refunds crediting `VAULT_C`, indexed from unified CAP-67 asset events).
- $S_{\text{swept}}(T)$: cumulative authorized sweeps tracked on-chain in `DataKey::TotalSwept(T)` and emitted via `("wflow_sweep", T, destination)`.
- $R_{\text{rescued}}(T)$: cumulative admin emergency recoveries tracked on-chain in `DataKey::TotalRescued(T)` and emitted via `("wflow_rescue", T, destination)`.

Any non-zero discrepancy halts automated settlement and triggers an immediate operator alert.

---

## 6. Authorization, Roles, Pause & Emergency Recovery

- **Atomic Initialization (`__constructor`):** Sets `admin`, `sweeper`, `pauser` atomically at deployment (zero front-running window). Initial `paused = false`, `sweep_nonce = 0`.
- **Roles & Strict Separation of Powers:**
  - **`Admin`:** Manages `set_sweeper`, `set_pauser`, `set_token_config`, `set_destination`, `pause`, `unpause`, `rescue_token`, and two-step admin rotation (`propose_admin` -> `accept_admin`, requiring `pending_admin.require_auth()`).
  - **`Sweeper`:** Can **only** invoke `sweep(...)` when `!paused`, strictly within allowlisted tokens, allowlisted destinations, and fixed-window caps.
  - **`Pauser`:** Can **only** invoke `pause()` (cannot unpause, cannot sweep, cannot alter allowlists).
- **Pause & Emergency Recovery:**
  - `pause(caller)` checks `caller == pauser || caller == admin` and `caller.require_auth()`, setting `Paused = true`.
  - `unpause()` requires `admin.require_auth()`.
  - `rescue_token(expected_nonce, sweep_id, token, destination, amount)` requires `admin.require_auth()`, works **even while paused**, **still enforces `AllowedDestination(destination) == true`**, `destination != current_contract_address()`, `amount > 0`, monotonic `expected_nonce`, and `UsedSweepId(sweep_id)` replay guard, and tracks outflows separately in `TotalRescued(token)`. It allows evacuating allowlisted funds during a pause or recovering non-allowlisted tokens accidentally sent to `VAULT_C`.
- **Immutability:** `WFlowVault` v1 intentionally exposes **no** Wasm upgrade function. Future versions deploy a new immutable `C...` instance, run the Deployment Activation Gate, migrate new `W`-address issuance, and drain v1 to allowlisted treasury.

---

## 7. Three-Tier Operational Safety Gate (Primary Wasm Hash Identity)

### Primary vs. Supplementary Contract Identity Proof
- **PRIMARY PROOF (authoritative):** Query `getLedgerEntries` for `LedgerKey::ContractData(VAULT_C, ScVal::LedgerKeyContractInstance, Persistent)`. Assert:
  1. Entry exists on the target network.
  2. `executable` is `ContractExecutable::Wasm(actual_wasm_hash)` (rejects undeployed `C...` and `stellar_asset` SACs).
  3. `actual_wasm_hash === EXPECTED_WFLOW_VAULT_WASM_HASH` (exact SHA-256 of the audited release Wasm).
- **SUPPLEMENTARY CHECK (never proof on its own):** After exact Wasm hash verification passes, query `vault_info()` to confirm live configuration (`protocol_tag == "WFLOWVLT"`, `version == 1`, `network_id`, `admin`, `sweeper`, `pauser`, `paused`, `sweep_nonce`, allowlist counts). Because a malicious contract could trivially spoof `vault_info()`, `vault_info()` is **never** accepted without a matching pinned `wasm_hash`.

### Tier 1 — Deployment Activation Gate (One-Time per Vault Deployment)
Run once when activating a newly deployed `VAULT_C` (Testnet / staging / production onboarding):
1. Verify exact `wasm_hash` via `getLedgerEntries` (Primary Proof).
2. Verify supplementary `vault_info()` + configured allowlists + `SAC.balance(VAULT_C) == 0`.
3. Execute **one** real end-to-end deposit-and-sweep canary:
   - Derive a dedicated activation canary `W`-address `(VAULT_C, canary_u64_id)`.
   - Send real SAC `transfer` (`Memo.none()`) -> verify `getEvents` `to_muxed_id == canary_u64_id`.
   - Execute authorized `sweep()` -> verify treasury balance increases, vault balance returns to `0`, and `wflow_sweep` event matches.
   - Confirm replay of the same `(expected_nonce, sweep_id)` is rejected on-chain.
4. Record `(network, VAULT_C, wasm_hash, activation_sweep_tx_hash)` as `ACTIVE` in signed config.

### Tier 2 — Ongoing Customer `W`-Address Issuance Check (Lightweight, Per Customer)
**Do NOT run a deposit-and-sweep canary per customer `W`-address.** On each customer issuance:
1. Assert `(network, VAULT_C)` is `ACTIVE` in signed vault registry.
2. Assert cached vault health status is `paused == false` and fresh (within health-check SLA).
3. Allocate a unique, non-predictable `u64` customer ID (`BigInt`), encode `W`-address, and verify decode round-trip `(VAULT_C, customer_id)`.

### Tier 3 — Periodic Health & Integrity Checks (Scheduled Keeper)
Run on a schedule (e.g., every 5–15 minutes):
1. Re-verify `getLedgerEntries(ContractInstance)` exact `wasm_hash` and inspect instance TTL; call permissionless `bump_instance()` when TTL drops below threshold.
2. Query `vault_info()` and verify `paused`, `admin`, `sweeper`, `pauser`, and allowlists match expected manifest.
3. Run the expanded accounting reconciliation check (Section 5); halt issuance/sweeps and alert operators on any drift or `oldestLedger` retention gap.

---

## 8. Real Authorization Testing Standard

In Rust `soroban-sdk` tests:
- **NEVER rely on `env.mock_all_auths()` to test authorization-critical flows.**
- Every privileged entrypoint (`sweep`, `rescue_token`, `pause`, `unpause`, `set_token_config`, `set_destination`, `set_sweeper`, `set_pauser`, `propose_admin`, `accept_admin`) must have:
  1. **Unmocked / wrong-signer negative tests** proving the host rejects missing or wrong authorization.
  2. **Exact scoped `env.mock_auths(&[MockAuth { address: &authorized_caller, invoke: &MockAuthInvoke { contract: &vault_id, fn_name: ..., args: ..., sub_invokes: &[] } }])` positive tests** against a real `env.register_stellar_asset_contract_v2(...)` SAC instance — proving that `VAULT_C`'s internal `token.transfer(&env.current_contract_address(), &destination, &amount)` succeeds via genuine Soroban invoker-contract authorization without permissive sub-invocation mocks.

---

## 9. Threat Model & Failure Scenarios

| Threat / Scenario | Risk | Control |
|---|---|---|
| Undeployed or non-sweepable `C`-address | Critical | Tier 1 Activation Gate (`Wasm` executable + exact `wasm_hash` + one-time live round-trip canary) |
| Spoofed contract faking `vault_info()` | Critical | Exact `wasm_hash` is PRIMARY identity proof; `vault_info()` is strictly supplementary |
| Archived `UsedSweepId` replayed | Critical | Monotonic instance-stored `SweepNonce` (`expected_nonce`) blocks all historical replays; persistent `UsedSweepId` never treated as unused |
| Fixed-window boundary burst (2× `window_limit`) | High | Documented fixed-window property (`ledger / window_ledgers`); operators size `window_limit` accordingly |
| Compromised `Sweeper` key | High | Default-deny `AllowedDestination` (`Admin`-only) + per-tx & fixed-window caps + `Pauser` circuit breaker |
| Compromised `Admin` key swapping Wasm | Critical | Immutable v1 contract (no upgrade entrypoint) + cold multi-sig `Admin` + two-step rotation |
| Allowlist bloat / rent exhaustion | Medium | Hard compile-time bounds `MAX_ALLOWED_TOKENS = 16`, `MAX_ALLOWED_DESTINATIONS = 16` |
| Unattributed bare-`i128` or accidental unsupported token | Medium | Expanded reconciliation accounts for all inflows; `Admin` `rescue_token` sweeps to allowlisted treasury |
| Instance TTL expiration | High | Extended on every write + permissionless `bump_instance()` keeper + Tier 3 monitoring |
