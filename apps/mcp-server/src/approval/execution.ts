import type { Pool } from "pg";
import { z } from "zod";

import { withTenantTransaction } from "../db/pool.js";
import type { ProposalStatus } from "../db/proposals.js";
import {
  updateProjectStatus,
  type ProjectPreviewRow,
  type UpdateProjectStatusInput,
} from "../db/projects.js";

const previewRowSchema = z
  .object({ id: z.string(), name: z.string(), status: z.string() })
  .strict();

export type ExecuteProposalInput = {
  /** Tenant from the verified principal. */
  tenantId: string;
  proposalId: string;
  /** Subject of the caller resuming the approval round. */
  executedBy: string;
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
 * 5. The mutation, the execution receipt, and the `EXECUTED` transition commit
 *    together or not at all.
 *
 * The Valkey nonce fence from the plan is deliberately absent: it is an
 * accelerator only, and PostgreSQL alone already provides exactly-once.
 */
export async function executeProjectStatusChange(
  pool: Pool,
  input: ExecuteProposalInput,
): Promise<ExecuteProposalResult> {
  return withTenantTransaction(pool, input.tenantId, async (client) => {
    const found = await client.query<LockedProposal>(
      `SELECT id, status, tool_name, canonical_args_hash, before_preview,
              after_preview, expires_at <= now() AS expired
         FROM proposals
        WHERE tenant_id = $1 AND id = $2
        FOR UPDATE`,
      [input.tenantId, input.proposalId],
    );
    const proposal = found.rows[0];
    if (!proposal) {
      return { status: "NOT_FOUND" };
    }

    const markTerminal = async (status: "EXPIRED" | "STALE") => {
      await client.query(
        `UPDATE proposals SET status = $3
          WHERE tenant_id = $1 AND id = $2`,
        [input.tenantId, input.proposalId, status],
      );
    };

    if (
      (proposal.status === "PENDING" || proposal.status === "APPROVED") &&
      proposal.expired
    ) {
      await markTerminal("EXPIRED");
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
      await markTerminal("STALE");
      return {
        status: "STALE",
        proposalId: input.proposalId,
        reason: "arguments changed since approval",
      };
    }

    // TOCTOU close: the row the approver saw must still be the row we are
    // about to change. Re-read it under lock and compare every previewed
    // field. A deleted or edited row is drift, not an update.
    const approvedBefore = previewRowSchema
      .nullable()
      .safeParse(proposal.before_preview);
    if (!approvedBefore.success) {
      await markTerminal("STALE");
      return {
        status: "STALE",
        proposalId: input.proposalId,
        reason: "stored preview is malformed",
      };
    }
    const current = await client.query<ProjectPreviewRow>(
      `SELECT id, name, status FROM projects
        WHERE tenant_id = $1 AND id = $2
        FOR UPDATE`,
      [input.tenantId, input.args.projectId],
    );
    const currentRow = current.rows[0] ?? null;
    if (!sameRow(currentRow, approvedBefore.data)) {
      await markTerminal("STALE");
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
      await markTerminal("STALE");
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

    return {
      status: "EXECUTED",
      proposalId: input.proposalId,
      project: applied.after,
    };
  });
}

/** Structural equality of a live row and the approved preview. */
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
    current.status === approved.status
  );
}
