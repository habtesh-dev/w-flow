-- W-Flow Phase 3 — Milestone 3C Indexer Metadata Additions
-- Forward-only migration: leaves 0001_init.sql completely untouched.

ALTER TABLE chain_events
    ADD COLUMN token_contract_id CHAR(56)
        CHECK (token_contract_id IS NULL OR token_contract_id ~ '^C[A-Z2-7]{55}$'),
    ADD COLUMN paused_state BOOLEAN;

CREATE INDEX idx_chain_events_vault_type_token
    ON chain_events (vault_id, event_type, token_contract_id)
    WHERE token_contract_id IS NOT NULL;

ALTER TABLE indexer_checkpoints
    ADD COLUMN last_chain_ledger BIGINT CHECK (last_chain_ledger IS NULL OR last_chain_ledger >= 0),
    ADD COLUMN last_poll_at TIMESTAMPTZ;
