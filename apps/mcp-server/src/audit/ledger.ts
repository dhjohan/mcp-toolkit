import { createHash } from "node:crypto";

import type { PoolClient } from "pg";

import { canonicalize } from "../canonical/jcs.js";
import { newUuidV7 } from "../db/ids.js";

/**
 * The durable audit ledger: an append-only, hash-chained record of audited
 * operations (Step 7), stored in `audit.audit_events` in the same database as
 * the business data.
 *
 * Chain rules:
 *
 * - One global chain. Every append takes a transaction-scoped advisory lock,
 *   reads the current tip hash under that lock, and links to it. The
 *   `UNIQUE(prev_hash)` constraint makes a fork a constraint violation.
 * - Genesis rows link to {@link AUDIT_GENESIS_HASH} (64 zeros).
 * - `row_hash` is SHA-256 over the RFC 8785 canonical serialization of
 *   {@link AuditRowFields} — the same JCS encoder used for the approval
 *   `canonicalArgsHash`, so one value hashes equal everywhere.
 * - `seq_id` gaps are allowed (a rolled-back append burns a sequence value);
 *   the chain is over the rows that exist, in `seq_id` order.
 *
 * Fail-closed: any error (non-canonical arguments, lock contention beyond
 * statement timeout, constraint violation) propagates, so a transaction that
 * cannot record its audit row does not commit.
 */

/** Fixed advisory-lock key serializing every audit-chain append. */
const AUDIT_CHAIN_LOCK_KEY = 720_457;

/** `prev_hash` of the first row: 64 lowercase zeros. */
export const AUDIT_GENESIS_HASH = "0".repeat(64);

/**
 * The exact field set covered by `row_hash` (every column of
 * `audit.audit_events` except `row_hash` itself).
 *
 * Integer columns are decimal strings: `seq_id` and `occurred_at_us` are
 * BIGINTs whose values pg returns as strings, and hashing the decimal text
 * keeps the canonical form independent of JavaScript number precision.
 */
export type AuditRowFields = {
  /** Chain position (BIGSERIAL), decimal string. */
  seqId: string;
  /** App-supplied UUIDv7 event identifier. */
  eventId: string;
  /** UTC epoch microseconds, decimal string. */
  occurredAtUs: string;
  /** Tenant from the verified principal. */
  tenantId: string;
  /** Actor from the verified principal. */
  actorUserId: string;
  /** MCP client identifier from the verified principal. */
  clientId: string;
  /** Tool name, or the server component that answered (e.g. `rate_limit`). */
  toolName: string;
  /** Redacted arguments; must already be I-JSON representable. */
  sanitizedArgs: unknown;
  /** Why the operation was allowed or denied (e.g. `allowed`, `stale_preview`). */
  policyDecision: string;
  /** Number of spans the redactor replaced. */
  redactedCount: number;
  /** Proposal this event belongs to, when it is part of the approval flow. */
  proposalId: string | null;
  /** Approver identity, when the event records an approval decision. */
  approverId: string | null;
  /** Wall-clock latency in milliseconds, when measured. */
  latencyMs: number | null;
  /** `prev_hash` of the linked row, or {@link AUDIT_GENESIS_HASH}. */
  prevHash: string;
};

/**
 * SHA-256 (lowercase hex) of the canonical serialization of
 * {@link AuditRowFields}. The single hash function for the ledger: the writer
 * uses it on the way in, and chain verification must use it on the way out —
 * never a second serializer.
 *
 * @throws {CanonicalizationError} when `sanitizedArgs` is not I-JSON.
 */
export function computeAuditRowHash(fields: AuditRowFields): string {
  return createHash("sha256")
    .update(canonicalize(fields), "utf8")
    .digest("hex");
}

/** Column list for full reads of `audit.audit_events`, in table order. */
export const AUDIT_EVENT_COLUMNS = `seq_id, event_id, occurred_at_us, tenant_id,
       actor_user_id, client_id, tool_name, sanitized_args, policy_decision,
       redacted_count, proposal_id, approver_id, latency_ms, prev_hash,
       row_hash` as const;

/**
 * One `audit.audit_events` row as returned by pg. BIGINT columns arrive as
 * decimal strings; `sanitized_args` is parsed JSONB.
 */
export type AuditEventRow = {
  seq_id: string;
  event_id: string;
  occurred_at_us: string;
  tenant_id: string;
  actor_user_id: string;
  client_id: string;
  tool_name: string;
  sanitized_args: unknown;
  policy_decision: string;
  redacted_count: number;
  proposal_id: string | null;
  approver_id: string | null;
  latency_ms: number | null;
  prev_hash: string;
  row_hash: string;
};

/**
 * Inverse of the writer's field assembly: the hash input for a stored row.
 * Chain verification must use this mapping and {@link computeAuditRowHash}
 * so the recomputed hash is byte-identical to the one computed on the way
 * in — never a second serialization.
 */
export function auditEventFieldsFromRow(row: AuditEventRow): AuditRowFields {
  return {
    seqId: row.seq_id,
    eventId: row.event_id,
    occurredAtUs: row.occurred_at_us,
    tenantId: row.tenant_id,
    actorUserId: row.actor_user_id,
    clientId: row.client_id,
    toolName: row.tool_name,
    sanitizedArgs: row.sanitized_args,
    policyDecision: row.policy_decision,
    redactedCount: row.redacted_count,
    proposalId: row.proposal_id,
    approverId: row.approver_id,
    latencyMs: row.latency_ms,
    prevHash: row.prev_hash,
  };
}

/** Caller-supplied fields of one ledger row; the rest is generated here. */
export type AppendAuditEventInput = {
  /** Tenant from the verified principal. */
  tenantId: string;
  /** Actor from the verified principal. */
  actorUserId: string;
  /** MCP client identifier from the verified principal. */
  clientId: string;
  /** Tool name, or the server component that answered (e.g. `rate_limit`). */
  toolName: string;
  /** Arguments AFTER redaction (`redactStructuredCounted` output). Never raw. */
  sanitizedArgs: unknown;
  /** Why the operation was allowed or denied. */
  policyDecision: string;
  /** Number of spans the redactor replaced while sanitizing the arguments. */
  redactedCount: number;
  /** Proposal this event belongs to, when part of the approval flow. */
  proposalId?: string | null;
  /** Approver identity, when the event records an approval decision. */
  approverId?: string | null;
  /** Wall-clock latency in milliseconds, when measured. */
  latencyMs?: number | null;
};

/** What a successful append produced. */
export type AppendedAuditEvent = {
  /** Chain position. Safe as a JS number until 2^53 rows; verify with strings. */
  seqId: number;
  /** App-supplied UUIDv7 identifier of the inserted row. */
  eventId: string;
  /** Predecessor hash the row links to (genesis for the first row). */
  prevHash: string;
  /** Hash of the inserted row. */
  rowHash: string;
};

/**
 * Appends one event to the audit chain.
 *
 * **Must run inside an explicit transaction.** The advisory lock is
 * transaction-scoped: under autocommit it would be released after the first
 * statement, before the insert, and the fork-proof serialization would be
 * lost. Callers that hold a transaction (the business write paths and the
 * tenant-pinned read paths) simply call this; the `UNIQUE(prev_hash)`
 * constraint is the backstop if serialization is ever lost.
 *
 * Sequence of operations, all under the lock: take the lock, draw the next
 * `seq_id` and the current tip hash in one round-trip, compute `row_hash`,
 * insert. The insert fails (and the transaction rolls back) on any constraint
 * violation.
 *
 * @throws any database error propagates unchanged; the caller's transaction
 *   must roll back so an unaudited operation never commits.
 */
export async function appendAuditEvent(
  client: PoolClient,
  input: AppendAuditEventInput,
): Promise<AppendedAuditEvent> {
  await client.query("SELECT pg_advisory_xact_lock($1)", [
    AUDIT_CHAIN_LOCK_KEY,
  ]);

  // Under the lock, draw the next seq_id and the current tip hash in one
  // round-trip: the advisory lock serializes appends, so evaluation order
  // inside this select is irrelevant. The lock itself stays its own
  // statement — PostgreSQL gives no guarantee that a select list evaluates
  // left to right.
  const headResult = await client.query<{
    next_id: string;
    prev_hash: string | null;
  }>(
    `SELECT nextval('audit.audit_seq_id')::text AS next_id,
            (SELECT row_hash FROM audit.audit_events
              ORDER BY seq_id DESC LIMIT 1) AS prev_hash`,
  );
  const head = headResult.rows[0];
  if (!head) {
    throw new Error("Audit head query returned no value");
  }
  const seqId = head.next_id;
  const prevHash = head.prev_hash ?? AUDIT_GENESIS_HASH;

  const eventId = newUuidV7();
  const occurredAtUs = (BigInt(Date.now()) * 1000n).toString();

  const rowHash = computeAuditRowHash({
    seqId,
    eventId,
    occurredAtUs,
    tenantId: input.tenantId,
    actorUserId: input.actorUserId,
    clientId: input.clientId,
    toolName: input.toolName,
    sanitizedArgs: input.sanitizedArgs,
    policyDecision: input.policyDecision,
    redactedCount: input.redactedCount,
    proposalId: input.proposalId ?? null,
    approverId: input.approverId ?? null,
    latencyMs: input.latencyMs ?? null,
    prevHash,
  });

  await client.query(
    `INSERT INTO audit.audit_events
       (seq_id, event_id, occurred_at_us, tenant_id, actor_user_id, client_id,
        tool_name, sanitized_args, policy_decision, redacted_count,
        proposal_id, approver_id, latency_ms, prev_hash, row_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      seqId,
      eventId,
      occurredAtUs,
      input.tenantId,
      input.actorUserId,
      input.clientId,
      input.toolName,
      JSON.stringify(input.sanitizedArgs),
      input.policyDecision,
      input.redactedCount,
      input.proposalId ?? null,
      input.approverId ?? null,
      input.latencyMs ?? null,
      prevHash,
      rowHash,
    ],
  );

  return { seqId: Number(seqId), eventId, prevHash, rowHash };
}
