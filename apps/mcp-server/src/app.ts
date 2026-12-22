import type { Express, NextFunction, Request, Response } from "express";
import {
  createMcpExpressApp,
  requireBearerAuth,
} from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import {
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
} from "@modelcontextprotocol/server";

import { createAuditSink, type AuditSink } from "./audit/audit.js";
import { createTokenVerifier } from "./auth/verifier.js";
import type { AppConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { buildServer } from "./server.js";

function clientErrorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("status" in error)) {
    return undefined;
  }
  const status = (error as { status?: unknown }).status;
  if (typeof status !== "number" || !Number.isInteger(status)) {
    return undefined;
  }
  return status >= 400 && status < 500 ? status : undefined;
}

export type App = {
  app: Express;
  /** Releases resources held by the app (for example the database pool). */
  close: () => Promise<void>;
};

/** Construction-time overrides. Only used by tests to capture audit events. */
export type AppOptions = {
  auditSink?: AuditSink;
};

export function createApp(config: AppConfig, options: AppOptions = {}): App {
  const app = createMcpExpressApp();
  const verifier = createTokenVerifier(config.auth);
  const resourceUrl = new URL(config.auth.resourceUrl);
  const metadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl);
  const metadataPath = new URL(metadataUrl).pathname;

  // The pool is created once and shared across per-request server instances.
  // When DATABASE_URL is unset it stays undefined and database-backed tools
  // are not registered (fail closed).
  const pool = config.databaseUrl ? createPool(config.databaseUrl) : undefined;
  const auditSink = options.auditSink ?? createAuditSink();

  const handler = createMcpHandler(
    (ctx) =>
      buildServer(ctx.authInfo, config.auth.requiredScope, {
        pool,
        auditSink,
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
      scopes_supported: [config.auth.requiredScope],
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

  app.all("/mcp", (request, response) => {
    void handleMcp(request, response, request.body);
  });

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
    },
  };
}
