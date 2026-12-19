import type { AuthInfo } from "@modelcontextprotocol/server";
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import { hasScope } from "./auth/principal.js";

export const SERVER_NAME = "mcp-guard";
export const SERVER_VERSION = "0.0.0";
export const MCP_PROTOCOL_VERSION = "2026-07-28";

const statusOutputSchema = z.object({
  status: z.literal("ok"),
  service: z.literal(SERVER_NAME),
  protocol: z.literal(MCP_PROTOCOL_VERSION),
});

/**
 * Builds a fresh MCP server instance for one request.
 *
 * Tools are registered only when the verified caller holds the required
 * scope. This enforces authorization at both checkpoints required by the
 * project invariants:
 *
 * - Discovery/filtering time: an unauthorized caller never sees the tool in
 *   `tools/list`.
 * - Invocation time: an unauthorized caller cannot invoke the tool because it
 *   is not registered for their instance.
 *
 * The tenant identity is carried on the verified principal
 * (`authInfo.tenantId`) and is available here for future tenant-scoped tools;
 * the read-only status tool does not partition by tenant yet.
 */
export function buildServer(
  authInfo: AuthInfo | undefined,
  requiredScope: string,
): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  if (!hasScope(authInfo, requiredScope)) {
    return server;
  }

  server.registerTool(
    "get_server_status",
    {
      title: "Get server status",
      description: "Return a non-sensitive health summary for this MCP server.",
      inputSchema: z.object({}).strict(),
      outputSchema: statusOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const structuredContent = {
        status: "ok" as const,
        service: SERVER_NAME,
        protocol: MCP_PROTOCOL_VERSION,
      };

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(structuredContent),
          },
        ],
        structuredContent,
      };
    },
  );

  return server;
}
