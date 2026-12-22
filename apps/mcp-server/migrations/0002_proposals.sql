-- Step 6 persistence: dry-run proposals awaiting approval and the exactly-once
-- execution receipts that close them out.
--
-- Invariants enforced here (defense in depth with the application layer):
--   1. Tenant isolation: RLS keyed to transaction-local `app.tenant_id`,
--      FORCEd so it applies even to the table owner, plus explicit predicates
--      in the repository.
--   2. Status is a closed state machine advanced only by a trigger:
--      PENDING -> APPROVED | REJECTED | EXPIRED | STALE,
--      APPROVED -> EXECUTED | EXPIRED | STALE; terminal states never move.
--   3. A proposal's identity and tenant are immutable, and `row_version`
--      increments on every update (stale-preview detection reads it).
--   4. A proposal has at most one execution receipt, and a receipt's tenant
--      must equal its proposal's (composite FK), so a cross-tenant receipt is
--      impossible.
--   5. Receipts are append-only: updates and deletes raise.
--
-- IDs are app-supplied UUIDv7 (time-ordered) for `proposals`: no default, so a
-- caller cannot silently fall back to a random v4 identifier.

CREATE TABLE proposals (
  id                  uuid PRIMARY KEY,
  tenant_id           uuid NOT NULL REFERENCES tenants (id),
  requester_user_id   text NOT NULL,
  requester_client_id text NOT NULL,
  tool_name           text NOT NULL,
  canonical_args_hash text NOT NULL
    CHECK (canonical_args_hash ~ '^[0-9a-f]{64}$'),
  args                jsonb NOT NULL,
  status              text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'APPROVED', 'EXECUTED', 'REJECTED', 'EXPIRED', 'STALE')),
  before_preview      jsonb,
  after_preview       jsonb,
  affected_rows       integer NOT NULL DEFAULT 0 CHECK (affected_rows >= 0),
  nonce               text NOT NULL,
  expires_at          timestamptz NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  row_version         bigint NOT NULL DEFAULT 1 CHECK (row_version >= 1),
  approved_by         text,
  approved_at         timestamptz,
  executed_at         timestamptz,
  CONSTRAINT proposals_expiry_after_creation CHECK (expires_at > created_at),
  CONSTRAINT proposals_approved_fields CHECK (
    status <> 'APPROVED'
    OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)
  ),
  CONSTRAINT proposals_executed_fields CHECK (
    status <> 'EXECUTED' OR executed_at IS NOT NULL
  ),
  CONSTRAINT proposals_nonce_unique UNIQUE (tenant_id, nonce),
  -- Redundant for uniqueness (id is already the PK) but required as the
  -- composite FK target that pins receipts to the proposal's tenant.
  CONSTRAINT proposals_id_tenant_unique UNIQUE (id, tenant_id)
);

CREATE INDEX proposals_tenant_status_idx ON proposals (tenant_id, status);
CREATE INDEX proposals_expires_at_idx ON proposals (expires_at);

CREATE TABLE execution_receipts (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  proposal_id         uuid NOT NULL,
  tenant_id           uuid NOT NULL REFERENCES tenants (id),
  canonical_args_hash text NOT NULL
    CHECK (canonical_args_hash ~ '^[0-9a-f]{64}$'),
  executed_by         text NOT NULL,
  executed_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT execution_receipts_proposal_unique UNIQUE (proposal_id),
  CONSTRAINT execution_receipts_proposal_tenant_fk
    FOREIGN KEY (proposal_id, tenant_id) REFERENCES proposals (id, tenant_id)
);

CREATE INDEX execution_receipts_tenant_idx ON execution_receipts (tenant_id);

-- Tenant isolation: identical policy shape to `projects` (Step 4).
ALTER TABLE proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE proposals FORCE ROW LEVEL SECURITY;

CREATE POLICY proposals_tenant_isolation ON proposals
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

ALTER TABLE execution_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE execution_receipts FORCE ROW LEVEL SECURITY;

CREATE POLICY execution_receipts_tenant_isolation ON execution_receipts
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

-- Proposal state machine. PostgreSQL is the only authority for these
-- transitions: the trigger rejects illegal moves, pins identity, and bumps
-- the row version that stale-preview detection compares against.
CREATE FUNCTION proposals_enforce_transition() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id THEN
    RAISE EXCEPTION 'proposal identity and tenant are immutable';
  END IF;

  IF NEW.status <> OLD.status AND NOT (
    (OLD.status = 'PENDING'
      AND NEW.status IN ('APPROVED', 'REJECTED', 'EXPIRED', 'STALE'))
    OR (OLD.status = 'APPROVED'
      AND NEW.status IN ('EXECUTED', 'EXPIRED', 'STALE'))
  ) THEN
    RAISE EXCEPTION 'illegal proposal status transition % -> %',
      OLD.status, NEW.status;
  END IF;

  NEW.row_version := OLD.row_version + 1;
  RETURN NEW;
END;
$$;

CREATE TRIGGER proposals_enforce_transition
  BEFORE UPDATE ON proposals
  FOR EACH ROW
  EXECUTE FUNCTION proposals_enforce_transition();

-- Receipts are an exactly-once record: once written they never change.
CREATE FUNCTION execution_receipts_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'execution receipts are append-only';
END;
$$;

CREATE TRIGGER execution_receipts_append_only
  BEFORE UPDATE OR DELETE ON execution_receipts
  FOR EACH ROW
  EXECUTE FUNCTION execution_receipts_append_only();
