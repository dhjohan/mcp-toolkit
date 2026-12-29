import type { Express, NextFunction, Request, Response } from "express";
import {
  createMcpExpressApp,
  requireBearerAuth,
} from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import {
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  localhostAllowedOrigins,
} from "@modelcontextprotocol/server";

import { createApprovalRouter } from "./approval/routes.js";
import { createApprovalStateCodec } from "./approval/state.js";
import { createAuditSink, type AuditSink } from "./audit/audit.js";
import { createAuditRouter } from "./audit/routes.js";
import { createConsoleRouter } from "./console/console.js";
import { createScopeGate } from "./auth/scope-gate.js";
import { supportedScopes, toolScopes } from "./auth/scopes.js";
import { createTokenVerifier } from "./auth/verifier.js";
import type { AppConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { clientErrorStatus, restErrorHandler } from "./http/rest-errors.js";
import type { RateLimiter } from "./ratelimit/limiter.js";
import { createRateLimitGate } from "./ratelimit/gate.js";
import {
  createRedisRateLimiter,
  type RateLimiterBackend,
} from "./ratelimit/redis.js";
import { buildServer } from "./server.js";

function noStoreHeaders(
  _request: Request,
  response: Response,
  next: NextFunction,
): void {
  response.set("Cache-Control", "no-store");
  response.set("X-Content-Type-Options", "nosniff");
  next();
}

export type App = {
  app: Express;
  /** Releases resources held by the app (for example the database pool). */
  close: () => Promise<void>;
};

/**
 * Construction-time overrides. Used by tests to capture audit events and to
 * inject a rate limiter backed by an in-memory store.
 */
export type AppOptions = {
  auditSink?: AuditSink;
  rateLimiter?: RateLimiter;
};

export function createApp(config: AppConfig, options: AppOptions = {}): App {
  const approvalBaseUrl =
    config.approval.baseUrl ??
    new URL("/approve/", config.auth.resourceUrl).toString();
  // The Origin allowed on browser-sent approval POSTs is the origin of the
  // deployment's approval base URL (browsers send the scheme + host of where
  // the page lives, not the resource endpoint): when APPROVAL_BASE_URL is
  // configured it may be a different origin, and it takes precedence.
  const approvalOrigin = new URL(approvalBaseUrl).origin;
  // The SDK's default localhost Origin validation would reject a browser POST
  // from the configured approval origin before the approval router can run.
  // Allow its hostname alongside the localhost-class defaults; the approval
  // router still enforces an exact origin match for POST /approve.
  const allowedOriginHostnames = [
    ...new Set([
      ...localhostAllowedOrigins(),
      new URL(approvalBaseUrl).hostname,
    ]),
  ];
  const app = createMcpExpressApp({ allowedOrigins: allowedOriginHostnames });
  app.disable("x-powered-by");
  const verifier = createTokenVerifier(config.auth);
  const resourceUrl = new URL(config.auth.resourceUrl);
  const metadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl);
  const metadataPath = new URL(metadataUrl).pathname;

  // The pool is created once and shared across per-request server instances.
  // When DATABASE_URL is unset it stays undefined and database-backed tools
  // are not registered (fail closed).
  const pool = config.databaseUrl
    ? createPool(config.databaseUrl, config.dbPool)
    : undefined;
  const auditSink = options.auditSink ?? createAuditSink();

  // Rate limiting is enforced only when VALKEY_URL is configured (or a test
  // injects a limiter). A test-provided limiter wins and is not owned here.
  const rateLimiterBackend: RateLimiterBackend | undefined =
    options.rateLimiter === undefined && config.rateLimit
      ? createRedisRateLimiter(config.rateLimit)
      : undefined;
  const rateLimiter = options.rateLimiter ?? rateLimiterBackend?.limiter;

  // One requestState codec per app: the tool mints with it and the McpServer
  // seam verifies echoed state with it, so both must share the same key.
  const approvalCodec = createApprovalStateCodec({
    secret: config.approval.hmacSecret,
    ttlSeconds: config.approval.ttlSeconds,
  });
  const handler = createMcpHandler(
    (ctx) =>
      buildServer(ctx.authInfo, config.auth.requiredScope, {
        pool,
        auditSink,
        approvalCodec,
        approvalBaseUrl,
        era: ctx.era,
      }),
    {
      responseMode: config.responseMode,
      // Serve 2025-era requests statelessly, one fresh instance per request.
      // No session IDs are minted and legacy GET/DELETE are answered with 405.
      legacy: "stateless",
    },
  );
  const handleMcp = toNodeHandler(handler);

  // Unauthenticated operational health check. It carries no MCP semantics and
  // exposes nothing beyond a fixed "ok".
  app.get("/healthz", (_request, response) => {
    response.status(200).json({ status: "ok" });
  });

  // RFC 9728 Protected Resource Metadata. Public so clients can discover the
  // authorization server from a 401 challenge. Built directly from config
  // rather than through the SDK metadata router, which requires a full
  // RFC 8414 authorization-server document this resource server does not host.
  app.get(metadataPath, (_request, response) => {
    response.status(200).json({
      resource: config.auth.resourceUrl,
      authorization_servers: [config.auth.issuer],
      scopes_supported: supportedScopes(config.auth.requiredScope),
      resource_name: "MCP Guard",
    });
  });

  // OAuth 2.1 resource-server enforcement on the MCP endpoint. A missing,
  // invalid, expired, or wrong-audience token is rejected here, before any
  // MCP request is dispatched.
  app.use(
    "/mcp",
    requireBearerAuth({
      verifier,
      expectedResource: resourceUrl,
      resourceMetadataUrl: metadataUrl,
    }),
  );

  // Rate limiting (Step 5b): consumes one token per authenticated POST. Runs
  // after the bearer wall so the bucket key is built from verified claims
  // only; an undefined limiter (VALKEY_URL unset) disables the gate.
  app.use(
    "/mcp",
    createRateLimitGate({ limiter: rateLimiter, auditSink, pool }),
  );

  // Invocation-time authorization: a valid token may still lack the scope a
  // specific tool needs. Answers 403 insufficient_scope before dispatch; the
  // same table drives discovery filtering in buildServer.
  app.use(
    "/mcp",
    createScopeGate({
      toolScopes: toolScopes(config.auth.requiredScope),
      resourceMetadataUrl: metadataUrl,
    }),
  );

  app.all("/mcp", (request, response) => {
    void handleMcp(request, response, request.body);
  });

  // Approval endpoint (Step 6) and audit read API (Step 7). Both require the
  // same bearer wall as /mcp and a database; without DATABASE_URL neither is
  // mounted at all.
  if (pool) {
    // REST endpoints never cache sensitive approval/audit responses and never
    // let a browser sniff their declared content types. Mounted before the
    // bearer wall so 401/403 answers carry the headers too.
    app.use("/approve", noStoreHeaders);
    app.use("/api/audit", noStoreHeaders);

    app.use(
      "/approve",
      requireBearerAuth({
        verifier,
        expectedResource: resourceUrl,
        resourceMetadataUrl: metadataUrl,
      }),
    );
    app.use(
      "/approve",
      createRateLimitGate({
        limiter: rateLimiter,
        auditSink,
        pool,
        methods: ["GET", "POST"],
        responseFormat: "rest",
      }),
    );
    app.use(
      "/approve",
      createApprovalRouter({
        pool,
        auditSink,
        resourceMetadataUrl: metadataUrl,
        allowedOrigin: approvalOrigin,
      }),
    );
    // Catches body-parser errors (raised before the router) as well as any
    // error bubbling out of the router, keeping REST error bodies REST-shaped.
    app.use("/approve", restErrorHandler);

    app.use(
      "/api/audit",
      requireBearerAuth({
        verifier,
        expectedResource: resourceUrl,
        resourceMetadataUrl: metadataUrl,
      }),
    );
    app.use(
      "/api/audit",
      createRateLimitGate({
        limiter: rateLimiter,
        auditSink,
        pool,
        methods: ["GET"],
        responseFormat: "rest",
      }),
    );
    app.use(
      "/api/audit",
      createAuditRouter({
        pool,
        resourceMetadataUrl: metadataUrl,
        verifyCacheTtlMs: config.auditVerifyCacheMs,
      }),
    );
    app.use("/api/audit", restErrorHandler);
    // Audit console (Step 7): public static page with no secrets; every API
    // call it makes is authenticated by the visitor's own bearer token.
    // Mounted only with a database because the ledger API needs one.
    app.use("/console", createConsoleRouter());
  }

  // Malformed request bodies (e.g. invalid JSON rejected by the body parser)
  // surface here. Answer with a JSON-RPC parse error and never leak
  // internals such as stack traces or absolute paths.
  app.use(
    (
      error: unknown,
      _request: Request,
      response: Response,
      next: NextFunction,
    ) => {
      if (response.headersSent) {
        next(error);
        return;
      }
      const status = clientErrorStatus(error);
      if (status === 400) {
        response.status(400).json({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32700,
            message: "Parse error: request body is not valid JSON",
          },
        });
        return;
      }
      if (status !== undefined) {
        response.status(status).json({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid request" },
        });
        return;
      }
      response.status(500).json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message: "Internal error" },
      });
    },
  );

  return {
    app,
    close: async () => {
      if (pool) {
        await pool.end();
      }
      if (rateLimiterBackend) {
        await rateLimiterBackend.close();
      }
    },
  };
}
