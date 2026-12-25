-- Isolated forward-only migration for the W-Flow Testnet Sandbox Judge Demo (`sandbox_demo` schema).
-- Intentionally separate from core `db/migrations/0001`..`0006` so core production schema,
-- `schema_migrations`, and Control-Plane readiness probes remain completely unchanged.

CREATE TABLE IF NOT EXISTS sandbox_execution_intents (
  execution_id            UUID PRIMARY KEY,
  job_id                  TEXT NOT NULL UNIQUE
                          CHECK (job_id ~ '^job_[0-9a-f-]{36}$'),
  vault_id                UUID NOT NULL REFERENCES vaults(vault_id),
  network_passphrase      TEXT NOT NULL,
  scenario                TEXT NOT NULL
                          CHECK (scenario IN ('CAP84_DEPOSIT_AND_SETTLE', 'NEGATIVE_UNAUTHORIZED_SWEEP')),
  request_id              TEXT NOT NULL
                          CHECK (char_length(request_id) BETWEEN 1 AND 128),
  expected_amount_stroops NUMERIC(39,0) NOT NULL CHECK (expected_amount_stroops >= 0),
  state                   TEXT NOT NULL
                          CHECK (state IN (
                            'INTENT_CREATED',
                            'SUBMISSION_PENDING',
                            'SUBMITTED',
                            'CONFIRMED',
                            'SETTLED',
                            'FAILED',
                            'RECOVERY_REQUIRED'
                          )),
  tx_hash                 CHAR(64) UNIQUE
                          CHECK (tx_hash IS NULL OR tx_hash ~ '^[0-9a-f]{64}$'),
  source_account_seq      TEXT,
  created_ledger          BIGINT CHECK (created_ledger IS NULL OR created_ledger >= 0),
  max_ledger              BIGINT CHECK (max_ledger IS NULL OR max_ledger > 0),
  tx_confirmed_ledger     BIGINT CHECK (tx_confirmed_ledger IS NULL OR tx_confirmed_ledger > 0),
  deposit_id              UUID,
  sweep_batch_id          UUID,
  settlement_tx_hash      CHAR(64)
                          CHECK (settlement_tx_hash IS NULL OR settlement_tx_hash ~ '^[0-9a-f]{64}$'),
  settlement_ledger       BIGINT CHECK (settlement_ledger IS NULL OR settlement_ledger > 0),
  error_code              TEXT,
  error_detail            TEXT,
  steps_json              JSONB NOT NULL DEFAULT '[]'::jsonb,
  outcome_json            JSONB,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at             TIMESTAMPTZ,

  -- Durable per-vault uniqueness for request IDs (never evicted by in-memory TTL or capacity limits)
  CONSTRAINT uq_sandbox_intent_vault_request_id UNIQUE (vault_id, request_id),

  -- Broadcast safety: SUBMISSION_PENDING, SUBMITTED, CONFIRMED, SETTLED require deterministic tx_hash
  CONSTRAINT chk_sandbox_intent_tx_hash_required CHECK (
    state NOT IN ('SUBMISSION_PENDING', 'SUBMITTED', 'CONFIRMED', 'SETTLED')
    OR tx_hash IS NOT NULL
  ),

  -- Settlement completion requires settlement transaction hash and batch reference
  CONSTRAINT chk_sandbox_intent_settled_complete CHECK (
    state <> 'SETTLED'
    OR (settlement_tx_hash IS NOT NULL AND sweep_batch_id IS NOT NULL)
  )
);

-- Engine-level defense-in-depth: at most ONE unresolved CAP-84 deposit intent per vault at any time.
-- A new deposit intent cannot be inserted until any prior deposit intent reaches SETTLED or FAILED.
CREATE UNIQUE INDEX IF NOT EXISTS uq_sandbox_one_unresolved_deposit_per_vault
  ON sandbox_execution_intents (vault_id)
  WHERE scenario = 'CAP84_DEPOSIT_AND_SETTLE'
    AND state IN (
      'INTENT_CREATED',
      'SUBMISSION_PENDING',
      'SUBMITTED',
      'CONFIRMED',
      'RECOVERY_REQUIRED'
    );

CREATE INDEX IF NOT EXISTS idx_sandbox_intents_vault_state_created
  ON sandbox_execution_intents (vault_id, state, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_sandbox_intents_created_desc
  ON sandbox_execution_intents (created_at DESC);
