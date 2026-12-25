# W-Flow — Judge's Guide

**Deposit infrastructure for Stellar smart accounts.**

- **Repository:** https://github.com/habtesh-dev/w-flow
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

Start with [README.md](README.md) and its architecture diagram, then inspect:

- `contracts/` — Soroban contract implementation.
- `apps/indexer/` — deposit event indexing and attribution.
- `apps/settler/` — controlled settlement and recovery.
- `apps/keeper/` — read-only operational monitoring.
- `apps/control-plane/` — tenant-isolated REST API.
- `packages/core/` — shared core logic.
- `packages/db/` — persistent operational state.
- `docs/` — architecture, design, audit, and engineering documentation.

### Verification Commands

- **Read-only historical Testnet evidence verifier:** `npm run verify:testnet` (requires no keys, secrets, Rust build, or Docker, and submits no Stellar transactions). It validates the committed Wasm manifest (`contracts/wflow-vault/wasm-manifest.json`), checks via read-only Soroban RPC that primary Testnet contract `CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY` and its on-chain `ContractCode` Wasm entry are live and match the pinned manifest SHA-256, verifies the local compiled Wasm binary (`target/wasm32v1-none/release/wflow_vault.wasm`) if present (or explicitly reports local binary verification as `SKIPPED` on a fresh clone where `target/` is gitignored), confirms all six historical Testnet transaction hashes return `HTTP 200` and `successful: true` on Testnet Horizon, and checks the documented `25 + 15 = 40 XLM` / `5 XLM` quarantined arithmetic. It fails closed on any manifest, on-chain, Horizon, or mismatched local-binary failure, and **does not** reproduce the full live end-to-end application demo. Its mocked unit tests run via `npm run test:verify:unit`.
- **Clean-clone disposable-account Testnet E2E demo:** `npm run demo:testnet` (see [README.md](README.md) for prerequisites and setup). Runs migrations and executes the full live Testnet deposit, quarantine, settlement, and restart-recovery workflow using disposable Friendbot accounts.
- **Core vs. operator-controlled sandbox test groups:** The core repository reports `166` automated tests (JS/TS unit, PostgreSQL integration, and Rust contract tests). Separately, `apps/demo-sandbox/` is an **operator-controlled Testnet sandbox** requiring separately provisioned sandbox keys and vault configuration; it is not a self-service judge application and is not publicly hosted (no hosted dashboard is claimed). Its `40` automated tests (`16` offline unit + `24` PostgreSQL integration) are a separate test group from the `166` core tests.

---

## 5. Security Boundaries

- The Indexer is read-only and does not hold signing keys.
- Keeper is read-only and does not directly perform on-chain signing.
- Settler uses an authorized Sweeper signer for settlement.
- Control Plane does not hold on-chain signing keys.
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
