import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { Pool } from "pg";

import { createPool } from "./pool.js";

/**
 * Directory of numbered `.sql` migration files, resolved relative to this
 * module so it works from both `src/` (tests) and `dist/` (built CLI).
 */
const MIGRATIONS_DIR = resolve(import.meta.dirname, "../../migrations");

/** Stable advisory-lock key so concurrent migrators serialize. */
const MIGRATION_LOCK_KEY = 720_456;

const TRACKING_TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version text PRIMARY KEY,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
)`;

/**
 * Applies every pending migration in `MIGRATIONS_DIR`, in filename order.
 *
 * Each migration runs inside its own transaction and is recorded in
 * `schema_migrations` with a SHA-256 checksum. An already-applied migration
 * whose file has changed is refused rather than silently re-run. A session
 * advisory lock serializes concurrent migrators. Idempotent: re-running
 * applies nothing and returns an empty list.
 */
export async function runMigrations(pool: Pool): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  let releaseError: Error | undefined;
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    try {
      await client.query(TRACKING_TABLE);

      const files = (await readdir(MIGRATIONS_DIR))
        .filter((name) => name.endsWith(".sql"))
        .sort();

      for (const file of files) {
        const version = file.replace(/\.sql$/u, "");
        const sql = await readFile(resolve(MIGRATIONS_DIR, file), "utf8");
        const checksum = createHash("sha256").update(sql).digest("hex");

        const existing = await client.query<{ checksum: string }>(
          "SELECT checksum FROM schema_migrations WHERE version = $1",
          [version],
        );
        const appliedRow = existing.rows[0];
        if (appliedRow) {
          if (appliedRow.checksum !== checksum) {
            throw new Error(
              `Migration ${version} changed after it was applied; refusing to run a drifted migration`,
            );
          }
          continue;
        }

        await client.query("BEGIN");
        try {
          await client.query(sql);
          await client.query(
            "INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)",
            [version, checksum],
          );
          await client.query("COMMIT");
          applied.push(version);
        } catch (error) {
          // A failed rollback means the socket is likely dead: track it so
          // the pool discards the client instead of returning it.
          try {
            await client.query("ROLLBACK");
          } catch (rollbackError) {
            releaseError =
              rollbackError instanceof Error
                ? rollbackError
                : new Error("rollback failed");
          }
          throw error;
        }
      }
    } finally {
      await client
        .query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY])
        .catch((unlockError: unknown) => {
          // Best-effort unlock; an unlock failure still marks the connection
          // as unsafe to reuse and must not mask the original error.
          releaseError =
            unlockError instanceof Error
              ? unlockError
              : new Error("advisory unlock failed");
        });
    }
  } catch (error) {
    // A connection loss before the rollback/unlock path (for example while
    // taking the advisory lock) also requires discarding the client.
    if (releaseError === undefined && isConnectionLoss(error)) {
      releaseError =
        error instanceof Error ? error : new Error("connection lost");
    }
    throw error;
  } finally {
    client.release(releaseError);
  }
  return applied;
}

/** True when a pg failure indicates the underlying connection is gone. */
function isConnectionLoss(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  if (
    typeof code === "string" &&
    (code.startsWith("08") ||
      ["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT"].includes(code))
  ) {
    return true;
  }
  return /connection (terminated|ended|closed|lost)/iu.test(error.message);
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required to run migrations");
  }
  const pool = createPool(databaseUrl);
  try {
    const applied = await runMigrations(pool);
    process.stderr.write(
      `${JSON.stringify({ event: "migrations", applied })}\n`,
    );
  } finally {
    await pool.end();
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "unknown error";
    process.stderr.write(
      `${JSON.stringify({ event: "migration_error", message })}\n`,
    );
    process.exitCode = 1;
  });
}
