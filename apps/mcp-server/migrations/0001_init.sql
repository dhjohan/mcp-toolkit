-- Step 4 initial schema: tenant registry and the first tenant-scoped
-- read-only resource. Synthetic demo domain only; no production data.
--
-- Tenant isolation is enforced two ways (defense in depth):
--   1. Row-level security on `projects` keyed to the transaction-local
--      `app.tenant_id` GUC, set by the repository layer per request.
--   2. An explicit `WHERE tenant_id = $1` predicate in the repository.
-- FORCE makes the policy apply even if a query ever runs as the table owner.

CREATE TABLE tenants (
  id         uuid PRIMARY KEY,
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE projects (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants (id),
  name       text NOT NULL,
  status     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX projects_tenant_id_idx ON projects (tenant_id);

ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects FORCE ROW LEVEL SECURITY;

CREATE POLICY projects_tenant_isolation ON projects
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
