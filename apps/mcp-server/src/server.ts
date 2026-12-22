import { randomBytes } from "node:crypto";

import type { AuthInfo } from "@modelcontextprotocol/server";
import { McpServer } from "@modelcontextprotocol/server";
import type { Pool } from "pg";
import * as z from "zod/v4";

import {
  emitToolAudit,
  type AuditOutcome,
  type AuditSink,
} from "./audit/audit.js";
import {
  hasScope,
  tenantFromPrincipal,
  userIdFromPrincipal,
} from "./auth/principal.js";
import { MCP_WRITE_SCOPE } from "./auth/scopes.js";
import { canonicalArgsHash } from "./canonical/jcs.js";
import { dryRunInTenantTransaction } from "./db/dryrun.js";
import { withTenantTransaction } from "./db/pool.js";
import { createProposal } from "./db/proposals.js";
import {
  listProjects,
  listProjectsInputSchema,
  updateProjectStatus,
  updateProjectStatusInputSchema,
  type ListProjectsOutput,
  type ProjectPreviewRow,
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

const projectPreviewSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
});

const proposalOutputSchema = z.object({
  status: z.literal("APPROVAL_REQUIRED"),
  proposalId: z.string(),
  expiresAt: z.string(),
  preview: z.object({
    before: projectPreviewSchema.nullable(),
    after: projectPreviewSchema.nullable(),
    affectedRows: z.number().int(),
  }),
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

/**
 * Frames the free-text columns of a preview row as untrusted data, exactly
 * like `list_projects` does for its output. `id` is opaque and left as-is.
 */
function frameProjectRow(
  row: ProjectPreviewRow | null,
): ProjectPreviewRow | null {
  if (!row) {
    return null;
  }
  return {
    ...row,
    name: frameUntrustedData(row.name),
    status: frameUntrustedData(row.status),
  };
}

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
 * Tools are registered only when the verified caller holds the scope that
 * tool requires (read tools: the configured read scope; the write-path tool:
 * `mcp:write`). This is the discovery/filtering checkpoint: an unauthorized
 * caller never sees the tool in `tools/list`. The invocation checkpoint is
 * the scope gate in `app.ts`, which answers an under-scoped `tools/call`
 * with `403 insufficient_scope` using the same scope table.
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

  if (hasScope(authInfo, requiredScope)) {
    server.registerTool(
      "get_server_status",
      {
        title: "Get server status",
        description:
          "Return a non-sensitive health summary for this MCP server.",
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
  }

  // Database-backed tools are registered only when a pool is configured. With
  // no DATABASE_URL the tool is absent from discovery and cannot be invoked
  // (fail closed), independent of the scope gates.
  if (deps.pool) {
    const pool = deps.pool;
    if (hasScope(authInfo, requiredScope)) {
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

    if (hasScope(authInfo, MCP_WRITE_SCOPE)) {
      server.registerTool(
        "update_project_status",
        {
          title: "Update project status",
          description:
            "Preview a project status change and create an approval proposal. Never modifies data: the change is only applied after an approver accepts the proposal.",
          inputSchema: updateProjectStatusInputSchema,
          outputSchema: proposalOutputSchema,
          annotations: {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
          },
        },
        async (args) => {
          const audit = auditContext(authInfo, "update_project_status");
          let outcome: AuditOutcome = "error";
          try {
            // Phase A: the real queries inside a transaction that is always
            // rolled back, so the preview is exact but has no side effects.
            const preview = await dryRunInTenantTransaction(
              pool,
              audit.tenantId,
              (client) => updateProjectStatus(client, audit.tenantId, args),
            );
            if (preview.affectedRows === 0) {
              throw new Error("Project not found for this tenant");
            }

            // Persist the proposal only after the preview is discarded. The
            // hash binds tenant, tool, and arguments; the nonce is one-time.
            const proposal = await withTenantTransaction(
              pool,
              audit.tenantId,
              (client) =>
                createProposal(client, {
                  tenantId: audit.tenantId,
                  requesterUserId: userIdFromPrincipal(authInfo),
                  requesterClientId: authInfo?.clientId ?? "unknown",
                  toolName: "update_project_status",
                  canonicalArgsHash: canonicalArgsHash({
                    tenantId: audit.tenantId,
                    toolName: "update_project_status",
                    args,
                  }),
                  args,
                  beforePreview: preview.before,
                  afterPreview: preview.after,
                  affectedRows: preview.affectedRows,
                  nonce: randomBytes(16).toString("hex"),
                }),
            );

            const structuredContent = redactStructured(
              sanitizeStructured({
                status: "APPROVAL_REQUIRED" as const,
                proposalId: proposal.id,
                expiresAt: proposal.expiresAt.toISOString(),
                preview: {
                  before: frameProjectRow(preview.before),
                  after: frameProjectRow(preview.after),
                  affectedRows: preview.affectedRows,
                },
              }),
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
  }

  return server;
}
