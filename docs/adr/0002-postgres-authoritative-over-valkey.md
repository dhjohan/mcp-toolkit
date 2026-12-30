# ADR 0002: PostgreSQL Authoritative; Valkey as Rate-Limit Fence Only

- **Status:** Accepted
- **Date:** 2026-12-29 (retrospective record of Steps 5b–6)

## Context

Distributing rate limits requires low-latency atomic counters across instances,
while human-in-the-loop mutations require strictly single-use execution and
TOCTOU resistance.

## Decision

- Use Valkey (`ioredis`) solely for distributed atomic Lua token-bucket rate
  limiting (`src/ratelimit/redis.ts`), failing closed (`503`) if unreachable.
- Keep PostgreSQL as the sole source of truth for proposal state transitions
  (`proposals` trigger), stale-preview detection (`projects.row_version`), and
  exactly-once execution (`execution_receipts` unique `proposal_id`).
- Omit the optional Valkey `GETDEL` nonce fence because PostgreSQL row locking
  and unique receipts already guarantee exactly-once execution.

## Consequences

- A Valkey flush or failover cannot cause double-execution of a mutation.
- Rate-limit denials under a database outage or burst fail closed; repeated
  429 ledger writes are coalesced per bucket key (default 10s cooldown) to
  avoid saturating the ledger advisory lock.
