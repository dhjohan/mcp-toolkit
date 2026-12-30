# ADR 0004: Tamper-Evident Audit Chain with Off-System Head Witness

- **Status:** Accepted
- **Date:** 2026-12-29 (retrospective record of Step 7)

## Context

Application roles cannot alter rows guarded by grants and triggers, but a
database superuser can disable triggers, rewrite rows, and recompute hashes.
Claiming "immutable" or "tamper-proof" without external anchoring would be
dishonest.

## Decision

- Enforce append-only storage in three layers: minimal grants (`INSERT`,
  `SELECT`), `BEFORE UPDATE OR DELETE` row trigger, and `BEFORE TRUNCATE`
  statement trigger.
- Hash every column (except `row_hash`) using the shared RFC 8785 JCS encoder
  (`src/canonical/jcs.ts`), linking `prev_hash` (`UNIQUE`) from 64 zeros.
- Expose `GET /api/audit/head` (`{ seqId, rowHash }`) so an off-system witness
  can record the chain head and detect tail truncation.
- Document explicitly that the ledger is **tamper-evident**, not
  superuser-proof. Signed chain-head checkpoints remain a future enhancement.

## Consequences

- Content edits, hash flips, link edits, middle deletions, and head deletions
  are detected by `GET /api/audit/verify`.
- Tail truncation is detectable only by comparing against an external witness
  copy of the head.
