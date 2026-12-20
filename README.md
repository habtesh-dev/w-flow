# W-Flow

Open-source Stellar Protocol 30 / CAP-84 payment deposit identification and settlement infrastructure.

W-Flow assigns deterministic CAP-84 `W`-addresses backed by an immutable Soroban `WFlowVault` contract so customer SAC deposits require no memo, are persistently indexed and attributed in PostgreSQL, and are swept to allowlisted treasury destinations under strict role separation and on-chain replay protection.

## Architecture

- **`contracts/wflow-vault`** — Immutable Rust/Soroban `WFlowVault` v1 contract enforcing separated Admin, Sweeper, and Pauser roles, token/destination allowlists, fixed-window sweep limits, monotonic `SweepNonce`, and persistent `UsedSweepId` replay protection.
- **`packages/core`** — Zero-I/O TypeScript domain layer for CAP-84 `W`-address encoding/decoding, exact `bigint` `u64`/`i128` arithmetic, Protocol 30 SAC & vault event codecs, deposit/batch state machines, and accounting reconciliation.
- **`packages/db`** — PostgreSQL 16+ schema, checksum-verified forward-only migrations (`db/migrations/`), advisory locking, and atomic indexer/settler repositories.
- **`apps/indexer`** — Read-only persistent Stellar RPC event indexer with atomic cursor progression, failover, backfill, and zero signing keys.
- **`apps/settler`** — Multi-vault operational settlement worker with recovery-first orchestration, pluggable `VaultSigner` independent XDR validation, bounded concurrency, and graceful `SIGINT`/`SIGTERM` shutdown draining.

## Prerequisites

- Node.js `>= 22.12.0` (pinned target: Node.js 24 LTS in `.nvmrc`)
- Docker Desktop (PostgreSQL `16.16` via `docker-compose.yml`)
- Optional for contract work: Rust `1.100.1` (`wasm32v1-none`) & Stellar CLI `30.0.1` (`rust-toolchain.toml`)

## Quickstart (Local Testnet Development)

```bash
cp .env.example .env
docker compose up -d --wait
npm install
npm run db:migrate
```

Run services in separate terminals (never place privileged Admin/Pauser keys or real funds in `.env`):

```bash
npm run indexer:start
npm run settler:start
```

## Verification Commands

```bash
npm run typecheck
npm run build
npm run test:core
npm run test:db:unit
npm run test:db:integration
npm run test:indexer:unit
npm run test:indexer:integration
npm run test:settler:unit
npm run test:settler:integration
```

Opt-in live Stellar Testnet verification suites (disposable Friendbot accounts only):

```bash
npm run test:indexer:testnet
npm run test:settler:testnet
```

## Documentation

- Engineering reports & phase plans: `docs/engineering/` and `docs/`
- Security reviews & audits: `docs/security/` and `docs/`

## License

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE).
