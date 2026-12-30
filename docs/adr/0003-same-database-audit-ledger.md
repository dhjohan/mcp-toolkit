# ADR 0003: Single-Database Audit Ledger in a Separate `audit` Schema

- **Status:** Accepted
- **Date:** 2026-12-29 (retrospective record of Step 7)

## Context

A mutating operation must never commit without its execution receipt and audit
record. Splitting business tables and the audit ledger into two databases would
introduce distributed-transaction failure modes (2PC or outbox lag).

## Decision

- Store `audit.audit_events` in the same PostgreSQL database as `public.*`,
  isolated in its own `audit` schema with `PUBLIC` revoked.
- Grant the restricted application role `INSERT` and `SELECT` only on
  `audit.audit_events`, plus `USAGE` on schema and sequence.
- Append ledger rows inside the exact same transaction as the read, proposal,
  approval decision, execution, or terminal state change they record.

## Consequences

- Mutation, receipt, and audit row commit or roll back atomically.
- Operations fail closed if the audit write fails.
- Because the hash chain is global, concurrent writes serialize briefly on
  `pg_advisory_xact_lock(720457)`.
