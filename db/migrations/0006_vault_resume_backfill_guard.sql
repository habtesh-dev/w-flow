-- W-Flow Final Quality Hardening — Database-Level Vault Resume Backfill Guard (SEC-L4)
-- Forward-only migration: leaves 0001, 0002, 0003, 0004, and 0005 completely untouched.
-- Enforces at the PostgreSQL boundary that a HALTED vault can NEVER transition directly to
-- ACTIVE while any indexer stream checkpoint for that vault is in status BACKFILLING.
-- Preserves canonical lock ordering (vaults row already locked by UPDATE -> indexer_checkpoints FOR SHARE).

CREATE OR REPLACE FUNCTION wflow_block_vault_resume_while_backfilling()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_backfilling_stream RECORD;
BEGIN
    IF OLD.status = 'HALTED' AND NEW.status = 'ACTIVE' THEN
        -- Lock all checkpoint rows for this vault in deterministic canonical order
        -- so concurrent transitions into BACKFILLING serialize cleanly without deadlock.
        PERFORM 1
          FROM indexer_checkpoints
         WHERE vault_id = NEW.vault_id
         ORDER BY stream_kind ASC, target_contract_id ASC
           FOR SHARE;

        SELECT stream_kind, target_contract_id
          INTO v_backfilling_stream
          FROM indexer_checkpoints
         WHERE vault_id = NEW.vault_id
           AND status = 'BACKFILLING'
         ORDER BY stream_kind ASC, target_contract_id ASC
         LIMIT 1;

        IF FOUND THEN
            RAISE EXCEPTION 'Cannot transition vault % from HALTED to ACTIVE while stream %:% is BACKFILLING',
                NEW.vault_id, v_backfilling_stream.stream_kind, v_backfilling_stream.target_contract_id
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_vaults_block_resume_while_backfilling
    BEFORE UPDATE OF status ON vaults
    FOR EACH ROW
    EXECUTE FUNCTION wflow_block_vault_resume_while_backfilling();
