# W-Flow Phase 3F — Secure Control-Plane API Architecture & Implementation Plan

**Date:** 2026-12-20
**Base Verified Commit (`HEAD` / `origin/main`):** `b022530dbd58e0ca99d104d878c4057884a75bdd`
**Scope:** Production-minded, zero-signing-key Control-Plane HTTP API (`apps/control-plane`) supporting both self-hosted and future hosted multi-tenant deployments from a single reusable codebase.

---

## 1. Existing Codebase & Schema Assessment

Direct inspection of `db/migrations/0001_init.sql`–`0003_settler_audit.sql`, `packages/core`, `packages/db`, `apps/indexer`, `apps/settler`, and `apps/keeper` confirmed:

### Reusable Primitives (No Duplication Required)
- **`packages/core`:** `provisionWAddress()` (CSPRNG non-zero `u64` + CAP-84 round-trip proof), `parseContractId`, `parseU64`, `formatU64`, `formatI128`, `computeRequestHash`, `assertIdempotencyOrReplay`, `evaluateVaultEligibility` (Tier 2 W-address issuance gate).
- **`packages/db`:** `createDbPool`, `withClientTransaction`, `runMigrations` (SHA-256 checksum verified), `getVaultIndexerActivitySnapshot`, `getVaultSettlerActivitySnapshot`, `findUnreconciledRescueForVault`, `getLatestReconciliationForToken`, `listAllVaultTokensForKeeper`.
- **Existing Schema (`0001`–`0003` — Frozen, Unchanged):** Already defines `vaults`, `vault_tokens`, `vault_destinations`, `customers`, `deposit_addresses`, `deposits`, `sweep_batches`, `sweep_batch_deposits`, `sweep_attempts`, `reconciliation_runs`, `api_keys`, `idempotency_keys`, and `audit_logs`.

### Identified Schema Gaps Requiring Forward-Only Migration `0004_control_plane_tenants.sql`
1. **No `tenants` table or `tenant_id` ownership:** `vaults`, `customers`, `deposit_addresses`, and `api_keys` in `0001_init.sql` lack `tenant_id`, and `customers.external_ref` has a global `UNIQUE` constraint rather than tenant-scoped `UNIQUE (tenant_id, external_ref)`.
2. **Incomplete `api_keys` lifecycle columns:** `api_keys` lacks `tenant_id`, explicit `scopes TEXT[]`, `expires_at TIMESTAMPTZ`, `rotated_from_key_id`, `last_used_at`, and `label`.
3. **Cross-tenant FK protection:** Adding composite `UNIQUE (tenant_id, vault_id)` on `vaults`, `UNIQUE (tenant_id, customer_id)` on `customers`, and composite FKs `(tenant_id, vault_id)` and `(tenant_id, customer_id)` on `deposit_addresses` enforces same-tenant ownership at the PostgreSQL boundary itself.

### Backward Compatibility & Data Migration Strategy
- `0004_control_plane_tenants.sql` is strictly **forward-only** (leaving `0001`–`0003` untouched).
- It seeds a deterministic self-hosted default tenant (`00000000-0000-4000-8000-000000000001`, slug `default`, `ACTIVE`) and sets `DEFAULT '00000000-0000-4000-8000-000000000001'` on `tenant_id` for `vaults`, `customers`, `deposit_addresses`, and `api_keys`.
- Existing single-tenant/self-hosted rows and all existing Phase 3A–3E Indexer/Settler/Keeper tests continue working without modification, while multi-tenant deployments assign distinct `tenant_id` UUIDs per tenant and enforce `tenant_id = $1` in every Control-Plane SQL query.
- **Rollback policy:** Consistent with W-Flow's forward-only migration convention (`migrator.ts` checksum enforcement), destructive down-migrations are forbidden; schema changes are rolled forward only and backed up before applying.

---

## 2. HTTP Architecture & Dependency Decision

- **HTTP Layer:** Node.js built-in `node:http` + existing `zod@4.6.7` + existing `pino@10.4.0` — **zero new runtime or dev dependencies**.
- **Strict Separation:**
  - `packages/db/src/control-plane-repo.ts`: All tenant-scoped SQL queries, transactional customer + W-address provisioning, idempotency persistence, API key hash storage/rotation/revocation, and audit logging.
  - `apps/control-plane/src/config.ts`: Validated env config, zero-signing-key boot guard (`ForbiddenControlPlaneEnvError`), Mainnet refusal, mandatory strong API-key hash pepper (`>= 32` chars, no insecure default), self-hosted vs. hosted deployment mode (`CONTROL_PLANE_DEPLOYMENT_MODE=self_hosted|hosted`).
  - `apps/control-plane/src/auth.ts`: Cryptographic API key generator (`wflow_k_<12hex>_<32B base64url>`), HMAC-SHA256 keyed hashing with `CONTROL_PLANE_API_KEY_PEPPER`, `crypto.timingSafeEqual` verification, scope enforcement, expiry & revocation checks.
  - `apps/control-plane/src/rate-limit.ts`: Bounded in-memory sliding-window rate limiter keyed per API key (authenticated) and per client IP (unauthenticated/health), returning `429` + `Retry-After`.
  - `apps/control-plane/src/server.ts`: Clean `node:http` router, byte-capped JSON body parser (`413`), `X-Request-Id` correlation IDs, security headers (`nosniff`, `no-store`, `DENY`), redacted Pino request logging (never logs `Authorization` or raw keys), structured JSON error responses (zero stack traces or DB internals leaked).
  - `apps/control-plane/src/main.ts`: Startup readiness (`SELECT 1` + `0004_control_plane_tenants.sql`), `SIGINT`/`SIGTERM` graceful HTTP drain + `pool.end()`, CLI entrypoint (`npm run api:start`).
  - `apps/control-plane/openapi.yaml`: Complete OpenAPI 3.1.0 specification.

---

## 3. Versioned REST Endpoints & Schema Adaptations

| Method & Path | Scope | Notes / Schema Adaptations |
|---|---|---|
| `GET /health/live` | Public | Process liveness (`200 OK`, no DB query). |
| `GET /health/ready` | Public | Verifies PostgreSQL `SELECT 1` + migration `0004_control_plane_tenants.sql` (`200` / `503`). |
| `POST /v1/customers` | `customers:write` | Creates tenant-scoped customer (`externalRef`, optional `vaultId` — defaults to tenant's sole active vault in self-hosted mode) + provisions CAP-84 `W`-address after verifying **Tier 2 issuance gate** (`evaluateVaultEligibility`). Supports `Idempotency-Key` (`409` on payload mismatch) AND natural `(tenant_id, external_ref)` idempotency. Returns `customer`, `depositAddress` (`muxedId` as decimal string, never JS `Number`), `networkPassphrase`, `vaultContractId`. |
| `GET /v1/customers` | `customers:read` | Tenant-scoped list with bounded cursor/limit pagination (`limit` 1..100, default 20), stable ordering (`created_at DESC, customer_id DESC`), optional `status` / `externalRef` filter. |
| `GET /v1/customers/:id` | `customers:read` | Tenant-scoped single customer + active deposit addresses (`404` if missing or owned by another tenant). |
| `GET /v1/customers/:id/deposit-address` | `customers:read` | Returns active CAP-84 `W`-address for `(tenant_id, customer_id)` (optional `?vaultId=` filter) with `muxedId` decimal string, `vaultId`, `vaultContractId`, `networkPassphrase`. |
| `GET /v1/deposits` | `deposits:read` | Tenant-scoped persisted deposits (`JOIN vaults ... WHERE v.tenant_id = $1`), bounded pagination, validated filters (`customerId`, `vaultId`, `status`, `classification`, `sacContractId`). Exposes exact persisted status (`CONFIRMED`, `QUARANTINED`, `SWEEP_QUEUED`, `SWEPT`, `MANUALLY_RESOLVED`). |
| `GET /v1/deposits/:id` | `deposits:read` | Tenant-scoped deposit detail (`404` on cross-tenant or missing). |
| `GET /v1/settlements` | `settlements:read` | Read-only view of persisted `sweep_batches` (`JOIN vaults ... WHERE v.tenant_id = $1`), bounded pagination, filters (`vaultId`, `state`, `sacContractId`, `isRescue`). |
| `GET /v1/settlements/:id` | `settlements:read` | Read-only settlement detail including `sweep_batch_deposits` membership & `sweep_attempts` timeline (never exposes signed XDR; none exists in DB). |
| `GET /v1/vaults/:id/health` | `vaults:read` | Tenant-scoped operational health combining `vaults`, `getVaultIndexerActivitySnapshot`, `getVaultSettlerActivitySnapshot`, `findUnreconciledRescueForVault`, latest per-token `reconciliation_runs`, and canonical `evaluateVaultEligibility`. Never masks uncertain/drift/halted states as healthy. |
| `POST /v1/api-keys/rotate` | `api_keys:manage` | Rotates a tenant-owned API key (`revokePrevious` default `true`), returns new plaintext key **once**, records `audit_logs`. |
| `POST /v1/api-keys/:id/revoke` | `api_keys:manage` | Immediately revokes a tenant-owned API key (`enabled = FALSE, revoked_at = now()`), records `audit_logs`. |

**Deviations from Prompt Draft:**
- Added `POST /v1/api-keys/rotate` and `POST /v1/api-keys/:id/revoke` to satisfy Requirement 4's revocation and rotation controls directly over the API as well as at the repository layer.
- Settlement endpoints are strictly **read-only** (`GET` only); no settlement-trigger endpoint is exposed in v1 per Requirement 5.
- All `u64` (`muxedId`, `expectedNonce`, `feeStroops`), `i128` (`amountStroops`, balances, deltas), and ledger sequences are serialized strictly as canonical base-10 decimal strings.

---

## 4. Security Boundaries & Self-Hosted vs. Hosted Deployment Model

- **Zero Signing Keys:** `apps/control-plane` refuses to start if `SWEEPER_SECRET_KEY`, `ADMIN_SECRET_KEY`, `PAUSER_SECRET_KEY`, any `*_SECRET_KEY` / `*_PRIVATE_KEY` / `MNEMONIC` / `SEED_PHRASE`, or any Stellar `S[A-Z2-7]{55}` seed is present in the environment.
- **No On-Chain Submission:** Imports zero `sendTransaction` or Soroban signing calls; cannot bypass Settler, vault role auth, nonce/replay protection, or auto-resume halted vaults.
- **Mainnet Refusal:** Refuses `Networks.PUBLIC` in `CONTROL_PLANE_NETWORK_PASSPHRASE` and rejects any vault row configured with `Networks.PUBLIC`.
- **Self-Hosted vs. Hosted (Same Codebase, Config-Driven):**
  - `CONTROL_PLANE_DEPLOYMENT_MODE=self_hosted`: Defaults single-tenant vault lookups to the tenant's sole active vault when `vaultId` is omitted; binds to `127.0.0.1` by default.
  - `CONTROL_PLANE_DEPLOYMENT_MODE=hosted`: Requires explicit `vaultId` on customer provisioning when a tenant owns multiple vaults, enforces strict rate limits, requires non-loopback TLS termination behind a reverse proxy (documented), and enforces full per-tenant isolation across all queries and composite FKs.

---

## 5. Verification Plan

1. **Unit Tests (`apps/control-plane/test/control-plane.unit.test.ts`):** Config & zero-signing-key boot guard, Mainnet refusal, API key generation/HMAC hashing/constant-time verification/expiry/revocation, scope authorization, Zod request/pagination validation, rate limiting, and error formatting.
2. **PostgreSQL `16.16` Integration & Adversarial Security Tests (`apps/control-plane/test/control-plane.integration.test.ts`):** Real HTTP server against live PostgreSQL `16.16` covering tenant creation & composite FK isolation, customer + CAP-84 `W`-address provisioning (including Tier 2 issuance gate refusal on halted/paused/stale vaults), `Idempotency-Key` replay & `409` conflict, cross-tenant isolation (`Tenant A` -> `404` on `Tenant B`'s customers, deposit addresses, deposits, settlements, vault health, and API key revocation), immediate revocation & rotation, invalid/expired credentials (`401`), insufficient scopes (`403`), oversized/malformed bodies (`400`/`413`), rate limit (`429`), and verifying zero plaintext keys or secrets in DB or logs.
3. **Full Existing Regression Suite:** `typecheck`, `build`, `test:core`, `test:db:*` (including updated `0001`–`0004` migration checksum check), `test:indexer:*`, `test:settler:*`, `test:keeper:*`, `poc:smoke`, `npm test`, live `npm run demo:testnet`, Rust `fmt`/`clippy`/`test`, Wasm hash check, and secret scan.
