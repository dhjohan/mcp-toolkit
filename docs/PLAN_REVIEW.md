# MCP Guard Plan Review

**Reviewed:** 2026-12-18  
**Status:** Accepted with required adjustments  
**Implementation gate:** Repository governance PR merged; implementation starts only after explicit owner approval.

## Executive review

The proposed MCP Guard plan is technically directionally sound and correctly targets the current MCP `2026-07-28` protocol revision, SDK v2, stateless Streamable HTTP, MRTR, and OAuth resource-server behavior. It is materially better than a 2024/2025-era Streamable HTTP design.

The plan is not implementation-ready as a single sequence of large phases. It needs smaller reviewable slices, tighter security boundaries, and explicit treatment of consistency and recovery semantics before code is written.

## What the plan gets right

- Modern MCP protocol baseline: per-request `_meta`, `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`, `server/discover`, and no modern-session assumptions.
- Strict OAuth resource-server design with audience binding, issuer validation, real Keycloak JWTs, and no token passthrough.
- Tenant identity sourced only from verified tokens.
- Transactional dry-runs instead of heuristic “preview” logic.
- Out-of-band approval for mutating tools.
- Argument-bound Ed25519 approvals rather than reusable confirmation tokens.
- PII and secret redaction before tool output reaches an LLM.
- Hash-chained, append-only audit events.
- Real integration testing with Postgres and Valkey.
- Explicit portfolio goals: architecture, tests, benchmarks, ADRs, and a runnable demo.

## Required adjustments

### 1. Keep protocol behavior protocol-accurate

- Modern clients and servers use stateless, per-request metadata; there is no `Mcp-Session-Id` in the modern revision.
- Implement header/body consistency checks and return `HeaderMismatch` (`-32020`) on mismatch.
- Support `server/discover`.
- Keep legacy compatibility opt-in and stateless; do not implement deprecated HTTP+SSE for new clients.

### 2. Correct RFC terminology

- The resource server validates JWT `iss` under JWT/discovery rules.
- RFC 9207 is primarily the client-side authorization-response issuer check used to prevent mix-up attacks.
- RFC 8707 resource indicators and RFC 9728 protected-resource metadata are the relevant RS-side controls.

### 3. Make approvals one-way and argument-bound

Use a compact JWS with Ed25519 for the fallback approval token. Bind it to:

- Proposal ID
- Requester subject
- Tenant
- Tool name
- Canonical argument hash
- Nonce
- Expiry
- Approver identity

For the modern MRTR path, prefer server-side proposal state plus HMAC-protected `requestState`; do not place a reusable approval credential in LLM-visible context.

### 4. Do not rely on Valkey for exactly-once effects

Valkey is appropriate for:

- Distributed rate-limit buckets
- Short-lived MRTR state
- Optional replay fencing

PostgreSQL must remain authoritative for:

- Proposal state transitions
- Row locking and stale-preview detection
- Execution receipts with a unique proposal ID
- Idempotent recovery after partial failure

Valkey `GETDEL` is an optimization and fast fence, not the correctness boundary.

### 5. Close the TOCTOU gap

A successful rollback-only dry-run does not prove the state is unchanged at commit time. At execution:

1. Re-read locked rows.
2. Compare IDs and row versions against the approved preview.
3. Detect newly matching rows.
4. Abort with `STALE_PROPOSAL` if anything changed.
5. Insert an execution receipt in the same business transaction.

### 6. Keep secrets out of approvals and logs

Approval URLs must not contain credentials. Approval requests, retries, error messages, audit events, and diffs must never include raw tokens, private keys, connection strings, or unredacted PII.

### 7. Keep the audit ledger honest

A PostgreSQL trigger plus hash chain is tamper-evident for ordinary application roles; it is not immutable against a database superuser who can rewrite and recompute history. Document that limitation and consider signed chain-head checkpoints as an enhancement.

### 8. Make benchmarks comparative

Publish:

- Baseline and guarded p50/p95/p99
- Machine/runtime details
- Exact command and dataset
- Throughput at which limits were observed
- Absolute and delta latency

Do not claim an unmeasured `<12 ms p95` reduction. Treat it as a target.

### 9. Treat free-tier hosting as optional

The required path is local, deterministic, and card-free. Quick Tunnels do not support SSE and are not a benchmark target. Hosted Postgres/Valkey/Auth tiers can change terms and are not required for acceptance.

### 10. Split the implementation into reviewable slices

Recommended order:

1. **Step 1 — Walking skeleton:** pnpm workspace, one minimal MCP server, `server/discover`, one read-only tool, one protocol integration test, CI wiring.
2. **Step 2 — Protocol hardening:** versioned negotiation, structured errors, header/body validation, legacy fallback tests.
3. **Step 3 — Auth wall:** Keycloak resource server, claim validation, tenant context, tool filtering, denial-path tests.
4. **Step 4 — Read-only business tools:** parameterized repository layer, schema exposure, tenant predicates.
5. **Step 5 — Guardrails:** redactor, entropy/HMAC handling, rate limiter, audit sink, fail-closed behavior.
6. **Step 6 — HITL write path:** dry-run, proposal storage, MRTR/fallback approval, receipts, stale-check, concurrent replay tests.
7. **Step 7 — Audit and console:** append-only chain, verification endpoint, approvals/audit UI.
8. **Step 8 — Hardening and packaging:** Testcontainers, k6, CI, Trivy, ADRs, benchmark report, demo.

Every slice must end with tests and a small PR. Do not merge a branch containing both infrastructure and feature behavior unless the split is impossible.

## Review gates

- No Step 1 implementation before the governance/quality PR is approved and merged.
- Every PR requires its own focused branch, tests, and CI evidence.
- A failing check is fixed or reported, never waived or silently removed.
- GitHub Dependency Review should be re-enabled if the repository dependency graph becomes available; current CI uses `pnpm audit` and Trivy as the mandatory vulnerability gates.

## Decision

Proceed with implementation only after the governance PR is merged and the owner explicitly authorizes Step 1.
