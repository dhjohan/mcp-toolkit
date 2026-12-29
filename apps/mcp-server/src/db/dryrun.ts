import type { Pool, PoolClient } from "pg";

export type DryRunTimeouts = {
  /** How long a preview may wait for a row lock. Default 2000 ms. */
  lockTimeoutMs?: number;
  /** How long the whole preview statement set may run. Default 5000 ms. */
  statementTimeoutMs?: number;
};

const DEFAULT_LOCK_TIMEOUT_MS = 2_000;
const DEFAULT_STATEMENT_TIMEOUT_MS = 5_000;

/**
 * Runs `fn` in a tenant-pinned transaction that is **always rolled back**.
 *
 * This is the Phase A preview primitive: `fn` performs the real mutation
 * queries (with `RETURNING`) and the caller records what they would have
 * done, but nothing is ever committed. The transaction-local
 * `app.tenant_id` keeps row-level security in force exactly as it will be at
 * execution time, and `lock_timeout`/`statement_timeout` keep a preview from
 * stalling on locks or runaway statements.
 *
 * Caveat (recorded as an ADR): sequence `nextval` increments are not
 * transactional and do not roll back, so a preview of an insert burns ids.
 */
export async function dryRunInTenantTransaction<T>(
  pool: Pool,
  tenantId: string,
  fn: (client: PoolClient) => Promise<T>,
  timeouts: DryRunTimeouts = {},
): Promise<T> {
  const client = await pool.connect();
  let releaseError: Error | undefined;
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      tenantId,
    ]);
    await client.query("SELECT set_config('lock_timeout', $1, true)", [
      `${timeouts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS}ms`,
    ]);
    await client.query("SELECT set_config('statement_timeout', $1, true)", [
      `${timeouts.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS}ms`,
    ]);
    return await fn(client);
  } finally {
    // Always discard: a preview must have no side effects, whether `fn`
    // succeeded or failed. The original error (if any) propagates. A failed
    // rollback is passed to release so the pool drops the broken connection.
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      releaseError =
        rollbackError instanceof Error
          ? rollbackError
          : new Error("rollback failed");
    }
    client.release(releaseError);
  }
}
