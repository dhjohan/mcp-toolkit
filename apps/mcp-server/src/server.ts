import type { AuthInfo } from "@modelcontextprotocol/server";
import { McpServer } from "@modelcontextprotocol/server";
import type { Pool } from "pg";
import * as z from "zod/v4";

import {
  emitToolAudit,
  type AuditOutcome,
  type AuditSink,
} from "./audit/audit.js";
import { hasScope, tenantFromPrincipal } from "./auth/principal.js";
import { withTenantTransaction } from "./db/pool.js";
import {
  listProjects,
  listProjectsInputSchema,
  type ListProjectsOutput,
} from "./db/projects.js";
import { newCorrelationId } from "./observability/correlation.js";
import { redactStructured } from "./redact/redact.js";
import {
  frameUntrustedData,
  sanitizeStructured,
} from "./security/untrusted.js";

export const SERVER_NAME = "mcp-guard";
export const SERVER_VERSION = "0.0.0";
export const MCP_PROTOCOL_VERSION = "2026-07-28";

const statusOutputSchema = z.object({
  status: z.literal("ok"),
  service: z.literal(SERVER_NAME),
  protocol: z.literal(MCP_PROTOCOL_VERSION),
});

const listProjectsOutputSchema = z.object({
  projects: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      status: z.string(),
      createdAt: z.string(),
    }),
  ),
  nextCursor: z.string().optional(),
});

/** Per-request services a tool may need. Absent means the feature is off. */
export type ServerDependencies = {
  /** PostgreSQL pool for tenant-scoped tools; undefined when not configured. */
  pool?: Pool;
  /**
   * Audit sink for tool-invocation events. Production always supplies one;
   * when absent (tests only) audit emission is skipped.
   */
  auditSink?: AuditSink;
};

/** Builds the audit actor/tenant context from the verified principal. */
function auditContext(
  authInfo: AuthInfo | undefined,
  tool: string,
): { correlationId: string; tenantId: string; actor: string; tool: string } {
  return {
    correlationId: newCorrelationId(),
    tenantId: tenantFromPrincipal(authInfo),
    actor: authInfo?.clientId ?? "unknown",
    tool,
  };
}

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
 * (`authInfo.tenantId`). Tenant-scoped tools read it only through
 * `tenantFromPrincipal`, never from arguments.
 */
export function buildServer(
  authInfo: AuthInfo | undefined,
  requiredScope: string,
  deps: ServerDependencies = {},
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
      const audit = auditContext(authInfo, "get_server_status");
      let outcome: AuditOutcome = "error";
      try {
        const structuredContent = redactStructured({
          status: "ok" as const,
          service: SERVER_NAME,
          protocol: MCP_PROTOCOL_VERSION,
        });
        outcome = "ok";
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(structuredContent),
            },
          ],
          structuredContent,
        };
      } finally {
        await emitToolAudit(deps.auditSink, { ...audit, outcome });
      }
    },
  );

  // Database-backed tools are registered only when a pool is configured. With
  // no DATABASE_URL the tool is absent from discovery and cannot be invoked
  // (fail closed), independent of the scope gate above.
  if (deps.pool) {
    const pool = deps.pool;
    server.registerTool(
      "list_projects",
      {
        title: "List projects",
        description:
          "List read-only project records scoped to the authenticated tenant.",
        inputSchema: listProjectsInputSchema,
        outputSchema: listProjectsOutputSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      async (args) => {
        const audit = auditContext(authInfo, "list_projects");
        let outcome: AuditOutcome = "error";
        try {
          const raw: ListProjectsOutput = await withTenantTransaction(
            pool,
            audit.tenantId,
            (client) => listProjects(client, audit.tenantId, args),
          );
          // Free text from the database is untrusted model input: frame it,
          // strip invisible format controls from every string, and only then
          // redact. `nextCursor` is base64url, so stripping is a no-op and it
          // is never framed (it must round-trip byte-for-byte).
          const framed: ListProjectsOutput = {
            ...raw,
            projects: raw.projects.map((project) => ({
              ...project,
              name: frameUntrustedData(project.name),
              status: frameUntrustedData(project.status),
            })),
          };
          const structuredContent = redactStructured(
            sanitizeStructured(framed),
          );
          outcome = "ok";
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(structuredContent),
              },
            ],
            structuredContent,
          };
        } finally {
          await emitToolAudit(deps.auditSink, { ...audit, outcome });
        }
      },
    );
  }

  return server;
}
