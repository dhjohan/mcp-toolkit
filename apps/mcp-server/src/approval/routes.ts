import type { AuthInfo } from "@modelcontextprotocol/server";
import { Router, type Request, type Response } from "express";
import type { Pool } from "pg";
import { z } from "zod";

import {
  emitToolAudit,
  type AuditOutcome,
  type AuditSink,
} from "../audit/audit.js";
import { appendAuditEvent } from "../audit/ledger.js";
import {
  hasScope,
  tenantFromPrincipal,
  userIdFromPrincipal,
} from "../auth/principal.js";
import { MCP_APPROVE_SCOPE } from "../auth/scopes.js";
import { sendInsufficientScope } from "../auth/scope-gate.js";
import { withTenantTransaction } from "../db/pool.js";
import { restErrorHandler } from "../http/rest-errors.js";
import { newCorrelationId } from "../observability/correlation.js";
import { redactStructured, redactText } from "../redact/redact.js";
import {
  frameUntrustedData,
  sanitizeStructured,
  stripDangerousFormatCharacters,
} from "../security/untrusted.js";
import {
  decideProposal,
  getProposalSummary,
  SeparationOfDutiesError,
} from "./service.js";

/** Tool name recorded on audit events for approval decisions. */
export const APPROVAL_AUDIT_TOOL = "approval_decision";

const decideBodySchema = z
  .object({ decision: z.enum(["approve", "reject"]) })
  .strict();

export type ApprovalRouterOptions = {
  pool: Pool;
  auditSink: AuditSink | undefined;
  /** RFC 9728 metadata URL advertised in 403 challenges. */
  resourceMetadataUrl: string;
  /** Origin allowed on browser-sent approval POSTs (CSRF defense in depth). */
  allowedOrigin: string;
};

function principalOf(request: Request): AuthInfo | undefined {
  return (request as Request & { auth?: AuthInfo }).auth;
}

/** Frames free-text columns of a stored preview row: strip -> redact -> frame. */
function framePreview(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  const row = value as Record<string, unknown>;
  const framed: Record<string, unknown> = { ...row };
  for (const field of ["name", "status"]) {
    if (typeof row[field] === "string") {
      framed[field] = frameUntrustedData(
        redactText(stripDangerousFormatCharacters(row[field])),
      );
    }
  }
  return framed;
}

/**
 * Approval endpoint mounted at `/approve`, behind the same bearer wall as
 * `/mcp`.
 *
 * - `GET /approve/:proposalId` shows the proposal summary for an approver.
 * - `POST /approve/:proposalId` records `approve` or `reject`.
 *
 * Both require `mcp:approve`; the tenant and approver identity come only from
 * the verified principal. There are no cookies or ambient credentials, so the
 * POST is not CSRF-able in the classic sense; a browser-sent `Origin` is still
 * required to match this server when present (defense in depth — the Step 7
 * console holds its bearer token in sessionStorage and sends it the same way,
 * so this check stays).
 */
export function createApprovalRouter(options: ApprovalRouterOptions): Router {
  const router = Router();

  router.get("/:proposalId", async (request: Request, response: Response) => {
    const principal = principalOf(request);
    if (!hasScope(principal, MCP_APPROVE_SCOPE)) {
      sendInsufficientScope(
        response,
        MCP_APPROVE_SCOPE,
        options.resourceMetadataUrl,
      );
      return;
    }

    const parsedId = z.string().uuid().safeParse(request.params.proposalId);
    if (!parsedId.success) {
      response.status(400).json({ error: "invalid_request" });
      return;
    }
    const proposalId = parsedId.data;

    const summary = await getProposalSummary(
      options.pool,
      tenantFromPrincipal(principal),
      proposalId,
    );
    if (!summary) {
      response.status(404).json({ error: "not_found" });
      return;
    }

    // The non-framed fields are redacted/stripped as usual; the before/after
    // previews already ran the strip -> redact -> frame pipeline in
    // framePreview, so they are merged in afterwards — nothing re-processes
    // the framed text and the real tags stay guaranteed intact.
    response.status(200).json({
      ...redactStructured(
        sanitizeStructured({
          proposalId: summary.proposalId,
          toolName: summary.toolName,
          status: summary.status,
          requesterUserId: summary.requesterUserId,
          expiresAt: summary.expiresAt.toISOString(),
          affectedRows: summary.affectedRows,
          canonicalArgsHash: summary.canonicalArgsHash,
        }),
      ),
      before: framePreview(summary.before),
      after: framePreview(summary.after),
    });
  });

  router.post("/:proposalId", async (request: Request, response: Response) => {
    // Defense in depth: browsers attach Origin to cross-origin POSTs. A
    // mismatched origin is refused before any work happens.
    const origin = request.get("origin");
    if (origin !== undefined && origin !== options.allowedOrigin) {
      response.status(403).json({ error: "invalid_origin" });
      return;
    }

    const principal = principalOf(request);
    if (!hasScope(principal, MCP_APPROVE_SCOPE)) {
      sendInsufficientScope(
        response,
        MCP_APPROVE_SCOPE,
        options.resourceMetadataUrl,
      );
      return;
    }

    const parsedId = z.string().uuid().safeParse(request.params.proposalId);
    if (!parsedId.success) {
      response.status(400).json({ error: "invalid_request" });
      return;
    }
    const proposalId = parsedId.data;

    const parsed = decideBodySchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({
        error: "invalid_request",
        error_description:
          'Expected a JSON body {"decision":"approve"|"reject"}',
      });
      return;
    }

    const tenantId = tenantFromPrincipal(principal);
    const correlationId = newCorrelationId();
    const actor = principal?.clientId ?? "unknown";
    let outcome: AuditOutcome = "error";
    try {
      const result = await decideProposal(options.pool, {
        tenantId,
        proposalId,
        approverUserId: userIdFromPrincipal(principal),
        clientId: actor,
        decision: parsed.data.decision,
      });

      switch (result.status) {
        case "APPROVED":
        case "REJECTED":
          outcome = "ok";
          response.status(200).json(result);
          return;
        case "NOT_FOUND":
          response.status(404).json(result);
          return;
        case "EXPIRED":
          response.status(410).json(result);
          return;
        case "CONFLICT":
          response.status(409).json(result);
          return;
      }
    } catch (error) {
      if (error instanceof SeparationOfDutiesError) {
        // The decision transaction rolled back with the throw, so the denial
        // cannot share it. Record it on the chain in its own tenant
        // transaction; a ledger failure propagates (fail closed) rather than
        // serving an unaudited denial.
        const approverUserId = userIdFromPrincipal(principal);
        await withTenantTransaction(options.pool, tenantId, (client) =>
          appendAuditEvent(client, {
            tenantId,
            actorUserId: approverUserId,
            clientId: actor,
            toolName: APPROVAL_AUDIT_TOOL,
            sanitizedArgs: { decision: parsed.data.decision },
            policyDecision: "denied_separation_of_duties",
            redactedCount: 0,
            proposalId,
            approverId: approverUserId,
          }),
        );
        response.status(403).json({ error: "separation_of_duties" });
        return;
      }
      throw error;
    } finally {
      await emitToolAudit(options.auditSink, {
        correlationId,
        tenantId,
        actor,
        tool: APPROVAL_AUDIT_TOOL,
        outcome,
      });
    }
  });

  // Keep REST error answers out of the app-wide JSON-RPC envelope.
  router.use(restErrorHandler);

  return router;
}
