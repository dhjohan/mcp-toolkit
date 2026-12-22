import { Pool, type PoolClient } from "pg";

/**
 * Creates a PostgreSQL connection pool for the application role.
 *
 * The pool is lazy: it does not connect until the first query. Callers must
 * `end()` the pool on shutdown so the process can exit cleanly.
 */
export function createPool(databaseUrl: string): Pool {
  return new Pool({
    connectionString: databaseUrl,
    application_name: "mcp-guard",
    max: 5,
  });
}

/**
 * Runs `fn` inside a transaction that is pinned to a single tenant.
 *
 * The transaction-local GUC `app.tenant_id` is set before `fn` runs so the
 * row-level-security policy on tenant tables can evaluate it. This is the
 * only sanctioned way to reach tenant-scoped data: the tenant identifier
 * always comes from the verified principal, never from caller input.
 */
export async function withTenantTransaction<T>(
  pool: Pool,
  tenantId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      tenantId,
    ]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // Roll back best-effort; the original error is what matters and must be
    // propagated, never masked by a cleanup failure.
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
