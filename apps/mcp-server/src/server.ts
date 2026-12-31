import { randomBytes } from "node:crypto";

import type { AuthInfo } from "@modelcontextprotocol/server";
import { inputRequired, McpServer } from "@modelcontextprotocol/server";
import type { Pool } from "pg";
import * as z from "zod/v4";

import { executeProjectStatusChange } from "./approval/execution.js";
import type {
  ApprovalRequestState,
  ApprovalStateCodec,
} from "./approval/state.js";
import {
  emitToolAudit,
  type AuditOutcome,
  type AuditSink,
} from "./audit/audit.js";
import { appendAuditEvent } from "./audit/ledger.js";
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
  InvalidCursorError,
  listProjects,
  listProjectsInputSchema,
  updateProjectStatus,
  updateProjectStatusInputSchema,
  type ListProjectsOutput,
  type ProjectPreviewRow,
} from "./db/projects.js";
import { newCorrelationId } from "./observability/correlation.js";
import {
  redactStructured,
  redactStructuredCounted,
  redactText,
} from "./redact/redact.js";
import {
  frameUntrustedData,
  sanitizeStructured,
  stripDangerousFormatCharacters,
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
  // Monotonic row version: the TOCTOU re-check compares it, so a row edited
  // back to its approved shape (ABA) still aborts as STALE.
  rowVersion: z.number().int().min(1),
});

const proposalOutputSchema = z.object({
  status: z.literal("APPROVAL_REQUIRED"),
  proposalId: z.string(),
  expiresAt: z.string(),
  /** Out-of-band URL where an approver decides on the proposal. */
  approvalUrl: z.string(),
  preview: z.object({
    before: projectPreviewSchema.nullable(),
    after: projectPreviewSchema.nullable(),
    affectedRows: z.number().int(),
  }),
});

const approvalDecisionOutputSchema = z.object({
  status: z.enum([
    "PENDING",
    "APPROVED",
    "REJECTED",
    "EXPIRED",
    "EXECUTED",
    "STALE",
  ]),
  proposalId: z.string(),
  message: z.string(),
  /** Present when the change was applied: the resulting row. */
  project: projectPreviewSchema.nullable().optional(),
});

const updateProjectStatusOutputSchema = z.union([
  proposalOutputSchema,
  approvalDecisionOutputSchema,
]);

/** Per-request services a tool may need. Absent means the feature is off. */
export type ServerDependencies = {
  /** PostgreSQL pool for tenant-scoped tools; undefined when not configured. */
  pool?: Pool;
  /**
   * Audit sink for tool-invocation events. Production always supplies one;
   * when absent (tests only) audit emission is skipped.
   */
  auditSink?: AuditSink;
  /** HMAC codec sealing the MRTR `requestState` for the approval round. */
  approvalCodec?: ApprovalStateCodec;
  /** Public base URL of the approval endpoint. */
  approvalBaseUrl?: string;
  /** Protocol era of the instance; legacy clients cannot do MRTR. */
  era?: "legacy" | "modern";
};

/**
 * Pipeline for untrusted DB free text: strip -> redact -> frame.
 *
 * Deliberately local to the server (kept out of `untrusted.ts`, which stays a
 * dependency-free module): it composes the strip from `untrusted.ts` with the
 * redaction from `redact.ts`, then frames the result.
 */
function hardenUntrustedField(value: string): string {
  return frameUntrustedData(redactText(stripDangerousFormatCharacters(value)));
}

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
    name: hardenUntrustedField(row.name),
    status: hardenUntrustedField(row.status),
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

/** Error carrying a fixed, client-safe message intended for MCP tool callers. */
class ToolUserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolUserError";
  }
}

/**
 * Re-throws safe, intentional tool errors unchanged and masks unexpected
 * internal errors (e.g. PostgreSQL lock/statement timeouts or connection
 * loss) behind a fixed message, so raw driver text (codes, table or
 * constraint names) never reaches the caller. Only typed metadata is written
 * to stderr — never the error message itself.
 */
function sanitizeToolError(tool: string, error: unknown): never {
  if (error instanceof ToolUserError || error instanceof InvalidCursorError) {
    throw error;
  }
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : "unknown";
  const name = error instanceof Error ? error.name : "unknown";
  process.stderr.write(
    `${JSON.stringify({ event: "tool_error", tool, code, name })}\n`,
  );
  throw new Error("Operation failed; please try again");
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
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    // Echoed requestState is attacker-controlled on re-entry; the seam runs
    // this verifier before the handler and hands it the decoded payload.
    deps.approvalCodec
      ? { requestState: { verify: deps.approvalCodec.verify } }
      : undefined,
  );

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
        const startedAt = Date.now();
        let outcome: AuditOutcome = "error";
        try {
          const structuredContent = redactStructured({
            status: "ok" as const,
            service: SERVER_NAME,
            protocol: MCP_PROTOCOL_VERSION,
          });
          // Durable audit row (Step 7). With a database configured the call
          // fails closed if the ledger write fails; without one there is no
          // ledger and the stderr sink remains the only audit trail.
          if (deps.pool) {
            await withTenantTransaction(deps.pool, audit.tenantId, (client) =>
              appendAuditEvent(client, {
                tenantId: audit.tenantId,
                actorUserId: userIdFromPrincipal(authInfo),
                clientId: authInfo?.clientId ?? "unknown",
                toolName: "get_server_status",
                sanitizedArgs: {},
                policyDecision: "allowed",
                redactedCount: 0,
                latencyMs: Date.now() - startedAt,
              }),
            );
          }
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
        } catch (error) {
          sanitizeToolError("get_server_status", error);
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
          const startedAt = Date.now();
          let outcome: AuditOutcome = "error";
          try {
            const raw: ListProjectsOutput = await withTenantTransaction(
              pool,
              audit.tenantId,
              async (client) => {
                const result = await listProjects(client, audit.tenantId, args);
                // The durable audit row shares the read's transaction: if the
                // ledger write fails, the read rolls back and the request
                // fails closed — no unaudited read is served.
                const sanitized = redactStructuredCounted(args);
                await appendAuditEvent(client, {
                  tenantId: audit.tenantId,
                  actorUserId: userIdFromPrincipal(authInfo),
                  clientId: authInfo?.clientId ?? "unknown",
                  toolName: "list_projects",
                  sanitizedArgs: sanitized.value,
                  policyDecision: "allowed",
                  redactedCount: sanitized.redactedCount,
                  latencyMs: Date.now() - startedAt,
                });
                return result;
              },
            );
            // Free text from the database is untrusted model input: strip ->
            // redact -> frame. `nextCursor` is base64url, so it is never
            // framed and must round-trip byte-for-byte.
            const structuredContent: ListProjectsOutput = {
              ...raw,
              projects: raw.projects.map((project) => ({
                ...project,
                name: hardenUntrustedField(project.name),
                status: hardenUntrustedField(project.status),
              })),
              // Base64url cursor: strip/redact only, never framed.
              nextCursor:
                raw.nextCursor === undefined
                  ? undefined
                  : redactText(stripDangerousFormatCharacters(raw.nextCursor)),
            };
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
          } catch (error) {
            sanitizeToolError("list_projects", error);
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
          outputSchema: updateProjectStatusOutputSchema,
          annotations: {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
          },
        },
        async (args, ctx) => {
          const audit = auditContext(authInfo, "update_project_status");
          const toolName = "update_project_status";
          const startedAt = Date.now();
          let outcome: AuditOutcome = "error";
          try {
            const argsHash = canonicalArgsHash({
              tenantId: audit.tenantId,
              toolName,
              args,
            });

            // Retry round of an MRTR approval: the seam has already verified
            // the echoed requestState, so this is its decoded payload.
            const echoed = ctx.mcpReq.requestState<ApprovalRequestState>();
            if (echoed !== undefined) {
              if (
                echoed.toolName !== toolName ||
                echoed.canonicalArgsHash !== argsHash
              ) {
                throw new ToolUserError(
                  "Approval state does not match this request",
                );
              }
              const executed = await executeProjectStatusChange(pool, {
                tenantId: audit.tenantId,
                proposalId: echoed.proposalId,
                executedBy: userIdFromPrincipal(authInfo),
                clientId: authInfo?.clientId ?? "unknown",
                canonicalArgsHash: argsHash,
                args,
              });

              const statusMessages: Record<string, string> = {
                PENDING: "Approval is still pending.",
                APPROVED: "Proposal approved but not yet executed.",
                REJECTED: "Proposal rejected.",
                EXPIRED: "Proposal expired; propose the change again.",
                EXECUTED: "Proposal already executed.",
                STALE: "Proposal is stale; propose the change again.",
              };

              switch (executed.status) {
                case "EXECUTED": {
                  const structuredContent = redactStructured(
                    sanitizeStructured({
                      status: "EXECUTED" as const,
                      proposalId: executed.proposalId,
                      message: "Change applied.",
                      project: frameProjectRow(executed.project),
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
                }
                case "STALE": {
                  const structuredContent = redactStructured(
                    sanitizeStructured({
                      status: "STALE" as const,
                      proposalId: executed.proposalId,
                      message: `Proposal is stale (${executed.reason}); propose the change again.`,
                    }),
                  );
                  return {
                    content: [
                      {
                        type: "text" as const,
                        text: JSON.stringify(structuredContent),
                      },
                    ],
                    structuredContent,
                  };
                }
                case "CONFLICT": {
                  const structuredContent = redactStructured(
                    sanitizeStructured({
                      status: executed.currentStatus,
                      proposalId: executed.proposalId,
                      message:
                        statusMessages[executed.currentStatus] ??
                        "Proposal state unknown.",
                    }),
                  );
                  return {
                    content: [
                      {
                        type: "text" as const,
                        text: JSON.stringify(structuredContent),
                      },
                    ],
                    structuredContent,
                  };
                }
                case "ARGS_MISMATCH":
                  // Arguments changed since approval: the proposal stays
                  // APPROVED and the request is refused — never marked stale.
                  throw new ToolUserError(
                    "Approval state does not match this request",
                  );
                case "NOT_FOUND":
                  throw new ToolUserError("Proposal not found");
                case "EXPIRED":
                  // Falls through: the proposal is dead, so a fresh
                  // proposal and approval round is started below.
                  break;
              }
            }

            // Phase A: the real queries inside a transaction that is always
            // rolled back, so the preview is exact but has no side effects.
            const preview = await dryRunInTenantTransaction(
              pool,
              audit.tenantId,
              (client) => updateProjectStatus(client, audit.tenantId, args),
            );
            if (preview.affectedRows === 0) {
              throw new ToolUserError("Project not found for this tenant");
            }

            // Persist the proposal only after the preview is discarded. The
            // hash binds tenant, tool, and arguments; the nonce is one-time.
            // The durable audit row shares the proposal's transaction: a
            // proposal can never exist without its chain entry.
            const proposal = await withTenantTransaction(
              pool,
              audit.tenantId,
              async (client) => {
                const created = await createProposal(client, {
                  tenantId: audit.tenantId,
                  requesterUserId: userIdFromPrincipal(authInfo),
                  requesterClientId: authInfo?.clientId ?? "unknown",
                  toolName,
                  canonicalArgsHash: argsHash,
                  args,
                  beforePreview: preview.before,
                  afterPreview: preview.after,
                  affectedRows: preview.affectedRows,
                  nonce: randomBytes(16).toString("hex"),
                });
                const sanitized = redactStructuredCounted(args);
                await appendAuditEvent(client, {
                  tenantId: audit.tenantId,
                  actorUserId: userIdFromPrincipal(authInfo),
                  clientId: authInfo?.clientId ?? "unknown",
                  toolName,
                  sanitizedArgs: sanitized.value,
                  policyDecision: "proposal_created",
                  redactedCount: sanitized.redactedCount,
                  proposalId: created.id,
                  latencyMs: Date.now() - startedAt,
                });
                return created;
              },
            );

            // Base must end with a slash: `new URL(id, base)` drops the final
            // path segment of a base without one. Configuration rejects bases
            // with a query or fragment (they cannot address /approve/<id>).
            const baseWithSlash = deps.approvalBaseUrl
              ? deps.approvalBaseUrl.endsWith("/")
                ? deps.approvalBaseUrl
                : `${deps.approvalBaseUrl}/`
              : undefined;
            const approvalUrl = baseWithSlash
              ? new URL(
                  encodeURIComponent(proposal.id),
                  baseWithSlash,
                ).toString()
              : proposal.id;

            // Modern clients get the MRTR round: an embedded URL elicitation
            // plus HMAC-protected state. The approval itself happens
            // out-of-band at the URL, so no approval credential ever reaches
            // the model's context.
            if (deps.era === "modern" && deps.approvalCodec) {
              const requestState = await deps.approvalCodec.mint(
                {
                  proposalId: proposal.id,
                  toolName,
                  canonicalArgsHash: argsHash,
                },
                ctx,
              );
              outcome = "ok";
              return inputRequired({
                inputRequests: {
                  approve: inputRequired.elicitUrl({
                    message: `Open ${approvalUrl} to approve or reject this change.`,
                    url: approvalUrl,
                  }),
                },
                requestState,
              });
            }

            // Legacy clients cannot do MRTR: return the same information as
            // structured content they can act on manually.
            const structuredContent = redactStructured(
              sanitizeStructured({
                status: "APPROVAL_REQUIRED" as const,
                proposalId: proposal.id,
                expiresAt: proposal.expiresAt.toISOString(),
                approvalUrl,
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
          } catch (error) {
            sanitizeToolError("update_project_status", error);
          } finally {
            await emitToolAudit(deps.auditSink, { ...audit, outcome });
          }
        },
      );
    }
  }

  return server;
}
