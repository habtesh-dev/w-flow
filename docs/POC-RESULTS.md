# W-Flow CAP-84 Real Stellar Testnet PoC Results

**Executed At:** `2026-12-15T08:18:18.943Z`  
**Network:** Stellar Testnet (`Test SDF Network ; September 2015`) — Protocol 30 ("Bell")  
**Stellar RPC Endpoint:** `https://soroban-testnet.stellar.org`  
**PoC Scope:** Isolated zero-Rust Node.js proof-of-concept verifying CAP-84 `W`-address derivation, real native XLM SAC transfers with `Memo.none()`, Stellar RPC `getEvents` decoding of `to_muxed_id`, customer ID attribution, duplicate event suppression, and RPC cursor recovery.

---

## 1. Execution Environment & Compatibility Record

| Item | Value | Notes |
|---|---|---|
| **Executed Node.js Runtime** | **`v25.9.0`** | **Recorded per Option 3 approval.** Existing system Node.js was left unchanged. |
| **Pinned Reproducible Runtime** | **Node.js 24 LTS** | Pinned via [`.nvmrc`](../.nvmrc) (`24`) and [`package.json`](../package.json) (`"engines": { "node": "^24.0.0" }`). `npm install` emitted expected `EBADENGINE` advisory warning on `v25.9.0`. |
| **Installed SDK** | `@stellar/stellar-sdk@17.5.0` | Sole dependency (`engines.node: ">=22.12.0"`). No Rust, `stellar-cli`, or extra packages installed. |
| **Testnet RPC Health (`getHealth`)** | `status: "healthy"` | `latestLedger: 6259797`, `oldestLedger: 6138838`, `ledgerRetentionWindow: 120960` (~7 days). |
| **Disposable Testnet Sender** | `GDA3ZMSFUIEYYQEJF44SXBRC7D4HSFNNCEWJ5Z2CJ3HN24EHOFU7SA27` | Generated in-memory via `Keypair.random()`, funded via Friendbot (`https://friendbot.stellar.org`). Secret key was never logged or written to disk. |

---

## 2. Official Testnet SAC Asset Verification

Derived deterministically via `@stellar/stellar-sdk@17.5.0` (no invented contract IDs):

| Asset | Derivation | Verified Testnet SAC Contract ID |
|---|---|---|
| **Native XLM (used in PoC)** | `Asset.native().contractId(Networks.TESTNET)` | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| **Testnet USDC (reference)** | `new Asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5').contractId(Networks.TESTNET)` | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |

---

## 3. Base `C`-Address Acquisition & Deployment Requirement (Empirical Finding)

### How the Base `C`-Address Was Obtained (Zero Rust)
To obtain a real, reproducible, on-chain Soroban contract without installing Rust or `stellar-cli`, the PoC deployed a fresh Stellar Asset Contract for a disposable Testnet asset (`WFLOWPOC`, issued by the disposable sender) using `Operation.createStellarAssetContract`:

- **Base `C`-Address:** `CA7STSFPR7LPBXD4ZFYUB7SMJFPC4DSQQKM3QZJB6IQ7CQPW6DKXNK4V`
- **Deployment Tx Hash:** `ebbfe1c26760c9ff0aed7182c52521bbad56e17c21b0d71a59714f608113ed6e`
- **Deployment Ledger:** `6259800`
- **Explorer Link:** https://stellar.expert/explorer/testnet/tx/ebbfe1c26760c9ff0aed7182c52521bbad56e17c21b0d71a59714f608113ed6e

### Empirical Answer: Must the Base `C`-Contract Already Be Deployed to Receive SAC Transfers?
We empirically tested a live `simulateTransaction` call for `XLM_SAC.transfer(sender, undeployedWAddress, 10_000_000n)` targeting a deterministic **undeployed** contract ID (`sha256("w-flow:poc:undeployed-contract-check:v1")`):

- **Undeployed `C`-Address:** `CCKBT5O7CHT7VUSUKAVJ4EH2UCZBDLBREGN76D3IROORML74RVA6KFZX`
- **Derived `W`-Address (`id = 1`):** `WCKBT5O7CHT7VUSUKAVJ4EH2UCZBDLBREGN76D3IROORML74RVA6KAAAAAAAAAAAAF2SU`
- **Observed Testnet RPC Simulation Result:** **`simulationSucceeded: true`** (`error: null`).

**Why & Production Implication:**
- **At the SAC protocol level, NO:** The native XLM SAC stores contract balances inside its own persistent contract storage keyed by `DataKey::Balance(Address::Contract(raw_32_bytes))` and does **not** check whether a `ContractInstance` ledger entry exists at that `C...` ID.
- **At the W-Flow application/security level, YES (mandatory):** Sending funds to an undeployed `C...` address succeeds and locks funds inside SAC storage where **no contract exists to authorize withdrawal**, permanently stranding funds unless a contract can be deployed deterministically at that exact preimage. W-Flow **must always verify that the base `C...` vault contract is deployed and controlled on-chain before generating or issuing any `W...` deposit addresses**.

---

## 4. Real Testnet SAC Transfers & Decoded Event Evidence

All three transfers were executed on Stellar Testnet via native XLM SAC `transfer(from, to, amount)` with **`Memo.none()`** (no transaction memo). Customer IDs `9007199254740993` (`2^53 + 1`) and `9007199254740994` (`2^53 + 2`) were intentionally chosen above `Number.MAX_SAFE_INTEGER` (`9007199254740991`) to prove full `u64` `BigInt` precision preservation.

| # | Purpose | Intended Customer ID (`u64`) | Destination Address | Amount | Memo | Ledger / Close Time (UTC) | Transaction Hash & Explorer | Decoded RPC Event ID | Decoded `to_muxed_id` | Attribution Match |
|---|---|---|---|---|---|---|---|---|---|---|
| **Tx 1** | Muxed `W`-address deposit (Customer 1) | `9007199254740993` | `WA7STSFPR7LPBXD4ZFYUB7SMJFPC4DSQQKM3QZJB6IQ7CQPW6DKXMABAAAAAAAAAAHJ62` | `10,000,000` stroops (`1.0 XLM`) | `none` | `6259803` (`2026-12-15T08:17:48Z`) | [`a1db06c3d3bedc4f7d5ba6c7d2caba986e5aaea36185d018f24070d1fa885a6e`](https://stellar.expert/explorer/testnet/tx/a1db06c3d3bedc4f7d5ba6c7d2caba986e5aaea36185d018f24070d1fa885a6e) | `0026885649164509184-0000000000` | `9007199254740993` | **EXACT MATCH** |
| **Tx 2** | Muxed `W`-address deposit (Customer 2) | `9007199254740994` | `WA7STSFPR7LPBXD4ZFYUB7SMJFPC4DSQQKM3QZJB6IQ7CQPW6DKXMABAAAAAAAAAAKYN2` | `5,000,000` stroops (`0.5 XLM`) | `none` | `6259804` (`2026-12-15T08:17:53Z`) | [`10b08c109cdc83f901c238ff4343715feb95f9c4e8917122f43c765738f02eef`](https://stellar.expert/explorer/testnet/tx/10b08c109cdc83f901c238ff4343715feb95f9c4e8917122f43c765738f02eef) | `0026885653459427328-0000000000` | `9007199254740994` | **EXACT MATCH** |
| **Tx 3** | Control plain `C`-address deposit (unmuxed) | *(none)* | `CA7STSFPR7LPBXD4ZFYUB7SMJFPC4DSQQKM3QZJB6IQ7CQPW6DKXNK4V` | `2,000,000` stroops (`0.2 XLM`) | `none` | `6259805` (`2026-12-15T08:17:58Z`) | [`4d380152259bb830e1b8c04b029346d161237b34c8e473ac26c725f6398f7cef`](https://stellar.expert/explorer/testnet/tx/4d380152259bb830e1b8c04b029346d161237b34c8e473ac26c725f6398f7cef) | `0026885657754382336-0000000000` | `null` (bare `i128`) | **Confirmed unmuxed control** |

### Verified Event Schema Details
- All three events were emitted by `contractId = CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` with 4 topics:
  `["transfer", "GDA3ZMSFUIEYYQEJF44SXBRC7D4HSFNNCEWJ5Z2CJ3HN24EHOFU7SA27", "CA7STSFPR7LPBXD4ZFYUB7SMJFPC4DSQQKM3QZJB6IQ7CQPW6DKXNK4V", "native"]`.
- `topic[2]` (`to`) is **always the non-muxed base `C`-address** (`CA7STSFPR7LPBXD4ZFYUB7SMJFPC4DSQQKM3QZJB6IQ7CQPW6DKXNK4V`), confirming our RPC filter pattern (`[scvSymbol("transfer"), "*", baseC, "**"]`).
- Tx 1 and Tx 2 decoded `value` as `ScMap` (`{ amount: BigInt, to_muxed_id: BigInt }`); Tx 3 decoded `value` as a bare `i128` (`2000000n`).
- **On-chain SAC Balance Reconciliation (`XLM_SAC.balance(baseContractId)`):**
  - Before: `0` stroops
  - After: `17,000,000` stroops (`1.7 XLM`)
  - Exact delta: `+17,000,000` stroops (`10,000,000 + 5,000,000 + 2,000,000`).

---

## 5. Duplicate Event Processing & RPC Cursor Recovery Evidence

Tested live against `https://soroban-testnet.stellar.org` across the three real events above:

| Pass | Scenario | RPC Request Mode | Request Parameter | Events Returned | New Deposits Accepted | Duplicates Suppressed | Resulting Cursor |
|---|---|---|---|---:|---:|---:|---|
| **Pass A** | Initial poll (`limit: 1, maxPages: 1`) — simulates worker checkpoint after Event 1 | `startLedger` | `startLedger: 6259803` | 1 | 1 (Tx 1) | 0 | `0026885649164509184-0000000000` |
| **Pass B** | Duplicate delivery replay of ledger `6259803` (`limit: 1`) | `startLedger` | `startLedger: 6259803` | 1 | 0 | **1** (Tx 1 `eventId`) | `0026885649164509184-0000000000` |
| **Pass C (Page 0)** | **Cursor recovery** resuming from saved Event 1 cursor (`limit: 1`, `startLedger` omitted) | `cursor` | `cursor: 0026885649164509184-0000000000` | 1 | 1 (Tx 2) | 0 | `0026885653459427328-0000000000` |
| **Pass C (Page 1)** | Cursor pagination next page (`limit: 1`) | `cursor` | `cursor: 0026885653459427328-0000000000` | 1 | 1 (Tx 3) | 0 | `0026885657754382336-0000000000` |
| **Pass C (Page 2)** | Cursor pagination tip reached (`limit: 1`) | `cursor` | `cursor: 0026885657754382336-0000000000` | 0 | 0 | 0 | `0026885674934206463-4294967295` |
| **Pass D** | Full overlapping replay (`startLedger: 6259803, limit: 10`) | `startLedger` -> `cursor` | `startLedger: 6259803` | 3 (then 0) | 0 | **3** (Tx 1–3) | `0026885679229173759-4294967295` |

- **Final Verified Totals:** `uniqueDepositsAccepted = 3`, `totalDuplicatesSuppressed = 4`, zero missed events, zero double-credits.

---

## 6. Exact Test Results (Including Initial Failures & Fixes)

### SDK v17.5.0 API Findings Caught During Initial Test Runs
1. **Smoke test Run 1 (`node poc/smoke-test.mjs`) — FAILED:**
   - Error: `AssertionError: xdr.ScAddressType.scAddressTypeMuxedContract must exist in Protocol 30 SDK` (checked `typeof ... === 'function'`).
   - Root cause: In `@stellar/stellar-sdk@17.5.0`, `xdr.ScAddressType.scAddressTypeMuxedContract` is an enum object property (`{ name: 'scAddressTypeMuxedContract', value: 5 }`), not a factory function.
2. **Smoke test Run 2 (`node poc/smoke-test.mjs`) — FAILED:**
   - Error: `TypeError: decodedPayload.readBigUInt64BE is not a function`.
   - Root cause: `StrKey.decodeMuxedContract()` returns a standard `Uint8Array` (not a Node `Buffer`). Fixed by decoding the big-endian `u64` with `DataView.prototype.getBigUint64(32, false)`.
3. **Unit test Run 1 (`npm test`) — FAILED (4 pass / 2 fail):**
   - Error: `TypeError: valueScVal.switch is not a function` in `decodeSacTransferEvent`.
   - Root cause: `@stellar/stellar-sdk@17.5.0` XDR union objects expose `.type` rather than `.switch()`, and `scValToNative(valueScVal)` directly decodes both `ScMap` (`{ amount: BigInt, to_muxed_id: BigInt }`) and `i128` (`BigInt`) while preserving `BigInt` precision.

### Final Passing Test Runs
- **`npm run poc:smoke` (`node poc/smoke-test.mjs`):** **PASSED** (exit code `0`) — verified `StrKey.encodeMuxedContract` / `decodeMuxedContract` / `isValidMuxedContract`, `Address.fromString` / `toScVal` / `Address.fromScVal` / `scValToNative`, `xdr.ScAddressType.scAddressTypeMuxedContract.value === 5`, and official Testnet native XLM SAC derivation.
- **`npm test` (`node --test poc/poc.test.mjs`):** **PASSED (6 / 6 tests, 0 failures)** — verified official SAC IDs, `u64` boundary & `> 2^53` round-trip, unsafe JS number rejection, 4-topic SAC filter shape, `ScMap` vs bare `i128` decoding, spoofed-contract allowlist rejection, duplicate event suppression, cursor recovery, `endLedger` client cutoff, and `oldestLedger` retention-gap fail-closed error.
- **`npm run poc:run` (`node poc/run-testnet-poc.mjs`):** **PASSED** (exit code `0`, `1m4s`) — all live Testnet assertions passed with real transaction hashes and RPC events recorded above.

---

## 7. Security & Secret Hygiene Verification

- `.gitignore` was created before any dependency installation or script execution and explicitly ignores `.env`, `.env.*`, `*.key`, `*.pem`, `*secret*`, `*mnemonic*`, `*seed*`, and `node_modules/`.
- The disposable Friendbot sender keypair existed strictly in process memory during execution; no secret key was printed or written to disk.
- No mainnet credentials or wallets were used.

---

## 8. Reproducing This PoC

```bash
# Recommended: switch to Node 24 LTS via nvm/fnm (PoC verified on Node v25.9.0)
npm install
npm run poc:smoke
npm test
npm run poc:run
```
