# W-Flow

**W-Flow — Deposit infrastructure for Stellar smart accounts.**

Open-source Stellar Protocol 30 / CAP-84 deposit identification, persistent event indexing, automated settlement, and read-only safety monitoring for developers and fintech businesses.

---

## Quick Judge Verification

Start here for fast, zero-installation or no-key evaluation (see also [`JUDGES.md`](JUDGES.md) and [`CLAIMS.md`](CLAIMS.md)):

- **Public Read-Only Operations Console (Zero-Install):** https://w-flow-azure.vercel.app
  - Runs strictly in **Read-Only Testnet Proof Mode** (`mode: "proof"`, `readOnly: true`, `GET`/`HEAD`-only, zero signing keys, zero database credentials, strict `Content-Security-Policy: default-src 'self'`).
  - Clearly distinguishes:
    1. **Historical Testnet E2E Evidence (`HISTORICAL_TESTNET_EVIDENCE`):** displays the verified December 21, 2026 clean-clone 6-transaction demonstration on `CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY` (never presented as live production customer volume).
    2. **Live Read-Only On-Chain Verification (`liveChainVerification: VERIFIED`):** queries Stellar Testnet Soroban RPC and Horizon server-side on request to confirm the live contract instance, pinned `ContractCode` Wasm SHA-256, and all `6/6` historical transactions.
    3. **Live Control-Plane BFF Mode (Not Enabled Publicly):** optional server-side reader-scoped API connectivity (`OPS_CONSOLE_MODE=live`) is **not** configured or exposed on the public Vercel deployment.
  - This console is a read-only Testnet verification interface — **not** a live production custody dashboard, **not** Mainnet-ready, and **not** independently audited.

```bash
npm install
npm test                # Runs all 8 offline unit suites (113 tests; no Docker, keys, or network)
npx tsx --test apps/ops-console/test/ops-console.unit.test.ts  # 5 separate Operations Console unit tests
npm run verify:testnet  # Read-only Testnet evidence verifier (no keys, Docker, Rust, or txs)
```

- **`npm run verify:testnet`** is strictly **read-only**: it validates `contracts/wflow-vault/wasm-manifest.json`, checks live on-chain `ContractInstance` and `ContractCode` Wasm entries for primary contract `CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY` via Soroban RPC, confirms all six historical Testnet transactions on Horizon, and checks documented arithmetic (reporting `9/10 PASS, 1 SKIPPED` on a fresh clone where `target/` is gitignored, and `10/10 PASS` when the local Rust Wasm artifact is built).
- **`npm run demo:testnet`** is a **separate live Stellar Testnet demonstration** (requires Docker PostgreSQL; see [How to Run the Demo](#how-to-run-the-demo)) that generates disposable Friendbot accounts and **signs and broadcasts real Testnet transactions**.

---

## Who W-Flow Is For

- **Stellar fintechs and payment providers** receiving customer SAC token deposits without requiring users to manually attach error-prone Stellar memos (from CAP-84-compatible wallets and payment interfaces).
- **Soroban smart-account and wallet applications** needing memo-less per-customer deposit attribution into a shared vault contract.
- **Custodial platforms and exchanges** migrating from single-account memo routing to contract-level custody controls, allowlists, and auditable reconciliation.
- **Infrastructure developers** who want an open-source, restart-safe PostgreSQL indexer, settlement worker, and safety monitor rather than building ad-hoc RPC polling scripts.

*Validation status:* W-Flow addresses a documented Stellar ecosystem workflow gap (memo-less customer attribution and safe custody sweep automation on Soroban). No external customer deployments, pilot commitments, commercial partnerships, or validated product-market fit are claimed at this stage.

---

## What W-Flow Adds Beyond Native CAP-84

Stellar Protocol 30 / **CAP-84** natively specifies `W`-address encoding (`StrKey` muxed contract addresses) and emits `to_muxed_id` inside Stellar Asset Contract (SAC) transfer events. W-Flow builds **on top of** native CAP-84 rather than replacing it, adding the operational custody and settlement layer required to use `W`-addresses safely:

1. **Immutable `WFlowVault` Custody Contract (`contracts/wflow-vault`):** Separates Admin, Sweeper, and Pauser roles, enforces hard-capped token/destination allowlists, fixed-window sweep limits, monotonic `SweepNonce`, and persistent `UsedSweepId` replay protection.
2. **Persistent Event Indexer (`apps/indexer`):** Atomically ingests SAC (`transfer`, `mint`, `clawback`) and vault (`wflow_sweep`, `wflow_rescue`, `wflow_pause`) events with per-page checkpoint compare-and-swap, failover, backfill, and fail-closed quarantining of bare/unattributed/unknown deposits.
3. **Recovery-First Settlement Worker (`apps/settler`):** Multi-vault scheduler with PostgreSQL advisory locks (`vault lock -> signer lock`), write-ahead transaction tracking (`PREPARING -> SUBMITTING -> SUBMITTED -> CONFIRMED`), explicit `simulateTransaction` / `restorePreamble` archival rejection, and independent raw-XDR validation inside a pluggable `VaultSigner`.
4. **Read-Only Safety Keeper (`apps/keeper`):** Zero-signing-key monitor that cross-checks on-chain Wasm hash, roles, pause state, and balances across RPC providers, detects indexer/settler delays and out-of-band rescues, halts fail-closed on drift or disagreement, and never auto-resumes halted vaults.
5. **Control-Plane HTTP API (`apps/control-plane`):** Zero-signing-key, tenant-isolated REST API (`openapi.yaml`) for idempotent customer and CAP-84 `W`-address provisioning, deposit and settlement visibility, vault health reporting, and API key rotation/revocation—supporting both `self_hosted` and `hosted` deployments from one codebase.

---

## Architecture

```mermaid
flowchart LR
    Wallet["CAP-84 Wallet / Payment Interface"]
    Bare["Bare C-Address Sender"]
    Vault["WFlowVault v1 - Soroban Contract"]
    Treasury["Allowlisted Treasury"]

    Indexer["Indexer - Read-only"]
    DB[("PostgreSQL - Event and Operational State")]
    Settler["Settler - Sweeper-only Signing"]
    Keeper["Keeper - Read-only Monitor"]
    API["Control Plane - Tenant-isolated REST API"]

    Wallet -->|"CAP-84 SAC transfer"| Vault
    Bare -.->|"Bare transfer quarantined"| Vault

    Vault -->|"Stellar RPC events"| Indexer
    Indexer -->|"Atomic ingestion and attribution"| DB

    DB -->|"Eligible deposits and locks"| Settler
    Settler -->|"Authorized sweep"| Vault
    Vault -->|"Swept token transfer"| Treasury

    Keeper -->|"Read-only state and Wasm checks"| Vault
    Keeper -->|"Reconciliation and off-chain operational halts"| DB

    API -->|"W-address provisioning and read queries"| DB
```

| Component | Responsibility | Signing Keys |
|---|---|---|
| `contracts/wflow-vault` | Immutable Rust/Soroban `WFlowVault` v1 contract | On-chain auth enforcement |
| `packages/core` | Zero-I/O TypeScript domain, CAP-84 codecs, exact `bigint` `u64`/`i128`, state machines, reconciliation | None |
| `packages/db` | PostgreSQL 16+ schema, checksum-verified forward-only migrations (`0001`–`0006`, including `0005_security_reconciliation_hardening.sql` and `0006_vault_resume_backfill_guard.sql`), advisory locks, repositories | None |
| `apps/indexer` | Read-only Stellar RPC event ingestion, attribution, quarantine, and backfill. | None (enforced at boot) |
| `apps/settler` | Multi-vault recovery-first settlement worker & pluggable `VaultSigner` | Sweeper-role signing authority only; Admin and Pauser roles are not provided. |
| `apps/keeper` | Read-only safety monitor, multi-provider checks, reconciliation, and off-chain operational halt/resume controls. | None (enforced at boot) |
| `apps/control-plane` | Tenant-isolated HTTP API for CAP-84 provisioning, deposit queries, settlement status, tenant operational summary (`GET /v1/summary`), vault health, and API key lifecycle. | None (enforced at boot) |
| `apps/ops-console` | Read-only Operations Console BFF & UI (`https://w-flow-azure.vercel.app` in Sanitized Proof Mode with live Testnet RPC/Horizon verification; optional self-hosted reader-scoped Live BFF mode). | None (enforced at boot; `GET`/`HEAD` only) |

The core W-Flow services power custody, indexing, settlement, monitoring, and the Control-Plane API. `apps/ops-console` is a strictly read-only BFF/UI deployed publicly in Testnet Proof Mode (`https://w-flow-azure.vercel.app`), while `apps/demo-sandbox` is a separate operator-controlled Testnet sandbox and is not publicly hosted.

---

## Verified Stellar Testnet Deployment

All contracts below run the exact immutable `WFlowVault` v1 Wasm pinned in [`contracts/wflow-vault/wasm-manifest.json`](contracts/wflow-vault/wasm-manifest.json):

- **Network:** Stellar Testnet (`Test SDF Network ; September 2015`)
- **Pinned `WFlowVault` v1 Wasm SHA-256:** `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003` (`16,524` bytes)
- **Official Testnet Native XLM SAC:** `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`
- **Primary Clean-Clone E2E `WFlowVault` Contract ID (also verified by `npm run verify:testnet` and detailed in [`JUDGES.md`](JUDGES.md) / [`CLAIMS.md`](CLAIMS.md)):** [`CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY`](https://stellar.expert/explorer/testnet/contract/CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY)
  - Deploy Vault: [`9f4c8243...29768a27`](https://stellar.expert/explorer/testnet/tx/9f4c8243fa09342dfde06b7c5da060670469ec768c3475988d703b6c29768a27)
  - CAP-84 `W`-Address Deposit #1 (`25 XLM`): [`62c1cc57...49acf31f`](https://stellar.expert/explorer/testnet/tx/62c1cc57dc5487bbc7dd7a92d2e8875cbd184221de6dedc8d247715c49acf31f)
  - Bare Deposit (`5 XLM`, quarantined): [`5ebce357...ac4d913f`](https://stellar.expert/explorer/testnet/tx/5ebce357bafa3748035908d90f58edd22b941e43b0275571186d65e9ac4d913f)
  - Settlement Batch #1 (`25 XLM`): [`1bf28863...66749c83`](https://stellar.expert/explorer/testnet/tx/1bf28863a1552aa1d9a32154c7697787e5834c4f57cb4554bb00cfac66749c83)
  - CAP-84 `W`-Address Deposit #2 (`15 XLM`): [`abafc13a...ef05a305`](https://stellar.expert/explorer/testnet/tx/abafc13ae554552f251f7fdfedbb189a4c313a182e0f68bc6c685bbef05a3005)
  - Settlement Batch #2 after Recovery (`15 XLM`): [`33a350a3...5dcd9123b`](https://stellar.expert/explorer/testnet/tx/33a350a3f9d7d1b42423f7d4d3fff9eda41524f26b995224cbf9e5f5dcd9123b)
- **Historical Earlier E2E Vault Contract ID:** [`CBY4SRMJIDYBQT52DPHST4IKSJQIUBB2KY4YLHWEGJN4HC2BUOBEEV3W`](https://stellar.expert/explorer/testnet/contract/CBY4SRMJIDYBQT52DPHST4IKSJQIUBB2KY4YLHWEGJN4HC2BUOBEEV3W)
  - Deploy Vault (ledger `6353437`): [`4dbf4198...a0eaaf8b`](https://stellar.expert/explorer/testnet/tx/4dbf419817db272f7a2dac59525457fec7ef4ada39066e553fae6224a0eaaf8b)
  - CAP-84 `W`-Address Deposit #1 — `25,000,000` stroops, `Memo.none()`, `u64` muxed ID `9007199254741007` (ledger `6353440`): [`255c5e43...cb558d240`](https://stellar.expert/explorer/testnet/tx/255c5e4375aa641d44bc255d7cf2b9570e62c363edbf9d899bd44e6cb558d240)
  - Bare Deposit — `5,000,000` stroops quarantined, never swept (ledger `6353442`): [`60b3cb9e...654d33aa`](https://stellar.expert/explorer/testnet/tx/60b3cb9e1e8dad12bd8610b2d607ba9c2bf3c544a7514cb7a1bdb8ca654d33aa)
  - Authorized Sweep #1 — `nonce = 0`, `25,000,000` stroops to Treasury (ledger `6353447`): [`656a3acd...2ae68622`](https://stellar.expert/explorer/testnet/tx/656a3acd5ce29887252c4acfaca101956b28c0a523b812ce27c780be2ae68622)
  - Restart-Verified Sweep #2 — `nonce = 1`, `15,000,000` stroops to Treasury (ledger `6353454`): [`d39062b3...79568614`](https://stellar.expert/explorer/testnet/tx/d39062b3eb463873d2abbc5e44f4f297c710f20e9e4ab52c92461aff79568614)
- **Historical Keeper Rescue-Detection Vault Contract ID:** [`CC5ZK7DIJZ6GNPKYREFV4PXEU5RONCF54OILOPJARNT33VAHEW6L7ST6`](https://stellar.expert/explorer/testnet/contract/CC5ZK7DIJZ6GNPKYREFV4PXEU5RONCF54OILOPJARNT33VAHEW6L7ST6)
  - CAP-84 Deposit (`20,000,000` stroops, ledger `6354029`): [`d5133a9f...6e08b421`](https://stellar.expert/explorer/testnet/tx/d5133a9f4c0a5e059c6a5830b407461a86c0c9adeccd93788fcc66db6e08b421)
  - Out-of-Band Admin Rescue (`5,000,000` stroops, ledger `6354031`) detected & halted by Keeper: [`ab3360af...96a27bb8`](https://stellar.expert/explorer/testnet/tx/ab3360af4cbeec25a23716cf3c8f0471755ff73b69e62eb7be53cc6996a27bb8)

---

## How to Run the Demo

### Prerequisites

- Node.js `^22.12.0 || >=24.0.0 <26.0.0` (excludes Node 23; recommended: Node.js 24 LTS in `.nvmrc`)
- Docker Desktop (runs PostgreSQL `16.16` via `docker-compose.yml`)
- Optional (only needed to recompile the Rust contract): Rust `1.100.1` (`wasm32v1-none`) and Stellar CLI `30.0.1` (`rust-toolchain.toml`)

### One-Command Live Stellar Testnet Demo

```bash
cp .env.example .env
docker compose up -d --wait
npm install
npm run demo:testnet
```

`npm run demo:testnet` runs `npm run db:migrate` (applying PostgreSQL migrations `0001`–`0006`, including `0005_security_reconciliation_hardening.sql` and `0006_vault_resume_backfill_guard.sql`) and executes the live Stellar Testnet end-to-end verification using disposable in-memory Friendbot accounts (reusing the pinned `WFlowVault` v1 Wasm already live on Testnet, so no Rust toolchain or manual key setup is required).

### What Judges Will Observe & How to Verify

1. **On-Chain Identity:** Instantiates a fresh `WFlowVault` v1 contract on Stellar Testnet and independently asserts its live on-chain `ContractInstance` Wasm hash equals `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`.
2. **Memo-less CAP-84 Deposit & Quarantine:** Sends a `25,000,000`-stroop XLM SAC deposit to a CAP-84 `W`-address (`u64` customer ID `9007199254741007 > 2^53`, `Memo.none()`) and a `5,000,000`-stroop bare deposit directly to the vault `C`-address.
3. **Indexing & Attribution:** Runs `apps/indexer` (`StreamScheduler`) against live Testnet RPC, decoding `to_muxed_id`, attributing the `25,000,000` deposit (`CONFIRMED`), and quarantining the bare `5,000,000` deposit (`QUARANTINED`).
4. **Authorized Settlement & Accounting:** Runs `apps/settler` (`startSettlerService` + `SettlementScheduler`), verifying pre-flight reconciliation (`MATCH`, `delta = 0`), executing `WFlowVault::sweep` (`nonce = 0`), confirming the `+25,000,000`-stroop Treasury balance increase, leaving the `5,000,000` quarantined deposit untouched in the vault, and verifying zero signed XDR or secrets in PostgreSQL.
5. **Restart & Recovery:** Sends a second `15,000,000`-stroop CAP-84 deposit, stops the settler while the `nonce = 1` sweep is `SUBMITTED`, restarts a fresh settler instance, verifies zero duplicate batches (`sweep_nonce = 2`, total Treasury increase `+40,000,000` stroops), and prints a `TESTNET_E2E_EVIDENCE_JSON` block whose transaction hashes and contract ID can be inspected directly on [Stellar Expert Testnet](https://stellar.expert/explorer/testnet).

---

## Environment Variables

Copy `.env.example` to `.env` (gitignored). Never commit real secrets or private keys.

| Variable | Purpose | Required For |
|---|---|---|
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_PORT` | Local PostgreSQL `16.16` Docker container configuration | All DB commands |
| `DATABASE_URL` | PostgreSQL connection string (`postgres://...`) | Migrations, Indexer, Settler, Keeper, Control-Plane |
| `PRIMARY_RPC_URL`, `SECONDARY_RPC_URL` | Stellar Soroban RPC endpoints (defaults to Testnet `https://soroban-testnet.stellar.org`) | Indexer, Settler, Keeper |
| `INDEXER_*` | Poll interval, page limit, scan span, concurrency, catch-up lag | `apps/indexer` |
| `SETTLER_*` | Network passphrase (Mainnet rejected), poll/drain timing, fee cap (`SETTLER_MAX_FEE_STROOPS`), batch/lag limits | `apps/settler` |
| `SWEEPER_SECRET_KEY` | Disposable Testnet Sweeper signing key (isolated inside `LocalTestnetKeypairSigner`; forbidden in Indexer/Keeper/Control-Plane) | `npm run settler:start` only |
| `KEEPER_*` | Network passphrase (Mainnet rejected), poll/drain timing, indexer/settler staleness & provider-skew thresholds | `apps/keeper` |
| `CONTROL_PLANE_*` | Deployment mode (`self_hosted` or `hosted`), bind host/port, proxy trust (`CONTROL_PLANE_TRUST_TLS_PROXY`, `CONTROL_PLANE_TRUSTED_PROXY_HOPS`, `CONTROL_PLANE_TRUSTED_PROXY_IPS`), body size, isolated rate limits (`CONTROL_PLANE_RATE_LIMIT_MAX`, `CONTROL_PLANE_IP_RATE_LIMIT_MAX`, `CONTROL_PLANE_UNAUTH_RATE_LIMIT_MAX`, `CONTROL_PLANE_RATE_LIMIT_WINDOW_MS`), and health/recon age bounds | `apps/control-plane` |
| `CONTROL_PLANE_API_KEY_PEPPER` | Required `>= 32`-char secret used for peppered HMAC-SHA256 API key hashing (placeholders rejected at startup) | `npm run api:start` |
| `OPS_CONSOLE_*` | Optional Operations Console settings (`OPS_CONSOLE_MODE=proof`, host/port, Testnet RPC/Horizon URLs; optional self-hosted `OPS_CONSOLE_CONTROL_PLANE_URL` and reader-scoped `OPS_CONSOLE_API_KEY` when `OPS_CONSOLE_MODE=live` — never enabled on the public Vercel deployment) | `apps/ops-console` (optional) |

---

## Control-Plane HTTP API

1. **Apply migrations and set a pepper secret:** Ensure PostgreSQL is running, run `npm run db:migrate`, and replace the placeholder `CONTROL_PLANE_API_KEY_PEPPER` in `.env` with a random secret of at least 32 characters (placeholders are rejected at startup):

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

2. **Bootstrap the initial API key (one-time):** `POST /v1/api-keys/rotate` requires an existing authenticated `operator` key, so the first key cannot be created through HTTP. After running `npm run db:migrate` (which seeds the default self-hosted tenant `00000000-0000-4000-8000-000000000001`), mint and persist an initial `operator` key once using the single-line command below. Tested with Windows PowerShell 5.1, Git Bash, GNU Bash POSIX mode, and POSIX sh. Linux and macOS environments have not been independently verified.

```bash
npx tsx -e "import { generateApiKey, loadControlPlaneConfig } from './apps/control-plane/src/index.ts'; import { createDbPool, DEFAULT_SELF_HOSTED_TENANT_ID, insertApiKeyRecord } from './packages/db/src/index.ts'; (async () => { const cfg = loadControlPlaneConfig(); const pool = createDbPool(cfg.databaseUrl); try { const key = generateApiKey(cfg.apiKeyPepper); const saved = await insertApiKeyRecord(pool, { tenantId: DEFAULT_SELF_HOSTED_TENANT_ID, keyPrefix: key.keyPrefix, keyHash: key.keyHash, role: 'operator', label: 'initial-operator' }); console.log({ keyId: saved.keyId, keyPrefix: saved.keyPrefix, apiKey: key.plaintextKey }); } finally { await pool.end(); } })();"
```

Save the printed `apiKey` value securely—PostgreSQL persists only `key_prefix` and the peppered HMAC-SHA256 `key_hash`, so the plaintext key cannot be retrieved again. Subsequent keys can be rotated or revoked over `/v1/api-keys/rotate` and `/v1/api-keys/{id}/revoke`. (Running `npm run test:api:integration` verifies API behavior in ephemeral test schemas and does not provision a reusable key.)

3. **Start the API:**

```bash
npm run api:start
```

- **Deployment Modes & Proxy Trust:**
  - `CONTROL_PLANE_DEPLOYMENT_MODE=self_hosted` (default loopback bind, default tenant) or `hosted` (multi-tenant isolation).
  - Non-loopback binds in `hosted` mode require `CONTROL_PLANE_TRUST_TLS_PROXY=true` behind a TLS-terminating reverse proxy.
  - Whenever `CONTROL_PLANE_TRUST_TLS_PROXY=true`, `CONTROL_PLANE_TRUSTED_PROXY_IPS` is **mandatory** and must list the exact IPv4/IPv6 addresses of the direct reverse-proxy peers (exact IPs only, no CIDR or IPv6 `%zone` identifiers; expanded IPv6 and IPv4-mapped IPv6 forms are canonicalized per RFC 5952; missing or empty allowlists fail closed at startup).
  - `CONTROL_PLANE_TRUSTED_PROXY_HOPS` (`>= 1` when proxy trust is enabled; `0` when disabled) must match the actual proxy chain appending to `X-Forwarded-For`.
- **Rate Limiting & Shared-NAT Cooldown Scope:** `ControlPlaneRateLimiter` and `InFlightAuthLimiter` enforce bounded per-process in-memory limits and do not share state across multiple replicas (multi-replica deployments must enforce global limits at an upstream gateway or shared store). Failed authentication attempts with syntactically valid `wflow_k_...` tokens trigger a bounded per-IP cooldown (`CONTROL_PLANE_UNAUTH_RATE_LIMIT_MAX` per window, default `60s`) to prevent PostgreSQL lookup amplification; missing-header traffic and valid authenticated tenants are isolated in separate maps so they cannot trigger it.
- **OpenAPI Specification:** [`apps/control-plane/openapi.yaml`](apps/control-plane/openapi.yaml).
- **Numeric Precision:** All `u64` (`muxedId`, `expectedNonce`, `ledger`) and `i128` (`amountStroops`) values are returned as canonical base-10 decimal strings.
- **Vault Prerequisite for Customer Provisioning:** After `npm run db:migrate`, initial API-key bootstrap, and `npm run api:start`, `GET /health/ready` (which verifies PostgreSQL connectivity and applied migrations `0001`–`0006`, not on-chain vault health), `GET /v1/deposits`, and `GET /v1/settlements` work immediately. `POST /v1/customers` requires an active, health-verified `WFlowVault` registered for the tenant (healthy indexer streams and fresh Keeper health/Wasm verification); against an empty `vaults` registry it returns `HTTP 404` (`NOT_FOUND`). Run `npm run test:api:integration` to verify Control-Plane customer provisioning and Tier 2 issuance safety-gate behavior, and run `npm run demo:testnet` for the live Stellar Testnet deposit, quarantine, settlement, and restart-recovery workflow.

Example API requests (replace `<YOUR_API_KEY>` with a provisioned tenant Bearer key):

```bash
# Readiness probe
curl -s http://127.0.0.1:3000/health/ready

# Idempotently provision a customer and CAP-84 W-address
curl -s -X POST http://127.0.0.1:3000/v1/customers \
  -H "Authorization: Bearer <YOUR_API_KEY>" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: cust-alice-001" \
  -d '{"externalRef":"alice-001"}'

# List indexed deposits (paginated)
curl -s "http://127.0.0.1:3000/v1/deposits?limit=20" \
  -H "Authorization: Bearer <YOUR_API_KEY>"

# Inspect settlement batches (read-only) and vault health
curl -s "http://127.0.0.1:3000/v1/settlements?limit=20" \
  -H "Authorization: Bearer <YOUR_API_KEY>"
curl -s "http://127.0.0.1:3000/v1/vaults/<VAULT_UUID>/health" \
  -H "Authorization: Bearer <YOUR_API_KEY>"
```

---

## Running Services & Full Verification Suite

Run individual long-running services in separate terminals after migrations:

```bash
npm run indexer:start
npm run settler:start
npm run keeper:start
npm run api:start
```

### Offline Verification (No Docker, Keys, or Network)

`npm test` invokes `npm run test:unit`, sequentially running all 8 offline unit suites (`113` tests total: `test:poc` 6, `test:core` 36, `test:db:unit` 9, `test:indexer:unit` 15, `test:settler:unit` 17, `test:keeper:unit` 3, `test:api:unit` 22, `test:verify:unit` 5) with fail-fast error propagation. Operations Console unit tests (`5` offline tests) run separately so they are never conflated with the core offline suite total:

```bash
npm run typecheck
npm run build
npm test
npx tsx --test apps/ops-console/test/ops-console.unit.test.ts
```

### PostgreSQL `16.16` Integration & Optional Rust Contract Suites

The earlier `166` core automated test baseline comprised `108` core JS/TS unit tests (the 7 core suites prior to adding `5` `test:verify:unit` tests), `48` PostgreSQL integration tests (subsequently expanded with `2` `GET /v1/summary` tests in `test:api:integration`), and `10` Rust contract tests. Requires `docker compose up -d --wait` for PostgreSQL integration suites:

```bash
npm run test:db:integration
npm run test:indexer:integration
npm run test:settler:integration
npm run test:keeper:integration
npm run test:api:integration
# Optional Rust contract checks (requires Rust toolchain in rust-toolchain.toml)
cargo test --manifest-path contracts/wflow-vault/Cargo.toml
```

### Read-Only Historical Testnet Evidence Verifier

No keys, secrets, Docker, Rust build, or submitted Stellar transactions (offline mocked unit tests run via `npm run test:verify:unit` and are included in `npm test`):

```bash
npm run verify:testnet
```

`npm run verify:testnet` validates the pinned `WFlowVault` v1 Wasm manifest ([`contracts/wflow-vault/wasm-manifest.json`](contracts/wflow-vault/wasm-manifest.json)), queries read-only Soroban RPC to verify that the primary clean-clone Testnet contract (`CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY`) and its live on-chain `ContractCode` Wasm entry match the pinned manifest SHA-256, checks the local compiled Wasm binary (`target/wasm32v1-none/release/wflow_vault.wasm`) if present (explicitly reporting local binary verification as `SKIPPED` on a fresh clone where `target/` is gitignored, and failing closed if present but mismatched), confirms all six recorded clean-clone Testnet transaction hashes return `HTTP 200` with `successful: true` on Testnet Horizon, and checks the documented evidence arithmetic (`25 + 15 = 40 XLM` attributed/swept; `5 XLM` bare deposit quarantined per documented demo evidence). **Limitations:** this command is strictly read-only—on a fresh clone without a Rust build it verifies the on-chain deployed Wasm hash against the manifest and marks the local Wasm binary check `SKIPPED` (not verified), does not infer application-level quarantine or settlement behavior solely from Horizon transaction success responses, and does not reproduce the full live end-to-end application demo (use `npm run demo:testnet` to run a live end-to-end demo).

### Opt-In Live Stellar Testnet Suites (Broadcasts Testnet Transactions)

Disposable Friendbot accounts only; these suites sign and broadcast real Stellar Testnet transactions (`test:settler:testnet` is what `npm run demo:testnet` executes and reuses the pinned on-chain Wasm without Rust, while `test:indexer:testnet` and `test:keeper:testnet` require a locally compiled `target/wasm32v1-none/release/wflow_vault.wasm`):

```bash
npm run test:indexer:testnet
npm run test:settler:testnet
npm run test:keeper:testnet
```

---

## Security Boundaries & Current Limitations

- **Testnet Demonstration Only (Not Mainnet-Ready or Independently Audited):** Mainnet (`Networks.PUBLIC`) is rejected at startup in `apps/settler`, `apps/keeper`, `apps/control-plane`, and `LocalTestnetKeypairSigner` (`apps/indexer` is read-only and defaults `PRIMARY_RPC_URL` to Testnet without a network-passphrase check). No independent third-party security audit has been completed. External KMS/HSM signer integration and an independent third-party security review are mandatory prerequisites before any Mainnet deployment.
- **Role & Key Isolation:** `apps/indexer`, `apps/keeper`, and `apps/control-plane` refuse to boot if any signing key or Stellar secret seed is present in the environment. `apps/settler` rejects Admin/Pauser keys and independently validates complete raw XDR envelopes before signing.
- **Single-Process Rate & Concurrency Limiters:** `ControlPlaneRateLimiter` and `InFlightAuthLimiter` are per-process in-memory limiters; multi-replica hosting requires upstream gateway or shared-store enforcement.
- **Database Halt vs. On-Chain Actions:** `apps/keeper` is strictly read-only on-chain—its halts and audited operator resume helper (`recordControlledOperatorVaultResume`) control PostgreSQL operational state and audit logs. On-chain `pause()`, `unpause()`, `rescue_token()`, and TTL extensions remain separate out-of-band governance actions.
- **Public Read-Only Operations Console (`apps/ops-console`) vs. Operator-Controlled Sandbox (`apps/demo-sandbox`):** W-Flow publishes a read-only Operations Console at https://w-flow-azure.vercel.app running strictly in **Sanitized Testnet Proof Mode** (`GET`/`HEAD` only, `mode: "proof"`, zero signing keys, zero database credentials, zero Control-Plane API keys, strict `Content-Security-Policy: default-src 'self'`). It presents historical Testnet E2E evidence alongside live read-only Soroban RPC/Horizon verification (`6/6` historical txs and pinned Wasm match) and does **not** connect to a live Control Plane or represent production custody activity. Separately, `apps/demo-sandbox/` is an operator-controlled Testnet sandbox requiring separately provisioned sandbox keys and vault configuration; it is not a self-service judge application and is not publicly hosted. For clean-clone CLI verification, use `npm run verify:testnet` (read-only historical evidence verifier) and `npm run demo:testnet` (clean-clone disposable-account Testnet E2E demo). External KMS/HSM `VaultSigner`, client TypeScript SDK, webhook delivery, and hosted billing/tenant onboarding UI are deferred beyond this milestone.

---

## Documentation, Contributing & License

- Repository: https://github.com/habtesh-dev/w-flow
- Demo Video: https://youtu.be/csZmhFj05gk
- Judge's Guide: [`JUDGES.md`](JUDGES.md)
- Claims & Evidence Matrix: [`CLAIMS.md`](CLAIMS.md)
- Engineering reports: `docs/engineering/`
- Architecture and design records: `docs/`
- Optional operator-controlled sandbox tests (separate from the `113` offline unit tests in `npm test`, the `5` Operations Console unit tests, and the historical `166` core baseline): `40` tests (`16` offline unit + `24` PostgreSQL integration) under `apps/demo-sandbox/test/` (`npx tsx --test apps/demo-sandbox/test/demo-sandbox.unit.test.ts apps/demo-sandbox/test/demo-web.unit.test.ts` and `npx tsx --test apps/demo-sandbox/test/demo-concurrency.integration.test.ts apps/demo-sandbox/test/demo-recovery.integration.test.ts`).
- Contributing: Open an issue or pull request on GitHub; please ensure `npm run typecheck`, unit suites, and `cargo test` (if modifying Rust) pass before submitting.
- Licensed under the Apache License, Version 2.0 ([LICENSE](LICENSE)).
