import {
  GenericContainer,
  Wait,
  type StartedTestContainer,
} from "testcontainers";
import { Pool } from "pg";

import { runMigrations } from "../../src/db/migrate.js";
import {
  DEMO_TENANT_A,
  DEMO_TENANT_B,
  seedDemoData,
} from "../../src/db/seed.js";

export type PostgresFixture = {
  /** Privileged connection used for migrations and seeding (table owner). */
  adminUrl: string;
  /** Restricted application-role connection the server would use. */
  appUrl: string;
  tenantA: string;
  tenantB: string;
  close: () => Promise<void>;
};

const APP_ROLE = "mcp_app";
const DATABASE = "mcp_guard";

/**
 * Starts an ephemeral PostgreSQL 16 container, applies migrations, creates a
 * restricted non-superuser application role with SELECT-only grants, and seeds
 * two synthetic tenants.
 *
 * The application role is deliberately neither superuser nor table owner so
 * row-level security is actually enforced for it — that is the property under
 * test. Trust authentication (no password) keeps the fixture free of
 * credential material.
 */
export async function startPostgres(): Promise<PostgresFixture> {
  const container: StartedTestContainer = await new GenericContainer(
    "postgres:16-alpine",
  )
    .withEnvironment({
      POSTGRES_DB: DATABASE,
      POSTGRES_HOST_AUTH_METHOD: "trust",
    })
    .withExposedPorts(5432)
    // Wait for Postgres to finish initdb and accept connections (the message
    // is logged twice: once by the temporary initdb server, once by the final
    // one). Without this, the first query can race container readiness on a
    // cold CI runner.
    .withWaitStrategy(
      Wait.forLogMessage("database system is ready to accept connections", 2),
    )
    // Allow a generous budget for pulling the image on a cold runner.
    .withStartupTimeout(120_000)
    .start();

  const host = container.getHost();
  const port = container.getMappedPort(5432);
  const adminUrl = `postgres://postgres@${host}:${port}/${DATABASE}`;

  const adminPool = new Pool({ connectionString: adminUrl });
  try {
    await runMigrations(adminPool);

    // Restricted, read-only application role. Not a superuser, not the table
    // owner, and without BYPASSRLS, so row-level security applies to it.
    await adminPool.query(
      `CREATE ROLE ${APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`,
    );
    await adminPool.query(
      `GRANT CONNECT ON DATABASE ${DATABASE} TO ${APP_ROLE}`,
    );
    await adminPool.query(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`);
    await adminPool.query(
      `GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${APP_ROLE}`,
    );
    // Step 6 write path: the dry run (and the eventual execution) updates
    // business rows, and the approval flow writes proposals and receipts.
    // RLS still scopes every one of these.
    await adminPool.query(`GRANT UPDATE ON projects TO ${APP_ROLE}`);
    await adminPool.query(`GRANT INSERT, UPDATE ON proposals TO ${APP_ROLE}`);
    await adminPool.query(`GRANT INSERT ON execution_receipts TO ${APP_ROLE}`);
    // Step 7 audit ledger: the application role appends and reads chain rows
    // but can never update or delete them (no grants, plus the schema's
    // append-only triggers). Migrations grant to no role because this role may
    // not exist yet, so the grants live here and in the deployment setup.
    await adminPool.query(`GRANT USAGE ON SCHEMA audit TO ${APP_ROLE}`);
    await adminPool.query(
      `GRANT USAGE ON SEQUENCE audit.audit_seq_id TO ${APP_ROLE}`,
    );
    await adminPool.query(
      `GRANT INSERT, SELECT ON audit.audit_events TO ${APP_ROLE}`,
    );

    await seedDemoData(adminPool);
  } finally {
    await adminPool.end();
  }

  const appUrl = `postgres://${APP_ROLE}@${host}:${port}/${DATABASE}`;

  return {
    adminUrl,
    appUrl,
    tenantA: DEMO_TENANT_A,
    tenantB: DEMO_TENANT_B,
    close: async () => {
      await container.stop();
    },
  };
}
