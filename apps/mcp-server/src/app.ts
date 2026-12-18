import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";

import type { AppConfig } from "./config.js";
import { buildServer } from "./server.js";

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

  return app;
}
