-- W-Flow Phase 3 — Milestone 3A Initial PostgreSQL 16+ Schema
-- Enforces exact BigInt-safe NUMERIC(20,0) for u64 and NUMERIC(39,0) for i128.
-- Forward-only migration: never modify after application (verified by SHA-256 checksum).

CREATE TABLE vaults (
    vault_id UUID PRIMARY KEY,
    network_passphrase TEXT NOT NULL,
    contract_id CHAR(56) NOT NULL CHECK (contract_id ~ '^C[A-Z2-7]{55}$'),
    expected_wasm_hash CHAR(64) NOT NULL CHECK (expected_wasm_hash ~ '^[0-9a-f]{64}$'),
    status TEXT NOT NULL CHECK (status IN ('PENDING_ACTIVATION', 'ACTIVE', 'PAUSED', 'HALTED', 'RETIRED')),
    halt_reason TEXT,
    admin_address TEXT NOT NULL CHECK (char_length(admin_address) = 56),
    sweeper_address TEXT NOT NULL CHECK (char_length(sweeper_address) = 56),
    pauser_address TEXT NOT NULL CHECK (char_length(pauser_address) = 56),
    activation_sweep_tx_hash CHAR(64) CHECK (activation_sweep_tx_hash IS NULL OR activation_sweep_tx_hash ~ '^[0-9a-f]{64}$'),
    opening_ledger BIGINT NOT NULL CHECK (opening_ledger >= 0),
    paused_on_chain BOOLEAN NOT NULL DEFAULT FALSE,
    last_verified_wasm_hash CHAR(64) CHECK (last_verified_wasm_hash IS NULL OR last_verified_wasm_hash ~ '^[0-9a-f]{64}$'),
    last_health_check_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_vaults_network_contract UNIQUE (network_passphrase, contract_id)
);

CREATE TABLE vault_tokens (
    id UUID PRIMARY KEY,
    vault_id UUID NOT NULL REFERENCES vaults(vault_id) ON DELETE RESTRICT,
    sac_contract_id CHAR(56) NOT NULL CHECK (sac_contract_id ~ '^C[A-Z2-7]{55}$'),
    asset_descriptor TEXT NOT NULL CHECK (char_length(asset_descriptor) > 0),
    onboarding_ledger BIGINT NOT NULL CHECK (onboarding_ledger >= 0),
    opening_balance_stroops NUMERIC(39,0) NOT NULL DEFAULT 0
        CHECK (opening_balance_stroops >= 0 AND opening_balance_stroops <= 170141183460469231731687303715884105727),
    max_single_sweep NUMERIC(39,0) NOT NULL
        CHECK (max_single_sweep > 0 AND max_single_sweep <= 170141183460469231731687303715884105727),
    window_ledgers INTEGER NOT NULL CHECK (window_ledgers > 0),
    window_limit NUMERIC(39,0) NOT NULL
        CHECK (window_limit >= max_single_sweep AND window_limit <= 170141183460469231731687303715884105727),
    min_sweep_threshold NUMERIC(39,0) NOT NULL DEFAULT 1
        CHECK (min_sweep_threshold > 0 AND min_sweep_threshold <= 170141183460469231731687303715884105727),
    sweep_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    index_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_vault_tokens_vault_sac UNIQUE (vault_id, sac_contract_id)
);

CREATE TABLE vault_destinations (
    id UUID PRIMARY KEY,
    vault_id UUID NOT NULL REFERENCES vaults(vault_id) ON DELETE RESTRICT,
    destination_address TEXT NOT NULL CHECK (char_length(destination_address) = 56),
    label TEXT NOT NULL CHECK (char_length(label) > 0),
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_vault_destinations_vault_addr UNIQUE (vault_id, destination_address)
);

CREATE TABLE customers (
    customer_id UUID PRIMARY KEY,
    external_ref TEXT NOT NULL UNIQUE CHECK (char_length(external_ref) > 0),
    status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'SUSPENDED')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE deposit_addresses (
    id UUID PRIMARY KEY,
    vault_id UUID NOT NULL REFERENCES vaults(vault_id) ON DELETE RESTRICT,
    customer_id UUID NOT NULL REFERENCES customers(customer_id) ON DELETE RESTRICT,
    muxed_id NUMERIC(20,0) NOT NULL
        CHECK (muxed_id >= 1 AND muxed_id <= 18446744073709551615),
    w_address CHAR(69) NOT NULL UNIQUE CHECK (w_address ~ '^W[A-Z2-7]{68}$'),
    status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'DISABLED')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_deposit_addresses_vault_muxed_id UNIQUE (vault_id, muxed_id)
);

CREATE TABLE indexer_checkpoints (
    vault_id UUID NOT NULL REFERENCES vaults(vault_id) ON DELETE RESTRICT,
    stream_kind TEXT NOT NULL CHECK (stream_kind IN ('SAC_TOKEN', 'VAULT_CONTRACT')),
    target_contract_id CHAR(56) NOT NULL CHECK (target_contract_id ~ '^C[A-Z2-7]{55}$'),
    filter_fingerprint CHAR(64) NOT NULL CHECK (filter_fingerprint ~ '^[0-9a-f]{64}$'),
    rpc_provider_id TEXT NOT NULL CHECK (char_length(rpc_provider_id) > 0),
    last_cursor TEXT,
    last_processed_ledger BIGINT NOT NULL CHECK (last_processed_ledger >= 0),
    last_event_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('RUNNING', 'RETENTION_GAP_HALTED', 'BACKFILLING', 'ERROR_HALTED')),
    last_error TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (vault_id, stream_kind, target_contract_id)
);

CREATE TABLE chain_events (
    event_id TEXT PRIMARY KEY CHECK (char_length(event_id) > 0),
    vault_id UUID NOT NULL REFERENCES vaults(vault_id) ON DELETE RESTRICT,
    stream_kind TEXT NOT NULL CHECK (stream_kind IN ('SAC_TOKEN', 'VAULT_CONTRACT')),
    contract_id CHAR(56) NOT NULL CHECK (contract_id ~ '^C[A-Z2-7]{55}$'),
    event_type TEXT NOT NULL CHECK (event_type IN ('transfer', 'mint', 'clawback', 'wflow_sweep', 'wflow_rescue', 'wflow_pause')),
    ledger BIGINT NOT NULL CHECK (ledger >= 0),
    ledger_closed_at TIMESTAMPTZ NOT NULL,
    tx_hash CHAR(64) NOT NULL CHECK (tx_hash ~ '^[0-9a-f]{64}$'),
    from_address TEXT,
    to_address TEXT,
    asset_descriptor TEXT,
    amount_stroops NUMERIC(39,0)
        CHECK (amount_stroops IS NULL OR (amount_stroops > 0 AND amount_stroops <= 170141183460469231731687303715884105727)),
    to_muxed_id NUMERIC(20,0)
        CHECK (to_muxed_id IS NULL OR (to_muxed_id >= 0 AND to_muxed_id <= 18446744073709551615)),
    sweep_id CHAR(64) CHECK (sweep_id IS NULL OR sweep_id ~ '^[0-9a-f]{64}$'),
    sweep_nonce NUMERIC(20,0)
        CHECK (sweep_nonce IS NULL OR (sweep_nonce >= 0 AND sweep_nonce <= 18446744073709551615)),
    raw_payload JSONB NOT NULL,
    ingested_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE sweep_batches (
    sweep_batch_id UUID PRIMARY KEY,
    vault_id UUID NOT NULL REFERENCES vaults(vault_id) ON DELETE RESTRICT,
    sac_contract_id CHAR(56) NOT NULL CHECK (sac_contract_id ~ '^C[A-Z2-7]{55}$'),
    destination_address TEXT NOT NULL CHECK (char_length(destination_address) = 56),
    expected_nonce NUMERIC(20,0) NOT NULL
        CHECK (expected_nonce >= 0 AND expected_nonce <= 18446744073709551615),
    sweep_id CHAR(64) NOT NULL UNIQUE CHECK (sweep_id ~ '^[0-9a-f]{64}$'),
    amount_stroops NUMERIC(39,0) NOT NULL
        CHECK (amount_stroops > 0 AND amount_stroops <= 170141183460469231731687303715884105727),
    is_rescue BOOLEAN NOT NULL DEFAULT FALSE,
    reconstructed_from_chain BOOLEAN NOT NULL DEFAULT FALSE,
    state TEXT NOT NULL CHECK (state IN (
        'PREPARING',
        'SUBMITTING',
        'SUBMITTED',
        'CONFIRMED',
        'FAILED_RETRYABLE',
        'FAILED_TERMINAL',
        'RECONCILIATION_REQUIRED'
    )),
    tx_hash CHAR(64) CHECK (tx_hash IS NULL OR tx_hash ~ '^[0-9a-f]{64}$'),
    source_account_seq TEXT,
    timeout_ledger BIGINT CHECK (timeout_ledger IS NULL OR timeout_ledger >= 0),
    submitted_at TIMESTAMPTZ,
    confirmed_ledger BIGINT CHECK (confirmed_ledger IS NULL OR confirmed_ledger >= 0),
    vault_event_id TEXT REFERENCES chain_events(event_id) ON DELETE RESTRICT,
    error_code TEXT,
    error_detail TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Single active/confirmed writer per (vault_id, expected_nonce)
CREATE UNIQUE INDEX uq_sweep_batches_active_nonce
    ON sweep_batches (vault_id, expected_nonce)
    WHERE state IN ('PREPARING', 'SUBMITTING', 'SUBMITTED', 'CONFIRMED', 'RECONCILIATION_REQUIRED');

CREATE TABLE deposits (
    deposit_id UUID PRIMARY KEY,
    event_id TEXT NOT NULL UNIQUE REFERENCES chain_events(event_id) ON DELETE RESTRICT,
    vault_id UUID NOT NULL REFERENCES vaults(vault_id) ON DELETE RESTRICT,
    sac_contract_id CHAR(56) NOT NULL CHECK (sac_contract_id ~ '^C[A-Z2-7]{55}$'),
    classification TEXT NOT NULL CHECK (classification IN (
        'ATTRIBUTED',
        'DISABLED_ADDRESS_DEPOSIT',
        'UNATTRIBUTED_NO_MUXED_ID',
        'UNATTRIBUTED_UNKNOWN_ID',
        'OTHER_INCOMING_CREDIT'
    )),
    customer_id UUID REFERENCES customers(customer_id) ON DELETE RESTRICT,
    deposit_address_id UUID REFERENCES deposit_addresses(id) ON DELETE RESTRICT,
    to_muxed_id NUMERIC(20,0)
        CHECK (to_muxed_id IS NULL OR (to_muxed_id >= 0 AND to_muxed_id <= 18446744073709551615)),
    amount_stroops NUMERIC(39,0) NOT NULL
        CHECK (amount_stroops > 0 AND amount_stroops <= 170141183460469231731687303715884105727),
    status TEXT NOT NULL CHECK (status IN (
        'CONFIRMED',
        'QUARANTINED',
        'SWEEP_QUEUED',
        'SWEPT',
        'MANUALLY_RESOLVED'
    )),
    sweep_batch_id UUID REFERENCES sweep_batches(sweep_batch_id) ON DELETE RESTRICT,
    ledger BIGINT NOT NULL CHECK (ledger >= 0),
    tx_hash CHAR(64) NOT NULL CHECK (tx_hash ~ '^[0-9a-f]{64}$'),
    resolution_note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE reconciliation_runs (
    run_id UUID PRIMARY KEY,
    vault_id UUID NOT NULL REFERENCES vaults(vault_id) ON DELETE RESTRICT,
    sac_contract_id CHAR(56) NOT NULL CHECK (sac_contract_id ~ '^C[A-Z2-7]{55}$'),
    ledger BIGINT NOT NULL CHECK (ledger >= 0),
    wasm_hash_observed CHAR(64) NOT NULL CHECK (wasm_hash_observed ~ '^[0-9a-f]{64}$'),
    wasm_hash_match BOOLEAN NOT NULL,
    opening_balance NUMERIC(39,0) NOT NULL
        CHECK (opening_balance >= -170141183460469231731687303715884105728 AND opening_balance <= 170141183460469231731687303715884105727),
    attributed_in NUMERIC(39,0) NOT NULL CHECK (attributed_in >= 0),
    unattributed_in NUMERIC(39,0) NOT NULL CHECK (unattributed_in >= 0),
    other_in NUMERIC(39,0) NOT NULL CHECK (other_in >= 0),
    swept_out NUMERIC(39,0) NOT NULL CHECK (swept_out >= 0),
    rescued_out NUMERIC(39,0) NOT NULL CHECK (rescued_out >= 0),
    clawback_out NUMERIC(39,0) NOT NULL DEFAULT 0 CHECK (clawback_out >= 0),
    expected_balance NUMERIC(39,0) NOT NULL,
    on_chain_balance NUMERIC(39,0) NOT NULL,
    delta_stroops NUMERIC(39,0) NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('MATCH', 'DRIFT_HALTED', 'WASM_MISMATCH_HALTED')),
    checked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
    key_id UUID PRIMARY KEY,
    key_prefix TEXT NOT NULL CHECK (char_length(key_prefix) > 0),
    key_hash CHAR(64) NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
    role TEXT NOT NULL CHECK (role IN ('provisioner', 'reader', 'operator')),
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ
);

CREATE TABLE idempotency_keys (
    scope TEXT NOT NULL CHECK (char_length(scope) > 0),
    idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) > 0),
    request_hash CHAR(64) NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    response_status INTEGER NOT NULL CHECK (response_status >= 100 AND response_status <= 599),
    response_body JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (scope, idempotency_key)
);

CREATE TABLE audit_logs (
    id BIGSERIAL PRIMARY KEY,
    actor_key_id UUID REFERENCES api_keys(key_id) ON DELETE RESTRICT,
    action TEXT NOT NULL CHECK (char_length(action) > 0),
    resource_type TEXT NOT NULL CHECK (char_length(resource_type) > 0),
    resource_id TEXT NOT NULL CHECK (char_length(resource_id) > 0),
    details JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Operational query indexes
CREATE INDEX idx_chain_events_vault_ledger ON chain_events (vault_id, ledger DESC);
CREATE INDEX idx_chain_events_vault_type_nonce ON chain_events (vault_id, event_type, sweep_nonce) WHERE sweep_nonce IS NOT NULL;
CREATE INDEX idx_deposits_sweep_eligible ON deposits (vault_id, sac_contract_id, ledger ASC, deposit_id ASC)
    WHERE classification = 'ATTRIBUTED' AND status = 'CONFIRMED' AND sweep_batch_id IS NULL;
CREATE INDEX idx_deposits_customer ON deposits (customer_id, created_at DESC) WHERE customer_id IS NOT NULL;
CREATE INDEX idx_deposits_quarantined ON deposits (vault_id, created_at DESC) WHERE status = 'QUARANTINED';
CREATE INDEX idx_sweep_batches_vault_state ON sweep_batches (vault_id, state, created_at DESC);
CREATE INDEX idx_reconciliation_runs_latest ON reconciliation_runs (vault_id, sac_contract_id, checked_at DESC);
CREATE INDEX idx_deposit_addresses_customer ON deposit_addresses (customer_id, created_at DESC);
