import type { Pool } from "pg";
import { z } from "zod";

import { appendAuditEvent } from "../audit/ledger.js";
import { withTenantTransaction } from "../db/pool.js";
import type { ProposalStatus } from "../db/proposals.js";
import {
  toPreviewRow,
  updateProjectStatus,
  type ProjectPreviewRow,
  type ProjectPreviewRowRaw,
  type UpdateProjectStatusInput,
} from "../db/projects.js";
import { redactStructuredCounted } from "../redact/redact.js";

const previewRowSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    status: z.string(),
    // The version the approver saw. Comparing it closes the ABA hole: a row
    // edited back to its approved shape still fails the check.
    rowVersion: z.number().int().min(1),
  })
  .strict();

export type ExecuteProposalInput = {
  /** Tenant from the verified principal. */
  tenantId: string;
  proposalId: string;
  /** Subject of the caller resuming the approval round. */
  executedBy: string;
  /** MCP client identifier of the caller, for the audit ledger. */
  clientId: string;
  /** Hash recomputed from the current request; must equal the proposal's. */
  canonicalArgsHash: string;
  args: UpdateProjectStatusInput;
};

export type ExecuteProposalResult =
  | {
      status: "EXECUTED";
      proposalId: string;
      project: ProjectPreviewRow | null;
    }
  | { status: "ARGS_MISMATCH"; proposalId: string }
  | { status: "STALE"; proposalId: string; reason: string }
  | { status: "CONFLICT"; proposalId: string; currentStatus: ProposalStatus }
  | { status: "EXPIRED"; proposalId: string }
  | { status: "NOT_FOUND" };

type LockedProposal = {
  id: string;
  status: ProposalStatus;
  tool_name: string;
  canonical_args_hash: string;
  before_preview: unknown;
  after_preview: unknown;
  approved_by: string | null;
  expired: boolean;
};

/**
 * Executes an approved proposal, or refuses with the reason it cannot.
 *
 * Everything runs in one tenant-pinned transaction, with PostgreSQL as the
 * only authority for correctness:
 *
 * 1. The proposal row is locked (`FOR UPDATE`); an expired row becomes
 *    `EXPIRED` and the caller re-proposes instead of hard-erroring.
 * 2. Only `APPROVED` proposals execute. A concurrent duplicate waits on the
 *    lock, then sees `EXECUTED` and is refused (single use), and the unique
 *    `proposal_id` receipt is a second, independent guard.
 * 3. The recomputed argument hash must equal the proposal's (no argument
 *    bait-and-switch between approval and execution).
 * 4. TOCTOU close: the target row is re-read under lock and compared with the
 *    approved before-preview. Any drift (changed, deleted, or newly matching
 *    rows) marks the proposal `STALE` and aborts before mutating.
 * 5. The mutation, the execution receipt, the `EXECUTED` transition, and the
 *    audit-ledger row commit together or not at all. Terminal aborts (STALE,
 *    EXPIRED) are recorded on the chain in the same transaction.
 *
 * The Valkey nonce fence from the plan is deliberately absent: it is an
 * accelerator only, and PostgreSQL alone already provides exactly-once.
 */
export async function executeProjectStatusChange(
  pool: Pool,
  input: ExecuteProposalInput,
): Promise<ExecuteProposalResult> {
  return withTenantTransaction(pool, input.tenantId, async (client) => {
    const startedAt = Date.now();
    // Redact once, up front: the same sanitized value and count are stored on
    // every ledger row this transaction may append.
    const sanitized = redactStructuredCounted(input.args);

    const found = await client.query<LockedProposal>(
      `SELECT id, status, tool_name, canonical_args_hash, before_preview,
              after_preview, approved_by, expires_at <= now() AS expired
         FROM proposals
        WHERE tenant_id = $1 AND id = $2
        FOR UPDATE`,
      [input.tenantId, input.proposalId],
    );
    const proposal = found.rows[0];
    if (!proposal) {
      return { status: "NOT_FOUND" };
    }

    /**
     * Moves the proposal to a terminal state and records the decision on the
     * audit chain in the SAME transaction: the state change and its audit
     * row commit or roll back together, so a terminal state can never exist
     * unaudited.
     */
    const markTerminal = async (
      status: "EXPIRED" | "STALE",
      policyDecision: string,
    ) => {
      await client.query(
        `UPDATE proposals SET status = $3
          WHERE tenant_id = $1 AND id = $2`,
        [input.tenantId, input.proposalId, status],
      );
      await appendAuditEvent(client, {
        tenantId: input.tenantId,
        actorUserId: input.executedBy,
        clientId: input.clientId,
        toolName: "update_project_status",
        sanitizedArgs: sanitized.value,
        policyDecision,
        redactedCount: sanitized.redactedCount,
        proposalId: input.proposalId,
        approverId: proposal.approved_by,
        latencyMs: Date.now() - startedAt,
      });
    };

    if (
      (proposal.status === "PENDING" || proposal.status === "APPROVED") &&
      proposal.expired
    ) {
      await markTerminal("EXPIRED", "proposal_expired");
      return { status: "EXPIRED", proposalId: input.proposalId };
    }

    if (proposal.status !== "APPROVED") {
      return {
        status: "CONFLICT",
        proposalId: input.proposalId,
        currentStatus: proposal.status,
      };
    }

    if (
      proposal.tool_name !== "update_project_status" ||
      proposal.canonical_args_hash !== input.canonicalArgsHash
    ) {
      // An argument bait-and-switch between approval and execution. This is a
      // rejection, not a terminal abort: the proposal stays APPROVED (its
      // hash-binding is what makes it safe to retry after an honest client
      // bug, and the terminal STALE state would destroy that evidence).
      return { status: "ARGS_MISMATCH", proposalId: input.proposalId };
    }

    // TOCTOU close: the row the approver saw must still be the row we are
    // about to change. Re-read it under lock and compare every previewed
    // field. A deleted or edited row is drift, not an update.
    const approvedBefore = previewRowSchema
      .nullable()
      .safeParse(proposal.before_preview);
    if (!approvedBefore.success) {
      await markTerminal("STALE", "stale_preview");
      return {
        status: "STALE",
        proposalId: input.proposalId,
        reason: "stored preview is malformed",
      };
    }
    const current = await client.query<ProjectPreviewRowRaw>(
      `SELECT id, name, status, row_version FROM projects
        WHERE tenant_id = $1 AND id = $2
        FOR UPDATE`,
      [input.tenantId, input.args.projectId],
    );
    const currentRaw = current.rows[0];
    const currentRow = currentRaw ? toPreviewRow(currentRaw) : null;
    if (!sameRow(currentRow, approvedBefore.data)) {
      await markTerminal("STALE", "stale_preview");
      return {
        status: "STALE",
        proposalId: input.proposalId,
        reason: "target rows changed since approval",
      };
    }

    const applied = await updateProjectStatus(
      client,
      input.tenantId,
      input.args,
    );
    if (applied.affectedRows !== 1) {
      await markTerminal("STALE", "stale_preview");
      return {
        status: "STALE",
        proposalId: input.proposalId,
        reason: "target rows changed since approval",
      };
    }

    // Exactly-once record, in the same transaction as the mutation. The
    // unique proposal_id makes a second execution impossible even if the
    // state machine were bypassed.
    await client.query(
      `INSERT INTO execution_receipts
         (proposal_id, tenant_id, canonical_args_hash, executed_by)
       VALUES ($1, $2, $3, $4)`,
      [
        input.proposalId,
        input.tenantId,
        input.canonicalArgsHash,
        input.executedBy,
      ],
    );
    await client.query(
      `UPDATE proposals
          SET status = 'EXECUTED', executed_at = now()
        WHERE tenant_id = $1 AND id = $2`,
      [input.tenantId, input.proposalId],
    );

    // The audit row commits with the mutation and the receipt: mutation,
    // receipt, and audit record are one atomic outcome, so the chain can
    // never miss an execution that happened.
    await appendAuditEvent(client, {
      tenantId: input.tenantId,
      actorUserId: input.executedBy,
      clientId: input.clientId,
      toolName: "update_project_status",
      sanitizedArgs: sanitized.value,
      policyDecision: "allowed",
      redactedCount: sanitized.redactedCount,
      proposalId: input.proposalId,
      approverId: proposal.approved_by,
      latencyMs: Date.now() - startedAt,
    });

    return {
      status: "EXECUTED",
      proposalId: input.proposalId,
      project: applied.after,
    };
  });
}

/**
 * Structural equality of a live row and the approved preview, including the
 * row version: a row edited back to its approved shape (an ABA cycle) still
 * fails here because the version moved on.
 */
function sameRow(
  current: ProjectPreviewRow | null,
  approved: ProjectPreviewRow | null,
): boolean {
  if (current === null || approved === null) {
    return current === approved;
  }
  return (
    current.id === approved.id &&
    current.name === approved.name &&
    current.status === approved.status &&
    current.rowVersion === approved.rowVersion
  );
}
