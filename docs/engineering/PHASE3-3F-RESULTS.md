# W-Flow — Phase 3F Control-Plane HTTP API Results

**Date:** 2026-12-20
**Baseline `HEAD` / `origin/main`:** `b022530dbd58e0ca99d104d878c4057884a75bdd`
**Status:** Implemented & verified locally (uncommitted; awaiting review and commit/push approval)

---

## 1. Executive Summary

Phase 3F delivers a **zero-new-dependency, tenant-isolated Control-Plane HTTP API (`apps/control-plane`)** that exposes W-Flow's existing PostgreSQL repositories, CAP-84 W-address provisioning, deposit/settlement visibility, vault health posture, and API key lifecycle management from a single reusable codebase supporting both `self_hosted` and `hosted` deployment modes.

All strict Phase 3F architectural and security boundaries were preserved:
- **Zero Stellar signing keys** in `apps/control-plane` (enforced fail-closed at startup).
- **Zero new npm dependencies** (built on Node.js built-in `node:http` + existing `zod@4.6.7`, `pino@10.4.0`, `pg@8.23.1`).
- **Frozen artifacts preserved bit-for-bit:** Migrations `0001`–`0003` and `target/wasm32v1-none/release/wflow_vault.wasm` (`16,524` bytes, SHA-256 `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`) are unchanged.
- **Exact `bigint` / decimal-string serialization:** No JavaScript `Number` is used for `u64` (`muxedId`, `expectedNonce`, `ledger`) or `i128` (`amountStroops`) values.

---

## 2. Files Created & Modified

### Created
- `docs/engineering/PHASE3-3F-PLAN.md` — Architecture assessment, schema gap analysis, endpoint contract, and security model.
- `docs/engineering/PHASE3-3F-RESULTS.md` — This verification report.
- `db/migrations/0004_control_plane_tenants.sql` — Forward-only multi-tenant and API-key lifecycle migration (SHA-256 `5612a7a915254fb4c0b355381b757f9f321ac518a9dd2b49ece2e48175cd26c2`).
- `packages/db/src/control-plane-repo.ts` — Tenant-scoped PostgreSQL repositories, Tier 2 W-address issuance safety gate, idempotency replay/conflict handling, keyset pagination, and audit logging.
- `apps/control-plane/src/config.ts` — Zod configuration validation, zero-signing-key boot guard, Mainnet refusal, pepper strength/placeholder checks, and hosted TLS-proxy guard.
- `apps/control-plane/src/auth.ts` — Prefixed API key generation (`wflow_k_<12hex>_<secret>`), peppered HMAC-SHA256 hashing, constant-time `crypto.timingSafeEqual` verification, and least-privilege scope enforcement.
- `apps/control-plane/src/rate-limit.ts` — Bounded in-memory fixed-window rate limiter with max-bucket eviction.
- `apps/control-plane/src/server.ts` — Versioned `/health/*` and `/v1/*` HTTP handlers, strict JSON body & byte limits (`413`), security headers, redacted Pino request logging, and sanitized error envelopes.
- `apps/control-plane/src/main.ts` — Service startup, migration `0004` readiness check, HTTP timeouts, and idempotent `SIGINT`/`SIGTERM` graceful shutdown.
- `apps/control-plane/src/index.ts` — Public module exports.
- `apps/control-plane/openapi.yaml` — OpenAPI 3.1.0 specification matching implemented endpoints and exact domain enums.
- `apps/control-plane/test/control-plane.unit.test.ts` — Offline unit & security boundary tests.
- `apps/control-plane/test/control-plane.integration.test.ts` — PostgreSQL `16.16` live HTTP integration & adversarial multi-tenant isolation tests.

### Modified
- `packages/db/src/index.ts` — Exports `control-plane-repo.ts`.
- `packages/db/test/migrations.integration.test.ts` — Updated applied migration expectation to `0001`–`0004` while keeping `0001`–`0003` SHA-256 assertions pinned.
- `package.json` — Added scripts `api:start`, `test:api:unit`, `test:api:integration` (zero dependency changes).
- `.env.example` — Added `CONTROL_PLANE_*` and `CONTROL_PLANE_API_KEY_PEPPER` template variables.
- `README.md` — Concise user-facing update documenting `apps/control-plane`, `npm run api:start`, OpenAPI spec, deployment modes, and placeholder `curl` examples.

---

## 3. Implemented & Verified (Actual Command Results)

| Check / Suite | Command | Result |
|---|---|---|
| TypeScript Typecheck | `npm run typecheck` | **PASS** (0 errors) |
| TypeScript Build | `npm run build` | **PASS** (0 errors) |
| Control-Plane Unit Tests | `npm run test:api:unit` | **PASS** (10/10) |
| Control-Plane PG `16.16` Integration & Security | `npm run test:api:integration` | **PASS** (5/5) |
| Core Domain Tests | `npm run test:core` | **PASS** (36/36) |
| DB Unit Tests | `npm run test:db:unit` | **PASS** |
| DB Migrations & Settler Repo PG `16.16` | `npm run test:db:integration` | **PASS** (12/12) |
| Indexer Unit & PG `16.16` Integration | `npm run test:indexer:unit` & `test:indexer:integration` | **PASS** (8/8 integration) |
| Settler Unit & PG `16.16` Integration | `npm run test:settler:unit` & `test:settler:integration` | **PASS** (17/17 unit, 10/10 integration) |
| Keeper Unit & PG `16.16` Integration | `npm run test:keeper:unit` & `test:keeper:integration` | **PASS** (3/3 unit, 3/3 integration) |
| Phase 1 PoC Smoke & Tests | `npm run poc:smoke` & `npm test` | **PASS** (6/6) |
| Rust Format, Clippy & Unit Tests | `cargo fmt --check`, `cargo clippy -D warnings`, `cargo test` | **PASS** (10/10) |
| Migration `0001`–`0003` Immutability | `Get-FileHash -Algorithm SHA256` | **EXACT MATCH** (`0001`: `b4f22354...`, `0002`: `055780a5...`, `0003`: `fc4b5c2e...`) |
| `WFlowVault` v1 Wasm Immutability | `Get-FileHash -Algorithm SHA256` | **EXACT MATCH** (`16,524` bytes, `528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003`) |
| Live Stellar Testnet Demo (`0001`–`0004`) | `npm run demo:testnet` | **PASS** (1/1 live Testnet E2E; vault `CA7WPNMLULUPBE3TBOGEBMLH7HCQ3FYODSUFM3MLXQVPAMODBG56T5CV`, `sweep1`: `15f6fdd0...`, `sweep2`: `13a91780...`, `treasuryDelta`: `40000000`, `nonce`: `2`) |
| Secret Scan (all Phase 3F files) | Node regex audit (`S...`, private keys, `wflow_k_...`, DB creds) | **PASS** (`SECRET_HITS: 0`) |

### Key Verified Security Controls
1. **Multi-Tenant Isolation (HTTP + PostgreSQL):** Cross-tenant reads (`customers`, `deposit-address`, `deposits`, `settlements`, `vaults/:id/health`), cross-tenant customer provisioning against another tenant's `vaultId`, and cross-tenant API key revocation all return `404` with zero data disclosure; direct SQL cross-tenant `deposit_addresses` inserts fail at PostgreSQL with FK violation `23503`.
2. **Authentication, RBAC & Lifecycle:** Peppered HMAC-SHA256 + `crypto.timingSafeEqual`; plaintext keys are returned once on rotation and never stored in PostgreSQL; revoked, expired, malformed, and suspended-tenant credentials fail closed with `401`; `reader` keys fail with `403` on write/manage endpoints; key rotation revokes the previous key atomically when requested.
3. **Provisioning Safety & Idempotency:** Tier 2 issuance gate (`evaluateVaultEligibility.canIssueWAddress` + pinned Wasm hash) rejects HALTED/unhealthy vaults with `503`; `Idempotency-Key` replays return cached output and reject payload mismatches with `409`; concurrent identical `externalRef` requests serialize via `pg_advisory_xact_lock` without creating duplicate W-addresses; round-trip CAP-84 decode verified.
4. **Precision & Abuse Controls:** Exact `u64::MAX` (`18446744073709551615`) and `> 2^53` `i128` stroops (`99999999999999999999`) round-trip as exact strings; read-only settlement boundary returns `405` on `POST /v1/settlements`; oversized payloads return `413`; malformed/extra-field JSON returns `400`; rate bursts return `429` with `Retry-After`; captured Pino logs verified to contain zero plaintext API keys, `Authorization` headers, or pepper values.

---

## 4. Not Independently Verified in Phase 3F

- **No independent external third-party security audit or penetration test** has been performed on the Control-Plane API or smart contract.
- **No multi-replica production load test behind an external TLS reverse proxy** has been conducted.

---

## 5. Deferred Scope & Known Limitations

- **Deferred:** Web dashboard, hosted SaaS/billing/self-serve tenant signup, external KMS/HSM `VaultSigner`, client TypeScript SDK, webhook delivery, and Mainnet enablement (`Networks.PUBLIC` remains explicitly forbidden).
- **In-Memory Rate Limiting:** `ControlPlaneRateLimiter` is per-process in memory. Horizontally scaled multi-replica `hosted` deployments should enforce edge/proxy or shared-store rate limiting in front of `apps/control-plane`.
- **Single Active Pepper:** `CONTROL_PLANE_API_KEY_PEPPER` currently supports one active secret; zero-downtime pepper rotation (dual-pepper verification) is deferred to a future operational hardening milestone.
- **Initial Key Bootstrap:** First-time tenant/operator key creation is performed via `createTenant` / `insertApiKeyRecord` (or an operator bootstrap CLI to be added when onboarding workflows are designed); there is intentionally no unauthenticated public key-creation endpoint.

---

## 6. Proposed Focused Commit Plan (Not Yet Executed)

Per repository discipline, no files have been staged, committed, or pushed. Recommended two-commit sequence upon approval:

1. **`feat(phase3): add multi-tenant Control-Plane migration 0004 and repository`**
   - `db/migrations/0004_control_plane_tenants.sql`
   - `packages/db/src/control-plane-repo.ts`
   - `packages/db/src/index.ts`
   - `packages/db/test/migrations.integration.test.ts`
2. **`feat(phase3): implement secure Control-Plane HTTP API (Phase 3F)`**
   - `apps/control-plane/src/{config,auth,rate-limit,server,main,index}.ts`
   - `apps/control-plane/openapi.yaml`
   - `apps/control-plane/test/control-plane.{unit,integration}.test.ts`
   - `package.json`, `.env.example`, `README.md`
   - `docs/engineering/PHASE3-3F-PLAN.md`, `docs/engineering/PHASE3-3F-RESULTS.md`

*(Note: Pre-existing untracked `docs/engineering/POST-PUSH-JUDGE-READINESS.md` from the prior post-push audit remains separate and untouched.)*
