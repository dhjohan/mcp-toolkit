import type { PoolClient } from "pg";

import { newUuidV7 } from "./ids.js";

/** Lifecycle of a dry-run proposal; advanced only by PostgreSQL triggers. */
export type ProposalStatus =
  "PENDING" | "APPROVED" | "EXECUTED" | "REJECTED" | "EXPIRED" | "STALE";

/** Default lifetime of a proposal before it must be re-proposed. */
export const PROPOSAL_TTL_MS = 300_000;

export type CreateProposalInput = {
  tenantId: string;
  requesterUserId: string;
  requesterClientId: string;
  toolName: string;
  /** SHA-256 of the canonical { tenantId, toolName, args }. */
  canonicalArgsHash: string;
  args: unknown;
  beforePreview: unknown;
  afterPreview: unknown;
  affectedRows: number;
  /** One-time random value; unique per tenant. */
  nonce: string;
  /** Lifetime in milliseconds. Defaults to {@link PROPOSAL_TTL_MS}. */
  ttlMs?: number;
};

export type ProposalRecord = {
  id: string;
  status: ProposalStatus;
  expiresAt: Date;
};

type ProposalRow = {
  id: string;
  status: ProposalStatus;
  expires_at: Date;
};

/**
 * Persists a dry-run proposal for later approval.
 *
 * Must run inside a tenant-pinned transaction: the explicit `tenant_id` and
 * row-level security both scope the write, and the tenant always comes from
 * the verified principal. The id is an app-generated UUIDv7 and the expiry is
 * computed by the database clock, not the process clock.
 */
export async function createProposal(
  client: PoolClient,
  input: CreateProposalInput,
): Promise<ProposalRecord> {
  const id = newUuidV7();
  const ttlMs = input.ttlMs ?? PROPOSAL_TTL_MS;
  const result = await client.query<ProposalRow>(
    `INSERT INTO proposals
       (id, tenant_id, requester_user_id, requester_client_id, tool_name,
        canonical_args_hash, args, before_preview, after_preview,
        affected_rows, nonce, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
             now() + ($12::int * interval '1 millisecond'))
     RETURNING id, status, expires_at`,
    [
      id,
      input.tenantId,
      input.requesterUserId,
      input.requesterClientId,
      input.toolName,
      input.canonicalArgsHash,
      input.args,
      input.beforePreview,
      input.afterPreview,
      input.affectedRows,
      input.nonce,
      ttlMs,
    ],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error("Proposal insert returned no row");
  }
  return { id: row.id, status: row.status, expiresAt: row.expires_at };
}
