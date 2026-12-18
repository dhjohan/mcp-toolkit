import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

export const SERVER_NAME = "mcp-guard";
export const SERVER_VERSION = "0.0.0";
export const MCP_PROTOCOL_VERSION = "2026-07-28";

const statusOutputSchema = z.object({
  status: z.literal("ok"),
  service: z.literal(SERVER_NAME),
  protocol: z.literal(MCP_PROTOCOL_VERSION),
});

export function buildServer(): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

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
