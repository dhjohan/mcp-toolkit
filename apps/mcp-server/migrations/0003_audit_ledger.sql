-- Step 7 durable audit ledger: an append-only, hash-chained record of every
-- audited operation, kept in the SAME database as the business data so a
-- receipt, its audit row, and the mutation they describe can share one
-- transaction. A separate control-plane database is rejected: the cross-DB
-- consistency model is not worth the failure modes.
--
-- Invariants enforced here (defense in depth with the application layer):
--   1. Append-only: UPDATE/DELETE raise (row trigger) and TRUNCATE raises
--      (statement trigger — row triggers alone do not block TRUNCATE). The
--      application role holds INSERT + SELECT only. This is tamper-EVIDENT,
--      not tamper-PROOF: a superuser can drop triggers and rewrite rows; the
--      hash chain plus the UNIQUE predecessor constraint are the detection
--      layer, and off-system witnesses of the chain head limit tail
--      truncation.
--   2. Single global chain: `prev_hash` is UNIQUE, so two rows can never
--      claim the same predecessor — a fork is a constraint violation, not a
--      merge. The writer serializes appends with a transaction-scoped
--      advisory lock and reads the tip under that lock.
--   3. `row_hash` covers the canonical (RFC 8785) serialization of every
--      column except `row_hash` itself; verification recomputes it with the
--      same JCS encoder used for `canonicalArgsHash`.
--   4. No row-level security: the chain is global by design and verification
--      must read every row in `seq_id` order. Tenant scoping of audit reads
--      is a query-layer decision in the audit API (the tenant is always
--      forced to the verified principal), not an RLS policy.
--
-- Gaps in `seq_id` are allowed (a rolled-back append burns a sequence value);
-- the chain is over the rows that exist, in `seq_id` order.
--
-- This migration grants to no role: the application role may not exist yet
-- when migrations run. The deployment environment (and the test fixture)
-- applies the grants: USAGE on the schema and sequence, INSERT + SELECT on
-- the table. PUBLIC is revoked so nothing else can reach the ledger.

CREATE SCHEMA audit;

REVOKE ALL ON SCHEMA audit FROM PUBLIC;

CREATE SEQUENCE audit.audit_seq_id AS bigint;

CREATE TABLE audit.audit_events (
  seq_id          bigint PRIMARY KEY DEFAULT nextval('audit.audit_seq_id'),
  -- App-supplied UUIDv7, deliberately NOT a gen_random_uuid() default:
  -- `row_hash` must be computable before the insert, and the table is
  -- append-only (there is no UPDATE to fill a database-generated id in
  -- afterwards).
  event_id        uuid NOT NULL UNIQUE,
  -- UTC epoch microseconds as a plain integer: no TIMESTAMPTZ formatting
  -- drift between write and verification.
  occurred_at_us  bigint NOT NULL CHECK (occurred_at_us > 0),
  tenant_id       uuid NOT NULL REFERENCES tenants (id),
  actor_user_id   text NOT NULL,
  client_id       text NOT NULL,
  tool_name       text NOT NULL,
  -- Redacted BEFORE insert; the writer passes redactStructuredCounted
  -- output, never raw arguments.
  sanitized_args  jsonb NOT NULL,
  policy_decision text NOT NULL,
  redacted_count  integer NOT NULL DEFAULT 0 CHECK (redacted_count >= 0),
  -- Nullable: only approval-flow events reference a proposal. The FK is
  -- checked as the inserting role, so under FORCE RLS on `proposals` a
  -- cross-tenant proposal reference fails closed.
  proposal_id     uuid REFERENCES proposals (id),
  approver_id     text,
  latency_ms      integer CHECK (latency_ms >= 0),
  -- 64 lowercase hex characters (SHA-256). Genesis rows link to 64 zeros.
  prev_hash       text NOT NULL UNIQUE CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  row_hash        text NOT NULL CHECK (row_hash ~ '^[0-9a-f]{64}$')
);

-- Tenant-filtered reads (audit event queries) walk the chain per tenant.
CREATE INDEX audit_events_tenant_seq_idx ON audit.audit_events (tenant_id, seq_id);

REVOKE ALL ON ALL TABLES IN SCHEMA audit FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA audit FROM PUBLIC;

-- Append-only enforcement. Fires for every role, including the table owner
-- and superusers (triggers are not bypassed the way RLS is for owners with
-- BYPASSRLS — this table has no RLS, and triggers always fire).
CREATE FUNCTION audit.audit_events_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'audit ledger is append-only';
END;
$$;

CREATE TRIGGER audit_events_no_modify
  BEFORE UPDATE OR DELETE ON audit.audit_events
  FOR EACH ROW
  EXECUTE FUNCTION audit.audit_events_append_only();

CREATE TRIGGER audit_events_no_truncate
  BEFORE TRUNCATE ON audit.audit_events
  FOR EACH STATEMENT
  EXECUTE FUNCTION audit.audit_events_append_only();