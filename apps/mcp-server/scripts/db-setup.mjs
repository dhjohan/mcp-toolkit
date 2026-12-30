/**
 * One-shot local development database provisioning for MCP Guard.
 *
 * Prepares the `docker compose up -d postgres` instance for the demo and the
 * benchmark harness:
 *
 *   1. Applies every migration (idempotent, checksum-verified).
 *   2. Creates the restricted `mcp_app` role with the same grants the test
 *      fixture uses: not a superuser, not the owner, no BYPASSRLS, so
 *      row-level security is actually enforced for the application role.
 *   3. Seeds the two synthetic demo tenants and their projects.
 *
 * The privileged connection is `DATABASE_URL`, defaulting to the docker
 * compose postgres (trust auth, loopback only, no password). The script never
 * reads or prints credentials; the default URL contains none.
 *
 * CLI usage (build first so the dist/ imports exist):
 *   npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server build
 *   npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server db:setup
 *
 * The exported `provisionDatabase` is reused by `bench-harness.mjs`.
 */

import { pathToFileURL } from "node:url";

import { Pool } from "pg";

const APP_ROLE = "mcp_app";
const DEFAULT_ADMIN_URL = "postgres://postgres@127.0.0.1:5432/mcp_guard";

/**
 * Grants mirroring `test/helpers/postgres.ts`: read everywhere in `public`,
 * plus the narrow write surface the Step 6 write path and the Step 7 audit
 * ledger need. Row-level security stays enforced because the role is neither
 * superuser nor owner.
 */
const APP_ROLE_GRANTS = [
  "GRANT USAGE ON SCHEMA public TO mcp_app",
  "GRANT SELECT ON ALL TABLES IN SCHEMA public TO mcp_app",
  "GRANT UPDATE ON projects TO mcp_app",
  "GRANT INSERT, UPDATE ON proposals TO mcp_app",
  "GRANT INSERT ON execution_receipts TO mcp_app",
  "GRANT USAGE ON SCHEMA audit TO mcp_app",
  "GRANT USAGE ON SEQUENCE audit.audit_seq_id TO mcp_app",
  "GRANT INSERT, SELECT ON audit.audit_events TO mcp_app",
];

/** Loads a built module, or explains the missing build step. */
async function loadDist(specifier) {
  try {
    return await import(specifier);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ERR_MODULE_NOT_FOUND"
    ) {
      throw new Error(
        `Built server output is missing (${specifier}). Run: npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server build`,
        { cause: error },
      );
    }
    throw error;
  }
}

/** `CREATE ROLE` is not idempotent; guard it instead of failing on re-runs. */
async function ensureAppRole(pool) {
  await pool.query(`DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
    CREATE ROLE ${APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$`);
}

/**
 * Provisions the local development database: migrations, the restricted
 * application role, and the synthetic demo data. Idempotent.
 *
 * @param {{ adminUrl?: string, note?: (message: string) => void }} options
 * @returns {Promise<{ appRole: string, migrationsApplied: number, tenants: string[] }>}
 */
export async function provisionDatabase(options = {}) {
  const note =
    options.note ?? ((message) => process.stdout.write(`${message}\n`));
  const [{ runMigrations }, seed] = await Promise.all([
    loadDist("../dist/db/migrate.js"),
    loadDist("../dist/db/seed.js"),
  ]);
  const adminUrl =
    options.adminUrl ?? process.env.DATABASE_URL ?? DEFAULT_ADMIN_URL;
  const pool = new Pool({ connectionString: adminUrl });
  try {
    note("Applying migrations...");
    const applied = await runMigrations(pool);
    note(
      applied.length === 0
        ? "Migrations: nothing to apply (schema up to date)."
        : `Migrations applied: ${applied.join(", ")}`,
    );

    note(`Ensuring restricted application role "${APP_ROLE}"...`);
    await ensureAppRole(pool);
    // Grant CONNECT on the actual database; the name is identifier-quoted by
    // the server itself, so no caller input is ever interpolated as SQL.
    const quoted = await pool.query(
      "SELECT format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), $1::text) AS statement",
      [APP_ROLE],
    );
    await pool.query(quoted.rows[0].statement);
    for (const grant of APP_ROLE_GRANTS) {
      await pool.query(grant);
    }

    note("Seeding synthetic demo tenants and projects (idempotent)...");
    await seed.seedDemoData(pool);

    return {
      appRole: APP_ROLE,
      migrationsApplied: applied.length,
      tenants: [seed.DEMO_TENANT_A, seed.DEMO_TENANT_B],
    };
  } finally {
    await pool.end();
  }
}

function fail(message, error) {
  process.stderr.write(
    `${JSON.stringify({
      event: "db_setup_error",
      message,
      name: error instanceof Error ? error.name : "unknown",
    })}\n`,
  );
  process.stderr.write(
    `${message}\nIs the local stack running? Try: docker compose up -d postgres\n`,
  );
  process.exitCode = 1;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  try {
    const result = await provisionDatabase();
    process.stderr.write(
      `${JSON.stringify({
        event: "db_setup",
        database: "configured",
        appRole: result.appRole,
        migrationsApplied: result.migrationsApplied,
        tenants: result.tenants,
      })}\n`,
    );
    process.stdout.write(
      "Database ready. Next: npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server demo\n",
    );
  } catch (error) {
    fail(
      error instanceof Error ? error.message : "Database setup failed",
      error,
    );
  }
}
