import type { NextFunction, Request, Response } from "express";
import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";

import type { AppConfig } from "./config.js";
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

export function createApp(config: AppConfig) {
  const app = createMcpExpressApp();
  const handler = createMcpHandler(() => buildServer(), {
    responseMode: config.responseMode,
    // Serve 2025-era requests statelessly, one fresh instance per request.
    // No session IDs are minted and legacy GET/DELETE are answered with 405.
    legacy: "stateless",
  });
  const handleMcp = toNodeHandler(handler);

  app.get("/healthz", (_request, response) => {
    response.status(200).json({ status: "ok" });
  });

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

  return app;
}
