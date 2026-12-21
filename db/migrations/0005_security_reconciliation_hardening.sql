-- W-Flow Phase 4B.1 — Recovery & Reconciliation Evidence Security Hardening (A-01 & A-02)
-- Forward-only migration: leaves 0001, 0002, 0003, and 0004 completely untouched.
-- Establishes deterministic causal ordering (wflow_security_event_seq) alongside timestamps,
-- enforces vault halt timestamps/sequences, and hardens rescue reconciliation evidence at
-- the PostgreSQL boundary against pre-rescue, stale, insufficient, overwritten, or reused runs.

-- 1. Shared monotonic sequence providing deterministic causal ordering across
--    reconciliation_runs, sweep_batches creation, vault halts, and health verifications
--    (immune to sub-millisecond clock ties on fast hosts).
CREATE SEQUENCE wflow_security_event_seq;

-- 2. Add causal sequence columns to reconciliation_runs and sweep_batches
--    Use PostgreSQL's volatile DEFAULT directly on reconciliation_runs so existing rows
--    receive unique, non-null sequence values during ALTER TABLE without running UPDATE
--    and without disabling/bypassing trg_reconciliation_runs_no_update_delete.
ALTER TABLE reconciliation_runs
    ADD COLUMN run_seq BIGINT NOT NULL DEFAULT nextval('wflow_security_event_seq');

ALTER TABLE sweep_batches
    ADD COLUMN created_seq BIGINT;

-- Backfill existing sweep_batches rows in chronological order before existing HALTED vaults are stamped.
WITH ordered_batches AS (
    SELECT sweep_batch_id, nextval('wflow_security_event_seq') AS seq_val
    FROM (
        SELECT sweep_batch_id
        FROM sweep_batches
        ORDER BY created_at ASC, sweep_batch_id ASC
    ) b
)
UPDATE sweep_batches sb
   SET created_seq = ordered_batches.seq_val
  FROM ordered_batches
 WHERE sb.sweep_batch_id = ordered_batches.sweep_batch_id;

ALTER TABLE sweep_batches
    ALTER COLUMN created_seq SET DEFAULT nextval('wflow_security_event_seq'),
    ALTER COLUMN created_seq SET NOT NULL;

CREATE UNIQUE INDEX uq_reconciliation_runs_run_seq
    ON reconciliation_runs (run_seq);

CREATE INDEX idx_reconciliation_runs_vault_token_seq
    ON reconciliation_runs (vault_id, sac_contract_id, run_seq DESC, checked_at DESC);

-- 3. Add halt metadata and health-check sequence to vaults (A-01)
ALTER TABLE vaults
    ADD COLUMN halted_at TIMESTAMPTZ,
    ADD COLUMN halt_seq BIGINT,
    ADD COLUMN last_health_check_seq BIGINT;

-- Conservative backfill for pre-existing HALTED vaults:
-- Assigns halt_seq STRICTLY GREATER than all pre-existing reconciliation_runs.run_seq
-- and leaves last_health_check_seq NULL so already-halted vaults require fresh post-migration
-- Keeper inspection and reconciliation before operator resume.
UPDATE vaults
   SET halted_at = COALESCE(updated_at, now()),
       halt_seq = nextval('wflow_security_event_seq'),
       last_health_check_seq = NULL
 WHERE status = 'HALTED';

UPDATE vaults
   SET last_health_check_seq = nextval('wflow_security_event_seq')
 WHERE status <> 'HALTED'
   AND last_health_check_at IS NOT NULL;

ALTER TABLE vaults
    ADD CONSTRAINT chk_vaults_halted_metadata_consistency CHECK (
        (status = 'HALTED' AND halted_at IS NOT NULL AND halt_seq IS NOT NULL)
        OR (status <> 'HALTED' AND halted_at IS NULL AND halt_seq IS NULL)
    );

-- Trigger maintaining vaults.halted_at, vaults.halt_seq, and vaults.last_health_check_seq
-- consistently across all application and direct SQL transitions.
CREATE OR REPLACE FUNCTION wflow_maintain_vault_halt_metadata()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.status = 'HALTED' THEN
            NEW.halted_at := COALESCE(NEW.halted_at, now());
            NEW.halt_seq := COALESCE(NEW.halt_seq, nextval('wflow_security_event_seq'));
        ELSE
            NEW.halted_at := NULL;
            NEW.halt_seq := NULL;
        END IF;

        IF NEW.last_health_check_at IS NULL THEN
            NEW.last_health_check_seq := NULL;
        ELSIF NEW.last_health_check_seq IS NULL THEN
            NEW.last_health_check_seq := nextval('wflow_security_event_seq');
        END IF;

        RETURN NEW;
    END IF;

    -- TG_OP = 'UPDATE'
    -- 1. Maintain last_health_check_seq
    IF NEW.last_health_check_at IS NULL THEN
        NEW.last_health_check_seq := NULL;
    ELSIF NEW.last_health_check_at IS DISTINCT FROM OLD.last_health_check_at THEN
        IF NEW.last_health_check_seq IS NULL OR NEW.last_health_check_seq <= COALESCE(OLD.last_health_check_seq, 0) THEN
            NEW.last_health_check_seq := nextval('wflow_security_event_seq');
        END IF;
    END IF;

    -- 2. Maintain halted_at and halt_seq
    IF OLD.status <> 'HALTED' AND NEW.status = 'HALTED' THEN
        -- Fresh transition into HALTED
        NEW.halted_at := COALESCE(NEW.halted_at, now());
        IF NEW.halt_seq IS NULL OR NEW.halt_seq <= COALESCE(OLD.halt_seq, 0) THEN
            NEW.halt_seq := nextval('wflow_security_event_seq');
        END IF;
    ELSIF OLD.status = 'HALTED' AND NEW.status = 'HALTED' THEN
        IF NEW.halt_reason IS DISTINCT FROM OLD.halt_reason THEN
            -- Distinct new halt condition while already halted: advance halt boundary
            NEW.halted_at := GREATEST(COALESCE(OLD.halted_at, now()), COALESCE(NEW.halted_at, now()), now());
            IF NEW.halt_seq IS NULL OR NEW.halt_seq <= COALESCE(OLD.halt_seq, 0) THEN
                NEW.halt_seq := nextval('wflow_security_event_seq');
            END IF;
        ELSIF (NEW.halted_at IS DISTINCT FROM OLD.halted_at AND NEW.halted_at IS NOT NULL)
           OR (NEW.halt_seq IS NOT NULL AND NEW.halt_seq > COALESCE(OLD.halt_seq, 0)) THEN
            -- Explicit re-halt event (e.g., repeated DRIFT_HALTED / security failure, even within same clock tick)
            NEW.halted_at := GREATEST(COALESCE(OLD.halted_at, now()), COALESCE(NEW.halted_at, now()), now());
            IF NEW.halt_seq IS NULL OR NEW.halt_seq <= COALESCE(OLD.halt_seq, 0) THEN
                NEW.halt_seq := nextval('wflow_security_event_seq');
            END IF;
        ELSE
            -- Ordinary non-halt update while halted (e.g., pause sync or health/MATCH refresh):
            -- preserve original halt boundary so post-halt evidence remains valid.
            NEW.halted_at := OLD.halted_at;
            NEW.halt_seq := OLD.halt_seq;
        END IF;
    ELSIF OLD.status = 'HALTED' AND NEW.status <> 'HALTED' THEN
        -- Leaving HALTED (resumed or retired)
        NEW.halted_at := NULL;
        NEW.halt_seq := NULL;
    ELSE
        NEW.halted_at := NULL;
        NEW.halt_seq := NULL;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_vaults_maintain_halt_metadata
    BEFORE INSERT OR UPDATE ON vaults
    FOR EACH ROW
    EXECUTE FUNCTION wflow_maintain_vault_halt_metadata();

-- 4. Enforce 1-to-1 binding: a single reconciliation_runs row cannot clear multiple distinct rescue batches (A-02)
CREATE UNIQUE INDEX uq_sweep_batches_rescue_reconciliation_run_id
    ON sweep_batches (rescue_reconciliation_run_id)
    WHERE rescue_reconciliation_run_id IS NOT NULL;

-- 5. Replace PostgreSQL rescue-reconciliation boundary trigger with full temporal,
--    ledger, cumulative rescued_out, non-superseded, non-reusable, and immutability checks (A-02).
CREATE OR REPLACE FUNCTION wflow_validate_rescue_reconciliation_evidence()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_recon RECORD;
    v_prior_rescued NUMERIC(39,0);
    v_required_cumulative_rescued NUMERIC(39,0);
BEGIN
    -- 1. Immutability once cleared: prevent silent overwrite of already-cleared rescue evidence
    IF TG_OP = 'UPDATE'
       AND (OLD.last_reconciled_at IS NOT NULL OR OLD.rescue_reconciliation_run_id IS NOT NULL) THEN
        IF NEW.is_rescue IS DISTINCT FROM OLD.is_rescue
           OR NEW.state IS DISTINCT FROM OLD.state
           OR NEW.vault_id IS DISTINCT FROM OLD.vault_id
           OR NEW.sac_contract_id IS DISTINCT FROM OLD.sac_contract_id
           OR NEW.expected_nonce IS DISTINCT FROM OLD.expected_nonce
           OR NEW.amount_stroops IS DISTINCT FROM OLD.amount_stroops
           OR NEW.confirmed_ledger IS DISTINCT FROM OLD.confirmed_ledger
           OR NEW.last_reconciled_at IS DISTINCT FROM OLD.last_reconciled_at
           OR NEW.rescue_reconciled_by IS DISTINCT FROM OLD.rescue_reconciled_by
           OR NEW.rescue_reconciliation_note IS DISTINCT FROM OLD.rescue_reconciliation_note
           OR NEW.rescue_reconciliation_run_id IS DISTINCT FROM OLD.rescue_reconciliation_run_id THEN
            RAISE EXCEPTION 'Rescue batch % reconciliation evidence is immutable once cleared',
                OLD.sweep_batch_id
                USING ERRCODE = 'restrict_violation';
        END IF;
        RETURN NEW;
    END IF;

    IF NEW.rescue_reconciliation_run_id IS NULL THEN
        RETURN NEW;
    END IF;

    -- 2. Rescue batch preconditions (fail closed if not a confirmed rescue with known confirmed_ledger)
    IF NOT NEW.is_rescue THEN
        RAISE EXCEPTION 'rescue_reconciliation_run_id may only be set on rescue batches (sweep_batch_id=%)',
            NEW.sweep_batch_id
            USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.state <> 'CONFIRMED' THEN
        RAISE EXCEPTION 'Rescue batch % must be CONFIRMED before reconciliation clearance (state=%)',
            NEW.sweep_batch_id, NEW.state
            USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.confirmed_ledger IS NULL THEN
        RAISE EXCEPTION 'Rescue batch % has NULL confirmed_ledger; fail-closed refusing clearance without confirmed ledger proof',
            NEW.sweep_batch_id
            USING ERRCODE = 'check_violation';
    END IF;

    -- 3. Load and verify cited reconciliation_runs evidence
    SELECT vault_id, sac_contract_id, ledger, status, wasm_hash_match,
           delta_stroops, rescued_out, checked_at, run_seq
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

    -- 4. Ledger ordering: reconciliation must have observed chain state at or after confirmed_ledger
    IF v_recon.ledger < NEW.confirmed_ledger THEN
        RAISE EXCEPTION 'Reconciliation evidence run % ledger (%) predates rescue confirmed_ledger (%)',
            NEW.rescue_reconciliation_run_id, v_recon.ledger, NEW.confirmed_ledger
            USING ERRCODE = 'check_violation';
    END IF;

    -- 5. Temporal & causal ordering: reconciliation must occur after the rescue batch was recorded
    IF v_recon.checked_at < NEW.created_at OR v_recon.run_seq <= NEW.created_seq THEN
        RAISE EXCEPTION 'Reconciliation evidence run % (checked_at=%, run_seq=%) predates rescue batch % (created_at=%, created_seq=%)',
            NEW.rescue_reconciliation_run_id, v_recon.checked_at, v_recon.run_seq,
            NEW.sweep_batch_id, NEW.created_at, NEW.created_seq
            USING ERRCODE = 'check_violation';
    END IF;

    -- 6. Cumulative rescued_out accounting proof:
    --    WFlowVault.TotalRescued(token) and reconciliation_runs.rescued_out are cumulative across all
    --    confirmed rescues for (vault_id, sac_contract_id) up through NEW.expected_nonce.
    SELECT COALESCE(SUM(sb.amount_stroops), 0)
      INTO v_prior_rescued
      FROM sweep_batches sb
     WHERE sb.vault_id = NEW.vault_id
       AND sb.sac_contract_id = NEW.sac_contract_id
       AND sb.is_rescue = TRUE
       AND sb.state = 'CONFIRMED'
       AND sb.sweep_batch_id <> NEW.sweep_batch_id
       AND sb.expected_nonce <= NEW.expected_nonce;

    v_required_cumulative_rescued := v_prior_rescued + NEW.amount_stroops;
    IF v_recon.rescued_out < v_required_cumulative_rescued THEN
        RAISE EXCEPTION 'Reconciliation evidence run % rescued_out (%) is below required cumulative rescued amount (%) through nonce %',
            NEW.rescue_reconciliation_run_id, v_recon.rescued_out, v_required_cumulative_rescued, NEW.expected_nonce
            USING ERRCODE = 'check_violation';
    END IF;

    -- 7. Reject if any newer non-MATCH reconciliation run invalidates the cited MATCH run
    IF EXISTS (
        SELECT 1
          FROM reconciliation_runs r_newer
         WHERE r_newer.vault_id = NEW.vault_id
           AND r_newer.sac_contract_id = NEW.sac_contract_id
           AND (r_newer.run_seq > v_recon.run_seq OR r_newer.checked_at > v_recon.checked_at)
           AND r_newer.status <> 'MATCH'
    ) THEN
        RAISE EXCEPTION 'Reconciliation evidence run % has been invalidated by a newer non-MATCH reconciliation run',
            NEW.rescue_reconciliation_run_id
            USING ERRCODE = 'check_violation';
    END IF;

    -- 8. Prevent reusing one reconciliation run across multiple distinct rescue batches
    IF EXISTS (
        SELECT 1
          FROM sweep_batches sb_dup
         WHERE sb_dup.rescue_reconciliation_run_id = NEW.rescue_reconciliation_run_id
           AND sb_dup.sweep_batch_id <> NEW.sweep_batch_id
    ) THEN
        RAISE EXCEPTION 'Reconciliation evidence run % has already been used to clear another rescue batch',
            NEW.rescue_reconciliation_run_id
            USING ERRCODE = 'unique_violation';
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sweep_batches_validate_rescue_reconciliation ON sweep_batches;

CREATE TRIGGER trg_sweep_batches_validate_rescue_reconciliation
    BEFORE INSERT OR UPDATE OF is_rescue, state, vault_id, sac_contract_id, expected_nonce,
        amount_stroops, confirmed_ledger, last_reconciled_at, rescue_reconciled_by,
        rescue_reconciliation_note, rescue_reconciliation_run_id
    ON sweep_batches
    FOR EACH ROW
    EXECUTE FUNCTION wflow_validate_rescue_reconciliation_evidence();
