# W-Flow Technical Feasibility Audit: Stellar Protocol 30 & CAP-84

**Date:** 2026-12-15  
**Repository:** https://github.com/habtesh-dev/w-flow  
**Audit Scope:** Protocol 30 ("Bell") / CAP-0084 (`W`-addresses) feasibility for Stellar payment deposit identification and secure settlement infrastructure.  
**Overall Verdict:** **FEASIBLE** — Protocol 30 and CAP-0084 are live on both Stellar Testnet and Mainnet, native SAC `transfer` supports `W`-address destinations with `to_muxed_id` event attribution, and production-ready SDKs exist. However, several protocol constraints (destination-only/`transfer`-only semantics, no receiver callback, classic payment incompatibility, early wallet adoption, and 7-day RPC retention) directly shape W-Flow's architecture and must be validated via a live Testnet PoC before application build-out.

---

## 1. Development Environment & Toolchain Audit

Inspected workspace: `c:\Users\Envy\OneDrive\Documents\w-flow\w-flow` (clean `main` branch at `f8e8fc2`, Apache-2.0 `LICENSE` only, remote `origin` pointing to `https://github.com/habtesh-dev/w-flow.git`).

| Component | Status | Verified Details | Readiness Impact |
|---|---|---|---|
| **OS / Shell** | Present | Windows 11 (`NT 10.0.26300.0`), PowerShell `5.1.26100.10248` | Ready for local dev; use PowerShell-safe scripts and cross-platform Node scripts. |
| **Git** | Present | `git version 2.54.0.windows.1` | Ready. |
| **Node.js** | Present | `v25.9.0` | Ready for TypeScript/Node PoC, **but v25 is a non-LTS Current release**; recommend Node 22/24 LTS in CI/production. |
| **npm** | Present | `11.12.1` | Ready (`pnpm`, `yarn`, `bun` not installed). |
| **Rust / Cargo** | **Missing** | `rustc`, `cargo`, and `~/.cargo/bin` not found | **Blocks local Soroban contract compilation** (requires Rust `1.84+` + `wasm32v1-none` target). |
| **Stellar CLI** | **Missing** | `stellar` / `soroban` CLI not installed | **Blocks `stellar contract build/deploy`** (requires `stellar-cli >= 30.0.0` for `soroban-sdk v30`). |
| **Python** | **Unusable** | Only Windows Store alias stub (`WindowsApps\python.exe` fails to execute); `uv` missing | Not available unless installed. |
| **Go / Docker** | **Missing** | Neither installed | Not available for local RPC node / Go services unless installed. |

**Toolchain conclusion:** A **TypeScript / Node.js** stack can begin immediately once dependency installation is approved. Building and deploying W-Flow's custom on-chain settlement/vault Soroban contract will additionally require installing Rust (`1.84+`, target `wasm32v1-none`) and `stellar-cli` (`>= 30.0.0`).

---

## 2. Protocol 30 ("Bell") & CAP-0084 Official Status

### Protocol 30 Activation Timeline
- **2026-10-16:** Stellar Core `v30.0.0` and initial Protocol 30 SDK releases published.
- **2026-11-03:** Protocol 30 activated on **Stellar Testnet**.
- **2026-11-12:** Post-vote infrastructure patches released (`stellar-rpc` / `horizon` `v30.0.1`).
- **2026-11-23:** Protocol 30 activated on **Stellar Mainnet** following validator vote.

### Protocol 30 Core CAPs Relevant to W-Flow
1. **CAP-0084 — Muxed Contract Addresses (Author: Jake Urban, Status: Implemented in Protocol 30):**
   - Extends address multiplexing from classic accounts (`G...` -> `M...`, CAP-0027 / CAP-0067) to Soroban smart contract addresses (`C...` -> `W...`).
   - Adds `SC_ADDRESS_TYPE_MUXED_CONTRACT = 5` to the `SCAddress` XDR union, pairing a 32-byte contract ID with a `uint64` multiplexing identifier.
   - Enables a single shared smart contract (vault, smart account, settlement pool) to represent an arbitrary number of off-chain virtual deposit addresses without deploying per-user contracts.
   - Explicitly **prohibits** `SC_ADDRESS_TYPE_MUXED_CONTRACT` in Soroban contract storage keys (including instance storage); the host rejects any contract data key containing a muxed contract address.
2. **CAP-0087 — Post-Quantum Signature Verification (ML-DSA / FIPS 204):**
   - Adds native `ml_dsa_44_verify`, `ml_dsa_65_verify`, and `ml_dsa_87_verify` host functions under `env.crypto()`.
   - Not required for MVP deposit detection, but directly relevant as an optional future hardening path for W-Flow's smart-account settlement vault authorization.
3. **CAP-0088 — Millisecond-Resolution Ledger Close Times:**
   - Modifies the ledger header XDR format to record close times in milliseconds.
   - **Breaking change for older tooling:** All SDKs, XDR parsers, and RPC/Horizon clients must be on Protocol 30-compatible versions (`stellar-xdr v30.0`) or ledger decoding will fail.

---

## 3. W-Address Generation & Decoding Verification

### Specification (CAP-0084 + SEP-0023)
A `W`-address encodes a base contract ID (`C...`) plus a 64-bit unsigned integer multiplexing ID:

| Field | Size | Encoding / Value |
|---|---|---|
| **Version Byte** | 1 byte | `22 << 3 = 176 = 0xb0` (`STRKEY_MUXED_CONTRACT`, RFC 4648 Base32 leading char `W`) |
| **Contract ID** | 32 bytes | Raw 32-byte Soroban contract hash (identical to payload of base `C...` StrKey, version `2 << 3 = 0x10`) |
| **Muxed ID** | 8 bytes | Unsigned 64-bit integer (`u64`), **big-endian** |
| **Checksum** | 2 bytes | CRC16-XModem over the preceding 41 bytes, **little-endian** |
| **Total Raw / Text** | **43 bytes** | **69-character** unpadded RFC 4648 Base32 string starting with `W` |

### Local Algorithmic Verification (Read-Only, Zero Dependencies)
Using a read-only Node.js (`v25.9.0`) verification script implementing SEP-0023 Base32 + CRC16-XModem (without installing packages or generating private keys), we verified:

1. **Base `C...` decoding on the public Testnet native XLM SAC:**
   - Input: `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`
   - Decoded version byte: `0x10` (`2 << 3`), payload length: `32` bytes (`d7928b72c2703ccfeaf7eb9ff4ef4d504a55a8b979fc9b450ea2c842b4d1ce61`), valid CRC16-XModem.
2. **Zero-vector check (32 zero bytes + muxed ID `0`):**
   - Encoded: `WAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADCKU` (length `69`, matches official `WAAA...` prefix convention).
3. **Round-trip encoding/decoding across boundary `u64` values (using Testnet XLM SAC bytes purely as a known public 32-byte contract ID test input):**
   - `id = 0` -> `WDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCAAAAAAAAAAAAAQD6` (`len = 69`, round-trip OK)
   - `id = 1` -> `WDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCAAAAAAAAAAAAEAS6` (`len = 69`, round-trip OK)
   - `id = 42` -> `WDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCAAAAAAAAAAAFIELU` (`len = 69`, round-trip OK)
   - `id = 18446744073709551615` (`u64::MAX`) -> `WDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGD7777777777777AZS` (`len = 69`, round-trip OK)

### Official SDK Encoding/Decoding APIs
- **JS/TS (`@stellar/stellar-sdk >= 17.4.0`):** `StrKey.encodeMuxedContract()`, `StrKey.decodeMuxedContract()`, `StrKey.isValidMuxedContract()`, `Address.muxedContract()`, `Address.fromScAddress()`.
- **Rust (`stellar-strkey >= 1.0.0`):** `Strkey::MuxedContract(MuxedContract { ed25519/contract_id, id })` / `MuxedContract` strkey variant.
- **Python (`stellar-sdk >= 17.0.0`):** `StrKey` muxed contract helpers + `SC_ADDRESS_TYPE_MUXED_CONTRACT`.

> **Verification boundary:** Algorithmic SEP-0023 encoding/decoding is verified locally; cross-verification against `@stellar/stellar-sdk v17.4.0` runtime methods is included as Step 1 of the Testnet PoC.

---

## 4. Native SAC Transfers to W-Addresses & `to_muxed_id` Event Behavior

### Verified Finding
**YES.** Under **CAP-0067** (*Unified Asset Events*, Protocol 23) extended by **CAP-0084** (Protocol 30), calling `transfer` on a **Stellar Asset Contract (SAC)** — including the native XLM SAC — with a `W...` (`SC_ADDRESS_TYPE_MUXED_CONTRACT`) destination:

1. **Accepts `MuxedAddress`:** The SAC/SEP-41 `transfer` signature is:
   ```rust
   fn transfer(env: Env, from: Address, to: MuxedAddress, amount: i128);
   ```
   Under Protocol 30, `MuxedAddress` accepts `G...`, `C...`, `M...`, and `W...`.
2. **Credits the base contract:** On-chain, the SAC strips the 64-bit muxed ID and credits the balance of the underlying base `C...` contract address.
3. **Emits `to_muxed_id` in the transfer event payload:**
   - **Event `type`:** `"contract"`
   - **Event `contractId`:** The SAC contract ID (e.g., native XLM SAC on Testnet: `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`).
   - **Event `topic` (4 topics for SAC; 3 topics for typical custom SEP-41 tokens):**
     ```json
     [
       { "symbol": "transfer" },
       { "address": "<from: non-muxed G... or C...>" },
       { "address": "<to: non-muxed base C... contract>" },
       { "string": "native" }
     ]
     ```
     *(For issued classic assets, `topic[3]` carries the canonical asset string `"<CODE>:<ISSUER>"`.)*
     **Critical:** `topic[2]` (`to`) is **always the non-muxed base `C...` address**, never the `W...` address.
   - **Event `value` (data payload) — polymorphic by destination type:**
     - **Muxed destination (`W...` or `M...`):** `ScMap` containing:
       ```json
       {
         "amount": "<i128>",
         "to_muxed_id": "<u64>"
       }
       ```
     - **Non-muxed destination (plain `C...` or `G...`):** Bare `i128` scalar (`amount` only, no map).

### Important Method & Protocol Boundaries
| Operation / Method | Accepts `W...` (`MuxedAddress`)? | Notes for W-Flow |
|---|---|---|
| SAC `transfer(from, to, amount)` | **Yes (`to` only)** | Primary deposit path; emits `to_muxed_id` in event data map. `from` must be non-muxed. |
| SAC `transfer_from(spender, from, to, amount)` | **No** (`to` is `Address`) | Cannot route deposits with `W...` via delegated `transfer_from`. |
| SAC `mint`, `burn`, `burn_from`, `approve`, `balance`, `clawback` | **No** (`Address` only) | All take non-muxed `Address` only. |
| Classic `Payment` / `PathPayment` ops | **No** | Classic payments only target `G...` / `M...` accounts; they cannot target `C...` or `W...`. |
| Custom SEP-41 tokens | **Depends on token** | Only tokens updated to `MuxedAddress` + CAP-0067 event maps emit `to_muxed_id`; topic count may be 3 rather than 4. |

> **No receiver hook:** A SAC `transfer` to a `W...` address updates SAC balance state and emits the SAC event, **without invoking any function on the receiving `C...` contract**. Off-chain event indexing (or an explicit custom deposit entrypoint) is therefore required for deposit attribution.

---

## 5. Stellar RPC Event Monitoring, Pagination & Recovery

### Querying Events (`getEvents`)
Stellar RPC exposes `getEvents` (with `queryEvents` emerging as a beta successor on storage-engine-enabled nodes).

- **Filter limits:** Maximum **5 filter objects** per request; maximum **5 `contractIds`** per filter.
- **Recommended W-Flow filter pattern** (for a single vault contract `BASE_C` and allowlisted SAC contract IDs):
  ```json
  {
    "type": "contract",
    "contractIds": ["<ALLOWLISTED_SAC_CONTRACT_ID>"],
    "topics": [
      ["<scVal(symbol('transfer'))>", "*", "<scVal(address(BASE_C))>", "**"]
    ]
  }
  ```
  Using `"**"` as the 4th segment ensures matching both **4-topic SAC events** (`["transfer", from, to, asset]`) and **3-topic custom SEP-41 events** (`["transfer", from, to]`). Using only 3 segments without `"**"` will silently miss 4-topic SAC events.
- **XDR format:** `xdrFormat: "base64"` (default, recommended for typed SDK decoding) or `"json"`.
- **Protocol 30 RPC change:** `stellar-rpc v30` removed the deprecated `inSuccessfulContractCall` field from `getEvents` responses (only events from successful contract calls are returned).

### Pagination Rules & Pitfalls
- **Initial page:** Specify `startLedger` (inclusive), optional `endLedger` (exclusive), and `pagination: { limit }` (`1` to `10,000`; default `100`).
- **Subsequent pages:** Pass `pagination: { cursor, limit }` using the response cursor / event paging token, and **omit `startLedger` and `endLedger`** (they are mutually exclusive with `cursor`).
- **Critical `endLedger` pitfall:** Continuing pagination with a `cursor` does **not** preserve the initial request's `endLedger` cutoff. Bounded backfill/replay jobs must inspect `event.ledger` client-side and terminate once `event.ledger >= targetEndLedger`.

### Retention, Finality & Recovery Design
1. **Deterministic finality (SCP):** Once a Stellar ledger closes, it is final (no probabilistic chain reorganizations). Deposit confirmation does not require multi-block reorg buffers.
2. **Bounded RPC retention:** Stellar RPC nodes retain a rolling ledger window (stock default ≈ `120,960` ledgers / ~7 days, configurable per operator; public nodes may retain less). Query `getHealth` to read `oldestLedger` and `latestLedger`.
3. **Checkpoint & idempotency:**
   - Persist `{ cursor, lastProcessedLedger }` in the same ACID database transaction as credited deposit records.
   - Deduplicate strictly by Stellar RPC's globally unique `event.id` (unique constraint in DB), **never** by `txHash` alone (a single transaction can emit multiple `transfer` events).
4. **Provider failover:** Do not assume opaque `cursor` strings are portable across different RPC providers. On failover to a secondary RPC endpoint, resume from `startLedger = lastProcessedLedger` and rely on `event.id` deduplication.
5. **Retention-gap recovery (fail-closed):** On startup or poll error, verify `lastProcessedLedger >= getHealth().oldestLedger`. If downtime exceeds RPC retention (`lastProcessedLedger < oldestLedger`), **halt automated settlement**, alert operators, and backfill missing ledgers from an archival source (e.g., Stellar Data Lake / Galexie / BigQuery / archival RPC).

---

## 6. Compatible, Stable SDK & Infrastructure Versions (Protocol 30 / CAP-84)

| Layer / Language | Package / Binary | Minimum Verified Version | Notes |
|---|---|---|---|
| **JavaScript / TypeScript** *(Recommended primary)* | `@stellar/stellar-sdk` | **`>= 17.4.0`** | Full Protocol 30 XDR + CAP-84 `W` StrKey & `Address.muxedContract()`. **`@stellar/stellar-base` is deprecated** (folded into `@stellar/stellar-sdk` starting v16.0.0; v16.4.0 only had partial XDR decoding). |
| **Rust (Smart Contracts)** | `soroban-sdk` | **`30.0.0`** | Requires Rust `1.84+` and `wasm32v1-none` target. `MuxedAddress` supports `W...`; note breaking assumption that `MuxedAddress::id()` no longer implies a classic account. |
| **Rust (CLI / Build)** | `stellar-cli` | **`>= 30.0.0`** | Strictly required to compile `soroban-sdk v30` contracts. |
| **Rust (StrKey / XDR)** | `stellar-strkey` / `stellar-xdr` | **`>= 1.0.0`** (`1.0.1`) / **`30.0.0`** | `stellar-strkey v1.0.0+` adds `Strkey::MuxedContract` (`W`). |
| **Python** | `stellar-sdk` (`py-stellar-base`) | **`>= 17.0.0`** | Released 2026-10-30; `stellar-xdr v30.0`, CAP-84 `W...`, removes `in_successful_contract_call`. |
| **Go** | `go-stellar-sdk` | **`>= 0.9.0`** | Protocol 30 XDR + CAP-84 support (Nov 2026 release). |
| **Stellar Infrastructure** | `stellar-core` / `stellar-rpc` / `horizon` | **`30.0.0+`** / **`30.0.1+`** | Mandatory for Protocol 30 ledger headers (CAP-88) and CAP-84 execution. |

---

## 7. Technical Limitations & Security Risks

### Technical Limitations
1. **Destination-only & `transfer`-only:** `W...` addresses work only as `to` in SAC/SEP-41 `transfer`; they fail in `from`, `transfer_from`, `mint`, `burn`, `approve`, `balance`, and `clawback`.
2. **Storage-key prohibition:** Soroban host rejects `SC_ADDRESS_TYPE_MUXED_CONTRACT` in any contract data/instance storage key. Custom contracts receiving `MuxedAddress` must call `.address()` before storage writes/lookups.
3. **No passive on-chain settlement hook:** Receiving a SAC transfer to a `W...` address does not execute the vault contract. Sweeping/settling funds requires an authenticated off-chain settlement executor (or a separate pull/claim contract flow).
4. **Classic payment incompatibility:** Senders on legacy wallets or exchanges that only submit classic Stellar `Payment` operations cannot pay a `W...` address directly.
5. **Early ecosystem adoption lag:** Because Protocol 30 launched on Mainnet on 2026-11-23, third-party wallets, custodians, and exchanges may still reject `W...` addresses in address-validation UIs until they adopt Protocol 30 SDKs.
6. **Custom SEP-41 fragmentation:** Non-SAC tokens are not protocol-enforced to support `MuxedAddress` or emit `to_muxed_id`. W-Flow should initially restrict support to verified SACs (XLM, USDC, etc.) and explicitly vetted SEP-41 contracts.
7. **RPC filter & retention caps:** 5 filters / 5 contract IDs per `getEvents` call require batching if supporting >5 assets; ~7-day retention requires an external indexer DB + archival backfill strategy.
8. **Local environment gaps:** Local Node `v25.9.0` is non-LTS; Rust and `stellar-cli` are not yet installed for smart-contract builds.

### Security Risks & Mitigations

| Risk | Severity | Failure Mode | Required Mitigation |
|---|---|---|---|
| **Spoofed Transfer Events** | **Critical** | Attacker deploys a malicious contract emitting fake `["transfer", from, BASE_C, "native"]` with `{ amount, to_muxed_id }`. | **Always** filter and verify `event.contractId` against a strict, hardcoded/signed allowlist of canonical SAC contract IDs. Never query `getEvents` without `contractIds` allowlist validation. |
| **Pooled Vault Compromise** | **Critical** | All `W...` deposits land in one base `C...` contract; compromised settlement key drains all customer funds. | Separate read-only watcher (zero signing keys) from settlement signer; enforce multi-sig, destination allowlists, rate limits, and/or timelocks in the vault contract (optional CAP-87 ML-DSA upgrade path). |
| **JS Precision Loss (`u64` / `i128`)** | **High** | Parsing `to_muxed_id` (`u64`, up to $2^{64}-1$) or `amount` (`i128`) into IEEE-754 JS `number` silently corrupts IDs $> 2^{53}-1$ and misattributes deposits. | Represent `to_muxed_id` and `amount` strictly as `BigInt` in runtime code and `NUMERIC`/`TEXT` (or `DECIMAL(39,0)` / `NUMERIC(20,0)`) in SQL. Never coerce to JS `number`. |
| **Unattributed / Bare `i128` Deposits** | **High** | Sender transfers to base `C...` without muxed ID (bare `i128` event value) or sends to an unknown `to_muxed_id`. | Parse both `ScMap` and bare `i128` payloads; route missing/unknown IDs to an explicit suspense/reconciliation queue rather than dropping or crashing the indexer. |
| **Double-Crediting / Missed Events** | **High** | Crash between crediting DB and saving cursor, multi-event transaction keyed on `txHash`, or RPC retention expiry. | Transactional `(credit + checkpoint)` writes, unique constraint on `event.id`, `oldestLedger` gap guard, and periodic balance invariant check (`SAC.balance(BASE_C) >= sum(unsettled_credits)`). |
| **Predictable Deposit IDs** | **Medium** | Sequential IDs (`1, 2, 3...`) expose customer/invoice volume and enable probing or confusion. | Allocate cryptographically random (or keyed-PRF) non-zero `uint64` IDs stored in DB with uniqueness constraints. |
| **Dust / Zero / Self-Transfer Edge Cases** | **Medium** | `amount <= 0` events or `from === BASE_C` / internal sweep transfers pollute deposit accounting. | Enforce `amount > 0n`, reject `from === BASE_C`, and enforce minimum deposit thresholds per asset. |

---

## 8. Assumptions & Open Verification Items

The following items are **spec-verified from official documentation** and must be **empirically verified on live Stellar Testnet** during the PoC before building application code:

1. **`@stellar/stellar-sdk v17.4.0` runtime API verification:** Confirm exact method signatures and return types of `StrKey.encodeMuxedContract`, `StrKey.decodeMuxedContract`, `Address.muxedContract`, and `scValToNative` on Node `v25.9.0`.
2. **Live Testnet SAC `transfer` to `W...`:** Confirm `https://soroban-testnet.stellar.org` accepts a simulated and submitted `InvokeHostFunction` calling native XLM SAC `transfer(from, to: W_address, amount)` and returns the expected 4-topic event with `{ amount: i128, to_muxed_id: u64 }`.
3. **Target contract existence behavior:** Verify whether a real deployed Testnet `C...` contract is required vs. an undeployed contract ID, and verify that `SAC.balance(BASE_C)` increments identically for both `W...` and plain `C...` transfers.
4. **Public Testnet RPC retention & rate limits:** Measure actual `oldestLedger` retention window and `getEvents` pagination behavior on `https://soroban-testnet.stellar.org`.
5. **Vault contract ownership model:** Decide before implementation whether W-Flow's deposit destination `C...` is a custom W-Flow Soroban vault contract (requiring Rust + `stellar-cli v30`) or integrates with existing third-party smart accounts.

---

## 9. Smallest Real Testnet Proof-of-Concept (PoC) Plan

> **Status:** Proposal only — **not yet executed**. No packages have been installed, no keys created, and no project files modified.

### Objective
Execute the minimal real end-to-end Testnet experiment proving W-address generation, native XLM SAC transfer to a `W...` address, `to_muxed_id` extraction via Stellar RPC `getEvents`, cursor pagination, and bare-`i128` control handling.

### Minimal Prerequisites (Requires Explicit Approval)
1. **Dependency:** Initialize a minimal isolated `poc/` workspace (or root `package.json`) installing only `@stellar/stellar-sdk@^17.4.0` (and `tsx` / TypeScript if TS is preferred, or plain ESM `.mjs` with zero extra dev dependencies).
2. **Testnet Funding:** Create one ephemeral Testnet sender keypair funded via Friendbot (`https://friendbot.stellar.org`), stored only in `.env` (gitignored) or ephemeral memory for the PoC run.
3. **Target `C...` Contract (choose one):**
   - **Option A (Zero Rust install — smallest PoC):** Use an existing public/dedicated Testnet contract address (or deploy a minimal precompiled Soroban contract on Testnet) purely as the `BASE_C` recipient for a tiny test transfer (e.g., `1 XLM` = `10_000_000` stroops) to verify SAC event emission and `SAC.balance(BASE_C)` delta.
   - **Option B (Reclaimable Testnet funds — requires Rust `1.84+` + `stellar-cli v30`):** Deploy a ~20-line minimal Soroban vault contract with an admin-authorized `withdraw(token, to, amount)` function so deposited Testnet XLM can also prove end-to-end settlement sweeping.

### 5-Step PoC Verification Script (`poc/verify-cap84.mjs`)
1. **W-Address Round-Trip (SDK):** Derive `W_ADDR` from `(BASE_C, TEST_MUXED_ID)` (using a `BigInt` ID $> 2^{53}$, e.g. `9007199254740993n` to also prove `u64` precision safety) via `@stellar/stellar-sdk` `StrKey.encodeMuxedContract` / `decodeMuxedContract` and `Address` APIs; verify byte-for-byte match against our SEP-0023 math.
2. **RPC Health Check:** Call `getHealth` on `https://soroban-testnet.stellar.org`; record `latestLedger`, `oldestLedger`, and `ledgerRetentionWindow`.
3. **Real Testnet SAC Transfers (2 transactions):**
   - **Tx 1 (Muxed `W...` transfer):** Simulate, sign, and submit native XLM SAC (`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`) `transfer(senderG, W_ADDR, 10_000_000n)`.
   - **Tx 2 (Control plain `C...` transfer):** Submit `transfer(senderG, BASE_C, 5_000_000n)`.
4. **Event Monitoring & Pagination Check:**
   - Query `getEvents` from `startLedger = tx1.ledger` with `contractIds: [XLM_SAC]` and `topics: [[scVal("transfer"), "*", scVal(BASE_C), "**"]]` and `pagination: { limit: 1 }`.
   - Page forward using `pagination: { cursor, limit: 1 }` (omitting `startLedger`/`endLedger`) until `tx2.ledger` is passed.
   - Assert:
     - Tx 1 event has 4 topics (`["transfer", senderG, BASE_C, "native"]`) and `value` decodes as `ScMap` with `amount === 10_000_000n` and `to_muxed_id === 9007199254740993n`.
     - Tx 2 event has 4 topics (`["transfer", senderG, BASE_C, "native"]`) and `value` decodes as bare `i128` (`5_000_000n`, no `to_muxed_id`).
     - Re-querying from `tx1.ledger` reproduces identical `event.id` values (verifying idempotent deduplication).
5. **Balance Reconciliation Check:** Simulate `XLM_SAC.balance(BASE_C)` before and after; assert exact delta `+15_000_000n` stroops.

### PoC Pass / Fail Criteria
- **PASS:** All 5 assertions succeed on live Stellar Testnet with zero XDR/parsing errors -> Green light to design W-Flow's architecture (vault contract, watcher service, PostgreSQL ledger schema, settlement worker).
- **FAIL:** Any mismatch in `W`-address encoding, missing `to_muxed_id`, or SDK XDR failure -> Document exact RPC response/error and remediate before architecture lock-in.

---

## 10. Official References

- **CAP-0084 (Muxed Contract Addresses):** https://github.com/stellar/stellar-protocol/blob/master/core/cap-0084.md
- **CAP-0067 (Unified Asset Events):** https://github.com/stellar/stellar-protocol/blob/master/core/cap-0067.md
- **SEP-0023 (StrKey Encoding):** https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0023.md
- **SEP-0041 (Soroban Token Interface):** https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0041.md
- **Bell (Protocol 30) Upgrade Guide:** https://stellar.org/blog/developers/bell-protocol-30-upgrade-guide
- **Stellar Developer Documentation:** https://developers.stellar.org/
- **Stellar RPC `getEvents` Reference:** https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getEvents
- **Stellar RPC `getHealth` Reference:** https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getHealth
- **Stellar Asset Contract (SAC) Docs:** https://developers.stellar.org/docs/tokens/stellar-asset-contract
- **JavaScript/TypeScript SDK (`stellar/js-stellar-sdk`):** https://github.com/stellar/js-stellar-sdk
- **Rust StrKey (`stellar/rs-stellar-strkey`):** https://github.com/stellar/rs-stellar-strkey
- **Python SDK (`StellarCN/py-stellar-base`):** https://github.com/StellarCN/py-stellar-base
