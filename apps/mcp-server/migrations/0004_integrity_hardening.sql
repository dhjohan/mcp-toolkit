-- Slice 4 integrity hardening. Closes the gaps the application layer cannot
-- enforce alone; 0001-0003 are immutable history, so this migration only
-- adds. Migrations grant to no role (the application role may not exist yet);
-- table-level grants already cover the new column and constraints.
--
-- Invariants enforced here (defense in depth with the application layer):
--   1. ABA-safe TOCTOU detection: `projects.row_version` is monotonic and
--      bumped on every update, so a row that changes and changes BACK
--      (active -> paused -> active) is still detected by the execution-time
--      re-check, which now compares versions alongside name and status.
--   2. A proposal's definition — what was actually approved — is immutable
--      for every role including the owner: requester, tool, argument hash,
--      arguments, previews, affected count, nonce, and creation time. Only
--      lifecycle fields (status, approver, execution, expiry) may move, and
--      only through the 0002 state-machine trigger.
--   3. Separation of duties at schema level: a proposal can never record its
--      own requester as approver (the application layer already refuses this;
--      the CHECK makes a bypass impossible, on INSERT and UPDATE alike).
--   4. Receipts are append-only against TRUNCATE too: the 0002 row trigger
--      covers UPDATE/DELETE, and row triggers never fire for TRUNCATE, so a
--      statement trigger reuses the same raising function.
--   5. A ledger row can never attach a proposal to another tenant's events:
--      the composite FK requires the event's tenant to equal the proposal's
--      (the 0002 `proposals_id_tenant_unique` constraint is the FK target).
--      A NULL `proposal_id` stays valid for events without a proposal.

-- 1. Monotonic project version (ABA-safe stale-preview detection).
ALTER TABLE projects
  ADD COLUMN row_version bigint NOT NULL DEFAULT 1 CHECK (row_version >= 1);

CREATE FUNCTION projects_bump_row_version() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.row_version := OLD.row_version + 1;
  RETURN NEW;
END;
$$;

CREATE TRIGGER projects_bump_row_version
  BEFORE UPDATE ON projects
  FOR EACH ROW
  EXECUTE FUNCTION projects_bump_row_version();

-- 2. Proposal definition immutability. `expires_at` is deliberately NOT in
-- the protected set: operational tooling (and tests) may shorten it to force
-- an expiry, and every transition that matters is still gated by the 0002
-- state machine. The name sorts before `proposals_enforce_transition`, so a
-- definition change is rejected before any version bump.
CREATE FUNCTION proposals_enforce_definition_immutability() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.requester_user_id IS DISTINCT FROM OLD.requester_user_id
    OR NEW.requester_client_id IS DISTINCT FROM OLD.requester_client_id
    OR NEW.tool_name IS DISTINCT FROM OLD.tool_name
    OR NEW.canonical_args_hash IS DISTINCT FROM OLD.canonical_args_hash
    OR NEW.args IS DISTINCT FROM OLD.args
    OR NEW.before_preview IS DISTINCT FROM OLD.before_preview
    OR NEW.after_preview IS DISTINCT FROM OLD.after_preview
    OR NEW.affected_rows IS DISTINCT FROM OLD.affected_rows
    OR NEW.nonce IS DISTINCT FROM OLD.nonce
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'proposal definition fields are immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER proposals_enforce_definition_immutability
  BEFORE UPDATE ON proposals
  FOR EACH ROW
  EXECUTE FUNCTION proposals_enforce_definition_immutability();

-- 3. Separation of duties as a named CHECK, so the violation names the
-- constraint. Existing rows validate at ALTER time; the application layer has
-- never written a self-approval, so a violation here would mean a compromised
-- database and must fail closed.
ALTER TABLE proposals
  ADD CONSTRAINT proposals_separation_of_duties
  CHECK (approved_by IS NULL OR approved_by <> requester_user_id);

-- 4. TRUNCATE protection for receipts (same raising function as 0002).
CREATE TRIGGER execution_receipts_no_truncate
  BEFORE TRUNCATE ON execution_receipts
  FOR EACH STATEMENT
  EXECUTE FUNCTION execution_receipts_append_only();

-- 5. Ledger events reference proposals within their own tenant only. The
-- plain 0002 FK to proposals(id) is kept (redundant, harmless); this
-- composite constraint is the tenant-binding one.
ALTER TABLE audit.audit_events
  ADD CONSTRAINT audit_events_proposal_tenant_fk
  FOREIGN KEY (proposal_id, tenant_id) REFERENCES proposals (id, tenant_id);