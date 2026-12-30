# Architecture Decision Records

Concise records of the binding technical decisions in MCP Guard. Historical
review notes remain in [../PLAN_REVIEW.md](../PLAN_REVIEW.md); live sequencing
lives in [../PLAN.md](../PLAN.md).

| ADR                                                | Title                                                               | Status   |
| -------------------------------------------------- | ------------------------------------------------------------------- | -------- |
| [0001](0001-stateless-mcp-and-modern-baseline.md)  | Stateless MCP (`2026-07-28`) with stateless legacy fallback         | Accepted |
| [0002](0002-postgres-authoritative-over-valkey.md) | PostgreSQL authoritative for state; Valkey as rate-limit fence only | Accepted |
| [0003](0003-same-database-audit-ledger.md)         | Single-database audit ledger in a separate `audit` schema           | Accepted |
| [0004](0004-tamper-evident-not-superuser-proof.md) | Tamper-evident audit chain with off-system head witness             | Accepted |
| [0005](0005-dry-run-rollback-and-sequence-gaps.md) | Rollback-only dry-run previews and tolerated sequence gaps          | Accepted |
| [0006](0006-mrtr-approval-and-deferred-ed25519.md) | MRTR out-of-band approval primary; Ed25519 fallback deferred        | Accepted |
