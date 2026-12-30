/**
 * Benchmark harness for MCP Guard (Step 8).
 *
 * Prepares and holds everything the k6 driver in `benchmarks/k6/` needs:
 *
 *   1. Provisions the local database via `provisionDatabase` (the same
 *      migrations, restricted `mcp_app` role, and synthetic seed data as
 *      `db:setup`).
 *   2. Starts the ephemeral in-memory RS256 issuer (fresh keys per run).
 *   3. Boots the built server (dist/) bound to 127.0.0.1 on a fixed port
 *      (default 3000) so the load generator has a stable target URL.
 *   4. Prints one connection block to stdout, then stays alive until
 *      SIGINT/SIGTERM and tears everything down cleanly.
 *
 * Optional environment:
 *   BENCH_ADMIN_DATABASE_URL  privileged connection for provisioning
 *                             (default postgres://postgres@127.0.0.1:5432/mcp_guard)
 *   BENCH_DATABASE_URL        application connection for the server
 *                             (default postgres://mcp_app@127.0.0.1:5432/mcp_guard)
 *   BENCH_PORT                server port (default 3000)
 *   BENCH_TOKEN_TTL_SECONDS   access-token lifetime (default 1800)
 *   VALKEY_URL                when set, the server enforces the Valkey
 *                             rate-limit fence (guarded runs); capacity is
 *                             RATE_LIMIT_MAX (default 50000) per
 *                             RATE_LIMIT_WINDOW_SECONDS (default 60)
 *
 * The printed access token is an ephemeral credential for a loopback-only
 * server over synthetic data; it expires with BENCH_TOKEN_TTL_SECONDS and the
 * signing key dies with this process. It is printed to stdout only as the
 * handoff to the load generator and never written to a file or to the stderr
 * event log.
 *
 * Usage (build first):
 *   npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server bench:harness
 */

import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

import { provisionDatabase } from "./db-setup.mjs";
import { startIssuer } from "./local-issuer.mjs";

const DEFAULT_ADMIN_URL = "postgres://postgres@127.0.0.1:5432/mcp_guard";
const DEFAULT_APP_URL = "postgres://mcp_app@127.0.0.1:5432/mcp_guard";

const note = (message) => process.stdout.write(`${message}\n`);
const event = (payload) => process.stderr.write(`${JSON.stringify(payload)}\n`);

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

function fail(message, error) {
  process.stderr.write(
    `${JSON.stringify({
      event: "bench_harness_error",
      message,
      name: error instanceof Error ? error.name : "unknown",
    })}\n`,
  );
  process.exitCode = 1;
}

async function main() {
  const { createApp } = await loadDist("../dist/app.js");
  const seed = await loadDist("../dist/db/seed.js");

  const adminUrl = process.env.BENCH_ADMIN_DATABASE_URL ?? DEFAULT_ADMIN_URL;
  const appUrl = process.env.BENCH_DATABASE_URL ?? DEFAULT_APP_URL;
  const port = Number(process.env.BENCH_PORT ?? "3000");
  const tokenTtlSeconds = Number(process.env.BENCH_TOKEN_TTL_SECONDS ?? "1800");
  const valkeyUrl = process.env.VALKEY_URL;
  const rateLimitMax = Number(process.env.RATE_LIMIT_MAX ?? "50000");
  const rateLimitWindowSeconds = Number(
    process.env.RATE_LIMIT_WINDOW_SECONDS ?? "60",
  );

  await provisionDatabase({ adminUrl, note });

  const issuer = await startIssuer({ tokenTtlSeconds });
  let closeApp = async () => {};
  try {
    const resourceUrl = `http://127.0.0.1:${port}/mcp`;
    const { app, close } = createApp({
      host: "127.0.0.1",
      port,
      responseMode: "json",
      auth: {
        issuer: issuer.issuer,
        jwksUri: issuer.jwksUri,
        resourceUrl,
        tenantClaim: "tenant_id",
        requiredScope: "mcp:read",
      },
      databaseUrl: appUrl,
      dbPool: {
        max: 10,
        connectionTimeoutMillis: 5_000,
        idleTimeoutMillis: 30_000,
      },
      auditVerifyCacheMs: 0,
      // Per-process ephemeral key: fine for a single-process benchmark run.
      approval: {
        hmacSecret: randomBytes(32).toString("hex"),
        ttlSeconds: 300,
      },
      ...(valkeyUrl
        ? {
            rateLimit: {
              url: valkeyUrl,
              capacity: rateLimitMax,
              windowMs: rateLimitWindowSeconds * 1000,
            },
          }
        : {}),
    });
    const server = app.listen(port, "127.0.0.1");
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.once("listening", resolve);
    });
    closeApp = async () => {
      server.closeIdleConnections();
      await new Promise((resolve) => server.close(resolve));
      await close();
    };

    // The driver token: read scope (`mcp:read`, issuer default) covers both
    // k6 scenarios (`tools/list` and `get_server_status`); the tenant is the
    // seeded demo tenant A. Ephemeral, see the header comment.
    const token = await issuer.sign(
      { sub: "bench-driver", tenant_id: seed.DEMO_TENANT_A },
      resourceUrl,
    );

    note("");
    note("MCP Guard benchmark harness is up.");
    note(
      valkeyUrl
        ? `Rate-limit fence: ON (capacity ${rateLimitMax} / ${rateLimitWindowSeconds}s)`
        : "Rate-limit fence: OFF (set VALKEY_URL for guarded runs)",
    );
    note("");
    // The connection block is the handoff to benchmarks/k6/mcp-bench.js.
    note(
      JSON.stringify({
        baseUrl: `http://127.0.0.1:${port}`,
        resourceUrl,
        issuer: issuer.issuer,
        token,
        tokenTtlSeconds,
      }),
    );
    note("");
    note("Press Ctrl+C to tear the harness down.");
    event({
      event: "bench_harness_ready",
      port,
      rateLimitFence: valkeyUrl ? "on" : "off",
      tokenTtlSeconds,
    });
  } catch (error) {
    await closeApp();
    await issuer.close();
    throw error;
  }

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    event({ event: "bench_harness_shutdown", signal });
    const forceExit = setTimeout(() => {
      process.exit(1);
    }, 10_000);
    forceExit.unref();
    void closeApp()
      .then(() => issuer.close())
      .then(
        () => {
          process.exit(0);
        },
        (error) => {
          fail(
            error instanceof Error ? error.message : "shutdown failed",
            error,
          );
          process.exit(1);
        },
      );
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  try {
    await main();
  } catch (error) {
    fail(
      error instanceof Error ? error.message : "Benchmark harness failed",
      error,
    );
  }
}
