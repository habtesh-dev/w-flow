# W-Flow — Claims and Evidence

- **Project:** W-Flow — Deposit infrastructure for Stellar smart accounts
- **Repository:** https://github.com/habtesh-dev/w-flow
- **Public Read-Only Operations Console:** https://w-flow-azure.vercel.app
- **Overview & Setup:** [README.md](README.md)
- **Judge's Guide:** [JUDGES.md](JUDGES.md)
- **Network evidence:** Stellar Testnet
- **License:** [Apache License 2.0](LICENSE)

---

## 1. Purpose

This document maps W-Flow's technical and product claims to implementation areas, reported automated tests, and verifiable Stellar Testnet evidence.

It distinguishes:

- What Stellar Protocol provides.
- What W-Flow implements.
- What has been demonstrated on Testnet.
- What remains unverified or outside the current implementation scope.

A successful transaction alone does not prove the complete application workflow. End-to-end behavior must be supported by the relevant implementation and test evidence as well.

---

## 2. Claims and Evidence Matrix

| Claim | Implementation / Evidence Area | Verification Evidence | Qualification |
|---|---|---|---|
| W-Flow supports CAP-84-based deposit attribution for Stellar smart accounts. | Soroban `WFlowVault`, Indexer, deposit attribution logic; `packages/core/` | Clean-clone Testnet E2E demo; 25 XLM and 15 XLM CAP-84 deposits | CAP-84 is a Stellar protocol capability, not invented by W-Flow. |
| CAP-84 deposits can be attributed without a transaction memo. | `WFlowVault` and Indexer event-processing flow | Two successful Testnet deposit transactions; `Memo.none()` in the demonstrated workflow | Requires a CAP-84-compatible wallet or payment interface. |
| Bare deposits can be quarantined rather than treated as attributed customer deposits. | Indexer, deposit classification and quarantine workflow | Successful 5 XLM bare-deposit Testnet transaction; end-to-end demo | Quarantine is an operational handling mechanism, not a guarantee that every possible deposit error is recoverable. |
| Authorized settlement can move attributed funds from the vault. | Soroban `WFlowVault` and Settler | Two successful settlement batches: 25 XLM and 15 XLM | Settlement uses the authorized Sweeper signer. |
| Settler can recover from a restart while a batch is submitted. | Settler persistence and recovery workflow | Testnet demo: Settler stopped and restarted during the submitted-batch scenario; second batch completed | This demonstrates the tested recovery scenario, not every possible infrastructure failure. |
| Duplicate settlement batches are prevented in the demonstrated recovery scenario. | Settler state management and idempotency controls | End-to-end Testnet demo; two batches completed without duplicate batches | Do not generalize this into a claim of universal exactly-once delivery across all external systems. |
| Final reconciliation can confirm that tracked and settled amounts match. | Reconciliation logic and PostgreSQL operational state | Final demo result: `MATCH`, `delta 0` | This is the observed result of the demonstrated Testnet scenario. |
| Keeper monitors operational health without holding signing authority. | `apps/keeper/` | Keeper integration test suite; documented security boundary | Keeper is read-only on-chain. It does not sign or submit on-chain transactions. |
| Control Plane exposes tenant-isolated REST operations. | `apps/control-plane/`, API and tenant-related database packages | API unit and integration test suites | Rate and in-flight limits are process-local; multi-replica deployments need a shared store or upstream gateway. |
| W-Flow uses a pinned `WFlowVault` v1 Wasm artifact. | Pinned contract Wasm artifact and deployment records (`contracts/wflow-vault/wasm-manifest.json`) | SHA-256: `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003` | Matching Wasm hashes do not mean the three contract IDs are the same deployment. |
| W-Flow provides a public, read-only Operations Console for inspecting Testnet evidence and live on-chain verification. | `apps/ops-console/`, `api/index.ts`, Vercel Production (`https://w-flow-azure.vercel.app`) | `5` Operations Console unit tests; live unauthenticated checks returning `mode: "proof"`, `readOnly: true`, `liveVerify: "VERIFIED"`, `6/6` Horizon txs, `405` on mutations | Public deployment runs strictly in Testnet Proof Mode (historical E2E evidence + live read-only RPC/Horizon checks). Live Control-Plane BFF connectivity is not enabled publicly and it is not a production custody dashboard. |

---

## 3. Verified Testnet Evidence

The following records correspond to the clean-clone end-to-end Testnet deployment and demonstration.

### Primary Demonstration Deployment

- **WFlowVault contract:** `CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY`
- [View contract on Stellar Expert](https://stellar.expert/explorer/testnet/contract/CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY)
- **Pinned Wasm SHA-256:** `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`

### Demonstrated Transactions

| Operation | Amount | Transaction Hash | Result |
|---|---|---|---|
| `WFlowVault` deployment | — | `9f4c8243fa09342dfde06b7c5da060670469ec768c3475988d703b6c29768a27` | Successful |
| CAP-84 deposit 1 | 25 XLM | `62c1cc57dc5487bbc7dd7a92d2e8875cbd184221de6dedc8d247715c49acf31f` | Successful |
| Bare deposit | 5 XLM | `5ebce357bafa3748035908d90f58edd22b941e43b0275571186d65e9ac4d913f` | Successful; quarantined by the demonstrated workflow |
| Settlement batch 1 | 25 XLM | `1bf28863a1552aa1d9a32154c7697787e5834c4f57cb4554bb00cfac66749c83` | Successful |
| CAP-84 deposit 2 | 15 XLM | `abafc13ae554552f251f7fdfedbb189a4c313a182e0f68bc6c685bbef05a3005` | Successful |
| Settlement batch 2 | 15 XLM | `33a350a3f9d7d1b42423f7d4d3fff9eda41524f26b995224cbf9e5f5dcd9123b` | Successful |

All six transaction hashes were independently checked against Stellar Testnet Horizon, returning `HTTP 200` and `successful: true`.

### Transaction Links

- [Deployment](https://stellar.expert/explorer/testnet/tx/9f4c8243fa09342dfde06b7c5da060670469ec768c3475988d703b6c29768a27)
- [CAP-84 deposit — 25 XLM](https://stellar.expert/explorer/testnet/tx/62c1cc57dc5487bbc7dd7a92d2e8875cbd184221de6dedc8d247715c49acf31f)
- [Bare deposit — 5 XLM](https://stellar.expert/explorer/testnet/tx/5ebce357bafa3748035908d90f58edd22b941e43b0275571186d65e9ac4d913f)
- [Settlement batch 1 — 25 XLM](https://stellar.expert/explorer/testnet/tx/1bf28863a1552aa1d9a32154c7697787e5834c4f57cb4554bb00cfac66749c83)
- [CAP-84 deposit — 15 XLM](https://stellar.expert/explorer/testnet/tx/abafc13ae554552f251f7fdfedbb189a4c313a182e0f68bc6c685bbef05a3005)
- [Settlement batch 2 — 15 XLM](https://stellar.expert/explorer/testnet/tx/33a350a3f9d7d1b42423f7d4d3fff9eda41524f26b995224cbf9e5f5dcd9123b)

### Read-Only Automated Evidence Verifier

Run `npm run verify:testnet` (`scripts/verify-testnet.ts`) to independently check the recorded evidence without keys, secrets, Rust build, Docker, or submitting any Stellar transactions:

- Validates the committed Wasm manifest (`contracts/wflow-vault/wasm-manifest.json`) against the pinned SHA-256 (`528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`).
- Queries Stellar Testnet Soroban RPC (read-only `getLedgerEntries`) to confirm `CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY` and its on-chain `ContractCode` Wasm entry are live and hash to the pinned manifest SHA-256.
- Verifies the local compiled Wasm binary (`target/wasm32v1-none/release/wflow_vault.wasm`) if present on disk, failing closed on any hash or size mismatch; if absent on a fresh clone (since `target/` is gitignored), explicitly reports local binary integrity as `SKIPPED` (not verified).
- Queries Stellar Testnet Horizon for all six historical transaction hashes above and requires `HTTP 200` with `successful: true`.
- Checks the documented demo arithmetic (`25 + 15 = 40 XLM` attributed/swept; `5 XLM` bare deposit classified as quarantined per documented demo evidence).

**Scope limitation:** `npm run verify:testnet` is strictly read-only. On a fresh clone without a local Rust build, it verifies the on-chain deployed Wasm hash against the manifest and explicitly reports local Wasm binary verification as `SKIPPED` (not verified). It does not infer application-level quarantine or settlement execution solely from Horizon `successful: true` responses, and does not reproduce the full live end-to-end application demo (use `npm run demo:testnet` for that). Mocked validation unit tests for the verifier run offline via `npm run test:verify:unit`.

### Demonstrated Outcome

- CAP-84 deposits attributed: `40 XLM` (`25 + 15`).
- Settlement completed: `40 XLM` across two batches.
- Bare deposit quarantined: `5 XLM`.
- Duplicate settlement batches observed: `0` in the demonstrated restart-recovery scenario.
- Final reconciliation: `MATCH`.
- Reconciliation delta: `0`.

These are Testnet demonstration results, not production volume, customer funds, or evidence of commercial adoption.

---

## 4. Additional Deployment Records

The repository and prior Testnet records also contain two separate `WFlowVault` deployments:

| Purpose | Contract ID |
|---|---|
| Earlier end-to-end Testnet deployment | `CBY4SRMJIDYBQT52DPHST4IKSJQIUBB2KY4YLHWEGJN4HC2BUOBEEV3W` |
| Keeper rescue demonstration | `CC5ZK7DIJZ6GNPKYREFV4PXEU5RONCF54OILOPJARNT33VAHEW6L7ST6` |

These are separate contract deployments. They use the same pinned `WFlowVault` v1 Wasm artifact, but they are not the primary contract used for the six-transaction demonstration above.

---

## 5. Automated Test Evidence

W-Flow tracks its test suites distinctly without inflating or double-counting totals:

### Authoritative Offline Unit Suites (`npm test` — 8 Non-Overlapping Suites)

| Suite | Command | Verified Result | Network / DB Required |
|---|---|---|---|
| CAP-84 PoC codecs & ingestion | `npm run test:poc` | 6 passed, 0 failed | Offline |
| Core domain, state machines, accounting | `npm run test:core` | 36 passed, 0 failed | Offline |
| DB migration & helper unit checks | `npm run test:db:unit` | 9 passed, 0 failed | Offline |
| Indexer config, retry & boundary checks | `npm run test:indexer:unit` | 15 passed, 0 failed | Offline |
| Settler XDR signer, lock & policy checks | `npm run test:settler:unit` | 17 passed, 0 failed | Offline |
| Keeper consensus, lock & boundary checks | `npm run test:keeper:unit` | 3 passed, 0 failed | Offline |
| Control-Plane auth, proxy, rate-limit & OpenAPI checks | `npm run test:api:unit` | 22 passed, 0 failed | Offline |
| Read-only Testnet verifier mocked unit tests | `npm run test:verify:unit` | 5 passed, 0 failed | Offline |
| **Subtotal (`npm test`)** | **`npm test`** | **113 passed, 0 failed** | **Offline** |

### Separate Additional Test Groups (Tracked Distinctly — Never Merged Into `npm test`)

| Test Group | Command | Reported / Verified Scope | Relationship to Other Suites |
|---|---|---|---|
| Operations Console unit & Vercel adapter suite | `npx tsx --test apps/ops-console/test/ops-console.unit.test.ts` | 5 passed, 0 failed (verified offline) | Distinct from the `113` tests in `npm test` |
| PostgreSQL `16.16` integration suites | `npm run test:{db,indexer,settler,keeper,api}:integration` | 48 historical core integration tests + 2 Phase 5 `/v1/summary` tests in `test:api:integration` (requires local Docker PostgreSQL) | No overlap with offline unit suites |
| Rust Soroban contract tests | `cargo test --manifest-path contracts/wflow-vault/Cargo.toml` | 10 passed (requires Rust toolchain) | No overlap with JS/TS suites |
| Optional `apps/demo-sandbox/` tests | `npx tsx --test apps/demo-sandbox/test/*.test.ts` | 40 tests (16 offline unit + 24 PostgreSQL integration) | Separate operator-controlled sandbox package |

*Reconciliation note:* The earlier `166` core total cited in pre-console audits equaled `108` core JS/TS unit tests (the 7 core suites prior to adding `5` `test:verify:unit` tests to `npm test`) + `48` historical PostgreSQL integration tests + `10` Rust tests. None of these test figures should be presented as an independent third-party audit or as proof that every possible runtime condition has been tested.

For reproducibility, use the exact commands documented in [README.md](README.md).

---

## 6. Security Boundaries

W-Flow separates on-chain authority from off-chain operational services.

| Component | Responsibility | Signing Authority |
|---|---|---|
| `WFlowVault` | Soroban contract for vault operations and controlled settlement | Contract authorization rules |
| Indexer | Reads and processes deposit events | No signing keys |
| Keeper | Monitors operational state and reconciliation | No signing keys; read-only on-chain |
| Settler | Executes authorized settlement operations | Uses the authorized Sweeper signer |
| Control Plane | Tenant-isolated REST API and operational controls | No on-chain signing keys |
| Operations Console (`apps/ops-console`) | Public read-only BFF & UI (`https://w-flow-azure.vercel.app`) | None (`GET`/`HEAD` only; zero signing keys, DB URLs, or API secrets in browser; Vercel adapter enforces Proof Mode) |
| PostgreSQL | Persistent operational and audit state | No on-chain signing authority |

**Important distinction:** Keeper operational halts and resume records control off-chain processing and PostgreSQL audit state. They do not invoke Soroban `pause()`, `unpause()`, rescue, or TTL-extension operations. On-chain actions remain separate.

---

## 7. Known Limitations and Uncompleted Work

W-Flow should not be represented as Mainnet-ready or independently security-audited.

The following limitations remain relevant:

- **No independent third-party security audit.** The project has internal engineering and automated test evidence, not a completed external audit.
- **No external KMS/HSM signer integration.** An external KMS/HSM-backed signing integration and third-party security review are required before Mainnet deployment.
- **Testnet demonstration only.** The cited transactions are Stellar Testnet records, not production transactions.
- **No verified external customer adoption or pilot.** Customer demand and product-market fit remain unvalidated.
- **Public Operations Console scope (`apps/ops-console`) & non-public sandbox (`apps/demo-sandbox`).** The public dashboard at https://w-flow-azure.vercel.app runs strictly in read-only **Sanitized Testnet Proof Mode** (historical Testnet E2E evidence + live read-only Soroban RPC/Horizon verification). It is **not** connected to a live Control Plane, is **not** a live production custody dashboard, and exposes no write, sweep, pause, rescue, or resume controls. Separately, `apps/demo-sandbox/` is an operator-controlled Testnet sandbox requiring separately provisioned sandbox keys and vault configuration; it is not a self-service judge application and is not publicly hosted.
- **Multi-replica rate limiting.** Control Plane rate and in-flight limiters are process-local. Multi-replica hosting requires a shared store or upstream gateway.
- **Deferred integrations.** A client TypeScript SDK, webhook delivery, hosted billing and tenant-onboarding UI, and external KMS/HSM integration are not claimed as completed features.
- **Wallet compatibility.** Memo-less CAP-84 flows depend on compatible wallets and payment interfaces. W-Flow does not make every Stellar wallet CAP-84-compatible.

---

## 8. Claims We Deliberately Do Not Make

W-Flow does not claim to:

- Have invented Stellar CAP-84 or `W`-addresses.
- Eliminate every deposit error or guarantee recovery of every missing or incorrect deposit.
- Support every Stellar wallet or exchange without integration work.
- Be Mainnet-ready or independently audited.
- Have paying customers, production adoption, or validated product-market fit.
- Provide universal exactly-once settlement guarantees under every failure condition.
- Use AI to predict deposits, settlement outcomes, or financial risk.

---

## 9. Judge Verification Path

Judges can verify the project through:

1. The public read-only Operations Console at https://w-flow-azure.vercel.app (Testnet Proof Mode + live read-only on-chain verification).
2. The public GitHub repository and [README.md](README.md).
3. The primary `WFlowVault` Testnet contract (`CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY`).
4. The six transaction links listed above (and the read-only `npm run verify:testnet` verifier).
5. The documented live Testnet demo workflow (`npm run demo:testnet`).
6. The repository's automated test commands and test suites (`npm test` + Operations Console unit suite).
7. The explicit security boundaries and limitations in this document.

**W-Flow's central claim:** It provides operational deposit infrastructure around Stellar smart accounts, connecting CAP-84 deposit attribution with indexing, quarantine, controlled settlement, recovery, reconciliation, and monitoring.
