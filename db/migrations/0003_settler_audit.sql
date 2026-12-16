-- W-Flow Phase 3 — Milestone 3D Settlement Worker Audit & Destination Routing
-- Forward-only migration: leaves 0001_init.sql and 0002_indexer_metadata.sql untouched.
-- All new columns on existing tables are nullable so Phase 3C indexer inserts remain 100% compatible.
-- Signed transaction XDR is NEVER persisted in PostgreSQL.

-- 1. Enable same-vault composite FKs targeting vault_destinations(vault_id, id)
--    and reconciliation_runs(vault_id, run_id), plus MATCH zero-delta/Wasm-match invariants
ALTER TABLE vault_destinations
    ADD CONSTRAINT uq_vault_destinations_vault_id_id UNIQUE (vault_id, id);

ALTER TABLE reconciliation_runs
    ADD CONSTRAINT uq_reconciliation_runs_vault_id_run_id UNIQUE (vault_id, run_id),
    ADD CONSTRAINT chk_reconciliation_runs_match_invariants CHECK (
        status <> 'MATCH' OR (delta_stroops = 0 AND wasm_hash_match = TRUE)
    );

-- 2. Optional deterministic default treasury destination per (vault, token), enforced same-vault
ALTER TABLE vault_tokens
    ADD COLUMN default_destination_id UUID,
    ADD CONSTRAINT fk_vault_tokens_default_destination
        FOREIGN KEY (vault_id, default_destination_id)
        REFERENCES vault_destinations(vault_id, id)
        ON DELETE RESTRICT;

-- 3. Immutable transaction identity, destination snapshot, fee, membership hash & rescue reconciliation metadata
ALTER TABLE sweep_batches
    ADD COLUMN destination_id UUID,
    ADD COLUMN network_passphrase TEXT,
    ADD COLUMN vault_contract_id CHAR(56)
        CHECK (vault_contract_id IS NULL OR vault_contract_id ~ '^C[A-Z2-7]{55}$'),
    ADD COLUMN signer_public_key TEXT
        CHECK (signer_public_key IS NULL OR signer_public_key ~ '^G[A-Z2-7]{55}$'),
    ADD COLUMN fee_stroops NUMERIC(20,0)
        CHECK (fee_stroops IS NULL OR (fee_stroops >= 0 AND fee_stroops <= 18446744073709551615)),
    ADD COLUMN membership_hash CHAR(64)
        CHECK (membership_hash IS NULL OR membership_hash ~ '^[0-9a-f]{64}$'),
    ADD COLUMN last_reconciled_at TIMESTAMPTZ,
    ADD COLUMN rescue_reconciled_by TEXT,
    ADD COLUMN rescue_reconciliation_note TEXT,
    ADD COLUMN rescue_reconciliation_run_id UUID,
    ADD COLUMN pre_sweep_balance_stroops NUMERIC(39,0)
        CHECK (pre_sweep_balance_stroops IS NULL OR (pre_sweep_balance_stroops >= 0 AND pre_sweep_balance_stroops <= 170141183460469231731687303715884105727)),
    ADD COLUMN post_sweep_balance_stroops NUMERIC(39,0)
        CHECK (post_sweep_balance_stroops IS NULL OR (post_sweep_balance_stroops >= 0 AND post_sweep_balance_stroops <= 170141183460469231731687303715884105727)),
    ADD CONSTRAINT fk_sweep_batches_destination
        FOREIGN KEY (vault_id, destination_id)
        REFERENCES vault_destinations(vault_id, id)
        ON DELETE RESTRICT,
    ADD CONSTRAINT fk_sweep_batches_rescue_reconciliation_run
        FOREIGN KEY (vault_id, rescue_reconciliation_run_id)
        REFERENCES reconciliation_runs(vault_id, run_id)
        ON DELETE RESTRICT,
    -- DB-level enforcement of Approved Decision 4: a rescue batch cannot be marked reconciled
    -- without operator identity, non-empty reason, and a same-vault zero-delta MATCH reconciliation_runs FK.
    ADD CONSTRAINT chk_rescue_reconciliation_evidence CHECK (
        NOT is_rescue
        OR (
            last_reconciled_at IS NULL
            AND rescue_reconciled_by IS NULL
            AND rescue_reconciliation_note IS NULL
            AND rescue_reconciliation_run_id IS NULL
        )
        OR (
            last_reconciled_at IS NOT NULL
            AND char_length(trim(COALESCE(rescue_reconciled_by, ''))) > 0
            AND char_length(trim(COALESCE(rescue_reconciliation_note, ''))) > 0
            AND rescue_reconciliation_run_id IS NOT NULL
        )
    );

-- DB-level enforcement of Safeguard S-3: at most ONE unresolved/ambiguous batch per vault at any time,
-- even across different expected_nonce values or direct concurrent SQL inserts.
CREATE UNIQUE INDEX uq_sweep_batches_single_in_flight_per_vault
    ON sweep_batches (vault_id)
    WHERE state IN ('PREPARING', 'SUBMITTING', 'SUBMITTED', 'RECONCILIATION_REQUIRED');

CREATE INDEX idx_sweep_batches_unreconciled_rescues
    ON sweep_batches (vault_id, created_at DESC)
    WHERE is_rescue = TRUE AND last_reconciled_at IS NULL;

-- 4. Immutable batch-to-deposit membership audit trail (persists even after failed-batch unlinking)
CREATE TABLE sweep_batch_deposits (
    sweep_batch_id UUID NOT NULL REFERENCES sweep_batches(sweep_batch_id) ON DELETE RESTRICT,
    deposit_id UUID NOT NULL REFERENCES deposits(deposit_id) ON DELETE RESTRICT,
    amount_stroops NUMERIC(39,0) NOT NULL
        CHECK (amount_stroops > 0 AND amount_stroops <= 170141183460469231731687303715884105727),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (sweep_batch_id, deposit_id)
);

CREATE INDEX idx_sweep_batch_deposits_deposit
    ON sweep_batch_deposits (deposit_id, created_at DESC);

-- 5. Append-only durable settlement attempt, simulation, submission & recovery probe log
CREATE TABLE sweep_attempts (
    attempt_id UUID PRIMARY KEY,
    sweep_batch_id UUID NOT NULL REFERENCES sweep_batches(sweep_batch_id) ON DELETE RESTRICT,
    vault_id UUID NOT NULL REFERENCES vaults(vault_id) ON DELETE RESTRICT,
    phase TEXT NOT NULL CHECK (phase IN (
        'PREPARING',
        'SIMULATE',
        'SUBMITTING',
        'SUBMIT',
        'POLL',
        'RECONCILE',
        'CONFIRMED',
        'FAILED'
    )),
    outcome TEXT NOT NULL CHECK (char_length(outcome) > 0),
    rpc_provider_id TEXT,
    tx_hash CHAR(64) CHECK (tx_hash IS NULL OR tx_hash ~ '^[0-9a-f]{64}$'),
    source_account_seq TEXT,
    timeout_ledger BIGINT CHECK (timeout_ledger IS NULL OR timeout_ledger >= 0),
    observed_chain_ledger BIGINT CHECK (observed_chain_ledger IS NULL OR observed_chain_ledger >= 0),
    observed_on_chain_nonce NUMERIC(20,0)
        CHECK (observed_on_chain_nonce IS NULL OR (observed_on_chain_nonce >= 0 AND observed_on_chain_nonce <= 18446744073709551615)),
    vault_error_code INTEGER,
    fee_stroops NUMERIC(20,0)
        CHECK (fee_stroops IS NULL OR (fee_stroops >= 0 AND fee_stroops <= 18446744073709551615)),
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_sweep_attempts_batch
    ON sweep_attempts (sweep_batch_id, created_at ASC);
CREATE INDEX idx_sweep_attempts_vault
    ON sweep_attempts (vault_id, created_at DESC);

-- 6. Database-enforced immutability & append-only triggers (rejects direct SQL UPDATE, DELETE, TRUNCATE)
CREATE OR REPLACE FUNCTION wflow_forbid_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'Table %.% is immutable/append-only: % is forbidden',
        TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP
        USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER trg_sweep_batch_deposits_no_update_delete
    BEFORE UPDATE OR DELETE ON sweep_batch_deposits
    FOR EACH ROW
    EXECUTE FUNCTION wflow_forbid_audit_mutation();

CREATE TRIGGER trg_sweep_batch_deposits_no_truncate
    BEFORE TRUNCATE ON sweep_batch_deposits
    FOR EACH STATEMENT
    EXECUTE FUNCTION wflow_forbid_audit_mutation();

CREATE TRIGGER trg_sweep_attempts_no_update_delete
    BEFORE UPDATE OR DELETE ON sweep_attempts
    FOR EACH ROW
    EXECUTE FUNCTION wflow_forbid_audit_mutation();

CREATE TRIGGER trg_sweep_attempts_no_truncate
    BEFORE TRUNCATE ON sweep_attempts
    FOR EACH STATEMENT
    EXECUTE FUNCTION wflow_forbid_audit_mutation();

CREATE TRIGGER trg_reconciliation_runs_no_update_delete
    BEFORE UPDATE OR DELETE ON reconciliation_runs
    FOR EACH ROW
    EXECUTE FUNCTION wflow_forbid_audit_mutation();

CREATE TRIGGER trg_reconciliation_runs_no_truncate
    BEFORE TRUNCATE ON reconciliation_runs
    FOR EACH STATEMENT
    EXECUTE FUNCTION wflow_forbid_audit_mutation();

-- 7. Database-enforced rescue reconciliation evidence validation trigger
--    Rejects direct SQL attempts to clear a rescue batch using a cross-vault run,
--    a wrong-token run, a non-MATCH (DRIFT_HALTED / WASM_MISMATCH_HALTED) run,
--    a wasm_hash_match=FALSE run, or a run with nonzero delta_stroops.
CREATE OR REPLACE FUNCTION wflow_validate_rescue_reconciliation_evidence()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_recon RECORD;
BEGIN
    IF NEW.rescue_reconciliation_run_id IS NULL THEN
        RETURN NEW;
    END IF;

    IF NOT NEW.is_rescue THEN
        RAISE EXCEPTION 'rescue_reconciliation_run_id may only be set on rescue batches (sweep_batch_id=%)',
            NEW.sweep_batch_id
            USING ERRCODE = 'check_violation';
    END IF;

    SELECT vault_id, sac_contract_id, status, wasm_hash_match, delta_stroops
      INTO v_recon
      FROM reconciliation_runs
     WHERE run_id = NEW.rescue_reconciliation_run_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Reconciliation evidence run % does not exist',
            NEW.rescue_reconciliation_run_id
            USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF v_recon.vault_id <> NEW.vault_id THEN
        RAISE EXCEPTION 'Reconciliation evidence run % belongs to vault %, not %',
            NEW.rescue_reconciliation_run_id, v_recon.vault_id, NEW.vault_id
            USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF v_recon.sac_contract_id <> NEW.sac_contract_id THEN
        RAISE EXCEPTION 'Reconciliation evidence run % targets token %, not %',
            NEW.rescue_reconciliation_run_id, v_recon.sac_contract_id, NEW.sac_contract_id
            USING ERRCODE = 'check_violation';
    END IF;

    IF v_recon.status <> 'MATCH' OR v_recon.wasm_hash_match IS NOT TRUE OR v_recon.delta_stroops <> 0 THEN
        RAISE EXCEPTION 'Reconciliation evidence run % is not a valid zero-delta MATCH (status=%, wasm_hash_match=%, delta_stroops=%)',
            NEW.rescue_reconciliation_run_id, v_recon.status, v_recon.wasm_hash_match, v_recon.delta_stroops
            USING ERRCODE = 'check_violation';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_sweep_batches_validate_rescue_reconciliation
    BEFORE INSERT OR UPDATE OF is_rescue, vault_id, sac_contract_id, last_reconciled_at,
        rescue_reconciled_by, rescue_reconciliation_note, rescue_reconciliation_run_id
    ON sweep_batches
    FOR EACH ROW
    EXECUTE FUNCTION wflow_validate_rescue_reconciliation_evidence();
