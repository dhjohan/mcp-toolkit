import { Pool, type PoolClient } from "pg";

export type PoolOptions = {
  max?: number;
  connectionTimeoutMillis?: number;
  idleTimeoutMillis?: number;
};

/**
 * Creates a PostgreSQL connection pool for the application role.
 *
 * The pool is lazy: it does not connect until the first query. Callers must
 * `end()` the pool on shutdown so the process can exit cleanly.
 */
export function createPool(
  databaseUrl: string,
  options: PoolOptions = {},
): Pool {
  const pool = new Pool({
    connectionString: databaseUrl,
    application_name: "mcp-guard",
    max: options.max ?? 5,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5_000,
    idleTimeoutMillis: options.idleTimeoutMillis ?? 30_000,
  });
  // Without an error listener, an idle client disconnect crashes Node.
  // Emit metadata only — never connection strings or query parameters.
  pool.on("error", (error) => {
    process.stderr.write(
      `${JSON.stringify({
        event: "db_pool_error",
        code: (error as { code?: string }).code ?? "unknown",
        name: error.name,
      })}\n`,
    );
  });
  return pool;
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
  let releaseError: Error | undefined;
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      tenantId,
    ]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // Roll back; the original error is what matters and must be propagated,
    // never masked by a cleanup failure. Track a failed rollback so the pool
    // discards the broken connection instead of returning it to circulation.
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      releaseError =
        rollbackError instanceof Error
          ? rollbackError
          : new Error("rollback failed");
    }
    throw error;
  } finally {
    client.release(releaseError);
  }
}
