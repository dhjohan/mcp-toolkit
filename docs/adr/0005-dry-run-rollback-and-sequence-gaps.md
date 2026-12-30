# ADR 0005: Rollback-Only Dry-Run Previews and Tolerated Sequence Gaps

- **Status:** Accepted
- **Date:** 2026-12-29 (retrospective record of Steps 6–7)

## Context

Heuristic preview logic can drift from real SQL behavior (constraints, triggers,
RLS policies). However, PostgreSQL `SEQUENCE` increments (`nextval`) are
non-transactional and never roll back.

## Decision

- Execute Phase A mutation previews (`dryRunInTenantTransaction`) using the
  actual SQL statements inside a tenant-pinned transaction with
  `lock_timeout` and `statement_timeout`, then unconditionally `ROLLBACK`.
- Allow gaps in `audit.audit_seq_id` (and any future insert-preview sequence).
  Verify the audit chain over the rows that **exist**, ordered by `seq_id ASC`.

## Consequences

- Previews reflect real triggers (including `projects.row_version` bumps),
  constraints, and RLS enforcement with zero committed side effects.
- Callers must never assume `seq_id` values are contiguous.
- A rolled-back audit append burns a sequence number without breaking the chain.
