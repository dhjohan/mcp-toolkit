import type { Pool } from "pg";

import { CanonicalizationError } from "../canonical/jcs.js";
import {
  AUDIT_EVENT_COLUMNS,
  AUDIT_GENESIS_HASH,
  auditEventFieldsFromRow,
  computeAuditRowHash,
  type AuditEventRow,
} from "./ledger.js";

/**
 * Chain verification (Step 7).
 *
 * Verification walks existing rows in `seq_id` order and checks two things
 * per row:
 *
 * 1. `row_hash` equals the canonical hash recomputed from the row's stored
 *    fields (same JCS encoder and field mapping as the writer).
 * 2. `prev_hash` equals the expected predecessor: the genesis hash for the
 *    first row, the previous row's `row_hash` otherwise.
 *
 * Together these detect content tampering, reordering, deleted middle rows,
 * and a deleted head (the surviving first row no longer links to genesis).
 * Tail truncation is NOT detectable from the table alone — an attacker with
 * write access can drop the last rows — which is why `/api/audit/head`
 * exists: an off-system witness that has recorded the chain head can detect
 * it. Gaps in `seq_id` are allowed (a rolled-back append burns a sequence
 * value); the chain is over the rows that exist.
 *
 * Scope: tamper-EVIDENT, not tamper-proof. A superuser can disable the
 * triggers, rewrite rows, and recompute every hash; only off-system witnesses
 * of the head limit that. This is the documented threat model.
 */

/** Result of walking the chain. */
export type ChainVerificationResult = {
  /** True when every row's hash and predecessor link checked out. */
  valid: boolean;
  /** Number of rows that verified cleanly (stops at the first failure). */
  totalVerified: number;
  /** `seq_id` of the first row that failed, or null when the chain is intact. */
  brokenAtSeqId: number | null;
};

/**
 * Pure chain walk over rows already in `seq_id` ASC order. Kept separate
 * from the database read so the exact checks are unit-testable.
 */
export function verifyChainRows(
  rows: AuditEventRow[],
): ChainVerificationResult {
  let expectedPrev = AUDIT_GENESIS_HASH;
  let verified = 0;
  for (const row of rows) {
    let fields;
    try {
      fields = auditEventFieldsFromRow(row);
      if (
        row.prev_hash !== expectedPrev ||
        computeAuditRowHash(fields) !== row.row_hash
      ) {
        return {
          valid: false,
          totalVerified: verified,
          brokenAtSeqId: Number(row.seq_id),
        };
      }
    } catch (error) {
      // An unserializable row cannot be verified: it is broken at this point
      // (never a silent pass and never an unhandled exception escaping the
      // verification path).
      if (!(error instanceof CanonicalizationError)) {
        throw error;
      }
      return {
        valid: false,
        totalVerified: verified,
        brokenAtSeqId: Number(row.seq_id),
      };
    }
    expectedPrev = row.row_hash;
    verified += 1;
  }
  return { valid: true, totalVerified: verified, brokenAtSeqId: null };
}

/**
 * Reads the whole chain in one statement (a single snapshot) and verifies
 * it. Deliberately simple: at this scale a full scan is cheap, and the
 * alternative (streaming cursors) adds failure modes without changing what
 * can be detected. Documented cost: O(table) per verification.
 */
export async function verifyAuditChain(
  pool: Pool,
): Promise<ChainVerificationResult> {
  const result = await pool.query<AuditEventRow>(
    `SELECT ${AUDIT_EVENT_COLUMNS} FROM audit.audit_events ORDER BY seq_id ASC`,
  );
  return verifyChainRows(result.rows);
}

/** The current chain tip, for off-system witnesses. Null when empty. */
export async function readChainTip(
  pool: Pool,
): Promise<{ seqId: number; rowHash: string } | null> {
  const result = await pool.query<{ seq_id: string; row_hash: string }>(
    `SELECT seq_id, row_hash FROM audit.audit_events
      ORDER BY seq_id DESC LIMIT 1`,
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }
  return { seqId: Number(row.seq_id), rowHash: row.row_hash };
}
