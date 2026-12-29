import { pathToFileURL } from "node:url";

import type { Pool } from "pg";

import { createPool } from "./pool.js";

/** Fixed, synthetic identifiers so the local demo is deterministic. */
export const DEMO_TENANT_A = "11111111-1111-4111-8111-111111111111";
export const DEMO_TENANT_B = "22222222-2222-4222-8222-222222222222";

/**
 * Fixed demo project ids: the seed is truly idempotent (M6), so re-running it
 * never duplicates rows and every demo run sees the same identifiers.
 */
export const DEMO_PROJECT_ATLAS = "11111111-1111-4111-8111-000000000001";
export const DEMO_PROJECT_BEACON = "11111111-1111-4111-8111-000000000002";
export const DEMO_PROJECT_CASCADE = "22222222-2222-4222-8222-000000000001";

/**
 * Inserts two synthetic tenants and a handful of projects for local demo and
 * manual testing. Idempotent via `ON CONFLICT (id) DO NOTHING` on fixed ids.
 * Never use real data; this exists only to make `docker compose` + migrate +
 * seed runnable.
 */
export async function seedDemoData(pool: Pool): Promise<void> {
  await pool.query(
    `INSERT INTO tenants (id, name) VALUES
       ($1, 'Demo Tenant A'),
       ($2, 'Demo Tenant B')
     ON CONFLICT (id) DO NOTHING`,
    [DEMO_TENANT_A, DEMO_TENANT_B],
  );

  await pool.query(
    `INSERT INTO projects (id, tenant_id, name, status) VALUES
       ($1, $2, 'Atlas', 'active'),
       ($3, $2, 'Beacon', 'archived'),
       ($4, $5, 'Cascade', 'active')
     ON CONFLICT (id) DO NOTHING`,
    [
      DEMO_PROJECT_ATLAS,
      DEMO_TENANT_A,
      DEMO_PROJECT_BEACON,
      DEMO_PROJECT_CASCADE,
      DEMO_TENANT_B,
    ],
  );
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required to seed demo data");
  }
  const pool = createPool(databaseUrl);
  try {
    await seedDemoData(pool);
    process.stderr.write(
      `${JSON.stringify({ event: "seed", tenants: [DEMO_TENANT_A, DEMO_TENANT_B] })}\n`,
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
      `${JSON.stringify({ event: "seed_error", message })}\n`,
    );
    process.exitCode = 1;
  });
}
