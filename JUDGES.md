# W-Flow — Judge's Guide

**Deposit infrastructure for Stellar smart accounts.**

- **Repository:** https://github.com/habtesh-dev/w-flow
- **Public Read-Only Operations Console (Testnet Proof Mode):** https://w-flow-azure.vercel.app
- **Overview & Setup:** [README.md](README.md)
- **Claims & Evidence Matrix:** [CLAIMS.md](CLAIMS.md)
- **License:** [Apache License 2.0](LICENSE)

---

## 1. What Does W-Flow Do?

W-Flow is open-source deposit infrastructure built around Stellar Protocol 30 and CAP-84. It provides:

- CAP-84 deposit attribution.
- Soroban smart-contract custody through `WFlowVault`.
- Deposit indexing and quarantine.
- Controlled settlement through an authorized Settler.
- Recovery and reconciliation.
- Read-only operational monitoring.
- A tenant-isolated REST Control Plane.
- A public, strictly read-only Operations Console (`https://w-flow-azure.vercel.app`) running in Sanitized Testnet Proof Mode with live read-only Testnet RPC/Horizon verification.

W-Flow builds operational infrastructure around Stellar's CAP-84 capability. It does not claim to have invented CAP-84 or `W`-addresses.

---

## 2. Testnet Deployment

### Primary Clean-Clone E2E `WFlowVault` Deployment (December 21, 2026)

- **Contract ID:** `CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY`
- [View contract on Stellar Expert](https://stellar.expert/explorer/testnet/contract/CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY)
- [View deployment transaction](https://stellar.expert/explorer/testnet/tx/9f4c8243fa09342dfde06b7c5da060670469ec768c3475988d703b6c29768a27)

### Other Documented Testnet Deployments

The repository also records earlier E2E and Keeper rescue deployments in [README.md](README.md):

- **Earlier E2E vault:** `CBY4SRMJIDYBQT52DPHST4IKSJQIUBB2KY4YLHWEGJN4HC2BUOBEEV3W`
- **Keeper rescue vault:** `CC5ZK7DIJZ6GNPKYREFV4PXEU5RONCF54OILOPJARNT33VAHEW6L7ST6`

These deployments use the same pinned `WFlowVault` v1 Wasm (`528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`). They are separate deployments, not the same contract address.

---

## 3. Existing Testnet Demonstration

| Operation | Testnet Evidence |
|---|---|
| Contract deployment | [Deployment transaction](https://stellar.expert/explorer/testnet/tx/9f4c8243fa09342dfde06b7c5da060670469ec768c3475988d703b6c29768a27) |
| First CAP-84 deposit: 25 XLM | [Transaction](https://stellar.expert/explorer/testnet/tx/62c1cc57dc5487bbc7dd7a92d2e8875cbd184221de6dedc8d247715c49acf31f) |
| Bare deposit: 5 XLM | [Transaction](https://stellar.expert/explorer/testnet/tx/5ebce357bafa3748035908d90f58edd22b941e43b0275571186d65e9ac4d913f) |
| First settlement batch | [Transaction](https://stellar.expert/explorer/testnet/tx/1bf28863a1552aa1d9a32154c7697787e5834c4f57cb4554bb00cfac66749c83) |
| Second CAP-84 deposit: 15 XLM | [Transaction](https://stellar.expert/explorer/testnet/tx/abafc13ae554552f251f7fdfedbb189a4c313a182e0f68bc6c685bbef05a3005) |
| Second settlement batch after recovery | [Transaction](https://stellar.expert/explorer/testnet/tx/33a350a3f9d7d1b42423f7d4d3fff9eda41524f26b995224cbf9e5f5dcd9123b) |

### Reported Demonstration Outcome

- `25 XLM + 15 XLM = 40 XLM` attributed through CAP-84 without transaction memos.
- Separate `5 XLM` bare deposit quarantined.
- `40 XLM` swept across two settlement batches.
- Settler restart recovery demonstrated.
- No duplicate settlement batches in the demonstration.
- Final reconciliation: `MATCH`, `delta 0`.

These are Testnet demonstration results, not production customer activity.

---

## 4. How to Evaluate W-Flow

Start with the **Public Read-Only Operations Console** at https://w-flow-azure.vercel.app (zero installation required) and [README.md](README.md):

- **Public Operations Console (`https://w-flow-azure.vercel.app`):**
  - Strictly **read-only** (`GET`/`HEAD` only; `POST`/`PUT`/`PATCH`/`DELETE` return `HTTP 405`), running in **Sanitized Testnet Proof Mode** (`mode: "proof"`, `readOnly: true`, zero signing keys, zero database credentials, zero Control-Plane API keys).
  - Separates **(A) Historical Testnet E2E Evidence** (`HISTORICAL_TESTNET_EVIDENCE` — the 6-transaction December 21, 2026 clean-clone run, never presented as live production volume), **(B) Live Read-Only On-Chain Verification** (`liveChainVerification: VERIFIED`, checking the live contract, pinned Wasm SHA-256, and `6/6` transactions via Testnet Soroban RPC and Horizon), and **(C) Optional Live Control-Plane Connectivity** (not enabled or configured on the public deployment).
  - Covers three screens: **Overview** (`/`), **Deposit Explorer** (`/deposits`), and **Settlement & Security** (`/security`).

Then inspect the repository implementation:

- `contracts/` — Soroban contract implementation.
- `apps/indexer/` — deposit event indexing and attribution.
- `apps/settler/` — controlled settlement and recovery.
- `apps/keeper/` — read-only operational monitoring.
- `apps/control-plane/` — tenant-isolated REST API (including `GET /v1/summary`).
- `apps/ops-console/` — read-only Operations Console BFF, UI, and brand assets (`api/index.ts` Vercel Proof-Mode adapter).
- `packages/core/` — shared core logic.
- `packages/db/` — persistent operational state.
- `docs/` — architecture, design, brand (`docs/brand/`), audit, and engineering documentation.

### Verification Commands

- **Offline unit test suites:** `npm test` runs all `8` offline unit suites (`113` tests total: `test:poc` 6, `test:core` 36, `test:db:unit` 9, `test:indexer:unit` 15, `test:settler:unit` 17, `test:keeper:unit` 3, `test:api:unit` 22, `test:verify:unit` 5). Separately, `npx tsx --test apps/ops-console/test/ops-console.unit.test.ts` runs `5` Operations Console unit tests (kept distinct from the `113`-test core offline suite total).
- **Read-only historical Testnet evidence verifier:** `npm run verify:testnet` (requires no keys, secrets, Rust build, or Docker, and submits no Stellar transactions). It validates the committed Wasm manifest (`contracts/wflow-vault/wasm-manifest.json`), checks via read-only Soroban RPC that primary Testnet contract `CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY` and its on-chain `ContractCode` Wasm entry are live and match the pinned manifest SHA-256, verifies the local compiled Wasm binary (`target/wasm32v1-none/release/wflow_vault.wasm`) if present (reporting `9/10 PASS, 1 SKIPPED` on a fresh clone where `target/` is gitignored, and `10/10 PASS` when the local Rust Wasm artifact is built), confirms all six historical Testnet transaction hashes return `HTTP 200` and `successful: true` on Testnet Horizon, and checks the documented `25 + 15 = 40 XLM` / `5 XLM` quarantined arithmetic. It fails closed on any manifest, on-chain, Horizon, or mismatched local-binary failure, and **does not** reproduce the full live end-to-end application demo. Its mocked unit tests run via `npm run test:verify:unit`.
- **Clean-clone disposable-account Testnet E2E demo:** `npm run demo:testnet` (see [README.md](README.md) for prerequisites and setup). Runs migrations and executes the full live Testnet deposit, quarantine, settlement, and restart-recovery workflow using disposable Friendbot accounts.
- **Test-count reconciliation:** The earlier `166` core baseline represented `108` core JS/TS unit tests (before adding `5` `test:verify:unit` tests to reach `113` in `npm test`), `48` PostgreSQL integration tests (subsequently expanded with `2` `GET /v1/summary` tests in `test:api:integration`), and `10` Rust contract tests. Operations Console (`5` unit tests) and the separate operator-controlled `apps/demo-sandbox/` package (`40` tests: `16` unit + `24` integration; not publicly hosted) are tracked independently and never merged into the core test totals.

---

## 5. Security Boundaries

- The Indexer is read-only and does not hold signing keys.
- Keeper is read-only and does not directly perform on-chain signing.
- Settler uses an authorized Sweeper signer for settlement.
- Control Plane does not hold on-chain signing keys.
- Operations Console (`apps/ops-console`, hosted publicly at `https://w-flow-azure.vercel.app`) is strictly `GET`/`HEAD`-only, enforces strict CSP (`default-src 'self'`), holds zero signing keys or database credentials, and forces Sanitized Testnet Proof Mode in its Vercel adapter (`api/index.ts`).
- Off-chain operational halts are distinct from Soroban contract pause, unpause, rescue, or TTL operations.

---

## 6. Current Limitations

- Testnet demonstrated; not Mainnet-ready.
- No independent third-party security audit.
- External KMS/HSM signer integration remains future work.
- Multi-replica deployment requires appropriate shared rate-limit and in-flight state.
- External customer adoption and commercial demand remain unvalidated.

---

## 7. Project License

[Apache License 2.0](LICENSE).
