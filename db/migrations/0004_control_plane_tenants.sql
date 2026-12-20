-- W-Flow Phase 3 — Milestone 3F Control-Plane Multi-Tenancy & API Key Lifecycle
-- Forward-only migration: leaves 0001_init.sql, 0002_indexer_metadata.sql, and 0003_settler_audit.sql untouched.
-- Supports both self-hosted single-tenant (default tenant) and hosted multi-tenant deployments
-- with PostgreSQL-enforced composite same-tenant foreign keys.

-- 1. Tenants table + deterministic default tenant for self-hosted / pre-existing rows
CREATE TABLE tenants (
    tenant_id UUID PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
    name TEXT NOT NULL CHECK (char_length(trim(name)) > 0),
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO tenants (tenant_id, slug, name, status)
VALUES ('00000000-0000-4000-8000-000000000001', 'default', 'Default Self-Hosted Tenant', 'ACTIVE');

-- 2. Bind vaults to tenants and expose composite UNIQUE (tenant_id, vault_id)
ALTER TABLE vaults
    ADD COLUMN tenant_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001'
        REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    ADD CONSTRAINT uq_vaults_tenant_id_vault_id UNIQUE (tenant_id, vault_id);

CREATE INDEX idx_vaults_tenant_status ON vaults (tenant_id, status, created_at DESC);

-- 3. Bind customers to tenants and scope external_ref uniqueness per tenant
ALTER TABLE customers
    ADD COLUMN tenant_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001'
        REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    DROP CONSTRAINT customers_external_ref_key,
    ADD CONSTRAINT uq_customers_tenant_external_ref UNIQUE (tenant_id, external_ref),
    ADD CONSTRAINT uq_customers_tenant_id_customer_id UNIQUE (tenant_id, customer_id);

CREATE INDEX idx_customers_tenant_created_id ON customers (tenant_id, created_at DESC, customer_id DESC);

-- 4. Enforce DB-level same-tenant ownership on deposit_addresses via composite FKs
ALTER TABLE deposit_addresses
    ADD COLUMN tenant_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001'
        REFERENCES tenants(tenant_id) ON DELETE RESTRICT;

UPDATE deposit_addresses da
SET tenant_id = v.tenant_id
FROM vaults v
WHERE da.vault_id = v.vault_id;

ALTER TABLE deposit_addresses
    ADD CONSTRAINT fk_deposit_addresses_tenant_vault
        FOREIGN KEY (tenant_id, vault_id)
        REFERENCES vaults(tenant_id, vault_id)
        ON DELETE RESTRICT,
    ADD CONSTRAINT fk_deposit_addresses_tenant_customer
        FOREIGN KEY (tenant_id, customer_id)
        REFERENCES customers(tenant_id, customer_id)
        ON DELETE RESTRICT;

CREATE INDEX idx_deposit_addresses_tenant_customer
    ON deposit_addresses (tenant_id, customer_id, created_at DESC);

-- 5. Bind api_keys to tenants with explicit scopes, expiration, and rotation audit lineage
ALTER TABLE api_keys
    ADD COLUMN tenant_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001'
        REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    ADD COLUMN label TEXT,
    ADD COLUMN scopes TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    ADD COLUMN expires_at TIMESTAMPTZ,
    ADD COLUMN rotated_from_key_id UUID REFERENCES api_keys(key_id) ON DELETE RESTRICT,
    ADD COLUMN last_used_at TIMESTAMPTZ,
    ADD CONSTRAINT chk_api_keys_revoked_disabled CHECK (revoked_at IS NULL OR enabled = FALSE);

CREATE INDEX idx_api_keys_prefix_active ON api_keys (key_prefix) WHERE enabled = TRUE;
CREATE INDEX idx_api_keys_tenant_created ON api_keys (tenant_id, created_at DESC);

-- 6. Optional tenant_id on audit_logs + pagination indexes for Control-Plane queries
ALTER TABLE audit_logs
    ADD COLUMN tenant_id UUID REFERENCES tenants(tenant_id) ON DELETE RESTRICT;

CREATE INDEX idx_audit_logs_tenant_created ON audit_logs (tenant_id, created_at DESC) WHERE tenant_id IS NOT NULL;
CREATE INDEX idx_deposits_vault_ledger_id ON deposits (vault_id, ledger DESC, deposit_id DESC);
CREATE INDEX idx_sweep_batches_vault_created_id ON sweep_batches (vault_id, created_at DESC, sweep_batch_id DESC);
