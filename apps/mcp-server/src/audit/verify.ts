import type { Pool, PoolClient } from "pg";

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

type WalkState = {
  /** Hash expected to be the `prev_hash` of the next row. */
  expectedPrev: string;
  /** Rows that verified cleanly so far. */
  verified: number;
};

/**
 * Verifies a single row against the walk state. Returns a failure result when
 * the row is broken — either a bad hash/link or an unserializable row —
 * or `null` when the row is clean and the state must advance.
 */
function stepChainRow(
  row: AuditEventRow,
  state: WalkState,
): ChainVerificationResult | null {
  try {
    const fields = auditEventFieldsFromRow(row);
    if (
      row.prev_hash !== state.expectedPrev ||
      computeAuditRowHash(fields) !== row.row_hash
    ) {
      return {
        valid: false,
        totalVerified: state.verified,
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
      totalVerified: state.verified,
      brokenAtSeqId: Number(row.seq_id),
    };
  }
  state.expectedPrev = row.row_hash;
  state.verified += 1;
  return null;
}

/**
 * Pure chain walk over rows already in `seq_id` ASC order. Kept separate
 * from the database read so the exact checks are unit-testable.
 */
export function verifyChainRows(
  rows: AuditEventRow[],
): ChainVerificationResult {
  const state: WalkState = { expectedPrev: AUDIT_GENESIS_HASH, verified: 0 };
  for (const row of rows) {
    const failure = stepChainRow(row, state);
    if (failure) {
      return failure;
    }
  }
  return { valid: true, totalVerified: state.verified, brokenAtSeqId: null };
}

/**
 * Default batch size for the bounded-memory walker. Reading in keyset batches
 * means memory stays O(batchSize) rows instead of O(table), at the same
 * total cost as a full scan (the result is discarded row by row).
 */
const DEFAULT_VERIFY_BATCH_SIZE = 500;

/**
 * Walks the whole chain in bounded keyset batches inside a single
 * `REPEATABLE READ READ ONLY` snapshot, so concurrent appends can neither
 * cause cross-batch drift (the snapshot is held) nor make the table look
 * shorter or longer than it was at the start of the scan.
 */
export async function verifyAuditChain(
  pool: Pool,
  batchSize: number = DEFAULT_VERIFY_BATCH_SIZE,
): Promise<ChainVerificationResult> {
  const size = Math.max(1, Math.trunc(batchSize));
  const client: PoolClient = await pool.connect();
  let releaseError: Error | undefined;
  try {
    await client.query(
      "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    const state: WalkState = { expectedPrev: AUDIT_GENESIS_HASH, verified: 0 };
    let lastSeqId = "0";
    for (;;) {
      const result = await client.query<AuditEventRow>(
        `SELECT ${AUDIT_EVENT_COLUMNS} FROM audit.audit_events
          WHERE seq_id > $1::bigint
          ORDER BY seq_id ASC
          LIMIT $2`,
        [lastSeqId, size],
      );
      if (result.rows.length === 0) {
        break;
      }
      for (const row of result.rows) {
        const failure = stepChainRow(row, state);
        if (failure) {
          await client.query("COMMIT");
          return failure;
        }
        lastSeqId = row.seq_id;
      }
      if (result.rows.length < size) {
        break;
      }
    }
    await client.query("COMMIT");
    return { valid: true, totalVerified: state.verified, brokenAtSeqId: null };
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      releaseError =
        rollbackError instanceof Error
          ? rollbackError
          : new Error("rollback failed");
    }
    throw error;
  } finally {
    client.release(releaseError);
  }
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
