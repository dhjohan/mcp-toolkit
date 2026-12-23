import type { Pool } from "pg";

import { appendAuditEvent } from "../audit/ledger.js";
import { withTenantTransaction } from "../db/pool.js";
import type { ProposalStatus } from "../db/proposals.js";

/** The approver is also the requester; separation of duties forbids it. */
export class SeparationOfDutiesError extends Error {
  constructor() {
    super("The approver must differ from the requester");
    this.name = "SeparationOfDutiesError";
  }
}

export type ApprovalDecision = "approve" | "reject";

export type DecideProposalInput = {
  /** Tenant from the verified principal; never from the request body. */
  tenantId: string;
  proposalId: string;
  /** Approver subject from the verified principal. */
  approverUserId: string;
  /** MCP client identifier of the approver, for the audit ledger. */
  clientId: string;
  decision: ApprovalDecision;
};

export type DecideProposalResult =
  | { status: "APPROVED" | "REJECTED"; proposalId: string }
  | { status: "NOT_FOUND" }
  | { status: "EXPIRED" }
  | { status: "CONFLICT"; currentStatus: ProposalStatus };

type ApprovalRow = {
  id: string;
  status: ProposalStatus;
  requester_user_id: string;
  expired: boolean;
};

/**
 * Records an approval decision on a pending proposal.
 *
 * PostgreSQL is the authority: the row is locked (`FOR UPDATE`) inside a
 * tenant-pinned transaction, an expired proposal is moved to `EXPIRED`
 * instead of being decided, and the state transition itself is enforced by
 * the table trigger. The tenant predicate means another tenant's proposal is
 * indistinguishable from a missing one.
 *
 * @throws {SeparationOfDutiesError} when the approver is the requester.
 */
export async function decideProposal(
  pool: Pool,
  input: DecideProposalInput,
): Promise<DecideProposalResult> {
  return withTenantTransaction(pool, input.tenantId, async (client) => {
    const found = await client.query<ApprovalRow>(
      `SELECT id, status, requester_user_id, expires_at <= now() AS expired
         FROM proposals
        WHERE tenant_id = $1 AND id = $2
        FOR UPDATE`,
      [input.tenantId, input.proposalId],
    );
    const proposal = found.rows[0];
    if (!proposal) {
      return { status: "NOT_FOUND" };
    }

    if (proposal.status === "PENDING" && proposal.expired) {
      await client.query(
        `UPDATE proposals SET status = 'EXPIRED'
          WHERE tenant_id = $1 AND id = $2`,
        [input.tenantId, input.proposalId],
      );
      await appendAuditEvent(client, {
        tenantId: input.tenantId,
        actorUserId: input.approverUserId,
        clientId: input.clientId,
        toolName: "approval_decision",
        sanitizedArgs: { decision: input.decision },
        policyDecision: "proposal_expired",
        redactedCount: 0,
        proposalId: input.proposalId,
      });
      return { status: "EXPIRED" };
    }

    if (proposal.status !== "PENDING") {
      return { status: "CONFLICT", currentStatus: proposal.status };
    }

    if (proposal.requester_user_id === input.approverUserId) {
      // The transaction rolls back with this throw, so the denial cannot be
      // recorded here; the caller records it on the chain in its own
      // transaction (fail closed) before answering 403.
      throw new SeparationOfDutiesError();
    }

    const nextStatus = input.decision === "approve" ? "APPROVED" : "REJECTED";
    // `approved_by`/`approved_at` record the decider for both outcomes; the
    // CHECK constraint only requires them for APPROVED.
    await client.query(
      `UPDATE proposals
          SET status = $3, approved_by = $4, approved_at = now()
        WHERE tenant_id = $1 AND id = $2`,
      [input.tenantId, input.proposalId, nextStatus, input.approverUserId],
    );
    // The decision and its audit row commit together: a recorded decision can
    // never exist without its chain entry.
    await appendAuditEvent(client, {
      tenantId: input.tenantId,
      actorUserId: input.approverUserId,
      clientId: input.clientId,
      toolName: "approval_decision",
      sanitizedArgs: { decision: input.decision },
      policyDecision: input.decision === "approve" ? "approved" : "rejected",
      redactedCount: 0,
      proposalId: input.proposalId,
      approverId: input.approverUserId,
    });
    return { status: nextStatus, proposalId: input.proposalId };
  });
}

export type ProposalSummary = {
  proposalId: string;
  toolName: string;
  status: ProposalStatus;
  requesterUserId: string;
  expiresAt: Date;
  affectedRows: number;
  before: unknown;
  after: unknown;
  canonicalArgsHash: string;
};

type SummaryRow = {
  id: string;
  tool_name: string;
  status: ProposalStatus;
  requester_user_id: string;
  expires_at: Date;
  affected_rows: number;
  before_preview: unknown;
  after_preview: unknown;
  canonical_args_hash: string;
};

/**
 * Reads one proposal for the approval view. Scoped by tenant, so a proposal
 * from another tenant reads as `null`.
 */
export async function getProposalSummary(
  pool: Pool,
  tenantId: string,
  proposalId: string,
): Promise<ProposalSummary | null> {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const result = await client.query<SummaryRow>(
      `SELECT id, tool_name, status, requester_user_id, expires_at,
              affected_rows, before_preview, after_preview, canonical_args_hash
         FROM proposals
        WHERE tenant_id = $1 AND id = $2`,
      [tenantId, proposalId],
    );
    const row = result.rows[0];
    if (!row) {
      return null;
    }
    return {
      proposalId: row.id,
      toolName: row.tool_name,
      status: row.status,
      requesterUserId: row.requester_user_id,
      expiresAt: row.expires_at,
      affectedRows: row.affected_rows,
      before: row.before_preview,
      after: row.after_preview,
      canonicalArgsHash: row.canonical_args_hash,
    };
  });
}
