# W-Flow Phase 3 Technical Architecture: Persistent Deposit Indexer & Settlement Service

**Date:** 2026-12-16  
**Status:** Revised Architecture — **Decisions Incorporated, Awaiting Final Approval for Milestone 3A** (no existing implementation code modified, no dependencies installed, nothing deployed, committed, or pushed)  
**Target Protocol & Contract:** Stellar Protocol 30 ("Bell") / CAP-0084 (`W`-addresses) + CAP-0067 (Unified Asset Events) + Immutable `WFlowVault` v1 (`soroban-sdk =30.0.0`, pinned Wasm SHA-256 `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`)  
**Runtime & Language Baseline:** Node.js 24 LTS (pinned via `.nvmrc` / `package.json`; local dev verified on `v25.9.0`), **strict TypeScript + ESM**, `@stellar/stellar-sdk@17.5.0`, **PostgreSQL 16+ via Docker Compose**  
**Explicit Non-Goals (Out of Scope for Phase 3):** Frontend dashboard/UI, wallet connections, browser signing interfaces, trading/swaps, AI features, or modifying `WFlowVault` v1 compiled contract/Wasm.

---

## 0. Approved Architectural Decisions & Monorepo Topology

### 0.1 Locked Phase 3 Decisions
1. **Four-service logical topology:** `API`, `Indexer`, `Settler`, and `Keeper`.
2. **Modular monorepo (not microservices initially):** Single repository with shared internal packages (`packages/core`, `packages/db`) and **four separate process entrypoints** (`apps/api`, `apps/indexer`, `apps/settler`, `apps/keeper`) enforcing strict runtime credential and environment isolation.
3. **PostgreSQL 16+ via Docker Compose:** Pinned minor image version (e.g., `postgres:16.16-alpine` or `postgres:16.16-bookworm`, verified on pull and optionally digest-pinned), named persistent volume, localhost-only port bind, `pg_isready` healthcheck, and `--data-checksums`.
4. **Strict TypeScript with ESM:** `"type": "module"`, `module: "NodeNext"`, `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, `verbatimModuleSyntax: true`, compiling to standard ESM JS (`dist/`). Existing Phase 1/2 `poc/*.mjs` files remain untouched.
5. **Exact `bigint` internally & decimal strings at API/JSON boundaries:** JavaScript `Number` is **never** used for `u64`, `i128`, token amounts, sweep nonces, or customer IDs.
6. **Test-only Rust archival coverage (if technically meaningful):** Strictly inside `#[cfg(test)]` in `contracts/wflow-vault/src/lib.rs` with **zero changes to contract code or compiled Wasm** (post-change Wasm SHA-256 must remain bit-for-bit `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`).
7. **Clear separation between local archival tests and real Stellar Testnet Hot Archive verification** (detailed in Section 10.2).

### 0.2 Modular Monorepo Layout & Trust Boundaries

```text
w-flow/
  contracts/wflow-vault/          # Frozen v1 Soroban contract (Wasm SHA-256 pinned)
  poc/                            # Preserved Phase 1/2 verified Testnet PoC scripts
  docker-compose.yml              # Pinned PostgreSQL 16+ + named persistent volume
  tsconfig.base.json              # Strict TypeScript ESM compiler defaults
  db/migrations/                  # Forward-only checksummed SQL migrations (0001_init.sql, ...)
  packages/
    core/                         # Branded U64/I128 bigint codecs, W-address codec, strict SAC & Vault decoders, VaultClient, manifest verifier
    db/                           # pg Pool, migration runner, advisory lock helpers, typed ACID repositories
  apps/
    api/                          # Entrypoint 1: Control-plane HTTP API (ZERO signing keys)
    indexer/                      # Entrypoint 2: Per-contract SAC + Vault event indexer (ZERO signing keys)
    settler/                      # Entrypoint 3: Serialized sweep worker (Sweeper VaultSigner ONLY)
    keeper/                       # Entrypoint 4: Tier 3 Wasm-hash, TTL & accounting keeper (ZERO privileged keys)
  scripts/                        # CLI tools: db-migrate, backfill-events, vault-activate, backup-verify
```

```mermaid
flowchart LR
    Merchant["Merchant / Internal Caller"] -->|"Bearer API Key over TLS"| API["apps/api\nControl-Plane API\nZero Signing Keys"]
    API <--> DB[("PostgreSQL 16+\nDocker Compose + Persistent Volume\nACID Ledger & Checkpoints")]

    RPC[("Stellar RPC\nPrimary + Secondary")] -->|"getEvents / getHealth"| Indexer["apps/indexer\nPer-Contract SAC & Vault Indexer\nZero Signing Keys"]
    Archive[("Archival Backfill\nGalexie / Data Lake")] -.->|"Retention Gap Only"| Indexer
    Indexer -->|"Single Atomic Tx:\nEvents + Deposits + Cursor"| DB

    Keeper["apps/keeper\nTier 3 Health, TTL & Recon Keeper\nZero Privileged Keys"] <--> DB
    Keeper -->|"getLedgerEntries Wasm Hash\nvault_info / vault_balance\nbump_* Permissionless"| RPC

    DB <-->|"pg_advisory_lock\nSerialized Nonce"| Settler["apps/settler\nSettlement Worker\nSweeper Key Only via VaultSigner"]
    Settler -->|"WFlowVault::sweep\nexpected_nonce, sweep_id"| RPC
    RPC --> Vault["Immutable WFlowVault v1\nC... Base Contract"]
    Vault -->|"Authorized SAC transfer"| Treasury["Allowlisted Treasury\nG... / C..."]
    Admin["Cold Multi-Sig Admin / Pauser\nOut-of-Band Only"] -.->|"set_* / pause / unpause / rescue_token"| Vault
```

### 0.3 Process & Credential Isolation Rules
1. **Startup fail-closed env guards:** `apps/api` and `apps/indexer` validate their Zod environment schemas at boot and **refuse to start** if any signing key variable (`SWEEPER_SECRET_KEY`, `KMS_SWEEPER_KEY_ID`, etc.) is present in `process.env`.
2. **`apps/settler` minimum privilege:** Mounts **only** the `Sweeper` capability behind a `VaultSigner` interface (KMS/HSM in production; gitignored Testnet env secret in local E2E). Cannot modify allowlists, unpause, or invoke `rescue_token`.
3. **Cold governance:** `Admin` and `Pauser` keys **never** exist in Phase 3 services or config files.
4. **`apps/keeper` non-privileged execution:** Requires zero vault privileges; optionally mounts a low-balance fee-payer account strictly for permissionless `bump_instance`, `bump_token_accounting`, and `bump_sweep_record` calls.

---

## 1. Database Choice, Docker Compose Setup, Schema & Migrations

### 1.1 PostgreSQL 16+ via Docker Compose
PostgreSQL 16+ is selected over SQLite because SQLite lacks exact unsigned `u64` (`INTEGER` is signed 64-bit max $2^{63} - 1$), lacks exact `i128` arithmetic, and lacks `pg_advisory_lock` for single-writer nonce coordination.

**Docker Compose Specification (`docker-compose.yml` in Milestone 3A):**
- **Pinned image:** `postgres:16.16-alpine` (or `postgres:16.16-bookworm` if glibc locale parity is preferred; exact 16.x tag verified at Milestone 3A pull, never floating `postgres:16` or `latest`).
- **Persistent storage:** Named Docker volume `wflow_pgdata:/var/lib/postgresql/data` (no ephemeral anonymous volumes).
- **Integrity & PITR readiness:** `POSTGRES_INITDB_ARGS: "--data-checksums"`, `command: ["postgres", "-c", "wal_level=replica", "-c", "max_wal_senders=3"]`.
- **Network binding:** Bound strictly to `127.0.0.1:5432:5432` in local dev.
- **Healthcheck:** `pg_isready -U ${POSTGRES_USER} -d ${POSTGRES_DB}` with interval `5s`, retries `10`.
- **Credentials:** Loaded from a gitignored `.env` file (with `.env.example` containing non-secret local defaults only).

### 1.2 Exact `bigint` & Decimal String Type System
- **PostgreSQL types:**
  - **`u64` (`muxed_id`, `expected_nonce`, `sweep_nonce`):** `NUMERIC(20,0)` with `CHECK (col >= 0 AND col <= 18446744073709551615)`.
  - **`i128` (`amount_stroops`, `balance_stroops`, caps):** `NUMERIC(39,0)`.
  - **32-byte hashes (`sweep_id`, `wasm_hash`, `tx_hash`, `filter_fingerprint`):** `CHAR(64)` with `CHECK (col ~ '^[0-9a-f]{64}$')`.
  - **StrKeys (`contract_id`, `w_address`, `address`):** `TEXT` with SQL length/prefix checks and application `StrKey.isValid*` checks.
- **TypeScript internal representation (`packages/core`):**
  - Branded `bigint` types: `U64`, `I128`, `PositiveI128`.
  - Branded decimal-string DTO types: `DecimalU64String`, `DecimalI128String`.
  - **Zero JS `Number` rule:** Zod schemas (`zDecimalU64`, `zDecimalI128`) accept **only** canonical base-10 strings (`^(0|[1-9][0-9]*)$` / `^-?(0|[1-9][0-9]*)$`) and reject `typeof v === 'number'`.
  - **`pg` driver startup assertion:** `packages/db` asserts at initialization that `pg.types` returns `OID 1700` (`NUMERIC`) and `OID 20` (`INT8`) as raw strings, parsed strictly via `parseU64(str)` / `parseI128(str)` into `bigint`.

### 1.3 Relational Schema

| Table | Purpose | Key Columns & Constraints |
|---|---|---|
| **`vaults`** | Registered `WFlowVault` deployments & live health state | `vault_id UUID PK`, `network_passphrase TEXT NOT NULL`, `contract_id CHAR(56) NOT NULL`, `expected_wasm_hash CHAR(64) NOT NULL`, `status TEXT NOT NULL CHECK (status IN ('PENDING_ACTIVATION','ACTIVE','PAUSED','HALTED','RETIRED'))`, `halt_reason TEXT`, `admin_address TEXT NOT NULL`, `sweeper_address TEXT NOT NULL`, `pauser_address TEXT NOT NULL`, `activation_sweep_tx_hash CHAR(64)`, `opening_ledger BIGINT NOT NULL`, `paused_on_chain BOOLEAN NOT NULL DEFAULT FALSE`, `last_verified_wasm_hash CHAR(64)`, `last_health_check_at TIMESTAMPTZ`, `UNIQUE (network_passphrase, contract_id)` |
| **`vault_tokens`** | Allowlisted SAC contracts per vault (max 16 on-chain) | `id UUID PK`, `vault_id UUID FK -> vaults`, `sac_contract_id CHAR(56) NOT NULL`, `asset_descriptor TEXT NOT NULL` (e.g. `"native"`, `"USDC:G..."`), `onboarding_ledger BIGINT NOT NULL`, `opening_balance_stroops NUMERIC(39,0) NOT NULL DEFAULT 0`, `max_single_sweep NUMERIC(39,0) NOT NULL`, `window_ledgers INTEGER NOT NULL CHECK (window_ledgers > 0)`, `window_limit NUMERIC(39,0) NOT NULL`, `min_sweep_threshold NUMERIC(39,0) NOT NULL DEFAULT 1`, `sweep_enabled BOOLEAN NOT NULL DEFAULT TRUE`, `index_enabled BOOLEAN NOT NULL DEFAULT TRUE`, `UNIQUE (vault_id, sac_contract_id)` |
| **`vault_destinations`** | Allowlisted treasury destinations per vault (max 16 on-chain) | `id UUID PK`, `vault_id UUID FK -> vaults`, `destination_address TEXT NOT NULL`, `label TEXT NOT NULL`, `enabled BOOLEAN NOT NULL DEFAULT TRUE`, `UNIQUE (vault_id, destination_address)` |
| **`customers`** | Merchant/end-user accounts | `customer_id UUID PK`, `external_ref TEXT NOT NULL UNIQUE`, `status TEXT NOT NULL CHECK (status IN ('ACTIVE','SUSPENDED'))`, `created_at TIMESTAMPTZ NOT NULL DEFAULT now()` |
| **`deposit_addresses`** | Provisioned CAP-84 `W`-addresses | `id UUID PK`, `vault_id UUID FK -> vaults`, `customer_id UUID FK -> customers`, `muxed_id NUMERIC(20,0) NOT NULL CHECK (muxed_id >= 1 AND muxed_id <= 18446744073709551615)`, `w_address CHAR(69) NOT NULL UNIQUE`, `status TEXT NOT NULL CHECK (status IN ('ACTIVE','DISABLED'))`, `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`, `UNIQUE (vault_id, muxed_id)` |
| **`indexer_checkpoints`** | Durable per-contract RPC cursor & watermark | `vault_id UUID FK -> vaults`, `stream_kind TEXT NOT NULL CHECK (stream_kind IN ('SAC_TOKEN','VAULT_CONTRACT'))`, `target_contract_id CHAR(56) NOT NULL`, `filter_fingerprint CHAR(64) NOT NULL`, `rpc_provider_id TEXT NOT NULL`, `last_cursor TEXT`, `last_processed_ledger BIGINT NOT NULL`, `last_event_id TEXT`, `status TEXT NOT NULL CHECK (status IN ('RUNNING','RETENTION_GAP_HALTED','BACKFILLING','ERROR_HALTED'))`, `last_error TEXT`, `updated_at TIMESTAMPTZ NOT NULL`, `PRIMARY KEY (vault_id, stream_kind, target_contract_id)` |
| **`chain_events`** | Immutable decoded on-chain event log | `event_id TEXT PK`, `vault_id UUID FK -> vaults`, `stream_kind TEXT NOT NULL`, `contract_id CHAR(56) NOT NULL`, `event_type TEXT NOT NULL CHECK (event_type IN ('transfer','mint','clawback','wflow_sweep','wflow_rescue','wflow_pause'))`, `ledger BIGINT NOT NULL`, `ledger_closed_at TIMESTAMPTZ NOT NULL`, `tx_hash CHAR(64) NOT NULL`, `from_address TEXT`, `to_address TEXT`, `asset_descriptor TEXT`, `amount_stroops NUMERIC(39,0)`, `to_muxed_id NUMERIC(20,0)`, `sweep_id CHAR(64)`, `sweep_nonce NUMERIC(20,0)`, `raw_payload JSONB NOT NULL`, `ingested_at TIMESTAMPTZ NOT NULL DEFAULT now()` |
| **`deposits`** | Attributed & quarantined incoming funds | `deposit_id UUID PK`, `event_id TEXT NOT NULL UNIQUE FK -> chain_events`, `vault_id UUID FK -> vaults`, `sac_contract_id CHAR(56) NOT NULL`, `classification TEXT NOT NULL CHECK (classification IN ('ATTRIBUTED','DISABLED_ADDRESS_DEPOSIT','UNATTRIBUTED_NO_MUXED_ID','UNATTRIBUTED_UNKNOWN_ID','OTHER_INCOMING_CREDIT'))`, `customer_id UUID FK -> customers`, `deposit_address_id UUID FK -> deposit_addresses`, `to_muxed_id NUMERIC(20,0)`, `amount_stroops NUMERIC(39,0) NOT NULL CHECK (amount_stroops > 0)`, `status TEXT NOT NULL CHECK (status IN ('CONFIRMED','QUARANTINED','SWEEP_QUEUED','SWEPT','MANUALLY_RESOLVED'))`, `sweep_batch_id UUID FK -> sweep_batches`, `ledger BIGINT NOT NULL`, `tx_hash CHAR(64) NOT NULL`, `resolution_note TEXT`, `created_at TIMESTAMPTZ NOT NULL DEFAULT now()` |
| **`sweep_batches`** | Serialized `WFlowVault` sweep & rescue tracking | `sweep_batch_id UUID PK`, `vault_id UUID FK -> vaults`, `sac_contract_id CHAR(56) NOT NULL`, `destination_address TEXT NOT NULL`, `expected_nonce NUMERIC(20,0) NOT NULL`, `sweep_id CHAR(64) NOT NULL UNIQUE`, `amount_stroops NUMERIC(39,0) NOT NULL CHECK (amount_stroops > 0)`, `is_rescue BOOLEAN NOT NULL DEFAULT FALSE`, `reconstructed_from_chain BOOLEAN NOT NULL DEFAULT FALSE`, `state TEXT NOT NULL CHECK (state IN ('PREPARING','SUBMITTING','SUBMITTED','CONFIRMED','FAILED_RETRYABLE','FAILED_TERMINAL','RECONCILIATION_REQUIRED'))`, `tx_hash CHAR(64)`, `source_account_seq TEXT`, `timeout_ledger BIGINT`, `submitted_at TIMESTAMPTZ`, `confirmed_ledger BIGINT`, `vault_event_id TEXT FK -> chain_events`, `error_code TEXT`, `error_detail TEXT`, `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()` + **Partial Unique Index:** `UNIQUE (vault_id, expected_nonce) WHERE state IN ('PREPARING','SUBMITTING','SUBMITTED','CONFIRMED','RECONCILIATION_REQUIRED')` |
| **`reconciliation_runs`** | Tier 3 periodic accounting & Wasm-hash snapshots | `run_id UUID PK`, `vault_id UUID FK -> vaults`, `sac_contract_id CHAR(56) NOT NULL`, `ledger BIGINT NOT NULL`, `wasm_hash_observed CHAR(64) NOT NULL`, `wasm_hash_match BOOLEAN NOT NULL`, `opening_balance NUMERIC(39,0) NOT NULL`, `attributed_in NUMERIC(39,0) NOT NULL`, `unattributed_in NUMERIC(39,0) NOT NULL`, `other_in NUMERIC(39,0) NOT NULL`, `swept_out NUMERIC(39,0) NOT NULL`, `rescued_out NUMERIC(39,0) NOT NULL`, `clawback_out NUMERIC(39,0) NOT NULL`, `expected_balance NUMERIC(39,0) NOT NULL`, `on_chain_balance NUMERIC(39,0) NOT NULL`, `delta_stroops NUMERIC(39,0) NOT NULL`, `status TEXT NOT NULL CHECK (status IN ('MATCH','DRIFT_HALTED','WASM_MISMATCH_HALTED'))`, `checked_at TIMESTAMPTZ NOT NULL DEFAULT now()` |
| **`api_keys`** | Hashed service API credentials | `key_id UUID PK`, `key_prefix TEXT NOT NULL`, `key_hash CHAR(64) NOT NULL UNIQUE`, `role TEXT NOT NULL CHECK (role IN ('provisioner','reader','operator'))`, `enabled BOOLEAN NOT NULL DEFAULT TRUE`, `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`, `revoked_at TIMESTAMPTZ` |
| **`idempotency_keys`** | HTTP request deduplication for mutating endpoints | `scope TEXT NOT NULL`, `idempotency_key TEXT NOT NULL`, `request_hash CHAR(64) NOT NULL`, `response_status INTEGER NOT NULL`, `response_body JSONB NOT NULL`, `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`, `PRIMARY KEY (scope, idempotency_key)` |
| **`audit_logs`** | Append-only operator & security audit trail | `id BIGSERIAL PK`, `actor_key_id UUID`, `action TEXT NOT NULL`, `resource_type TEXT NOT NULL`, `resource_id TEXT NOT NULL`, `details JSONB NOT NULL`, `created_at TIMESTAMPTZ NOT NULL DEFAULT now()` |

### 1.4 Forward-Only Migration Strategy
- Plain SQL migrations in `db/migrations/` (`0001_init.sql`, `0002_indexes.sql`, ...), tracked in `schema_migrations (version TEXT PK, sha256 CHAR(64) NOT NULL, applied_at TIMESTAMPTZ NOT NULL)`.
- `scripts/db-migrate.ts` acquires an advisory lock, verifies SHA-256 checksums of all previously applied migrations (failing immediately if any applied migration file was edited), and executes each pending migration inside a single transaction.

---

## 2. Customer Creation & `W`-Address Provisioning

### 2.1 Tier 2 Ongoing Issuance Gate (Lightweight, Per Customer)
W-Flow **never** runs a deposit-and-sweep canary per customer `W`-address. Instead, `POST /v1/customers/:customerId/deposit-addresses` enforces:
1. **Vault active & unpaused:** Target `vaults` row has `status = 'ACTIVE'` and `paused_on_chain = FALSE`.
2. **Fresh Wasm-hash verification:** `last_verified_wasm_hash === expected_wasm_hash` AND `now() - last_health_check_at <= HEALTH_MAX_AGE_SECONDS` (default `600s`). Fail closed with `503 SERVICE_UNAVAILABLE` (`VAULT_NOT_HEALTHY`) if stale, paused, or halted.
3. **Unpredictable `u64` allocation:** Generate 8 CSPRNG bytes (`crypto.randomBytes(8)` -> `DataView.getBigUint64(0, false)` as `bigint`). Reject `0n` to avoid zero-ID ambiguity. Retry up to 5 times on `UNIQUE(vault_id, muxed_id)` collision.
4. **Canonical encoding & round-trip assertion:** Encode via `encodeWAddress(vault.contract_id, muxedId)` (`StrKey.encodeMuxedContract`), immediately decode via `decodeWAddress(wAddress)`, and assert `decoded.baseContractId === vault.contract_id && decoded.customerId === muxedId`.
5. **Transactional idempotency:** Store `deposit_addresses` and `idempotency_keys` in the same DB transaction so client retries return the exact same `W`-address and decimal string `muxedId` without burning extra IDs.

---

## 3. Verified Stellar RPC Event Filters, Multi-Token Streams & Atomic Cursor Persistence

### 3.1 Verification Against Actual Stellar RPC v30 & CAP-67 / CAP-84 Behavior

**Verified Stellar RPC `getEvents` Constraints:**
- Max **5 `filters`** per request (`OR` across filters; `AND` within each filter).
- Max **5 `contractIds`** per filter (non-empty valid `C...` StrKeys; malformed/empty rejected with `-32602`).
- Max **5 `topics`** arrays per filter; each array holds up to 4 positional segments (`base64 XDR ScVal` or `"*"` matching exactly 1 segment) plus optional trailing `"**"` (matches **0 or more** segments; **must only appear as the final segment** and does not count toward the 4-segment cap).
- `cursor` and `startLedger`/`endLedger` are mutually exclusive; `cursor` does **not** preserve `endLedger` (must be enforced client-side).
- RPC nodes cap ledger scan spans (commonly 10,000 ledgers) and `limit` (default 100, typical cap 1,000–10,000). W-Flow uses conservative `limit = 200` and chunks bounded backfills into `<= 5,000`-ledger windows.

**Verified Event Topic & Payload Table (Protocol 30):**

| Stream Kind | Contract | Event | Exact Chain Topics (Protocol 30) | RPC Filter `topics` Entry | Value Payload Shape | Decoder Validation |
|---|---|---|---|---|---|---|
| `SAC_TOKEN` | Allowlisted SAC (`C...`) | `transfer` (incoming) | 4 topics: `["transfer", from, VAULT_C, asset]` *(live-verified Phase 1 & 2)* | `[scvSymbol("transfer"), "*", scVal(VAULT_C), "*"]` | Bare `i128` (plain `C...`) OR `ScMap { amount: i128, to_muxed_id: u64 }` (CAP-84 `W...`) | `topics.length === 4`, `topics[2] === VAULT_C`, `topics[3] === asset_descriptor`, `amount > 0n` |
| `SAC_TOKEN` | Allowlisted SAC (`C...`) | `mint` (incoming) | 3 topics (CAP-67 removed `admin`): `["mint", VAULT_C, asset]` | `[scvSymbol("mint"), scVal(VAULT_C), "*"]` | Bare `i128` OR `ScMap { amount: i128, to_muxed_id: u64 }` *(CAP-67: issuer transfer to `W...` emits `mint`!)* | `topics.length === 3`, `topics[1] === VAULT_C`, `topics[2] === asset_descriptor`, `amount > 0n` |
| `SAC_TOKEN` | Allowlisted SAC (`C...`) | `clawback` (outgoing) | 3 topics (CAP-67 removed `admin`): `["clawback", VAULT_C, asset]` | `[scvSymbol("clawback"), scVal(VAULT_C), "*"]` | `i128` | `topics.length === 3`, `topics[1] === VAULT_C`, `topics[2] === asset_descriptor`, `amount > 0n` -> **halt vault (`CLAWBACK_HALTED`)** |
| `VAULT_CONTRACT` | `WFlowVault` (`VAULT_C`) | `wflow_sweep` | 3 topics (`types.rs`): `["wflow_sweep", token, destination]` *(live-verified Phase 2)* | `[scvSymbol("wflow_sweep"), "*", "*"]` | `ScMap { sweep_id: BytesN<32>, amount: i128, nonce: u64, ledger: u32 }` | `topics.length === 3`, `amount > 0n`, exact `u64` nonce & 32-byte `sweep_id` |
| `VAULT_CONTRACT` | `WFlowVault` (`VAULT_C`) | `wflow_rescue` | 3 topics (`types.rs`): `["wflow_rescue", token, destination]` | `[scvSymbol("wflow_rescue"), "*", "*"]` | `ScMap { sweep_id: BytesN<32>, amount: i128, nonce: u64, ledger: u32 }` | `topics.length === 3`, `amount > 0n`, exact `u64` nonce & 32-byte `sweep_id` |
| `VAULT_CONTRACT` | `WFlowVault` (`VAULT_C`) | `wflow_pause` | 1 topic (`types.rs`, no `#[topic]` fields): `["wflow_pause"]` | `[scvSymbol("wflow_pause")]` *(exact 1-segment match!)* | `ScMap { caller: Address, paused: bool, ledger: u32 }` | `topics.length === 1`, boolean `paused`, updates `vaults.paused_on_chain` immediately |

> [!NOTE]
> **Why `["wflow_pause"]` uses 1 segment (not `["wflow_pause", "*"]`):** In `contracts/wflow-vault/src/types.rs`, `PauseEvent` has no `#[topic]` fields, so it emits exactly 1 topic. Using `"*"` as a second segment would require 2 topics and silently drop every pause event.  
> **Note on SAC `burn`:** `WFlowVault` never invokes `burn()`. Under CAP-67, sweeping to an allowlisted treasury that is also the asset's issuer emits a SAC `burn` alongside `wflow_sweep`, which is already accounted for by `wflow_sweep`. Treasury allowlist policy should avoid using issuer accounts directly as sweep destinations.

### 3.2 Multi-Token & Multi-Stream Indexing Architecture
Instead of packing multiple SAC contracts into one shared cursor (which breaks when allowlists exceed 5 tokens or when new tokens are onboarded mid-operation), W-Flow maintains **one independent checkpointed stream per monitored contract**:
- **`(vault_id, 'VAULT_CONTRACT', VAULT_C)`**: 1 filter, 1 contractId, 3 topic patterns (`wflow_sweep`, `wflow_rescue`, `wflow_pause`).
- **`(vault_id, 'SAC_TOKEN', sac_contract_id)`** for every row in `vault_tokens` where `index_enabled = TRUE`: 1 filter, 1 contractId, 3 topic patterns (`transfer`, `mint`, `clawback`).

**Benefits:**
1. **Unconditionally below RPC limits:** Even at `WFlowVault`'s hard cap (`MAX_ALLOWED_TOKENS = 16`), every RPC request uses exactly `1` filter, `1` `contractId`, and `3` `topics` arrays (<= 5). Polling 1 vault + 1–16 tokens with bounded concurrency (`MAX_CONCURRENT_STREAMS = 4`) every 5s stays at `0.4–3.4 RPS`.
2. **Zero cursor corruption on allowlist mutations:** Onboarding a new token inserts a new `indexer_checkpoints` row initialized at `token.onboarding_ledger` without disturbing existing tokens' cursors. Disabling sweeping (`sweep_enabled = FALSE`) keeps `index_enabled = TRUE` so late deposits to disabled tokens are still recorded and reconciled.
3. **Filter-fingerprint guard:** Each checkpoint stores `filter_fingerprint = sha256(canonical_filter_json)`. If a software upgrade changes filter definitions, the indexer refuses to reuse the old opaque cursor and resets via `startLedger = last_processed_ledger` (or requires backfill if adding historical event types).

### 3.3 Strict Decoding & Atomic Page-to-DB Cursor Commits
Every poll iteration for a stream executes with strict separation between network I/O and ACID persistence:

1. **Acquire per-stream advisory lock:** `pg_try_advisory_lock(stream_lock_key)` guarantees only one indexer process polls a given `(vault_id, stream_kind, target_contract_id)` at any time.
2. **Network fetch & full-page pre-validation (outside DB transaction):**
   - Call `getEvents` using either `{ filters, cursor, limit }` or `{ filters, startLedger, limit }`.
   - Decode and strictly validate **every** event on the page in memory (contract ID, asset descriptor, `BigInt` parsing, `amount > 0n`, self-transfer handling `from === VAULT_C && to === VAULT_C`).
   - **Zero-Silent-Skip Rule:** If ANY event fails decoding or validation, abort immediately **without** advancing the cursor, mark `indexer_checkpoints.status = 'ERROR_HALTED'` with `last_error`, and emit a critical alert.
3. **Single Atomic PostgreSQL Transaction per Page:**
   - `BEGIN`
   - `SELECT ... FROM indexer_checkpoints WHERE ... FOR UPDATE` — assert `status = 'RUNNING'` and that `last_cursor` still matches the polled cursor (guards against stale-worker writes).
   - `INSERT INTO chain_events ... ON CONFLICT (event_id) DO NOTHING RETURNING event_id`.
   - Process newly inserted events in ledger order:
     - `SAC_TOKEN` `transfer`/`mint` -> classify and `INSERT INTO deposits ... ON CONFLICT (event_id) DO NOTHING`.
     - `SAC_TOKEN` `clawback` -> set `vaults.status = 'HALTED'`, `halt_reason = 'CLAWBACK_HALTED'`, insert `audit_logs`.
     - `VAULT_CONTRACT` `wflow_sweep` / `wflow_rescue` -> link/confirm matching `sweep_batches` row, OR reconstruct missing batch row (Section 8.3).
     - `VAULT_CONTRACT` `wflow_pause` -> update `vaults.paused_on_chain = event.paused` immediately.
   - **Exact Cursor & Watermark Advancement Rules:**
     - **Case A (non-empty page, not truncated by `endLedger`):**
       - `last_cursor = response.cursor ?? lastEvent.pagingToken`
       - `last_event_id = lastEvent.eventId`
       - `last_processed_ledger = max(prev.last_processed_ledger, lastEvent.ledger)` *(NEVER jump to `response.latestLedger` when `events.length === limit`, because more events may remain in `lastEvent.ledger` on the next page!)*
     - **Case B (empty page `events.length === 0`, caught up to tip):**
       - `last_cursor = response.cursor ?? prev.last_cursor`
       - `last_processed_ledger = max(prev.last_processed_ledger, min(response.latestLedger, effectiveEndLedger))`
     - **Case C (truncated mid-page by client-side `endLedger` during bounded replay):**
       - Commit only events with `event.ledger < endLedger`.
       - `last_cursor = lastCommittedEvent.pagingToken` *(NEVER save `response.cursor`, which points past `endLedger`!)*
       - `last_processed_ledger = endLedger - 1`
   - `UPDATE indexer_checkpoints SET ...`
   - `COMMIT`

If the process crashes before `COMMIT`, PostgreSQL rolls back the entire page and the cursor stays at its previous committed value; on restart, the exact page is re-fetched and deduplicated losslessly by `event_id`.

---

## 4. Deposit Attribution & Duplicate Prevention

| Incoming Event Shape | `deposits.classification` | `deposits.status` | Sweep Eligible? | Included in Reconciliation? |
|---|---|---|---|---|
| SAC `transfer` to `VAULT_C` with `to_muxed_id` matching an `ACTIVE` `deposit_addresses` row | `ATTRIBUTED` | `CONFIRMED` | **Yes** | Yes ($D_{\text{attributed}}$) |
| SAC `transfer` to `VAULT_C` with `to_muxed_id` matching a `DISABLED` `deposit_addresses` row | `DISABLED_ADDRESS_DEPOSIT` | `QUARANTINED` | **No** (operator review) | Yes ($D_{\text{attributed}}$) |
| SAC `transfer` to `VAULT_C` with bare `i128` (`to_muxed_id == null`) | `UNATTRIBUTED_NO_MUXED_ID` | `QUARANTINED` | **No** | Yes ($D_{\text{unattributed}}$) |
| SAC `transfer` to `VAULT_C` with `to_muxed_id` NOT in `deposit_addresses` | `UNATTRIBUTED_UNKNOWN_ID` | `QUARANTINED` | **No** | Yes ($D_{\text{unattributed}}$) |
| SAC `mint` crediting `VAULT_C` (bare `i128` OR CAP-67 issuer transfer with `to_muxed_id`) | `OTHER_INCOMING_CREDIT` | `QUARANTINED` *(preserves `to_muxed_id` if present)* | **No** (operator review) | Yes ($I_{\text{other}}$) |

### Duplicate Prevention Guarantees
1. **Event-ID uniqueness:** `chain_events.event_id` (PK) and `deposits.event_id` (`UNIQUE`). Keyed strictly on Stellar RPC's globally unique `event.id`, **never** on `tx_hash`.
2. **Atomic checkpoint coupling:** Events, deposits, and cursors commit in a single PostgreSQL transaction.
3. **Exclusive sweep claiming:** `Settler` claims eligible rows via `SELECT ... FROM deposits WHERE vault_id = $1 AND sac_contract_id = $2 AND classification = 'ATTRIBUTED' AND status = 'CONFIRMED' AND sweep_batch_id IS NULL ORDER BY ledger ASC, deposit_id ASC FOR UPDATE SKIP LOCKED`.

---

## 5. RPC Interruptions, Recovery, Backfill & Event Retention

### 5.1 Retention Window & Fail-Closed Gap Detection
- Before every poll cycle, call `server.getHealth()` and read `oldestLedger` and `latestLedger`.
- If `checkpoint.last_processed_ledger < health.oldestLedger`:
  - **Fail closed immediately:** set `indexer_checkpoints.status = 'RETENTION_GAP_HALTED'`, set `vaults.status = 'HALTED'` (`halt_reason = 'RETENTION_GAP_HALTED'`), emit critical alert, and refuse to advance cursor.
- **Proactive lag alerts:** Warn at `latestLedger - last_processed_ledger > 120` (~10 min); page operators if retention margin `last_processed_ledger - oldestLedger < 17_280` (< ~1 day left).

### 5.2 Multi-RPC Failover (Non-Portable Cursor Rule)
- Configure `PRIMARY_RPC_URL` and `SECONDARY_RPC_URL` (tagged with distinct `rpc_provider_id`s).
- Transient failures (HTTP 429, 5xx, network timeout) retry with bounded exponential backoff + jitter.
- On failover to a different `rpc_provider_id`: **discard `last_cursor`** (RPC cursors are provider-local) and resume from `startLedger = checkpoint.last_processed_ledger` (inclusive). Overlap within that ledger is deduplicated by `chain_events.event_id`.

### 5.3 Archival Backfill Procedure
1. Operator transitions stream checkpoint to `BACKFILLING`.
2. Run `scripts/backfill-events.ts --vault <VAULT_C> --stream <kind:contract> --from-ledger <L1> --to-ledger <L2>` against an archival Stellar RPC (30d+ retention) or exported Stellar Data Lake / Galexie archive in `<= 5,000`-ledger chunks.
3. Events flow through the **exact same** atomic ingestion transaction, followed by a Tier 3 reconciliation run (`delta_stroops === 0n`) before clearing the halt.

---

## 6. Unattributed & Unexpected Incoming Transfers

1. **Quarantined Deposits (`UNATTRIBUTED_NO_MUXED_ID`, `UNATTRIBUTED_UNKNOWN_ID`, `DISABLED_ADDRESS_DEPOSIT`, `OTHER_INCOMING_CREDIT`):**
   - Never swept automatically. Surfaced via `GET /v1/quarantine` with `from_address`, `tx_hash`, `amount_stroops`, and `to_muxed_id`.
   - Operator resolution (`POST /v1/quarantine/:depositId/resolve`) logs an auditable decision in `audit_logs` + `deposits.resolution_note` (no on-chain signing in the API).
2. **Non-Allowlisted Tokens Sent to `VAULT_C`:**
   - Cannot be swept by `Settler` (`TokenNotAllowed`).
   - Cold multi-sig **`Admin`** invokes `WFlowVault::rescue_token(...)` out-of-band; `VAULT_CONTRACT` stream automatically indexes `wflow_rescue` so `TotalRescued` and `SweepNonce` stay synchronized.

---

## 7. Settlement Worker, Nonce Management & Ambiguous Transaction Recovery

### 7.1 Single-Writer Nonce Serialization & Write-Ahead Submission
`WFlowVault` enforces a single global monotonic `SweepNonce` (`u64`) shared by `sweep()` and `rescue_token()`. `apps/settler` acquires `pg_try_advisory_lock(vault_settler_lock)` per vault so at most **one** settlement transaction can be prepared, submitted, or reconciled at a time.

**Deterministic Nonce-Bound `sweep_id`:**
```text
sweep_id = sha256("wflow:sweep:v1:" || vault_contract_id || ":" || expected_nonce.toString() || ":" || sweep_batch_id)
```

**Three-Phase Write-Ahead Submission Sequence (eliminates crash-during-send blind spots):**
1. **Check for existing unfinished batch:** If any `sweep_batches` row for `vault_id` is in `PREPARING`, `SUBMITTING`, `SUBMITTED`, or `RECONCILIATION_REQUIRED`, enter **Recovery Mode (Section 7.2)** and do **not** create a new batch.
2. **Fixed-window sizing & TX 1 (`PREPARING`):**
   - Read live `on_chain_nonce = vault.sweep_nonce()`, `cfg = vault.token_config(sac)`, `vault_bal = vault.vault_balance(sac)`, and `window_spent = vault.window_spent(sac, BigInt(latest_ledger) / BigInt(cfg.window_ledgers))`.
   - Compute `remaining_window = cfg.window_limit - window_spent` (strictly honoring `WFlowVault`'s **fixed discrete ledger window**, not a sliding 24h window).
   - Select oldest eligible `ATTRIBUTED` `CONFIRMED` deposits summing to `S <= min(vault_bal, cfg.max_single_sweep, remaining_window)`. Defer cleanly if `S < min_sweep_threshold`.
   - **Commit TX 1:** Insert `sweep_batches (state = 'PREPARING', expected_nonce, sweep_id, amount_stroops)` and update selected `deposits (status = 'SWEEP_QUEUED', sweep_batch_id)`.
3. **Prepare, sign & TX 2 (`SUBMITTING` — BEFORE network submit):**
   - Build tx with explicit `timeout_ledger = latest_ledger + SWEEP_TX_TIMEOUT_LEDGERS` (default `24` ledgers, ~2 min) and call `prepareTransaction()`.
   - Reject if simulation fails or returns unexpected `restorePreamble` on `UsedSweepId` (archival safety!).
   - Sign with `VaultSigner` and compute deterministic **`tx_hash`** locally **before** calling `sendTransaction()`.
   - **Commit TX 2:** Update `sweep_batches SET state = 'SUBMITTING', tx_hash = $1, source_account_seq = $2, timeout_ledger = $3, submitted_at = now()`.
4. **Submit (`sendTransaction`):**
   - `PENDING` or `DUPLICATE` -> update `state = 'SUBMITTED'` and poll `getTransaction(tx_hash)`.
   - `TRY_AGAIN_LATER`, network timeout, or HTTP 5xx -> transition immediately to `RECONCILIATION_REQUIRED` (never blindly retry!).
   - Synchronous `ERROR` -> move to `RECONCILIATION_REQUIRED` to verify `getTransaction === NOT_FOUND` and `on_chain_nonce === expected_nonce` before releasing deposits.

### 7.2 Crash-Safe & Archival-Safe Recovery State Machine

```mermaid
stateDiagram-v2
    [*] --> PREPARING: Advisory lock + TX 1 write-ahead
    PREPARING --> SUBMITTING: prepare + sign + TX 2 persist tx_hash & timeout_ledger
    PREPARING --> FAILED_RETRYABLE: Pre-sign simulation failure before any tx built
    SUBMITTING --> SUBMITTED: sendTransaction PENDING or DUPLICATE
    SUBMITTING --> RECONCILIATION_REQUIRED: Crash, network timeout, 5xx, TRY_AGAIN_LATER, or ERROR
    SUBMITTED --> CONFIRMED: getTransaction SUCCESS + wflow_sweep indexed
    SUBMITTED --> RECONCILIATION_REQUIRED: Crash, timeout_ledger exceeded, or FAILED tx
    RECONCILIATION_REQUIRED --> CONFIRMED: on_chain_nonce > expected_nonce AND matching wflow_sweep found
    RECONCILIATION_REQUIRED --> FAILED_TERMINAL: on_chain_nonce > expected_nonce AND nonce consumed by other tx
    RECONCILIATION_REQUIRED --> FAILED_RETRYABLE: latest_ledger > timeout_ledger+2 AND tx NOT_FOUND AND nonce unchanged AND sweep_record == None
    FAILED_RETRYABLE --> [*]
    FAILED_TERMINAL --> [*]
    CONFIRMED --> [*]
```

### 7.3 Exhaustive Failure & Ambiguity Recovery Matrix (Zero Double-Sweep Rules)

| Observed Condition on Restart / Poll | Exact Recovery Action | Safe to Unlink Deposits? |
|---|---|---|
| Crash while in `PREPARING` (`tx_hash IS NULL`) | No signed tx was ever built or transmitted. Mark `FAILED_RETRYABLE` and unlink `deposits`. | **Yes** |
| `getTransaction(tx_hash) === SUCCESS` | Wait for `VAULT_CONTRACT` stream to index `wflow_sweep` at `expected_nonce`; link `vault_event_id`, mark `CONFIRMED`, set `deposits.status = 'SWEPT'`. | **No (already swept)** |
| `getTransaction(tx_hash) === FAILED` (on-chain failure) | Inspect contract error: if `#14 InvalidNonce` or `#15 SweepIdAlreadyUsed`, run `on_chain_nonce` check below. If `#4 VaultPaused` / `#7` / `#8`, halt/pause vault, verify `on_chain_nonce === expected_nonce`, then mark `FAILED_RETRYABLE`. If `#13 ExceedsWindowLimit` / `#16`, mark `FAILED_RETRYABLE` once `on_chain_nonce === expected_nonce`. | Only after confirming `on_chain_nonce === expected_nonce` |
| `getTransaction(tx_hash) === NOT_FOUND` AND `latest_ledger <= timeout_ledger + 2` | Tx may still be propagating or in mempool. **Keep `RECONCILIATION_REQUIRED` and wait.** | **No** |
| `latest_ledger > timeout_ledger + 2` AND `on_chain_nonce > expected_nonce` | Catch up `VAULT_CONTRACT` stream and read event at `nonce === expected_nonce`:<br>- Same `sweep_id` -> **our sweep landed!** Mark `CONFIRMED`, `deposits = 'SWEPT'`.<br>- Different `sweep_id` (e.g., cold `Admin` `rescue_token`) -> our tx can never succeed (`InvalidNonce`). Mark `FAILED_TERMINAL` and unlink `deposits` back to `CONFIRMED` for next nonce. | Only if different `sweep_id` consumed the nonce |
| `latest_ledger > timeout_ledger + 2` AND `on_chain_nonce === expected_nonce` | Simulate `vault.sweep_record(batch.sweep_id)`:<br>- **RPC error, timeout, or archival/restore error:** **KEEP `RECONCILIATION_REQUIRED`, HALT vault (`ARCHIVAL_OR_RPC_ERROR_HALTED`), and page operators.** *Never treat archival read errors as unused `sweep_id`!*<br>- Returns `Some(record)`: invariant violation -> halt & page.<br>- Cleanly returns `None`: tx expired and never applied -> mark `FAILED_RETRYABLE`, unlink `deposits`. | **ONLY** on clean `None` after `timeout_ledger + 2` |

---

## 8. Vault Health, Eligibility Matrix, Reconciliation & Backup Integrity

### 8.1 Issuance, Pausing & Vault Health Eligibility Matrix

| Vault / System Condition | New `W`-Address Issuance (`API` Tier 2) | Passive Event Indexing (`Indexer`) | New Sweep Creation (`Settler`) | In-Flight `tx_hash` Resolution (`Settler`) |
|---|---|---|---|---|
| `status = 'PENDING_ACTIVATION'` (pre-Tier-1 canary) | **BLOCKED** | Init / Ready | **BLOCKED** | N/A |
| `status = 'ACTIVE'`, unpaused, fresh health & recon | **ALLOWED** | **RUNNING** | **ALLOWED** | **ALLOWED** |
| `paused_on_chain = TRUE` (`pause()` via `Pauser`/`Admin`) | **BLOCKED** | **CONTINUES** *(SAC transfers still land!)* | **BLOCKED** | **CONTINUES** *(read-only confirmation)* |
| `status = 'PAUSED'` (off-chain operator software pause) | **BLOCKED** | **CONTINUES** | **BLOCKED** | **CONTINUES** |
| `status = 'HALTED'` (Wasm mismatch, drift, clawback, archival error, post-restore sweep gap) | **BLOCKED** | **CONTINUES** *(except halted stream)* | **BLOCKED** | **READ-ONLY CHECKS ONLY** *(no new submits)* |
| `indexer_checkpoints.status IN ('RETENTION_GAP_HALTED','ERROR_HALTED')` | **BLOCKED** | Halted on affected stream | **BLOCKED** | **READ-ONLY CHECKS ONLY** |
| Stale Tier 3 health (`> 600s`) or stale recon (`> RECON_MAX_AGE`) or high indexer lag | **BLOCKED** (fail closed) | **CONTINUES** | **BLOCKED** (fail closed) | **CONTINUES** |
| `vault_tokens.sweep_enabled = FALSE` (token disabled) | **ALLOWED** *(W-addresses are asset-agnostic)* | **CONTINUES** (`index_enabled = TRUE`) | **BLOCKED for that token** | **CONTINUES** |
| `deposit_addresses.status = 'DISABLED'` | N/A | **CONTINUES** -> `DISABLED_ADDRESS_DEPOSIT` (`QUARANTINED`) | **EXCLUDED** (quarantined) | N/A |

### 8.2 Tier 3 Periodic Keeper (`apps/keeper`) & Expanded Reconciliation
Runs every 5–15 minutes per vault:
1. **Primary Contract Identity Proof:** Query `getLedgerEntries(ContractInstance)` for `vault.contract_id`. Assert `executable === contractExecutableWasm` AND `wasmHash === vault.expected_wasm_hash` (from `contracts/wflow-vault/wasm-manifest.json`). Mismatch -> `vaults.status = 'HALTED'` (`WASM_MISMATCH_HALTED`).
2. **Supplementary Config Verification:** Simulate `vault_info()`. Sync `paused_on_chain`; assert `admin`, `sweeper`, `pauser`, `protocol_tag === "WFLOWVLT"`, `version === 1`, and `network_id` match `vaults`.
3. **Permissionless TTL Maintenance:** Inspect instance TTL and persistent `TotalSwept`/`TotalRescued`/`UsedSweepId` TTLs; submit permissionless `bump_instance()`, `bump_token_accounting(sac)`, and `bump_sweep_record(sweep_id)` when headroom falls below threshold.
4. **Expanded Accounting Reconciliation (per `(vault_id, sac)` at a consistent ledger barrier):**
   - Wait until BOTH `(vault_id, 'SAC_TOKEN', sac)` AND `(vault_id, 'VAULT_CONTRACT', VAULT_C)` have `last_processed_ledger >= balance_ledger` (avoiding false-positive drift caused by in-flight indexer lag).
   - Verify:
     $$\text{ExpectedBalance}(T) = B_0(T) + D_{\text{attributed}}(T) + D_{\text{unattributed}}(T) + I_{\text{other}}(T) - S_{\text{swept}}(T) - R_{\text{rescued}}(T) - C_{\text{clawback}}(T)$$
   - Cross-check `vault.total_swept(T) === SUM(wflow_sweep.amount)` and `vault.total_rescued(T) === SUM(wflow_rescue.amount)`.
   - Persist `reconciliation_runs`. Any `delta_stroops !== 0n` sets `vaults.status = 'HALTED'` (`DRIFT_HALTED`) and pages operators.

### 8.3 Database Backups & Recovery Integrity (Cursor & Zero-Double-Sweep Guarantees)
1. **Consistent Backup Methods:**
   - **Production / Staging:** Physical base backups (`pg_basebackup`) + continuous WAL archiving (`archive_mode = on`, `wal_level = replica`, `archive_timeout = 60s`) for Point-In-Time Recovery (**PITR**) stored encrypted off-host.
   - **Local / Pre-Migration Snapshots:** `pg_dump --format=custom --no-owner` (executes inside a single `REPEATABLE READ` snapshot so `chain_events`, `deposits`, `sweep_batches`, and `indexer_checkpoints` are mutually consistent).
   - **Prohibited:** Copying raw `wflow_pgdata` files while PostgreSQL is running (breaks ACID consistency between cursors and settlement records).
2. **Cursor Integrity on Restore:**
   - Restoring a snapshot at time $T_{\text{backup}}$ rolls back events, deposits, and checkpoints atomically together.
   - On restart, Indexer discards stale provider cursors if switching RPC providers and replays from `last_processed_ledger` (deduplicating via `event_id`). If `last_processed_ledger < health.oldestLedger`, the retention-gap guard halts fail-closed for archival backfill.
3. **Preventing Post-Restore Double Sweeping (Startup Catch-Up Barrier):**
   - **Risk:** If a sweep (`nonce = 5`) executed on-chain *after* $T_{\text{backup}}$ before a crash/restore, the restored DB still shows those deposits as `CONFIRMED` (`sweep_batch_id = NULL`) and has no `sweep_batches` row for `nonce = 5`.
   - **Defense (Mandatory Post-Restore Protocol):**
     1. `apps/settler` is **blocked at startup** until all `SAC_TOKEN` and `VAULT_CONTRACT` streams catch up to `latestLedger` AND `apps/keeper` completes a fresh reconciliation run.
     2. During `VAULT_CONTRACT` catch-up, if Indexer encounters an on-chain `wflow_sweep` whose `sweep_id` is **absent** from `sweep_batches`, Indexer inserts a reconstructed row (`state = 'CONFIRMED'`, `reconstructed_from_chain = TRUE`, `expected_nonce`, `sweep_id`, `amount_stroops`, `vault_event_id`) AND **immediately sets `vaults.status = 'HALTED'` (`halt_reason = 'POST_RESTORE_SWEEP_RECONCILIATION_REQUIRED'`)**.
     3. Because on-chain `wflow_sweep` records aggregate amount rather than off-chain `deposit_id`s, auto-halting prevents `Settler` from sweeping already-swept deposits under `nonce = 6`. An operator reconciles and links the reconstructed batch (verifying `SUM(swept) === vault.total_swept(T)` and `delta_stroops === 0n`) before clearing the halt.
     4. Any `W`-address issued after $T_{\text{backup}}$ that received funds will surface as `UNATTRIBUTED_UNKNOWN_ID` (`QUARANTINED`) on replay rather than being silently dropped.

---

## 9. API Design & Authentication

- **Internal / Merchant Backend API (`apps/api`, Fastify + Zod, JSON over TLS, zero wallet/signing endpoints).**
- **Scoped Bearer API Keys:** `wflow_<env>_<32-byte-base64url>`; only `sha256(token)` stored in `api_keys.key_hash` (`crypto.timingSafeEqual`). Scopes: `provisioner`, `reader`, `operator`.
- **Strict Decimal-String JSON Contract:** Every `u64` and `i128` field is a decimal string; request validators explicitly reject JS numbers for `u64`/`i128` inputs.

| Method & Path | Scope | Purpose |
|---|---|---|
| `GET /v1/health` | `reader` | DB status, RPC health, per-stream indexer lag, vault Wasm-hash & pause freshness |
| `POST /v1/customers` | `provisioner` | Create customer (`Idempotency-Key` required) |
| `POST /v1/customers/:customerId/deposit-addresses` | `provisioner` | Enforce Tier 2 gate; allocate random non-zero `u64` + `W`-address (`Idempotency-Key` required) |
| `GET /v1/customers/:customerId` | `reader` | Customer details, provisioned `W`-addresses, and string balance summary |
| `GET /v1/deposits` & `GET /v1/deposits/:depositId` | `reader` | Cursor-paginated & single deposit details with `eventId`, `txHash`, `toMuxedId`, `sweepBatchId` |
| `GET /v1/quarantine` & `POST /v1/quarantine/:depositId/resolve` | `operator` | List quarantined transfers and record auditable resolution notes (no on-chain signing) |
| `GET /v1/sweeps` & `GET /v1/sweeps/:sweepBatchId` | `reader` | Settlement batch status, `expectedNonce`, `sweepId`, `txHash`, `vaultEventId` |
| `GET /v1/reconciliation/latest` | `reader` | Latest `reconciliation_runs` snapshot per token |
| `POST /v1/vaults/:vaultId/halt` & `/resume` | `operator` | Off-chain software circuit breaker (cannot unpause on-chain `WFlowVault`) |

---

## 10. Integration Testing, Archival Verification Boundaries & Security

### 10.1 Four-Layer Test Strategy
1. **Unit Tests (Offline, Strict TS):**
   - Branded `U64`/`I128` codecs (`0n`, `9007199254740999n`, `2^64 - 1`, `10^30`); JSON/Zod rejection of JS numbers.
   - Exact SAC (`transfer` 4-topic, `mint` 3-topic with bare `i128` & CAP-67 muxed map, `clawback` 3-topic) and `WFlowVault` (`wflow_sweep` 3-topic, `wflow_rescue` 3-topic, `wflow_pause` 1-topic) decoders.
   - Fixed-window sweep sizer and deterministic nonce-bound `sweep_id` generator.
2. **PostgreSQL Integration Tests (Docker Compose PostgreSQL 16+):**
   - Clean migrations + checksum tamper rejection.
   - Exact `NUMERIC(20,0)` / `NUMERIC(39,0)` round-trip (`u64::MAX`, `i128`).
   - Atomic page rollback on mid-page decode error (proving cursor does not advance) + concurrent duplicate `event_id` inserts.
   - Advisory lock contention + partial unique index on `(vault_id, expected_nonce)`.
   - Backup/restore simulation: `pg_dump` -> simulated post-backup `wflow_sweep` replay -> verify reconstructed batch automatically triggers `POST_RESTORE_SWEEP_RECONCILIATION_REQUIRED` halt without double-sweeping.
3. **Fault-Injection & Recovery Tests (Simulated Stellar RPC Server):**
   - Multi-RPC failover (Provider A -> Provider B `startLedger` fallback, zero gaps/duplicates).
   - Retention gap (`oldestLedger > last_processed_ledger` -> `RETENTION_GAP_HALTED`).
   - Crash between `PREPARING`/`SUBMITTING`/`SUBMITTED` -> exact recovery via `tx_hash`, `timeout_ledger`, and `on_chain_nonce`.
   - Simulated archival/RPC error on `sweep_record()` -> stays `RECONCILIATION_REQUIRED` + halts vault (never treated as unused).
   - Out-of-band `Admin` `rescue_token` advancing `SweepNonce` -> clean `FAILED_TERMINAL` + deposit unlink.
4. **Live Stellar Testnet E2E Suite:**
   - Against deployed hardened `WFlowVault` (`528dde1e...7ef63003`): API customer + `W`-address provisioning -> real muxed `W`-address XLM SAC transfer + bare-`i128` control transfer -> Indexer persists `ATTRIBUTED` + `QUARANTINED` -> Settler sweeps attributed deposit -> Keeper reconciles `delta_stroops === 0n` -> API serves exact decimal-string evidence.

### 10.2 Local Rust Archival Tests vs. Actual Stellar Testnet Hot Archive Verification
To avoid false confidence, Phase 3 explicitly separates what **local `soroban-sdk` unit tests** prove from what **real Stellar Testnet / Core Hot Archive verification** proves:

| Verification Scope | What It Proves | What It Does **NOT** Prove |
|---|---|---|
| **Local `#[cfg(test)]` Rust Test (`contracts/wflow-vault`, zero Wasm change)** | - Persistent TTL initialization & `bump_instance` / `bump_token_accounting` / `bump_sweep_record` extensions via `testutils::storage::Persistent::get_ttl`.<br>- Contract behavior when `env.ledger().sequence_number` exceeds `UsedSweepId` TTL while instance stays alive.<br>- **Defense-in-depth:** monotonic instance-stored `SweepNonce` independently rejects replay of any prior nonce regardless of persistent-entry visibility. | Does **NOT** run Stellar Core's real Hot Archive BucketList, real transaction footprints, `RestoreFootprintOp`, or Protocol 23+ Core auto-restore enforcement. (`soroban-sdk`'s local mock host does not replicate live Core footprint rejection.) |
| **Simulated RPC Archival Fault Test (`apps/settler` integration test)** | - Proves off-chain `Settler` fails closed (`RECONCILIATION_REQUIRED` + vault halt) whenever `sweep_record()` or `prepareTransaction()` returns an archival/restoration or RPC error—never treating errors as unused `sweep_id`s. | Does **NOT** exercise live Stellar Core Hot Archive storage mechanics. |
| **Actual Stellar Testnet (or Real Core) Hot Archive Verification** | - Real persistent entry expiration past `live_until_ledger` into the Hot Archive BucketList.<br>- Real RPC `simulateTransaction` `restorePreamble` / Core un-restored footprint rejection.<br>- Real post-restore execution proving `UsedSweepId` is still present and rejects replay with `VaultError::SweepIdAlreadyUsed (#15)`. | Cannot be completed instantaneously on public Testnet because public Testnet's `minPersistentTTL` spans days/weeks; requires either a scheduled multi-day Testnet soak test (observing a low-TTL persistent entry archive naturally) or a real `stellar-core` short-TTL sandbox container. |

### 10.3 Security Controls Summary
- Strict per-process env validation (`apps/api` and `apps/indexer` abort if signing keys are present).
- Structured `pino` JSON logging with redaction for `Authorization`, `S[A-Z2-7]{55}`, and signer env vars.
- Parameterized SQL queries exclusively, Zod strict schemas, body-size limits, rate limiting, and fail-closed defaults on all health/reconciliation/archival/decode errors.

---

## 11. Milestone-by-Milestone Implementation Plan, Dependencies, Risks & Effort

### 11.1 Proposed Dependencies (Awaiting Approval Before Install)
- **Existing:** `@stellar/stellar-sdk@17.5.0` (Node 24 LTS).
- **New runtime dependencies:**
  - `pg` — PostgreSQL client (keeps `NUMERIC`/`INT8` as exact strings for `bigint`).
  - `fastify` — HTTP server for `apps/api`.
  - `zod` — strict runtime validation for env configs, API payloads, and decimal-string `u64`/`i128` fields.
  - `pino` — structured JSON logging with built-in secret redaction.
- **New devDependencies (strict TypeScript + ESM):**
  - `typescript`, `@types/node`, `@types/pg`, `tsx` (for running TS scripts/tests cleanly during dev; production runs compiled ESM JS from `dist/`).

### 11.2 Implementation Milestones & Effort Estimates

| Milestone | Deliverables | Acceptance Criteria | Est. Effort |
|---|---|---|---|
| **3A — Monorepo TS Scaffolding, Docker Compose Postgres 16+, Migrations & Local Rust Archival Test** | `docker-compose.yml` (pinned `postgres:16.16-*` + persistent volume), `tsconfig.base.json`, `packages/db`, `db/migrations/0001_init.sql`, `scripts/db-migrate.ts`, plus `#[cfg(test)]`-only Rust TTL/archival test in `contracts/wflow-vault` (with bit-for-bit Wasm SHA-256 verification). | Postgres 16+ starts cleanly with persistent volume & checksums; migrations + `u64::MAX`/`i128` + partial unique nonce index pass; `cargo test` passes and compiled Wasm SHA-256 remains unchanged (`528dde1e...7ef63003`). | **2–3 days** |
| **3B — Shared Core Package (`packages/core`)** | Strict TS branded `U64`/`I128` codecs, `W`-address codec, verified SAC (`transfer`/`mint`/`clawback`) & `WFlowVault` (`wflow_sweep`/`wflow_rescue`/`wflow_pause`) decoders, pinned `wasm-manifest.json` verifier, `VaultClient`. | 100% unit test coverage including `> 2^53` `u64`, CAP-67 3-topic `mint`/`clawback`, 1-topic `wflow_pause`, `amount <= 0n`, self-transfer, and JS `Number` rejection. | **2 days** |
| **3C — Persistent Per-Contract Indexer & Backfill (`apps/indexer`)** | Independent per-contract streams (`SAC_TOKEN` + `VAULT_CONTRACT`), `filter_fingerprint` guard, atomic page-to-DB commits, attribution/quarantine routing, multi-RPC `startLedger` failover, fail-closed `oldestLedger` guard, `scripts/backfill-events.ts`. | Integration & chaos tests prove atomic rollback on decode error, zero duplicate/missed events on crash/failover, `clawback` auto-halt, and retention-gap halt. | **2–3 days** |
| **3D — Settlement Worker (`apps/settler`)** | Advisory-locked single-writer settler, fixed-window sizer, deterministic nonce-bound `sweep_id`, 3-phase write-ahead (`PREPARING` -> `SUBMITTING` -> `SUBMITTED`), pluggable `VaultSigner`, full ambiguity & archival-safe `RECONCILIATION_REQUIRED` state machine. | Integration & fault-injection tests prove zero double-sweeps across crash-during-send, timeout expiry, out-of-band `rescue_token`, and halt-on-archival-error. | **2–3 days** |
| **3E — Tier 3 Keeper (`apps/keeper`) & Backup/Restore Verification** | Periodic exact Wasm-hash verifier, `vault_info()` sync, permissionless `bump_*` TTL keeper, ledger-barrier expanded reconciliation (`delta_stroops === 0n`), startup catch-up barrier & post-restore sweep reconstruction halt test (`pg_dump` restore drill). | Keeper catches simulated Wasm mismatch and balance drift; backup-restore integration test proves post-backup `wflow_sweep` halts safely (`POST_RESTORE_SWEEP_RECONCILIATION_REQUIRED`) without double-sweeping. | **2 days** |
| **3F — Control-Plane API (`apps/api`) & Live Testnet E2E** | Scoped Bearer API-key auth, Tier 2 `W`-address provisioning, deposit/quarantine/sweep/reconciliation/health endpoints, full live Stellar Testnet E2E suite against hardened `WFlowVault`. | All unit, Postgres, fault-injection, backup-restore, and live Stellar Testnet E2E tests pass (`delta_stroops === 0n`); secret scan clean; zero UI/wallet scope creep. | **2–3 days** |
| **Total Estimated Effort** | Complete Phase 3 Modular Monorepo Backend | All milestones 3A–3F verified end-to-end on Stellar Testnet. | **12–16 eng. days (~2.5–3 weeks)** |

### 11.3 Key Risks & Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| **Docker Desktop / Docker Compose not yet installed on dev workstation** | Confirmed (Phase 1 audit) | Blocks Milestone 3A DB tests | Listed as explicit Milestone 3A prerequisite below; install and verify `docker compose version` before starting 3A. |
| **Public Testnet RPC / Friendbot transient timeouts** | Medium | Medium | Support `PRIMARY_RPC_URL` + `SECONDARY_RPC_URL`, sequential retried Friendbot calls in E2E, and offline simulated RPC for deterministic CI. |
| **Post-backup sweep causing double-sweep after DB restore** | Low | Critical | Startup catch-up barrier + Stream B chain-first sweep reconstruction + automatic `POST_RESTORE_SWEEP_RECONCILIATION_REQUIRED` halt. |
| **Reconciliation race against indexer lag** | Medium | High (false-positive halts) | Reconcile only after both `SAC_TOKEN` and `VAULT_CONTRACT` streams reach `balance_ledger`. |
| **JS `Number` precision loss across TS/JSON/DB boundaries** | Medium | Critical | Branded `bigint` types, Zod string-only schemas rejecting JS `Number`, `pg` OID string assertion, regression tests with `9007199254740999n` & `u64::MAX`. |

---

## 12. Final Milestone 3A Prerequisites (Before Starting Implementation)

Before beginning Milestone 3A, the following prerequisites must be satisfied and approved:

1. **Docker Desktop / Docker Engine + Docker Compose v2 installed on workstation:**
   - Phase 1 environment audit confirmed Docker is **not currently installed** on this machine.
   - Required verification before 3A Postgres tests can run: `docker --version` and `docker compose version`, with Linux containers enabled so the pinned `postgres:16.16-alpine` (or `postgres:16.16-bookworm`) image can pull and mount the persistent `wflow_pgdata` volume.
2. **Approval to install Milestone 3A npm packages:**
   - Runtime: `pg`, `zod`, `pino` (plus `fastify` in Milestone 3F, or all 4 up front in root workspace).
   - Dev: `typescript`, `@types/node`, `@types/pg`, `tsx`.
   - `@stellar/stellar-sdk@17.5.0` remains pinned unchanged.
3. **Approval for local `.env` (gitignored) & `.env.example`:**
   - `.gitignore` already protects `.env` / `.env.*`; confirm creating `.env.example` (non-secret local Docker Postgres placeholders) and a gitignored local `.env` for Docker Compose.
4. **Rust toolchain note for the test-only archival test:**
   - Local `rustc 1.100.1` (`stable-x86_64-pc-windows-gnu` + `wasm32v1-none`) and `stellar 30.0.1` are already installed.
   - Only `#[cfg(test)]` in `contracts/wflow-vault/src/lib.rs` will be touched; post-test build verification will confirm `target/wasm32v1-none/release/wflow_vault.wasm` remains bit-for-bit identical (`528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`).
5. **Explicit approval to begin Milestone 3A** (or to commit `docs/PHASE3-ARCHITECTURE.md` first).
